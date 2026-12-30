import process from 'node:process';
// Simulated poll owner. The exclusive file detects any overlapping launches.
import { writeFile, unlink, readFile, appendFile } from 'node:fs/promises';
const [dir, version] = process.argv.slice(2);
if (version === '3.0.0') process.exit(1);
const owner = dir + '/owner';
await writeFile(owner, String(process.pid), { flag: 'wx' });
const state = JSON.parse(await readFile(dir + '/state', 'utf8'));
await appendFile(dir + '/owners', JSON.stringify({ version, ...state }) + '\n');
process.on('message', async msg => {
  if (msg === 'handover') {
    await unlink(owner);
    if (state.failCheckpoint) process.exitCode = 75;
    process.disconnect();
  }
});
process.once('SIGTERM', async () => {
  await unlink(owner);
  process.disconnect();
});
process.send({ type: 'health', version, lastPoll: Date.now(), monitoring: true, dispatch: true, active: state.active.length });
