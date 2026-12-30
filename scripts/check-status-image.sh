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
opts=(--rm --pull=never --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --ulimit core=0)
# Wrappers with another basename must identify themselves explicitly.
kind=${CONTAINER_ENGINE_KIND:-${engine##*/}}
case "$kind" in docker|podman) ;; *) echo 'Set CONTAINER_ENGINE_KIND to docker or podman' >&2; exit 2 ;; esac
if [[ $kind == podman ]]; then
  # Podman 6 rejects uid/gid tmpfs options. Map the caller to the image
  # identity instead; never chown (:U) or relabel anything outside $tmp.
  test "$(id -u)" -ne 0
  mkdir -m 0700 "$tmp/probe" "$tmp/ledger"
  opts+=(--http-proxy=false --read-only-tmpfs=false --userns=keep-id:uid=1000,gid=1000 --user 1000:1000
    -v "$tmp/probe:/run/status-probe:rw,noexec,nosuid,nodev,Z"
    -v "$tmp/ledger:/var/lib/status-v1:rw,noexec,nosuid,nodev,Z")
else
  opts+=(--tmpfs /run/status-probe:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700
    --tmpfs /var/lib/status-v1:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700)
fi
# Verify the unmodified image launch contract too: keep-id sets --user and
# an overridden entrypoint alone would not detect a broken CMD or image USER.
"$engine" image inspect --format '{{json .Config}}' "$image" | node -e '
const c=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
if(c.User!=="1000:1000" || c.WorkingDir!=="/opt/manolo" ||
   JSON.stringify(c.Entrypoint)!==JSON.stringify(["node","assistant/broker/external/supervisor.mjs"]) ||
   JSON.stringify(c.Cmd)!==JSON.stringify(["/run/manolo-status","/var/lib/status-v1/ledger.sqlite"])) process.exit(1);'
# No fixture mounted here. Execute real imports, including the child's dependencies,
# and run the same environment gate before interpreting an exit 1 as refusal.
"$engine" run "${opts[@]}" -i --entrypoint node "$image" <<'JS'
const fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{
  assert.equal(process.getuid(),1000);assert.equal(process.getgid(),1000);
  assert.equal(process.cwd(),'/opt/manolo');assert.equal(process.version,'v26.15.1');
  const base='./assistant/broker/external/';
  for(const name of ['.','assistant','assistant/broker',base,...fs.readdirSync(base,{recursive:true}).map(n=>base+n)]){
    const st=fs.lstatSync(name);
    if(st.isSymbolicLink())continue;
    assert.equal(st.uid,0);assert.equal(st.gid,0);
    assert.equal(st.mode&0o777,st.isDirectory()?0o555:0o444);
  }
  (await import(base+'ready.mjs')).environment();
  assert.equal(typeof (await import(base+'supervisor.mjs')).supervise,'function');
  assert.equal(typeof (await import(base+'server.mjs')).serve,'function');
})().catch(()=>{console.error('Image identity, permissions, environment or imports failed');process.exit(1)});
JS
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
import {readFileSync,readdirSync,writeFileSync,unlinkSync,statSync} from 'node:fs';
import assert from 'node:assert/strict';
assert.equal(process.version,'v26.15.1');
assert.equal(process.getuid(),1000);assert.equal(process.getgid(),1000);
const dir='/run/manolo-status',file='/var/lib/status-v1/ledger.sqlite';
const entry='assistant/broker/external/';
for(const path of ['/run/status-probe','/var/lib/status-v1']){
  const st=statSync(path);
  assert.equal(st.uid,1000);assert.equal(st.gid,1000);assert.equal(st.mode&0o777,0o700);
}
assert.ok(!readdirSync(dir).includes('connect.token'));
assert.throws(()=>writeFileSync(dir+'/policy.json','bad'));
const ready=()=>spawnSync(process.execPath,[entry+'ready.mjs'],{env:{},timeout:3000,stdio:'ignore'}).status;
const launch=()=>fork(entry+'supervisor.mjs',[dir,file],{execArgv:[],stdio:'ignore'});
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
