In [retry-fetch.ts at js-v0.29.0](https://github.com/link-assistant/agent/blob/2235198fa234a9ff64272dead873298904dc052f/js/src/provider/retry-fetch.ts#L360-L365) the retry loop passes the same input to baseFetch on every attempt. A Request carrying a POST body can only be read once. A retry then loses the original socket error and fails with `TypeError [ERR_BODY_ALREADY_USED]: Body already used`.

I reproduced this with Bun 1.5.0 and the tagged RetryFetch implementation, substituting a mock baseFetch, a no-op logger and zero maximum backoff. The mock needs no network. Run from js/ with the normal config to use the standard retry delay.

```ts
import { RetryFetch } from './src/provider/retry-fetch'
let attempts = 0
const retry = RetryFetch.create({
  baseFetch: (async (request: Request) => {
    attempts++
    await request.text()
    if (attempts === 1) throw Error('socket closed')
    return new Response('ok')
  }) as typeof fetch
})
await retry(new Request('https://example.invalid/', {method: 'POST', body: 'x'}))
```

Expected a second POST with the same bytes and a successful result. The second body read fails. [This Hive Mind draft](https://github.com/link-assistant/hive-mind/actions/runs/50552969178) with Agent 0.29.0 also reported that exception after a pending completion POST. Its logs lack a stack at the retry boundary, so the exact production path is unconfirmed. Related investigation in [Hive Mind PR 4397](https://github.com/link-assistant/hive-mind/pull/4397).

A workaround for bounded payloads is to pass a URL and reusable serialized body in init. Please make each attempt use a fresh request from a replayable source and avoid retrying non-replayable streams. Preserve the original failure when replay is impossible. A verbose-only trace of attempt number, input type and bodyUsed before dispatch would help confirm this path without recording request contents.
