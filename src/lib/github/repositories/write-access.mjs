import { currentHost } from '../../git-hosting/context.mjs';

/**
 * User repository permissions are not installation-token permissions. GitHub
 * can return all five user roles as false even when an installation token has
 * contents:write (including the built-in Actions token). Return unknown and let
 * GitHub enforce that token's grants on the actual write, rather than trying a
 * user fork. Installation tokens have the documented ghs_ prefix, including
 * GitHub's newer stateless format; never log the token itself.
 */
export function repositoryWriteAccess(permissions, token = currentHost().name === 'github' ? process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '' : '') {
  if (isInstallationToken(token) || !permissions || typeof permissions !== 'object') return null;
  if (permissions.push === true || permissions.admin === true || permissions.maintain === true) return true;
  return ['push', 'admin', 'maintain'].some(role => permissions[role] === false) ? false : null;
}

/**
 * True for a GitHub App installation token (`ghs_`), which includes the Actions
 * `GITHUB_TOKEN`. Such a token cannot create gists or read `GET /user`
 * (issues #2625, #4221). Only the prefix is inspected; the token is never logged.
 */
export function isInstallationToken(token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '') {
  return String(token).startsWith('ghs_');
}
