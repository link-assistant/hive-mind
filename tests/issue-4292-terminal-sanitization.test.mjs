/** @hive-mind-test-suite default */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCredentialStreamSanitizer, sanitizeCredentialText } from '../src/lib/logging/sanitize/credential-sanitization-core.mjs';

const privateMap = JSON.stringify({ kind: 'sensitive-data-restore-map', contents: 'synthetic refused payload' });
const placeholder = '[OUTPUT WITHHELD: sanitization failed (ERR_PRIVATE_MAP)]';
const token = ['ghp_', 'Abc123Def456Ghi789Jkl012Mno345Pqr678'].join('');
const credentialsDisabled = { includeEnvironmentCredentials: false };

test('upstream fix preserves the quoted, percent-bearing Codex NDJSON and Rust bindings', () => {
  const block = `let msg = "ok"; let pct = "%";\n` + `${'x'.repeat(38)}\n`.repeat(205);
  const output = block.repeat(6) + 'let fee_token = provider.unique_token_for_asset();\nlet token_contract = source_token.contract_address();\n';
  const line = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: output, exit_code: 0, status: 'completed' } });
  assert.equal(sanitizeCredentialText(line, credentialsDisabled), line);
  assert.equal(sanitizeCredentialText(`Authorization: Bearer ${token}`, credentialsDisabled), 'Authorization: Bearer ghp…678');
});

test('terminal record recovery consumes a refused span and retains a split following record', () => {
  const stream = createCredentialStreamSanitizer({ terminal: true, ...credentialsDisabled });
  assert.equal(stream.write(Buffer.from(privateMap.slice(0, 20))), '');
  assert.equal(stream.write(Buffer.from(`${privateMap.slice(20)}\nAuthorization: Bearer ${token.slice(0, 16)}`)), `${placeholder}\n`);
  assert.equal(stream.write(Buffer.from(`${token.slice(16)}\n`)), 'Authorization: Bearer ghp…678\n');
  assert.equal(stream.flush(), '');
});

for (const [code, displayedCode] of [
  ['ERR_RESIDUAL', 'ERR_RESIDUAL'],
  ['ERR_SANITIZATION', 'ERR_SANITIZATION'],
  ['untrusted-code', 'ERR_SANITIZATION'],
]) {
  test(`terminal recovery uses a value-free placeholder for ${code}`, () => {
    const stream = createCredentialStreamSanitizer({
      terminal: true,
      ...credentialsDisabled,
      onFindings: () => {
        throw Object.assign(new Error('synthetic private scanner detail'), { code });
      },
    });
    const refused = `Authorization: Bearer ${token}`;
    const expected = `[OUTPUT WITHHELD: sanitization failed (${displayedCode})]\n`;
    assert.equal(stream.write(`${refused}\n`), expected);
    assert.equal(stream.write('another record\n'), 'another record\n');
    assert.equal(stream.write(refused), '');
    assert.equal(stream.flush(), expected);
    assert.equal(stream.flush(), '');
  });
}

for (const explicit of [false, true]) {
  test(`terminal and persistent logs withhold refusals through ${explicit ? 'exit' : 'beforeExit'}`, { timeout: 10_000 }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'hive-sanitization-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const logPath = join(dir, 'terminal.log');
    const lib = new URL('../src/lib.mjs', import.meta.url).href;
    const publication = new URL('../src/lib/logging/sanitize/token-sanitization.mjs', import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        '--max-old-space-size=96',
        '--input-type=module',
        '--eval',
        `
          import assert from 'node:assert/strict';
          import { log, setLogFile, setupStdioLogInterceptor, setupVerboseLogInterceptor } from ${JSON.stringify(lib)};
          import { sanitizeForPublication } from ${JSON.stringify(publication)};
          const refused = ${JSON.stringify(privateMap)};
          await assert.rejects(() => sanitizeForPublication(refused), { code: 'ERR_CREDENTIAL_SANITIZATION' });
          setLogFile(${JSON.stringify(logPath)});
          setupVerboseLogInterceptor();
          setupStdioLogInterceptor();
          await log(refused, { stream: 'stdout' });
          await log('next Codex event', { stream: 'stdout' });
          console.log('[VERBOSE]', refused);
          for (const [name, stream] of [['stdout', process.stdout], ['stderr', process.stderr]]) {
            await new Promise((resolve, reject) => stream.write(refused + '\\n', error => error ? reject(error) : resolve()));
            stream.write('recovered ' + name + '\\n');
          }
          await new Promise(resolve => setImmediate(resolve));
          process.stdout.write(refused);
          process.stderr.write(refused);
          if (${explicit}) process.exit(0);
        `,
      ],
      { encoding: 'utf8', env: { PATH: dir, HOME: dir, GH_CONFIG_DIR: dir }, timeout: 8_000 }
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('next Codex event'));
    const saved = readFileSync(logPath, 'utf8');
    for (const [name, output] of [
      ['stdout', result.stdout],
      ['stderr', result.stderr],
    ]) {
      assert.equal(output.split(placeholder).length - 1, name === 'stdout' ? 4 : 2);
      assert.ok(output.includes(`recovered ${name}\n`));
      assert.ok(saved.includes(`[${name.toUpperCase()}] ${placeholder}`));
    }
    for (const output of [result.stdout, result.stderr, saved]) assert.doesNotMatch(output, /synthetic refused payload|sensitive-data-restore-map/u);
  });
}
