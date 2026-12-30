// @hive-mind-test-suite default,pr-essential
import { RuleTester } from 'eslint';
import streams from '../eslint-rules/no-discarded-command-stream.mjs';
import network from '../eslint-rules/require-network-retry.mjs';
import test from 'node:test';

test('network and command stream rules detect unprotected operations', () => {
  const tester = new RuleTester();
  tester.run('no-discarded-command-stream', streams, {
    valid: ['commandOutput(result)', 'result.stdout || ""', 'stdout.includes("x") || stderr.includes("x")', 'const result = {success: true, output: stdout || stderr}'],
    invalid: ['r.stderr?.toString() || r.stdout?.toString() || "unknown"', 'r?.stdout ?? r?.stderr', 'String(r.stderr).trim() || r.stdout', 'stdout || stderr', 'r.stderr ? r.stderr : r.stdout'].map(code => ({ code, errors: [{ messageId: 'discarded' }] })),
  });
  tester.run('require-network-retry', network, {
    valid: ['fetchWithRetry(url)', 'retryNetwork(() => fetch(url))', 'retryFreshClone(dir, () => git(["clone", url, dir]))', '// network-retry-ok: retries until probe deadline\nfetchImpl(url)', 'cache.get(id)', 'exec("curl --version")', 'output("curl", ["--retry", "2", url])', '$`wget --tries=3 ${url}`'],
    invalid: [...['output("curl", ["--fail", url])', '$`curl --retry 0 ${url}`', 'exec("wget --tries=1 url")'].map(code => ({ code, errors: [{ messageId: 'download' }] })), ...['import {fetch as get} from "undici"; get(url)', 'import read from "node-fetch"; read(url)', 'fetch(url)', 'globalThis.fetch(url)', 'fetchImpl(url)', 'const read = globalThis.fetch; read(url)', 'https.request(url)', 'import {get as read} from "node:http"; read(url)', 'retryNetwork(fn); fetch(url)', 'retryNetwork(fetch(url))', 'retryNetwork(fn, {read: () => fetch(url)})'].map(code => ({ code, errors: [{ messageId: 'http' }] })), ...['$`gh repo clone ${repo} ${dir}`', 'git(["clone", url, dir])', 'spawn("git", ["clone", url])', 'exec("git clone url")', 'exec("git --git-dir --! --git-dir --! clone url")', 'retryFreshClone(dir, git(["clone", url, dir]))', 'spawn("git", ["-C", dir, "clone", url])', 'const args = ["repo", "clone", url]; gh(args)'].map(code => ({ code, errors: [{ messageId: 'clone' }] }))],
  });
});
