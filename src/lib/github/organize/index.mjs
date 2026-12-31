import { OrganizationClient } from '../../git-hosting/organize.mjs';
import { routeRunner } from '../../git-hosting/routing.mjs';
import { parseUrl as parseGitHubUrl } from '../../git-hosting/urls.mjs';
import { execFile as execFileCallback } from 'node:child_process';
import { confirmedExecOutput } from '../../runtime/exec-receipt.mjs';
import { sanitizeTerminalText } from '../../logging/sanitize/credential-sanitization-core.mjs';
import { promisify } from 'node:util';

import { classifyGitHubCommand } from '../operation-retry.mjs';
import { ghWithRateLimitRetry } from '../rate-limit.mjs';

const execFile = promisify(execFileCallback);
const WRITE_PERMISSIONS = new Set(['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE']);
const LABEL_PAGE_INFO = Symbol('labelPageInfo');

async function runGhCommand(command, args, { input, ...options } = {}) {
  const running = execFile(command, args, { timeout: 60000, killSignal: 'SIGKILL', ...options });
  let inputError;
  if (input !== undefined && running.child.stdin) {
    running.child.stdin.once('error', error => {
      inputError = error;
    });
    running.child.stdin.end(input);
  }
  const result = await running;
  if (inputError) throw inputError;
  return result;
}

function graphqlData(result) {
  if (!confirmedExecOutput(result)) throw new Error('Incomplete organizer response');
  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    throw new Error('Malformed organizer response');
  }
  if (payload?.error != null || (payload?.errors != null && (!Array.isArray(payload.errors) || payload.errors.length)) || !payload?.data) {
    const diagnostic = Array.isArray(payload?.errors)
      ? payload.errors
          .map(error => error?.message)
          .filter(Boolean)
          .join('. ')
      : '';
    throw new Error(sanitizeTerminalText(diagnostic || 'Incomplete organizer GraphQL data'));
  }
  return payload.data;
}

function nextCursor(page, seen) {
  if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new Error('Missing organizer page or cursor information');
  if (!page.pageInfo.hasNextPage) return null;
  const cursor = page.pageInfo.endCursor;
  if (typeof cursor !== 'string' || !cursor.trim() || seen.has(cursor)) throw new Error('Invalid organizer cursor');
  seen.add(cursor);
  return cursor;
}

const REPOSITORY_QUERY = `query($owner:String!,$repo:String!){
  repository(owner:$owner,name:$repo){
    id nameWithOwner url description viewerPermission
    owner { __typename login }
  }
}`;

const LABELS_QUERY = `query($owner:String!,$repo:String!,$after:String){
  repository(owner:$owner,name:$repo){ labels(first:100,after:$after){
    nodes { id name description color }
    pageInfo { hasNextPage endCursor }
  } }
}`;

const ISSUE_TYPES_QUERY = `query($login:String!,$after:String){
  organization(login:$login){ issueTypes(first:100,after:$after){
    nodes { id name description isEnabled }
    pageInfo { hasNextPage endCursor }
  } }
}`;

const OPEN_ISSUES_QUERY = `query($owner:String!,$repo:String!,$after:String){
  repository(owner:$owner,name:$repo){ issues(first:100,after:$after,states:OPEN,orderBy:{field:CREATED_AT,direction:ASC}){
    nodes {
      id number title body url updatedAt
      issueType { id name description }
      labels(first:100){ nodes { id name description color } pageInfo { hasNextPage endCursor } }
    }
    pageInfo { hasNextPage endCursor }
  } }
}`;

const ISSUE_QUERY = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){ issue(number:$number){
    id number title body url updatedAt state
    issueType { id name description }
    labels(first:100){ nodes { id name description color } pageInfo { hasNextPage endCursor } }
  } }
}`;

const ISSUE_LABELS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){ issue(number:$number){ id number updatedAt labels(first:100,after:$after){
    nodes { id name description color }
    pageInfo { hasNextPage endCursor }
  } } }
}`;

