#!/usr/bin/env bash
# Run the rendered home startup contract, without an engine-supplied init.
set -euo pipefail
engine=${CONTAINER_ENGINE:-docker}
image=${1:-manolo-home:check}
digest=sha256:$(printf 'a%.0s' {1..64})
for enabled in false true; do
  home=$(helm template manolo helm/manolo --show-only templates/homes.yaml \
    --set "images.home.digest=$digest,images.gateway.digest=$digest,updates.enabled=$enabled" \
    --set 'homes[0].id=check,homes[0].secret=manolo-check')
  grep -q 'name: home$' <<<"$home"
  if grep -Eq '^ +(- )?(command|args):' <<<"$home"; then
    echo 'home must inherit image ENTRYPOINT and CMD' >&2
    exit 1
  fi
done

volume=$("$engine" volume create)
cleanup() {
  if [[ -n ${id:-} ]]; then "$engine" rm -f "$id" >/dev/null; fi
  "$engine" volume rm "$volume" >/dev/null
}
trap cleanup EXIT
MANOLO_HOME_KEY=$(openssl rand -hex 32)
export MANOLO_HOME_KEY
for signal in TERM INT failure; do
  id=$("$engine" run -d --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --tmpfs /tmp:mode=1777 -v "$volume:/home/roam" -e MANOLO_HOME_KEY "$image")
  server_pid=$("$engine" exec -i "$id" node --input-type=module - "$signal" <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const mode = process.argv[2];
const ready = async () => (await fetch('http://127.0.0.1:8080/__roam_proxy/readyz').catch(() => null))?.ok;
for (let i = 0; i < 150 && !await ready(); i++) await delay(200);
assert.ok(await ready());
assert.equal(existsSync('/home/roam/manolo/updates/control.sock'), false, 'updater should be disabled');
const state = '/home/roam/manolo/project/state/marker';
if (mode === 'TERM') writeFileSync(state, 'preserved');
else assert.equal(readFileSync(state, 'utf8'), 'preserved');
const ps = () => execFileSync('ps', ['-eo', 'pid,ppid,state,args'], { encoding: 'utf8' });
const server = ps().match(/^\s*(\d+)\s+\d+\s+\S .*\/pi-roam\.js server /m);
assert.ok(server);
if (mode === 'failure') {
  assert.ok(Number(server[1]) > 1);
  console.log(server[1]);
} else {
  // Lose a tool launcher mid-command, confirm adoption before exiting its children.
  const pids = execFileSync('sh', ['-c', `
    sh -c 'for i in $(seq 1 32); do sleep 60 >/dev/null & echo $!; done; kill -TERM $$' || :`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n');
  assert.equal(pids.length, 32);
  for (const pid of pids) {
    assert.match(readFileSync(`/proc/${pid}/status`, 'utf8'), /^PPid:\s+1$/m);
    process.kill(Number(pid), 'SIGTERM');
  }
  const remaining = () => pids.filter(pid => existsSync(`/proc/${pid}`)).length;
  for (let i = 0; i < 50 && remaining(); i++) await delay(100);
  assert.equal(remaining(), 0, 'adopted children left behind');
  assert.doesNotMatch(ps(), /^\s*\d+\s+\d+\s+Z /m);
  assert.match(ps(), /^\s*1\s+0\s+\S \/usr\/bin\/tini -- node runtime\/home\.mjs$/m);
  assert.match(ps(), /^\s*\d+\s+1\s+\S node runtime\/home\.mjs$/m);
  assert.ok(await ready());
}
JS
  )
  expected=0
  if [[ $signal == failure ]]; then
    # Finish the attached assertions first: container shutdown can kill an attached exec.
    [[ $server_pid =~ ^[1-9][0-9]*$ && $server_pid != 1 ]]
    "$engine" exec -d "$id" /usr/bin/kill -KILL "$server_pid" >/dev/null
    expected=1
  else
    "$engine" kill --signal "$signal" "$id" >/dev/null
  fi
  status=$(timeout 20 "$engine" wait "$id")
  [[ $status == "$expected" ]] || { echo "$signal: expected $expected, got $status" >&2; exit 1; }
  if [[ $signal == failure ]]; then
    "$engine" logs "$id" 2>&1 | grep -Fx 'home server unavailable' >/dev/null || {
      echo 'missing home supervisor failure diagnostic' >&2
      exit 1
    }
  fi
  "$engine" rm "$id" >/dev/null
  id=
  echo "PASS home PID 1: $signal → $status"
done
