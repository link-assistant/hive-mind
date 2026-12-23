#!/usr/bin/env bash
# Real Docker network, bind mounts, service and lifecycle. The Telegram fixture
# calls the API without contacting Telegram, GitHub or an agent provider.
set -euo pipefail
fixture=$(mktemp -d)
export HOME="$fixture/home"
mkdir "$HOME"
export HIVE_ORCHESTRATOR_INSTANCE="test-$$"
export HIVE_ORCHESTRATOR_IMAGE="hive-orchestrator:$HIVE_ORCHESTRATOR_INSTANCE"
export HIVE_ORCHESTRATOR_PORT=$((20000 + $$ % 20000))
export HIVE_ORCHESTRATOR_IDLE_SECONDS=2
cleanup() {
  docker rm -f "hive-orchestrator-$HIVE_ORCHESTRATOR_INSTANCE" "hive-telegram-$HIVE_ORCHESTRATOR_INSTANCE" >/dev/null 2>&1 || :
  docker image rm "$HIVE_ORCHESTRATOR_IMAGE" >/dev/null 2>&1 || :
  rm -rf -- "$fixture"
}
trap cleanup EXIT
cat > "$fixture/Dockerfile" <<'DOCKERFILE'
FROM node:24-bookworm-slim
ARG BOX_UID
RUN useradd -o -m -u "$BOX_UID" box
WORKDIR /app
COPY . .
RUN ln -s /app/src/cli/orchestrator.mjs /usr/local/bin/orchestrator && chmod +x /app/src/cli/orchestrator.mjs /app/bot && ln -s /app/bot /usr/local/bin/hive-telegram-bot
ENV HOME=/home/box
USER box
DOCKERFILE
cat > "$fixture/bot" <<'BOT'
#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { clientFor } from './src/orchestrator/lib/client.mjs';
if (process.argv[2] !== '--use-orchestrator') throw new Error('Missing API endpoint');
const state = await clientFor(process.argv[3]).snapshot();
writeFileSync('/home/box/.hive-mind/probe', String(state.queued));
setInterval(() => {}, 1000);
BOT
tar -cf - src locales package.json node_modules -C "$fixture" Dockerfile bot |
  docker build --quiet --build-arg "BOX_UID=$(id -u)" -t "$HIVE_ORCHESTRATOR_IMAGE" -
# Simulate an interrupted root on a host socket. The replacement must reclaim
# only its own labeled bot before starting with the new API credential.
docker run --rm --init -d --name "hive-telegram-$HIVE_ORCHESTRATOR_INSTANCE" \
  --label "io.github.link-assistant.hive-mind.telegram-sidecar=$HIVE_ORCHESTRATOR_INSTANCE" \
  "$HIVE_ORCHESTRATOR_IMAGE" sleep 90
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { localClient, startTelegram } from './src/orchestrator/lib/sidecar.mjs';
import { serve } from './src/orchestrator/lib/server.mjs';
import { randomUUID } from 'node:crypto';
assert.equal(await localClient(false), null);
const client = await localClient(true);
assert.equal((await client.snapshot()).queued, 0);
await sleep(4500);
assert.equal(await localClient(false), null);
const token = randomUUID();
const service = await serve({ port: 0, token });
try {
  await startTelegram(service, token);
  const marker = process.env.HOME + '/.hive-mind/telegram-sidecar/probe';
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await readFile(marker, 'utf8').catch(() => null)) break;
    await sleep(500);
  }
  assert.equal(await readFile(marker, 'utf8'), '0');
} finally {
  service.close();
}
JS
