#!/usr/bin/env bash
# Independent image-to-image startup trial. Never attach an existing home.
set -euo pipefail
[[ $# == 2 ]] || { echo 'Usage: check-upgrade-startup.sh OLD_LOCAL_IMAGE NEW_LOCAL_IMAGE' >&2; exit 2; }
engine=podman
[[ $($engine info --format '{{.Host.Security.Rootless}}') == true ]]
old=$($engine image inspect --format '{{.Id}}' -- "$1")
new=$($engine image inspect --format '{{.Id}}' -- "$2")
[[ -n $old && -n $new && $old != "$new" ]] || { echo 'Need two distinct local images' >&2; exit 2; }
volume=$($engine volume create)
id=''
cleanup() {
  local rc=$?
  if ((rc)); then
    echo "FAIL ${phase:-setup}: ${step:-setup} (exit $rc)" >&2
    if [[ -n $id ]]; then
      "$engine" inspect --format 'running={{.State.Running}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$id" >&2 || true
    fi
  fi
  if [[ -n $id ]]; then "$engine" rm -f "$id" >/dev/null || true; fi
  "$engine" volume rm "$volume" >/dev/null
}
trap cleanup EXIT
MANOLO_HOME_KEY=$(openssl rand -hex 32)
export MANOLO_HOME_KEY
for image in "$old" "$new"; do
  phase=baseline
  if [[ $image == "$new" ]]; then phase=upgrade; fi
  step=start
  id=$("$engine" run -d --pull=never --restart=no --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:mode=1777 -v "$volume:/home/roam" \
    -e MANOLO_HOME_KEY "$image")
  step=readiness
  timeout 60 "$engine" exec -i "$id" node --input-type=module - "$phase" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const ready = async () => {
  const res = await fetch('http://127.0.0.1:8080/__roam_proxy/readyz', {
    redirect: 'error', signal: AbortSignal.timeout(1000),
  }).catch(() => null);
  await res?.body?.cancel();
  return res?.ok === true;
};
const end = Date.now() + 30000;
while (!(await ready())) {
  assert.ok(Date.now() < end, 'home did not become ready');
  await delay(200);
}
const marker = '/home/roam/manolo/project/state/upgrade-marker';
if (process.argv[2] === 'baseline') {
  writeFileSync(marker, 'retained', { flag: 'wx' });
} else {
  assert.equal(readFileSync(marker, 'utf8'), 'retained');
  for (let i = 0; i < 10; i++) {
    await delay(1000);
    assert.ok(await ready(), 'upgraded home lost readiness');
  }
}
JS
  step=running
  [[ $("$engine" inspect --format '{{.State.Running}}' "$id") == true ]]
  step=terminate
  "$engine" kill --signal TERM "$id" >/dev/null
  step=wait
  status=$(timeout 20 "$engine" wait "$id")
  [[ $status == 0 ]]
  step=remove
  "$engine" rm "$id" >/dev/null
  id=''
  echo "PASS home startup: $phase"
done
