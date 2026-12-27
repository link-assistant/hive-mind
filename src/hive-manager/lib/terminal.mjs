import { setupStdioLogInterceptor } from '../../lib.mjs';

import { sanitizeTerminalText } from '../../lib/logging/sanitize/credential-sanitization-core.mjs';

const write = process.stdout.write.bind(process.stdout);
setupStdioLogInterceptor();

// Sanitize values before encoding. A credential such as "false" must not
// rewrite a boolean token, and escaped strings must remain valid JSON.
export function writeManagerJson(result) {
  write(JSON.stringify(result, (_key, value) => (typeof value === 'string' ? sanitizeTerminalText(value) : value), 2) + '\n');
}
