import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { sanitizeSentryLog } from '../../src/lib/telemetry/instrument.sanitize.mjs';

const require = createRequire(import.meta.url);
const Sentry = require('@sentry/node');
const { nodeProfilingIntegration } = require('@sentry/profiling-node');
const profiling = nodeProfilingIntegration();
const envelopes = [];

Sentry.init({
  dsn: 'http://fixture@127.0.0.1:1/1',
  enableLogs: true,
  beforeSendLog: sanitizeSentryLog,
  integrations: [profiling],
  profileLifecycle: 'trace',
  profileSessionSampleRate: 1,
  tracesSampleRate: 1,
  transport: () => ({
    send: async envelope => {
      envelopes.push(envelope);
      return { statusCode: 200 };
    },
    flush: async () => true,
  }),
});

assert.equal(Sentry.getClient()?.getIntegrationByName(profiling.name), profiling);
Sentry.startSpan({ name: 'Sentry SDK probe' }, () => Sentry.logger.info('Sentry SDK probe log'));
assert.equal(await Sentry.close(2000), true);
assert.match(JSON.stringify(envelopes), /Sentry SDK probe log/);
console.log(`Sentry ${Sentry.SDK_VERSION} registered profiling and delivered a structured log to the in-memory transport.`);