const COMMENTS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){ issue(number:$number){ comments(first:100,after:$after){
    nodes { id url body createdAt updatedAt author { login } }
    pageInfo { hasNextPage endCursor }
  } } }
}`;

const LINKED_PULLS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){ issue(number:$number){ timelineItems(first:100,after:$after,itemTypes:[CROSS_REFERENCED_EVENT]){
    nodes { ... on CrossReferencedEvent { source {
      __typename
      ... on PullRequest { id number title body url state mergedAt repository { nameWithOwner } }
    } } }
    pageInfo { hasNextPage endCursor }
  } } }
}`;

const UPDATE_LABELS = `mutation($id:ID!,$labelIds:[ID!]){ updateIssue(input:{id:$id,labelIds:$labelIds}){ issue { id updatedAt } } }`;
const UPDATE_TYPE = `mutation($id:ID!,$issueTypeId:ID!){ updateIssue(input:{id:$id,issueTypeId:$issueTypeId}){ issue { id updatedAt } } }`;
const UPDATE_TYPE_AND_LABELS = `mutation($id:ID!,$issueTypeId:ID!,$labelIds:[ID!]){ updateIssue(input:{id:$id,issueTypeId:$issueTypeId,labelIds:$labelIds}){ issue { id updatedAt } } }`;

function normalizeIssue(issue) {
  if (!issue) return null;
  const connection = issue.labels;
  if (!issue.id || !Number.isSafeInteger(issue.number) || issue.number <= 0 || !issue.updatedAt || !Array.isArray(connection?.nodes)) throw new Error('Incomplete organizer issue');
  const normalized = { ...issue, labels: [...connection.nodes] };
  Object.defineProperty(normalized, LABEL_PAGE_INFO, { value: connection?.pageInfo || null, writable: true });
  return normalized;
}

function parseRepositoryUrl(repositoryUrl) {
  const parsed = parseGitHubUrl(repositoryUrl);
  if (!parsed.valid || parsed.type !== 'repo' || !parsed.owner || !parsed.repo) throw new Error('A GitHub, GitLab or Bitbucket repository URL is required (for example, https://github.com/owner/repository)');
  return { owner: parsed.owner, repo: parsed.repo, fullName: `${parsed.owner}/${parsed.repo}`, url: parsed.canonical || parsed.normalized };
}

/** GitHub metadata-only adapter used by the organizer. */
export class OrganizationGitHubClient {
  constructor({ repositoryUrl, run = routeRunner(runGhCommand), log = console.warn } = {}) {
    this.repository = parseRepositoryUrl(repositoryUrl);
    this.run = run;
    this.log = log;
  }

