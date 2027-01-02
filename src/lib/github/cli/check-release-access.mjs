import { verifyReleaseAccess } from '../automation/release/access.mjs';
import { releaseDiagnostic } from '../automation/release/verification.mjs';

try {
  await verifyReleaseAccess(process.env.GITHUB_REPOSITORY);
} catch (error) {
  console.error('GitHub release preflight failed:', releaseDiagnostic(error));
  process.exitCode = 1;
}
