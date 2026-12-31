// Runs the gate's delegated-cgroup memory probe against the selected daemon.
import process from 'node:process';
import console from 'node:console';
import { fixtureDocker as docker, peerMemoryArgs } from '../../scripts/lib/mounted-native-runtime.mjs';
console.log(JSON.stringify(await peerMemoryArgs({ docker, image: process.argv[2] ?? 'node:24-bookworm-slim', bytes: 134217728 })));
