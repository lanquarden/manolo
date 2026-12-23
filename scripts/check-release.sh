#!/usr/bin/env bash
# Real Distribution registry + read-only home image. No external registry writes or cluster access.
set -euo pipefail
engine=${CONTAINER_ENGINE:-docker}
image=${1:-manolo-home:check}
work=$(mktemp -d)
cleanup() {
  if [[ -n ${home_id:-} ]]; then "$engine" rm -f "$home_id" >/dev/null; fi
  if [[ -n ${registry_id:-} ]]; then "$engine" rm -f "$registry_id" >/dev/null; fi
  rm -rf "$work"
}
trap cleanup EXIT
registry_id=$("$engine" run -d -p 127.0.0.1::5000 docker.io/library/registry:3@sha256:95c869e56b878d8b286aaac5ae39772c9ce0bb4fbfff740ab105ed4e3495f78e)
export LOCAL_REGISTRY="http://$("$engine" port "$registry_id" 5000/tcp)/test/capabilities"
mkdir -m 755 "$work/public"
node --input-type=module - "$work/public" <<'JS'
import { generateKeyPairSync } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createRegistry } from './updates/oci.mjs';
import { build, canary, promote } from './updates/scripts/publish.mjs';
const dir = process.argv[2];
const keys = {};
for (const channel of ['canary', 'stable']) {
  keys[channel] = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  await writeFile(`${dir}/${channel}.pem`, keys[channel].publicKey);
}
const repository = process.env.LOCAL_REGISTRY;
for (let i = 0; i < 50; i++) {
  if ((await fetch(new URL('/v2/', repository)).catch(() => null))?.ok) break;
  await delay(100);
}
const registry = createRegistry({ repository });
const digest = await canary({ registry, key: keys.canary.privateKey, sequence: 1, commit: 'a'.repeat(40), artifacts: await build() });
const stable = await promote({ registry, digest, key: keys.stable.privateKey, canaryKey: keys.canary.publicKey, sequence: 2 });
await writeFile(`${dir}/expected`, stable);
await writeFile(`${dir}/policy.json`, JSON.stringify({ channel: 'stable', grants: {
  'manolo.home': ['checkpoints'], 'manolo-updates': ['update-request'],
} }));
JS
chmod 644 "$work/public"/*
export MANOLO_HOME_KEY="$(openssl rand -hex 32)"
home_id=$("$engine" run -d --network "container:$registry_id" --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:mode=1777 --tmpfs /home/roam:mode=1777 -v "$work/public:/release:ro" \
  -e MANOLO_HOME_KEY -e MANOLO_UPDATE_KEYS=/release -e MANOLO_UPDATE_POLICY=/release/policy.json \
  -e MANOLO_UPDATE_REPOSITORY=http://127.0.0.1:5000/test/capabilities "$image")
"$engine" exec -i "$home_id" node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
const expected = await readFile('/release/expected', 'utf8');
for (let i = 0; i < 100; i++) {
  let result;
  try { result = JSON.parse(execFileSync('manolo-update', ['status'], { stdio: ['ignore', 'pipe', 'ignore'] })); }
  catch { /* socket isn't ready */ }
  if (result && !result.busy && result.last) {
    assert.equal(result.active?.digest, expected, JSON.stringify(result));
    assert.deepEqual(Object.keys(result.active.versions).sort(), ['manolo-updates', 'manolo.home']);
    const health = await fetch('http://127.0.0.1:8799/__manolo/health/manolo.home');
    assert.equal((await health.json()).ok, true);
    console.log('PASS Distribution → signed canary → promoted stable → running home and local CLI');
    process.exit(0);
  }
  await delay(400);
}
assert.fail('Timed out waiting for capability installation');
JS
