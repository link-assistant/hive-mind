import { buildUrl } from './hosts.mjs';
import { getProvider } from './index.mjs';
import { withTarget } from './context.mjs';
import { pullRequestClosesIssue } from '../github/linking.mjs';

// The classifier sees the same read-only snapshot on each host. Only
// metadata from the repository's taxonomy can be written back.
export class OrganizationClient {
  constructor(repository, provider, options) {
    this.repository = repository;
    this.service = getProvider(provider, options);
  }
  async inspectRepository() {
    const p = this.service;
    const { owner, repo } = this.repository;
    const project = await p.getRepository(this.repository);
    if ((project.permissions?.push ?? (await p.checkWritePermission(owner, repo))) !== true) throw new Error('Cannot update issue metadata in ' + this.repository.fullName);
    let readme = '';
    if (project.default_branch) {
      try {
        const file = await p.getFile({ owner, repo, path: 'README.md', branch: project.default_branch });
        readme = Buffer.from(file.content, 'base64').toString('utf8');
      } catch (error) {
        if (error.status !== 404 && !/\bHTTP 404\b/.test(error.message)) throw error;
      }
    }
    Object.assign(this.repository, { id: project.id || project.uuid, description: project.description || '', readme, viewerPermission: 'WRITE' });
    return this.repository;
  }
  async fetchTaxonomy() {
    const p = this.service;
    const labels = await p.client.list(p.path(this.repository) + (p.gl ? '/labels' : '/components'));
    const issueTypes = p.bb ? ['bug', 'enhancement', 'proposal', 'task'].map(name => ({ id: name, name })) : [];
    return { labels, issueTypes };
  }
  async fetchOpenIssues({ withContext = true } = {}) {
    const p = this.service;
    const { owner, repo } = this.repository;
    const issues = await p.listIssues({ owner, repo });
    if (withContext && issues.length) {
      const pulls = await p.listPullRequests({ owner, repo, state: 'all' });
      for (const issue of issues) {
        issue.comments = (await p.comments({ owner, repo, number: issue.number, type: 'issue' })).map(row => ({ ...row, author: row.author?.login || null }));
        issue.linkedPullRequests = withTarget(this.repository.url, () => pulls.filter(pr => pullRequestClosesIssue(pr, issue.number, owner, repo)).map(pr => ({ ...pr, repository: pr.repository.nameWithOwner })));
      }
    }
    return issues;
  }
  async fetchIssue(number) {
    const issue = await this.service.getIssue({ ...this.repository, number, requireIssueIdentity: true, requireMetadata: true });
    const expected = buildUrl({ ...this.repository, number, provider: this.service.name, type: 'issue' });
    if (issue.number !== number || issue.url !== expected) throw new Error('Organizer received a different issue');
    return issue.state === 'OPEN' ? issue : null;
  }
  async updateIssue(number, diff, current) {
    const labels = new Map(current.labels.map(label => [label.name, label]));
    for (const label of diff.removeLabels) labels.delete(label.name);
    for (const label of diff.addLabels) labels.set(label.name, label);
    const { owner, repo } = this.repository;
    if (this.service.bb) {
      if (labels.size > 1) throw new Error('Bitbucket permits one component per issue');
      const component = diff.addLabels.length || diff.removeLabels.length ? (labels.values().next().value ?? null) : undefined;
      await this.service.saveIssue({ owner, repo, number, kind: diff.type?.to, component });
    } else {
      if (diff.type) throw new Error('GitLab issue type changes are unavailable');
      await this.service.saveIssue({ owner, repo, number, labels: [...labels.keys()] });
    }
    const observed = await this.fetchIssue(number);
    const names = new Set(observed?.labels.map(label => label.name));
    if (!observed || (diff.type && observed.issueType?.name !== diff.type.to) || observed.labels.length !== names.size || names.size !== labels.size || [...names].some(name => !labels.has(name))) throw new Error('Issue metadata update could not be verified');
    return observed;
  }
}
