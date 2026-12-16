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
printf 'Invocation: %s (%s)\n' "$owner" "$prefix"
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
check_bridge() {
  pod network inspect "$net" | jq -e --arg owner "$owner" --arg home "$home" --arg desk "$desk" '.[0] |
    .labels["pilot207.invocation"] == $owner and .driver == "bridge" and .internal == true and .dns_enabled == false and
    ((.containers // {} | keys) == ([$home, $desk] | map(select(length > 0)) | sort))
  ' >/dev/null || fail 'expected our DNS-disabled internal bridge with only our running peers'
}
check_bridge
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
      # A fresh FIFO holds no release across boots, even if the profile persists.
      trap "exit 0" TERM
      rm -f /state/home.log /state/model.log /state/desktop.log /dev/shm/pilot-gate
      mkfifo /dev/shm/pilot-gate
      ( IFS= read -r release </dev/shm/pilot-gate && test "$release" = start ) &
      wait "$!"
      rm /dev/shm/pilot-gate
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

check_peer() {
  local id=$1 ip=$ip_prefix.$2
  pod container inspect "$id" | jq -e --arg net "$net_name" --arg netID "$net" --arg ip "$ip" --arg owner "$owner" '.[0] |
    .State.Running and .Config.Labels["pilot207.invocation"] == $owner and
    (.Mounts | length == 0) and (.HostConfig.PortBindings | length == 0) and
    (.NetworkSettings.Networks | keys == [$net] and .[$net].NetworkID == $netID and .[$net].IPAddress == $ip) and
    (.HostConfig.Privileged | not) and .Config.User == "1000:1000"' >/dev/null ||
    fail 'unexpected container identity or isolation settings'
  pod exec -i "$id" sh -es >/dev/null <<'VERIFY' || fail 'live container isolation check failed'
    test "$(id -u)" = 1000
    grep -Eq '^CapEff:[[:space:]]+0+$' /proc/1/status
    grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/1/status
    ! env | grep -Ei '^[^=]*proxy=' || exit 1
    # --dns=none can retain resolv.conf from the build. Use only a dead loopback resolver.
    test "$(awk '$1 == "nameserver" {print $2}' /etc/resolv.conf)" = 127.0.0.1
    awk '$2 == "00000000" { exit 1 }' /proc/net/route
    # Ignore only the IPv6 kernel unreachable sentinel.
    awk '$1 == "00000000000000000000000000000000" && $2 == "00" && !($9 == "00200200" && $10 == "lo") { exit 1 }' /proc/net/ipv6_route
    # Reject unexpected runtime mounts too (e.g. mounts.conf secret injection).
    awk '$5 !~ /^(\/|\/(dev|proc|sys)(\/.*)?|\/etc\/(hostname|resolv\.conf)|\/run\/\.containerenv)$/ { exit 1 }' /proc/1/mountinfo
VERIFY
}

release_peer() {
  timeout 5 podman --remote=false exec "$1" sh -ec '
    until test -p /dev/shm/pilot-gate; do sleep 0.1; done
    printf "start\n" >/dev/shm/pilot-gate
  ' || fail 'could not release this boot'
}
wait_until() {
  local i
  for ((i = 0; i < 60; i++)); do
    if "$@" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  fail "timed out waiting for $*"
}
home_ready() {
  pod exec "$home" grep -Fq 'Infinitary is running here with no window, started by a command.' /state/home.log &&
    pod exec "$home" curl -fsS --max-time 2 http://127.0.0.1:18707/v1/models |
      jq -e 'any(.data[]; .id == "pilot207-deterministic")'
}
desktop_ready() {
  pod exec "$desk" grep -Fq '[launch] app ready' /state/desktop.log &&
    pod exec -e DISPLAY=:77 "$desk" xdotool search --onlyvisible --class '^infinitary$'
}
check_pair() {
  check_bridge
  check_peer "$home" 2
  check_peer "$desk" 3
}

pod start "$home" "$desk" >/dev/null
check_pair
release_peer "$home"
release_peer "$desk"
wait_until home_ready
wait_until desktop_ready
printf 'Ready: windowless home + desktop Xvfb; isolated bridge, no mounts, ports, DNS, proxy or default routes.\n'
printf 'home=%s\ndesk=%s\n' "$home" "$desk"
printf 'Commands: stop (home only), start (checked home boot), Enter (cleanup).\n'
while IFS= read -r command; do
  case "$command" in
    stop)
      pod stop --time 12 "$home" >/dev/null
      [[ $(pod inspect --format '{{.State.ExitCode}}' "$home") == 0 ]] || fail 'home did not stop gracefully'
      printf 'Home stopped.\n'
      ;;
    start)
      [[ $(pod inspect --format '{{.State.Status}}' "$home") == exited ]] || fail 'stop the home before starting it'
      pod start "$home" >/dev/null
      check_pair
      release_peer "$home"
      wait_until home_ready
      printf 'Home ready (fresh checked boot).\n'
      ;;
    '') break ;;
    *) printf 'Use stop, start, or Enter.\n' ;;
  esac
done
