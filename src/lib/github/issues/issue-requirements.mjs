import { promptText } from '../../prompts/prompt-text.mjs';
/**
 * Completion evidence for issue-scoped merges (issue #2406): a requirements
 * report in the pull request description, tied to the head commit and to a
 * digest of every requirement source (issue, comments, PR feedback, reviews).
 */
import { createHash } from 'node:crypto';
import { getClosingReferenceText } from '../linking.mjs';
import { issueKey } from './issue-link-verification.mjs';
import { isToolGeneratedComment, isToolStatusComment } from '../comments/tool-comments.mjs';
import { REQUIREMENTS_END, REQUIREMENTS_START } from '../../prompts/issue-completion.mjs';

export { REQUIREMENTS_END, REQUIREMENTS_START };
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const normalize = text => String(text).replace(/\s+/g, ' ').trim();

/**
 * Known automation output is not new user feedback and cannot invalidate itself. Only the comment
 * itself decides: the template (a fresh process) and the merge guard (inside solve, which remembers
 * the comments it posted) must compute the same digest, so in-process tracking is not used (#3469).
 */
export function requirementFeedback(comments) {
  return (comments || [])
    .filter(comment => {
      if (!nonempty(comment?.body)) return false;
      // Quoting an automation phrase in a user's request must not erase it. Status comments solve.mjs
      // posts after the report ("Ready to merge", "Auto-restart", "Auto-merge blocked") are not feedback.
      const bookkeeping = isToolStatusComment(comment.body) || (isToolGeneratedComment(comment.body) && /^## /u.test(comment.body) && /(?:by hive-mind|Now working session is ended|monitoring of this pull request continues|Monitoring Ended|AI work session|automatically extracted)/i.test(comment.body));
      return !bookkeeping;
    })
    .map(comment => ({ id: comment.id, body: comment.body }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/** Changes whenever the issue or any human feedback on the issue or pull request changes. */
export function requirementSourceDigest({ title = '', body = '', comments = [], feedback = [] }) {
  return createHash('sha256')
    .update(JSON.stringify({ title, body, comments: requirementFeedback(comments), feedback: requirementFeedback(feedback) }))
    .digest('hex');
}

// A direct verification request is a criterion even without a heading.
// Interpret only the structured report here, never a session summary as a hold.
const verificationDirective = /^(?:verify|demonstrate|validate)\s/i;
function hasEvidence({ text, evidence }) {
  if (!nonempty(evidence)) return false;
  const claim = normalize(evidence);
  if (/^(?:pending|todo|tbd|unverified|not (?:run|tested|verified)|no live (?:upload|run|test)|(?:fixes|closes|resolves) (?:[\w.-]+\/[\w.-]+)?#\d+)[.!]?$/i.test(claim)) return false;
  return !verificationDirective.test(normalize(text)) || !/^(?:all )?(?:ci|checks|tests)(?: (?:is|are))? (?:green|passed|successful)[.!]?$/i.test(claim);
}

/** Minimum explicit acceptance criteria; the agent must also inventory prose requirements. */
export function extractExplicitRequirements(text) {
  const requirements = [];
  let sectionLevel = null;
  for (const line of getClosingReferenceText(String(text || '').replace(/`([^`\n]+)`/g, '$1')).split('\n')) {
    const heading = line.match(/^\s*(#{1,6})\s+(.+)/);
    if (heading) {
      if (sectionLevel !== null && heading[1].length <= sectionLevel) sectionLevel = null;
      if (/requirements|acceptance|done when|definition of done|expected (?:behavior|behaviour|result)/i.test(heading[2])) sectionLevel = heading[1].length;
    }
    const checkbox = line.match(/^\s*[-*+]\s+\[[ xX]\]\s+(.+)/);
    const bullet = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)/);
    const item = checkbox || ((sectionLevel !== null || verificationDirective.test(bullet?.[1])) && bullet);
    if (item && !requirements.includes(normalize(item[1]))) requirements.push(normalize(item[1]));
  }
  return requirements;
}

/** Exactly one marker pair holding a version 1 JSON report, or null. */
export function parseRequirementsReport(body) {
  const text = String(body || '');
  if (text.split(REQUIREMENTS_START).length !== 2 || text.split(REQUIREMENTS_END).length !== 2) return null;
  const start = text.indexOf(REQUIREMENTS_START) + REQUIREMENTS_START.length;
  const end = text.indexOf(REQUIREMENTS_END);
  if (end < start) return null;
  try {
    const report = JSON.parse(
      text
        .slice(start, end)
        .trim()
        .replace(/^```json\s*\n/, '')
        .replace(/\n```$/, '')
    );
    return report?.version === 1 && Array.isArray(report.issues) ? report : null;
  } catch {
    return null;
  }
}

export function formatRequirementsReport(report) {
  return `${REQUIREMENTS_START}\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n${REQUIREMENTS_END}`;
}

/** Keep the report when automation rewrites a placeholder description. */
export function preserveRequirementsReport(oldBody, newBody) {
  const report = parseRequirementsReport(oldBody);
  if (!report || String(newBody).includes(REQUIREMENTS_START)) return newBody;
  return `${newBody}\n\n${formatRequirementsReport(report)}`;
}

/** Start with pending entries; generating a snapshot never certifies completion. */
export function createRequirementsReportTemplate({ headSha, issues }) {
  return { version: 1, headSha, issues: issues.map(({ owner, repo, number, sourceDigest, explicitRequirements = [] }) => ({ owner, repo, number, sourceDigest, requirements: (explicitRequirements.length ? explicitRequirements : [promptText('prompt.templates.issue-requirements.createRequirementsReportTemplate.text1')]).map(text => ({ text, status: 'pending', evidence: '' })) })) };
}

/** `retryable: false` means only honestly blocked work remains: another identical restart cannot help. */
export function buildRequirementsBlocker(details, reason = 'incomplete_issue_requirements', { retryable = true } = {}) {
  return { reason, message: promptText('prompt.templates.issue-requirements.buildRequirementsBlocker.text2'), details, resolution: promptText('prompt.templates.issue-requirements.buildRequirementsBlocker.text3'), retryable };
}

/** A report is evidence to review, not proof of arbitrary natural-language correctness. */
export function evaluateRequirementsReport({ prBody, headSha, issues }) {
  const report = parseRequirementsReport(prBody);
  if (!report) {
    const missing = issues.flatMap(issue => (issue.explicitRequirements || []).map(text => promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text12', { key: issueKey(issue), value2: text })));
    return buildRequirementsBlocker([promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text4'), ...missing]);
  }
  if (!/^[a-f0-9]{40}$/i.test(headSha || '') || report.headSha !== headSha) return buildRequirementsBlocker([promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text5')]);
  const details = [];
  let blocked = 0;
  const expected = new Set(issues.map(issueKey));
  if (report.issues.length !== expected.size || report.issues.some(issue => !expected.has(issueKey(issue)))) details.push(promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text6'));
  for (const issue of issues) {
    const key = issueKey(issue);
    const entries = report.issues.filter(entry => issueKey(entry) === key);
    if (entries.length !== 1) {
      details.push(promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text7', { key: String(key) }));
      continue;
    }
    const entry = entries[0];
    if (entry.sourceDigest !== issue.sourceDigest) details.push(promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text8', { key: String(key) }));
    const requirements = entry.requirements;
    if (!Array.isArray(requirements) || requirements.length === 0) {
      details.push(promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text9', { key: String(key) }));
      continue;
    }
    for (const requirement of requirements) {
      if (nonempty(requirement?.text) && requirement.status === 'blocked' && nonempty(requirement.evidence)) {
        blocked++;
        details.push(promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text10', { key: String(key), value2: String(normalize(requirement.text)), value3: String(normalize(requirement.evidence)) }));
      } else if (!nonempty(requirement?.text) || requirement.status !== 'done' || !hasEvidence(requirement)) details.push(promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text12', { key: String(key), value2: String(requirement?.text || promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text11')) }));
    }
    for (const text of issue.explicitRequirements || []) {
      if (!requirements.some(requirement => normalize(requirement?.text) === normalize(text))) details.push(promptText('prompt.templates.issue-requirements.evaluateRequirementsReport.text13', { key: String(key), text: String(text) }));
    }
  }
  if (!details.length) return null;
  return buildRequirementsBlocker(details, 'incomplete_issue_requirements', { retryable: blocked !== details.length });
}
