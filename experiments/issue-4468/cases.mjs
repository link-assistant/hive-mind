// Paired with the TAP log. Keep the test identity separate from diagnostics.
import process from 'node:process';
import { relative } from 'node:path';
export default async function* cases(events) {
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const result = data.skip ? 'skip' : data.todo ? 'todo' : type.slice(5);
    yield JSON.stringify({ file: relative(process.cwd(), data.file), line: data.line, name: data.name, result }) + '\n';
  }
}
