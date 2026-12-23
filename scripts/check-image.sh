#!/usr/bin/env bash
# Smoke the image in the same read-only filesystem layout as the chart, offline.
set -euo pipefail
engine=${CONTAINER_ENGINE:-docker}
image=${1:-manolo:check}
ids=()
cleanup() {
  for id in "${ids[@]}"; do "$engine" rm -f "$id" >/dev/null; done
}
trap cleanup EXIT

start() {
  id=$("$engine" run -d --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --tmpfs /tmp:mode=1777 --tmpfs /home/roam:mode=1777 "$@")
  ids+=("$id")
}

check() {
  "$engine" exec -i "$id" node --input-type=module - "$1" <<'JS'
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
assert.equal(process.getuid(), 10001);
const base = 'http://127.0.0.1:8080';
const probe = process.argv[2];
for (let i = 0; i < 150; i++) {
  if ((await fetch(base + probe).catch(() => null))?.ok) break;
  await delay(200);
}
assert.ok((await fetch(base + probe)).ok);
if (probe === '/healthz') {
  assert.equal((await fetch(base)).status, 403);
} else {
  const url = base + '/__manolo/session';
  assert.equal((await fetch(url, { method: 'POST' })).status, 403);
  const headers = { 'x-manolo-key': process.env.MANOLO_HOME_KEY };
  const session = await fetch(url, { method: 'POST', headers });
  assert.equal(session.status, 200);
  const { token } = await session.json();
  headers.authorization = `Bearer ${token}`;
  assert.equal((await fetch(base + '/_pi-roam/signed-in', { headers })).status, 200);
}
console.log(`PASS image ${probe}`);
JS
}

export MANOLO_HOME_KEY="$(openssl rand -hex 32)"
start -e MANOLO_HOME_KEY "$image"
check /__roam_proxy/readyz
export MANOLO_HOMES="[{\"subject\":\"1\",\"upstream\":\"http://home:8080\",\"secret\":\"$MANOLO_HOME_KEY\"}]"
start -e MANOLO_HOMES -e GOOGLE_CLIENT_ID=offline -e MANOLO_ORIGIN=https://manolo.example.test \
  "$image" node gateway/server.mjs
check /healthz