  async runGraphql(query, variables = {}, label = 'organize GraphQL') {
    const args = ['api', 'graphql', '-f', `query=${query}`];
    for (const [key, value] of Object.entries(variables)) {
      if (value !== null && value !== undefined) args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`);
    }
    const result = await ghWithRateLimitRetry(() => this.run('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }), { label, log: this.log, retryTruncatedReply: classifyGitHubCommand('gh', args)?.readOnly === true });
    return graphqlData(result);
  }

  async inspectRepository() {
    const { owner, repo } = this.repository;
    const data = await this.runGraphql(REPOSITORY_QUERY, { owner, repo }, `inspect ${owner}/${repo}`);
    const record = data.repository;
    if (!record) throw new Error(`Repository ${owner}/${repo} was not found or is not readable`);
    if (!record.id || record.nameWithOwner?.toLowerCase() !== this.repository.fullName.toLowerCase()) throw new Error('Unexpected organizer repository');
    if (!WRITE_PERMISSIONS.has(record.viewerPermission)) throw new Error(`Authenticated GitHub user cannot update issue metadata in ${owner}/${repo} (permission: ${record.viewerPermission || 'none'})`);

    let readme = '';
    try {
      const result = await ghWithRateLimitRetry(() => this.run('gh', ['api', `repos/${owner}/${repo}/readme`, '-H', 'Accept: application/vnd.github.raw+json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }), { label: `README ${owner}/${repo}`, log: this.log, retryTruncatedReply: true });
      if (!confirmedExecOutput(result)) throw new Error('Incomplete README response');
      readme = result.stdout;
    } catch (error) {
      if (error?.status !== 404 && !/\bHTTP 404\b/i.test(`${error?.stderr || ''} ${error?.message || ''}`)) throw error;
    }

    this.repository = {
      ...this.repository,
      id: record.id,
      description: record.description || '',
      readme,
      ownerType: record.owner.__typename,
      viewerPermission: record.viewerPermission,
    };
    return this.repository;
  }

  async fetchTaxonomy() {
    const labels = [];
    const seen = new Set();
    let after = null;
    do {
      const data = await this.runGraphql(LABELS_QUERY, { owner: this.repository.owner, repo: this.repository.repo, after }, `labels ${this.repository.fullName}`);
      const page = data.repository.labels;
      labels.push(...page.nodes);
      after = nextCursor(page, seen);
    } while (after);

    const issueTypes = [];
    if (this.repository.ownerType === 'Organization') {
      seen.clear();
      after = null;
      do {
        const data = await this.runGraphql(ISSUE_TYPES_QUERY, { login: this.repository.owner, after }, `issue types ${this.repository.owner}`);
        const page = data.organization?.issueTypes;
        if (!page) throw new Error('Missing issue types page');
        issueTypes.push(...page.nodes.filter(type => type.isEnabled !== false));
        after = nextCursor(page, seen);
      } while (after);
    }
    return { issueTypes, labels };
  }

  async fetchIssueComments(number) {
    const comments = [];
    const seen = new Set();
    let after = null;
    do {
      const data = await this.runGraphql(COMMENTS_QUERY, { owner: this.repository.owner, repo: this.repository.repo, number, after }, `comments ${this.repository.fullName}#${number}`);
      const page = data.repository.issue?.comments;
      if (!page) throw new Error('Missing comments page');
      comments.push(...page.nodes.map(comment => ({ ...comment, author: comment.author?.login || null })));
      after = nextCursor(page, seen);
    } while (after);
    return comments;
  }

  async fetchLinkedPullRequests(number) {
    const pulls = new Map();
    const seen = new Set();
    let after = null;
    do {
      const data = await this.runGraphql(LINKED_PULLS_QUERY, { owner: this.repository.owner, repo: this.repository.repo, number, after }, `linked pull requests ${this.repository.fullName}#${number}`);
      const page = data.repository.issue?.timelineItems;
      if (!page) throw new Error('Missing linked pull requests page');
      for (const node of page.nodes) {
        const source = node?.source;
        if (source?.__typename === 'PullRequest') pulls.set(source.id, { ...source, repository: source.repository?.nameWithOwner || null });
      }
      after = nextCursor(page, seen);
    } while (after);
    return [...pulls.values()];
  }

  async completeIssueLabels(issue) {
    const seen = new Set();
    let after = nextCursor({ nodes: issue.labels, pageInfo: issue[LABEL_PAGE_INFO] }, seen);
    while (after) {
      const data = await this.runGraphql(ISSUE_LABELS_QUERY, { owner: this.repository.owner, repo: this.repository.repo, number: issue.number, after }, `issue labels ${this.repository.fullName}#${issue.number}`);
      const record = data.repository.issue;
      if (record?.id !== issue.id || record.number !== issue.number || record.updatedAt !== issue.updatedAt) throw new Error('Issue changed while collecting labels');
      after = nextCursor(record.labels, seen);
      issue.labels.push(...record.labels.nodes);
    }
    if (issue.labels.some(label => !label?.id || !label.name) || new Set(issue.labels.map(label => label.id)).size !== issue.labels.length) throw new Error('Invalid issue label inventory');
    return issue;
  }

