#!/usr/bin/env bash
# Offline Roam browser integration test in an outer bubblewrap sandbox.
set -euo pipefail

fail() { printf 'roam pilot: %s\n' "$*" >&2; exit 1; }

[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || fail 'Linux x64 is required'
command -v bwrap >/dev/null 2>&1 || fail 'bubblewrap (bwrap) is required'

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ -d "$here/node_modules" ]] || fail "missing $here/node_modules; install the pinned dependencies first"
[[ -d "$here/plugin" ]] || fail "missing $here/plugin"
[[ -f "$here/proof.mjs" && -f "$here/household.mjs" ]] || fail 'missing proof.mjs or household.mjs'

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
tmp=$(mktemp -d "${TMPDIR:-/tmp}/roam-pilot.XXXXXXXX")
cleanup() {
  local status=$?
  rm -rf -- "$tmp"
  exit "$status"
}
trap cleanup EXIT

# Synthetic /etc stays owned by the invoking user on the host; inside the
# nested user namespace it appears root-owned.
mkdir -m 0700 "$tmp/etc" "$tmp/etc/fonts"
printf 'root:x:0:0:root:/home/pilot:/bin/sh\n' > "$tmp/etc/passwd"
printf 'root:x:0:\n' > "$tmp/etc/group"
printf '127.0.0.1 localhost\n::1 localhost\n' > "$tmp/etc/hosts"

args=(
  --unshare-all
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
  --dir /pilot
  --ro-bind "$tmp/etc" /etc
  --ro-bind "$here/node_modules" /pilot/node_modules
  --ro-bind "$here/plugin" /pilot/plugin
  --ro-bind "$here/proof.mjs" /pilot/proof.mjs
  --ro-bind "$here/household.mjs" /pilot/household.mjs
  --ro-bind "$chrome_dir" /chrome
  --setenv HOME /tmp
  --setenv PATH /pilot/node_modules/node-linux-x64/bin:/pilot/node_modules/.bin:/usr/bin
  --setenv CHROMIUM_BIN "/chrome/$chrome_name"
  --chdir /pilot
)
if [[ -d /etc/fonts ]]; then
  args+=(--ro-bind /etc/fonts /etc/fonts)
fi

bwrap "${args[@]}" -- /usr/bin/timeout -k 5s 300s node proof.mjs
