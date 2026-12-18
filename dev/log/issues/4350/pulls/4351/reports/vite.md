While checking all locks for link-assistant/hive-mind#4350 I reproduced a critical advisory independent of the semver entries tracked in #362. At ad2664ed run the following in a clean checkout.

```bash
cd examples/universal-app
npm audit --package-lock-only --json >audit.json
jq '.vulnerabilities.vite' audit.json
```

npm reports GHSA-p4f5-76q4-ffq7 on the direct Vite dependency with a fix available. Avoid exposing the development server to the network. Update the example's Vite lock to 6.4.6 or a later patched version within its supported range, then run npm ci, the example build and the lock audit. Keep the recursive audit in CI.
