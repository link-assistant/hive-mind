// Issue #4252 (reported upstream to link-foundation/start): a stored `--env`
// makes `$ --resume` pick docker-snapshot (docker commit + a new container,
// which needs a free-disk preflight) although `docker start` keeps the
// container's environment.
// Usage: node experiments/issue-4252-start-command-resume-plan.cjs <path-to-start-command-package>
const { join } = require('path');
const pkg = process.argv[2] || join(__dirname, '../node_modules/start-command');
const { buildResumePlan } = require(join(pkg, 'src/lib/execution-resume.js'));
const record = env => ({
  uuid: 'demo',
  command: 'solve https://github.com/o/r/issues/1',
  options: { isolated: 'docker', isolationMode: 'detached', sessionName: 'demo-session', commandHandoff: true, ...(env ? { env } : {}) },
});
const probe = { state: 'stopped', alive: false };
for (const env of [null, ['GH_TOKEN']]) {
  for (const newCommand of [null, 'solve https://github.com/o/r/pull/2 --resume s']) {
    const plan = buildResumePlan(record(env), newCommand, { ...probe }, null);
    console.log(`stored env=${JSON.stringify(env)} newCommand=${newCommand ? 'yes' : 'no'} -> mode=${plan.mode || plan.error}`);
  }
}