  async fetchOpenIssues({ withContext = true } = {}) {
    const issues = [];
    const seen = new Set();
    let after = null;
    do {
      const data = await this.runGraphql(OPEN_ISSUES_QUERY, { owner: this.repository.owner, repo: this.repository.repo, after }, `open issues ${this.repository.fullName}`);
      const page = data.repository.issues;
      issues.push(...page.nodes.map(normalizeIssue));
      after = nextCursor(page, seen);
    } while (after);

    if (new Set(issues.map(issue => issue.number)).size !== issues.length || new Set(issues.map(issue => issue.id)).size !== issues.length) throw new Error('Repeated organizer issue');
    const concurrency = 5;
    for (let offset = 0; offset < issues.length; offset += concurrency) {
      await Promise.all(issues.slice(offset, offset + concurrency).map(issue => this.completeIssueLabels(issue)));
    }

    if (!withContext) return issues;
    for (let offset = 0; offset < issues.length; offset += concurrency) {
      await Promise.all(
        issues.slice(offset, offset + concurrency).map(async issue => {
          [issue.comments, issue.linkedPullRequests] = await Promise.all([this.fetchIssueComments(issue.number), this.fetchLinkedPullRequests(issue.number)]);
        })
      );
    }
    return issues;
  }

  async fetchIssue(number) {
    const data = await this.runGraphql(ISSUE_QUERY, { owner: this.repository.owner, repo: this.repository.repo, number }, `refresh ${this.repository.fullName}#${number}`);
    const issue = normalizeIssue(data.repository.issue);
    if (!issue || issue.state === 'CLOSED') return null;
    if (issue.number !== number || issue.state !== 'OPEN') throw new Error('Unexpected organizer issue');
    return this.completeIssueLabels(issue);
  }

  async updateIssue(number, diff, currentIssue) {
    if (!currentIssue.id || number !== currentIssue.number) throw new Error('Unexpected organizer target');
    const currentLabelIds = new Set((currentIssue.labels || []).map(label => label.id));
    for (const label of diff.removeLabels) currentLabelIds.delete(label.id);
    for (const label of diff.addLabels) currentLabelIds.add(label.id);
    const labelsChanged = diff.addLabels.length > 0 || diff.removeLabels.length > 0;
    const variables = { id: currentIssue.id };
    let mutation;
    if (diff.type && labelsChanged) {
      mutation = UPDATE_TYPE_AND_LABELS;
      variables.issueTypeId = diff.type.id;
      variables.labelIds = [...currentLabelIds];
    } else if (diff.type) {
      mutation = UPDATE_TYPE;
      variables.issueTypeId = diff.type.id;
    } else if (labelsChanged) {
      mutation = UPDATE_LABELS;
      variables.labelIds = [...currentLabelIds];
    } else {
      return currentIssue;
    }

    // Arrays cannot be encoded reliably with repeated `gh -F` flags, so use
    // one JSON variables object over stdin through `gh api graphql`.
    const input = JSON.stringify({ query: mutation, variables });
    const result = await ghWithRateLimitRetry(() => this.run('gh', ['api', 'graphql', '--input', '-'], { input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }), { label: `update ${this.repository.fullName}#${currentIssue.number}`, log: this.log, retryTruncatedReply: false });
    const receipt = graphqlData(result).updateIssue?.issue;
    if (receipt?.id !== currentIssue.id || typeof receipt.updatedAt !== 'string' || !Number.isFinite(Date.parse(receipt.updatedAt))) throw new Error('Unverified issue update receipt');
    return receipt;
  }
}

export function createOrganizationGitHubClient(options) {
  const parsed = parseGitHubUrl(options.repositoryUrl);
  if (parsed.provider && parsed.provider !== 'github') return new OrganizationClient(parseRepositoryUrl(options.repositoryUrl), parsed.provider, options.transport);
  return new OrganizationGitHubClient(options);
}

export { parseRepositoryUrl as parseOrganizationRepositoryUrl };
