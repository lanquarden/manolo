#!/usr/bin/env bash
# Offline U1 proof: real stock Roam 1.11.0 homes, restricted updater, canary update and rollback.
set -euo pipefail

fail() { printf 'roam updates: %s\n' "$*" >&2; exit 1; }

[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || fail 'Linux x64 is required'
command -v bwrap >/dev/null 2>&1 || fail 'bubblewrap (bwrap) is required'

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
updates_root=$(cd -- "$here/.." && pwd -P)
repo_root=$(cd -- "$updates_root/../.." && pwd -P)
node_modules=$(readlink -f "$repo_root/roam/node_modules") || fail 'missing roam/node_modules; install the pinned dependencies first'
[[ -f "$node_modules/@earendil-works/pi-roam/package.json" ]] || fail "missing pinned pi-roam in $node_modules"
version=$(node -p "require('$node_modules/@earendil-works/pi-roam/package.json').version" 2>/dev/null || true)
[[ $version == 1.11.0 ]] || fail "expected pinned pi-roam 1.11.0, found ${version:-missing}"
[[ -f "$node_modules/node-linux-x64/bin/node" ]] || fail 'missing pinned Node 26 binary'
[[ -f "$repo_root/pilots/roam/household.mjs" ]] || fail 'missing pilot household service'
[[ -f "$updates_root/harness/proof.mjs" ]] || fail 'missing harness/proof.mjs'

chrome=
if [[ -n ${CHROMIUM_BIN:-} ]]; then
  if [[ -x $CHROMIUM_BIN ]]; then chrome=$CHROMIUM_BIN
  else chrome=$(command -v -- "$CHROMIUM_BIN" 2>/dev/null || true)
  fi
else
  chrome=$(command -v chrome-headless-shell 2>/dev/null || true)
  if [[ -z $chrome ]] && command -v mise >/dev/null 2>&1; then
    chrome=$(mise exec -- which chrome-headless-shell 2>/dev/null || true)
  fi
fi
[[ -n $chrome ]] || fail 'chrome-headless-shell not found; set CHROMIUM_BIN'
chrome=$(readlink -f -- "$chrome") || fail "cannot resolve Chrome: $chrome"
[[ -f $chrome && -x $chrome ]] || fail "Chrome is not an executable file: $chrome"
chrome_dir=$(dirname -- "$chrome")
chrome_name=$(basename -- "$chrome")
for marker in icudtl.dat headless_lib_data.pak; do
  [[ -f "$chrome_dir/$marker" ]] || fail "not a headless-shell directory (missing $marker): $chrome_dir"
done

umask 077
tmp=$(mktemp -d "${TMPDIR:-/tmp}/roam-updates.XXXXXXXX")
cleanup() {
  local status=$?
  rm -rf -- "$tmp"
  exit "$status"
}
trap cleanup EXIT

mkdir -m 0700 "$tmp/etc" "$tmp/etc/fonts" "$tmp/homes" "$tmp/pilot-dep"
cp -a -- "$updates_root" "$tmp/updates"
ln -s /node_modules "$tmp/updates/node_modules"
cp -- "$repo_root/pilots/roam/household.mjs" "$tmp/pilot-dep/household.mjs"
printf 'root:x:0:0:root:/home/pilot:/bin/sh\n' > "$tmp/etc/passwd"
printf 'root:x:0:\n' > "$tmp/etc/group"
uid=$(id -u)
gid=$(id -g)
printf 'pilot:x:%s:%s:Roam pilot:/tmp:/bin/sh\n' "$uid" "$gid" >> "$tmp/etc/passwd"
printf 'pilot:x:%s:\n' "$gid" >> "$tmp/etc/group"
printf '127.0.0.1 localhost\n::1 localhost\n' > "$tmp/etc/hosts"

args=(
  --unshare-all
  --uid 0
  --gid 0
  --die-with-parent
  --new-session
  --clearenv
  --ro-bind /usr /usr
  --symlink usr/bin /bin
  --symlink usr/lib /lib
  --symlink usr/lib /lib64
  --proc /proc
  --dev /dev
  --tmpfs /dev/shm
  --tmpfs /tmp
  --dir /updates
  --ro-bind "$tmp/updates" /updates
  --ro-bind "$repo_root/roam/home/plugin" /home-plugin
  --ro-bind "$node_modules" /node_modules
  --ro-bind "$tmp/pilot-dep" /pilot-dep
  --dir /homes
  --bind "$tmp/homes" /homes
  --ro-bind "$tmp/etc" /etc
  --ro-bind "$chrome_dir" /chrome
  --setenv HOME /tmp
  --setenv PATH "/updates/node_modules/node-linux-x64/bin:/updates/node_modules/.bin:/usr/bin:/bin"
  --setenv MANOLO_NODE_MODULES /updates/node_modules
  --setenv MANOLO_HOMES_ROOT /homes
  --setenv MANOLO_HOUSEHOLD_MODULE /pilot-dep/household.mjs
  --setenv CHROMIUM_BIN "/chrome/$chrome_name"
  --chdir /updates
)
if [[ -d /etc/fonts ]]; then
  args+=(--ro-bind /etc/fonts /etc/fonts)
fi

bwrap "${args[@]}" -- /usr/bin/timeout -k 5s 420s node harness/proof.mjs
