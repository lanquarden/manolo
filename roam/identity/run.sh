#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname -- "${BASH_SOURCE[0]}")"
chrome=${CHROMIUM_BIN:-}
if [[ -z $chrome || ! -x $chrome ]]; then
  chrome=$(command -v -- "${CHROMIUM_BIN:-chrome-headless-shell}" 2>/dev/null || command -v chrome-headless-shell 2>/dev/null || true)
fi
[[ -n $chrome ]] || { echo "roam identity proof: set CHROMIUM_BIN to chrome-headless-shell" >&2; exit 1; }
export CHROMIUM_BIN=$(readlink -f -- "$chrome")
exec ../node_modules/node-linux-x64/bin/node --import @earendil-works/pi-roam/v1/testing/register proof.mjs
