#!/usr/bin/env bash
# Disposable stock Linux home + independent desktop. See desktop.md.
set +x
set -euo pipefail

fail() { printf 'desktop pilot: %s\n' "$*" >&2; exit 1; }
pod() { podman --remote=false "$@"; }
[[ $# == 2 && $1 =~ ^p207-kit-[a-z0-9][a-z0-9-]{0,28}$ && $2 != -* ]] ||
  fail 'usage: bash desktop.sh p207-kit-<unique-suffix> <local-offline-image>'
(( EUID != 0 )) && [[ $(pod info --format '{{.Host.Security.Rootless}}') == true ]] ||
  fail 'local rootless Podman is required'

prefix=$1
net_name=$prefix-net
home_name=$prefix-home
desk_name=$prefix-desk
image=$(pod image inspect "$2" | jq -er '.[0] | select(.Os == "linux" and .Architecture == "amd64") | .Id') ||
  fail 'build the local Linux amd64 offline fixture image first'

assert_absent() {
  local rc
  if pod "$1" exists "$2"; then
    fail "$1 name already in use: $2"
  else
    rc=$?
    (( rc == 1 )) || fail "cannot check $1 name: $2"
  fi
}
assert_absent network "$net_name"
assert_absent container "$home_name"
assert_absent container "$desk_name"

read -r owner </proc/sys/kernel/random/uuid
net= home= desk=
owned_id() {
  pod "$1" inspect "$2" 2>/dev/null | jq -r --arg owner "$owner" '
    .[0] | select((.Config.Labels // .labels)["pilot207.invocation"] == $owner) | (.Id // .id)
  ' || true
}
cleanup() {
  local rc=$?
  trap '' HUP INT TERM
  local id
  # A create may have succeeded before it could return an ID. Only recover our label.
  desk=${desk:-$(owned_id container "$desk_name")}
  home=${home:-$(owned_id container "$home_name")}
  net=${net:-$(owned_id network "$net_name")}
  for id in "$desk" "$home"; do
    [[ -z $id ]] || pod rm --force --time 10 "$id" >/dev/null || rc=1
  done
  [[ -z $net ]] || pod network rm "$net" >/dev/null || rc=1
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

pod network create --driver bridge --internal --disable-dns --label "pilot207.invocation=$owner" "$net_name" >/dev/null
net_info=$(pod network inspect "$net_name")
net=$(jq -er --arg owner "$owner" '.[0] | select(.labels["pilot207.invocation"] == $owner) | .id' <<<"$net_info")
jq -e '.[0] | .driver == "bridge" and .internal == true and .dns_enabled == false' <<<"$net_info" >/dev/null ||
  fail 'expected a DNS-disabled internal bridge'
# Allocate from Podman's conflict-checked subnet, pin the pilot IPs for same-peer restart.
subnet=$(jq -er '.[0].subnets | select(length == 1) | .[0].subnet' <<<"$net_info")
[[ $subnet =~ ^(10\.[0-9]+\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]+|192\.168\.[0-9]+)\.0/24$ ]] ||
  fail 'expected Podman to allocate a private IPv4 /24'
ip_prefix=${BASH_REMATCH[1]}

create_peer() {
  pod create --name "$1" --hostname "$1" --label "pilot207.invocation=$owner" \
    --pull=never --network "$net_name" --ip "$ip_prefix.$3" --dns=127.0.0.1 --dns-search=. --no-hosts --user 1000:1000 \
    --pid=private --ipc=private --uts=private --cap-drop=ALL --security-opt=no-new-privileges \
    --image-volume=ignore --http-proxy=false --unsetenv-all --sdnotify=ignore --no-healthcheck --log-driver=none \
    -e PATH=/usr/local/bin:/usr/bin:/bin -e HOME=/state -e XDG_CONFIG_HOME=/state/config \
    -e XDG_CACHE_HOME=/state/cache -e XDG_DATA_HOME=/state/data -e XDG_RUNTIME_DIR=/state/runtime \
    -e INFINITARY_DATA=/state/profile --entrypoint /bin/sh "$image" -ec '
      umask 077
      # Do not start the app until both live namespaces pass the checks below.
      trap "exit 0" TERM
      until test -f /state/start; do sleep 0.2; done
      mkdir -p /state/runtime /state/profile/auth
      case "$1" in
        home)
          cp /fixture/models.json /state/profile/auth/
          node /fixture/provider.mjs > /state/model.log 2>&1 &
          exec infinitary --no-sandbox --user-data-dir=/state/profile run > /state/home.log 2>&1
          ;;
        desk)
          export DISPLAY=:77
          Xvfb :77 -screen 0 1280x900x24 -nolisten tcp > /state/xvfb.log 2>&1 &
          for i in $(seq 1 50); do
            if xdotool getdisplaygeometry >/dev/null 2>&1; then
              openbox > /state/openbox.log 2>&1 &
              exec dbus-run-session -- infinitary --no-sandbox --user-data-dir=/state/profile > /state/desktop.log 2>&1
            fi
            sleep 0.2
          done
          exit 1
          ;;
      esac
    ' peer "$2"
}
home=$(create_peer "$home_name" home 2)
desk=$(create_peer "$desk_name" desk 3)

for id in "$home" "$desk"; do
  pod container inspect "$id" | jq -e --arg net "$net_name" --arg netID "$net" '.[0] |
    (.Mounts | length == 0) and (.HostConfig.PortBindings | length == 0) and
    (.NetworkSettings.Networks | keys == [$net] and .[$net].NetworkID == $netID) and
    (.HostConfig.Privileged | not) and .Config.User == "1000:1000"' >/dev/null ||
    fail 'unexpected container isolation settings'
  pod start "$id" >/dev/null
  pod exec -i "$id" sh -es >/dev/null <<'VERIFY' || fail 'live container isolation check failed'
    test "$(id -u)" = 1000
    ! env | grep -Ei '^[^=]*proxy=' || exit 1
    # --dns=none can retain resolv.conf from the build. Use only a dead loopback resolver.
    test "$(awk '$1 == "nameserver" {print $2}' /etc/resolv.conf)" = 127.0.0.1
    awk '$2 == "00000000" { exit 1 }' /proc/net/route
    # Ignore only the IPv6 kernel unreachable sentinel.
    awk '$1 == "00000000000000000000000000000000" && $2 == "00" && !($9 == "00200200" && $10 == "lo") { exit 1 }' /proc/net/ipv6_route
    # Reject unexpected runtime mounts too (e.g. mounts.conf secret injection).
    awk '$5 !~ /^(\/|\/(dev|proc|sys)(\/.*)?|\/etc\/(hostname|resolv\.conf)|\/run\/\.containerenv)$/ { exit 1 }' /proc/1/mountinfo
VERIFY
done

for id in "$home" "$desk"; do pod exec "$id" touch /state/start; done
for ((i = 0; i < 60; i++)); do
  if pod exec "$home" grep -Fq 'Infinitary is running here with no window, started by a command.' /state/home.log 2>/dev/null &&
     pod exec "$home" grep -Fq 'listening on 127.0.0.1:18707' /state/model.log 2>/dev/null &&
     pod exec "$desk" grep -Fq '[launch] app ready' /state/desktop.log 2>/dev/null &&
     pod exec -e DISPLAY=:77 "$desk" xdotool search --onlyvisible --name . >/dev/null 2>&1; then
    printf 'Ready: windowless home + desktop Xvfb; isolated bridge, no mounts, ports, DNS, proxy or default routes.\n'
    printf 'home=%s\ndesk=%s\n' "$home" "$desk"
    printf 'Use those IDs in a second terminal. Press Enter here (or Ctrl-C) to remove both peers and the bridge.\n'
    read -r _ || true
    exit 0
  fi
  sleep 1
done
fail 'timed out waiting for a fresh home startup, fixture and visible desktop window'
