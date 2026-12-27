import { parseGitHubUrl } from '../github/urls/url-parser.mjs';
import { parseCloudUrl } from './hosts.mjs';

export function parseUrl(input, options) {
  return parseCloudUrl(input) ?? parseGitHubUrl(input, options);
}

export function normalizeUrl(input) {
  const parsed = parseUrl(input);
  return parsed.valid ? parsed.normalized : null;
}

export function issueParts(url) {
  const parsed = parseUrl(url);
  return parsed.valid && parsed.type === 'issue' ? parsed : null;
}
