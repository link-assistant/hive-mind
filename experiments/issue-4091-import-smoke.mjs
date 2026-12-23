/* global console, process */
for (const f of ['lib/sessions/kill/diagnostics.mjs', 'lib/cli/solve/progress.mjs', 'lib/cli/solve/watch-progress.mjs', 'lib/github/logs/log-upload.mjs', 'lib/github/index.mjs', 'lib/github/logs/log-upload-failure.mjs', 'lib/sessions/monitor/index.mjs', 'lib/github/merge/auto-merge-stuck-ci.mjs', 'lib/cli/solve/interrupt.mjs', 'lib/sessions/kill/recovery.mjs', 'lib/github/merge/auto-merge.mjs']) {
  try {
    await import(`../src/${f}`);
    console.log('ok', f);
  } catch (e) {
    console.error('FAIL', f, e.message);
  }
}
process.exit(0);
