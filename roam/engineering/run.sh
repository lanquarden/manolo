#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
chrome=${CHROMIUM_BIN:-$(command -v chrome-headless-shell || mise exec -- which chrome-headless-shell)}
chrome=$(realpath "$(command -v "$chrome")")
[[ -f ${chrome%/*}/headless_lib_data.pak && $(id -u) != 0 ]]
extra=()
proof=/engineering/proof.mjs
if [[ ${1:-} == --workstation ]]; then
  extra+=(--ro-bind "$PWD/../workstation" /workstation --setenv FIXTURE_DIR /workstation/fixture)
  proof=/workstation/proof.mjs
elif [[ ${1:-} != --standalone ]]; then
  extra+=(--ro-bind "$PWD/../home/plugin" /home-plugin --setenv INTEGRATION yes)
  for name in review cost household; do
    extra+=(--ro-bind "$PWD/../$name" "/$name")
  done
fi
exec bwrap --unshare-all --die-with-parent --new-session --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib /lib64 \
  --proc /proc --dev /dev --tmpfs /dev/shm --tmpfs /tmp --ro-bind /etc/fonts /etc/fonts \
  --ro-bind "${chrome%/*}" /chrome --setenv CHROMIUM_BIN "/chrome/${chrome##*/}" \
  --ro-bind "$(realpath ../node_modules)" /node_modules --ro-bind "$PWD" /engineering \
  --setenv HOME /tmp --setenv PATH /node_modules/node-linux-x64/bin:/node_modules/.bin:/usr/bin \
  --chdir /engineering "${extra[@]}" -- timeout -k 5s 180s node "$proof"
