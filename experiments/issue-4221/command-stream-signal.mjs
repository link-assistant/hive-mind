// Does command-stream's `$({ signal })` stop a hung process? (issue #4221, require-exec-timeout)
import { $ } from 'command-stream';
const start = Date.now();
let outcome;
try {
  const result = await $({ mirror: false, capture: true, signal: AbortSignal.timeout(500) })`sleep 5`;
  outcome = `code=${result.code}`;
} catch (error) {
  outcome = `threw ${error.name}: ${error.message}`;
}
console.log(`${outcome} after ${Date.now() - start} ms`);
