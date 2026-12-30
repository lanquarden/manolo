#!/usr/bin/env bash
# Disposable images already built locally. No registry login or network at runtime.
set -euo pipefail
engine=${CONTAINER_ENGINE:-docker}
image=${1:-localhost/manolo-status-v1:check}
umask 077
tmp=$(mktemp -d)
trap 'chmod -R u+w "$tmp"; rm -rf "$tmp"' EXIT
mkdir "$tmp/empty"
chmod 0555 "$tmp/empty"
opts=(--rm --pull=never --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --ulimit core=0 \
  --tmpfs /run/status-probe:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700 \
  --tmpfs /var/lib/status-v1:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700)
if [[ $engine == podman ]]; then opts+=(--http-proxy=false); fi
# Absence and an empty mount must both return the service refusal, not an engine failure.
for mode in absent empty; do
  mount=()
  if [[ $mode == empty ]]; then mount=(-v "$tmp/empty:/run/manolo-status:ro,Z"); fi
  code=0; "$engine" run "${opts[@]}" "${mount[@]}" "$image" || code=$?
  test "$code" -eq 1
done
# Positive smoke mounts synthetic data only. No fixture layers, token or upstream calls.
node assistant/broker/image-fixture.mjs "$tmp"
"$engine" run "${opts[@]}" -v "$tmp/config:/run/manolo-status:ro,Z" -v "$tmp/fixture.sqlite:/fixture.sqlite:ro,Z" \
  -i --entrypoint node "$image" --input-type=module - <<'JS'
import {fork,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync,readdirSync,writeFileSync,unlinkSync} from 'node:fs';
import assert from 'node:assert/strict';
assert.equal(process.version,'v26.15.1');
assert.equal(process.getuid(),1000);assert.equal(process.getgid(),1000);
const dir='/run/manolo-status',file='/var/lib/status-v1/ledger.sqlite';
const entry='assistant/broker/external/';
assert.ok(!readdirSync(dir).includes('connect.token'));
assert.throws(()=>writeFileSync(dir+'/policy.json','bad'));
const ready=()=>spawnSync(process.execPath,[entry+'ready.mjs'],{env:{},timeout:3000,stdio:'ignore'}).status;
const launch=()=>fork(entry+'supervisor.mjs',[dir,file],{env:{},execArgv:[],stdio:'ignore'});
assert.equal(ready(),1);
const absent=launch();assert.equal((await once(absent,'exit'))[0],1);
assert.deepEqual(readdirSync('/var/lib/status-v1'),[]);
writeFileSync(file,readFileSync('/fixture.sqlite'),{flag:'wx',mode:0o600});
const child=launch();
const exit=once(child,'exit');
const timer=setTimeout(()=>child.kill('SIGKILL'),15000);
assert.equal((await Promise.race([exit,once(child,'message')]))[0],'ready');
assert.equal(ready(),0);
unlinkSync(file);
assert.equal(ready(),1);
assert.equal((await exit)[0],1);clearTimeout(timer);
assert.equal(ready(),1);
JS
echo 'PASS status-v1 image: refusal, UID/GID, retained start, live IPC and ledger-loss withdrawal'
