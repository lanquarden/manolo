#!/usr/bin/env bash
# Smoke both images in the same read-only filesystem layout as the chart, offline.
set -euo pipefail

usage() {
  printf 'Usage: bash scripts/check-image.sh <home-image> <gateway-image>\n'
}

case ${1-} in
  -h|--help) usage; exit 0 ;;
esac
if (($# > 2)); then
  usage >&2
  exit 2
fi

engine=${CONTAINER_ENGINE:-docker}
home_image=${1:-manolo-home:check}
gateway_image=${2:-manolo-gateway:check}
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

check_home() {
  "$engine" exec "$id" bash -lc 'set -eu; gh --version; mise --version; [[ :$PATH: == *":$HOME/.local/share/mise/shims:"* ]]'
  "$engine" exec -i "$id" node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.getuid(), 10001);
assert.equal(process.getgid(), 10001);
await assert.rejects(writeFile('/opt/manolo/read-only', 'x'), error => ['EROFS', 'EACCES'].includes(error.code));

const base = 'http://127.0.0.1:8080';
for (let i = 0; i < 150; i++) {
  if ((await fetch(base + '/__roam_proxy/readyz').catch(() => null))?.ok) break;
  await delay(200);
}
assert.ok((await fetch(base + '/__roam_proxy/readyz')).ok);
const sessionUrl = base + '/__manolo/session';
assert.equal((await fetch(sessionUrl, { method: 'POST' })).status, 403);
const headers = { 'x-manolo-key': process.env.MANOLO_HOME_KEY };
const session = await fetch(sessionUrl, { method: 'POST', headers });
assert.equal(session.status, 200);
const { token } = await session.json();
headers.authorization = `Bearer ${token}`;
assert.equal((await fetch(base + '/_pi-roam/signed-in', { headers })).status, 200);

// A home carries the Roam runtime and updater, but no gateway code.
await assert.rejects(stat('/opt/manolo/gateway'), { code: 'ENOENT' });
for (const path of [
  '/opt/manolo/runtime/home.test.mjs',
  '/opt/manolo/updates/scripts',
  '/opt/manolo/updates/operator-plugin',
  '/opt/manolo/updates/fixture',
  '/opt/manolo/updates/harness',
  '/opt/manolo/updates/test-registry.mjs',
  '/opt/manolo/updates/oci.test.mjs',
]) {
  await assert.rejects(stat(path), { code: 'ENOENT' });
}
for (const dir of ['/opt/manolo/runtime', '/opt/manolo/ops', '/opt/manolo/updates']) {
  const names = await readdir(dir);
  assert.ok(!names.some(name => /\.(?:test|spec)\.mjs$|^test-|publish|sign/i.test(name)), `${dir}: ${names}`);
}

// The local request CLI is executable and runs updates/request.mjs through node.
const cli = '/usr/local/bin/manolo-update';
await access('/opt/manolo/updates/request.mjs', constants.R_OK);
await access(cli, constants.X_OK);
let usage;
try {
  execFileSync(cli, ['--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.fail('manolo-update --help should print usage and exit 2');
} catch (error) {
  assert.equal(error.status, 2);
  usage = error.stderr;
}
assert.equal(usage, 'Usage: manolo-update status|check|usage-check|apply|rollback\n');
console.log('PASS home image');
JS
}

check_gateway() {
  local -a files
  mapfile -t files < "$(dirname "${BASH_SOURCE[0]}")/gateway-files.txt"
  "$engine" exec -i "$id" node --input-type=module - "${files[@]}" <<'JS'
import assert from 'node:assert/strict';
import { access, readdir, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.getuid(), 10001);
assert.equal(process.getgid(), 10001);
await assert.rejects(writeFile('/opt/manolo/read-only', 'x'), error => ['EROFS', 'EACCES'].includes(error.code));

// The gateway has Node, jose and the local QR encoder; Pi and home code are absent and unloadable.
assert.deepEqual((await readdir('/opt/manolo/node_modules')).sort(), ['jose', 'qrcode-generator']);
await assert.rejects(access('/opt/manolo/node_modules/@earendil-works/pi-roam'));
await assert.rejects(import('@earendil-works/pi-roam'), error => error.code === 'ERR_MODULE_NOT_FOUND');
for (const path of [
  '/usr/local/bin/gh',
  '/usr/local/bin/mise',
  '/opt/manolo/runtime/home.mjs',
  '/opt/manolo/ops/proxy.mjs',
  '/opt/manolo/updates',
  '/opt/manolo/gateway/server.test.mjs',
]) {
  await assert.rejects(stat(path), { code: 'ENOENT' });
}
const files = (await readdir('/opt/manolo/gateway')).sort();
assert.deepEqual(files.map(file => `gateway/${file}`), process.argv.slice(2));

const base = 'http://127.0.0.1:8080';
for (let i = 0; i < 150; i++) {
  if ((await fetch(base + '/healthz').catch(() => null))?.ok) break;
  await delay(200);
}
assert.ok((await fetch(base + '/healthz')).ok);
assert.equal((await fetch(base)).status, 403);
console.log('PASS gateway image');
JS
}

export MANOLO_HOME_KEY="$(openssl rand -hex 32)"
start -e MANOLO_HOME_KEY "$home_image"
check_home

export MANOLO_HOMES="[{\"subject\":\"1\",\"upstream\":\"http://home:8080\",\"secret\":\"$MANOLO_HOME_KEY\"}]"
start -e MANOLO_HOMES -e GOOGLE_CLIENT_ID=offline -e MANOLO_ORIGIN=https://manolo.example.test \
  "$gateway_image"
check_gateway
