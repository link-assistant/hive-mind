import { recoverImage } from './lib/recover-image.mjs';
import { runStrict } from '../src/lib/ci/run-command.mjs';

const { IMAGE: image, ARCH: arch, VERSION: version, RELEASE_COMMIT: head } = process.env;
if (arch !== 'index' && (await runStrict('git', ['-C', 'release-source', 'rev-parse', 'HEAD'])).stdout.trim() !== head) throw new Error('Wrong Docker source checkout');
await recoverImage({ image, arch, version, head });
