#!/usr/bin/env bash
# Build the pinned Memini into a disposable directory and run the I1 memory subgate against it.
set -euo pipefail
umask 077

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
root=$(cd -- "$here/../.." && pwd -P)
node=${NODE:-"$root/roam/node_modules/node-linux-x64/bin/node"}
commit=d2508aa0b06dd4b62f1f34c71218a4b2d1a7b5d0

[[ -x $node ]] || { printf 'roam memory: missing Node 26 binary: %s\n' "$node" >&2; exit 1; }

tmp=
cleanup() {
  local status=$?
  if [[ -n ${tmp:-} ]]; then rm -rf -- "$tmp"; fi
  exit "$status"
}
trap cleanup EXIT

memini=${MEMINI_BIN:-}
if [[ -z $memini ]]; then
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/roam-memory-memini.XXXXXXXX")
  git clone -q --no-checkout https://github.com/eleboucher/memini.git "$tmp/src"
  git -C "$tmp/src" fetch -q origin "$commit"
  git -C "$tmp/src" checkout -q "$commit"
  if command -v go >/dev/null 2>&1 && go version >/dev/null 2>&1; then
    go_cmd=(go)
  else
    go_cmd=(mise x go@1.27.3 -- go)
  fi
  (cd "$tmp/src" && "${go_cmd[@]}" build -o "$tmp/memini" ./cmd/memini)
  memini="$tmp/memini"
fi

[[ -x $memini ]] || { printf 'roam memory: Memini binary is not executable: %s\n' "$memini" >&2; exit 1; }
"$node" "$here/gate.mjs" --memini-bin "$memini"
