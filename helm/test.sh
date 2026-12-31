#!/usr/bin/env bash
# Offline render checks for helm/manolo.
# Dependencies: bash, helm, grep, awk, mktemp, dirname, cat, rm. No cluster, network, yq, jq or Python.
set -euo pipefail

for cmd in helm grep awk mktemp dirname cat rm; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "missing dependency: $cmd" >&2
    exit 2
  }
done

CHART_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/manolo"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

GW_REPO="ghcr.io/lanquarden/manolo-gateway"
HOME_REPO="ghcr.io/lanquarden/manolo-home"
GW_DIGEST="@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
HOME_DIGEST="@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
GW_DIGEST_CHANGED="@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
HOME_DIGEST_CHANGED="@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
PINNED_DIGEST="sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
DEFAULT_POLICY='{"channel":"stable","grants":{"manolo-updates":["update-request"],"manolo.home":["checkpoints"]}}'

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local file=$1 needle=$2
  grep -Fq -- "$needle" "$file" || fail "expected output to contain: $needle"
}

assert_not_contains() {
  local file=$1 needle=$2
  if grep -Fq -- "$needle" "$file"; then
    fail "expected output not to contain: $needle"
  fi
}

assert_count() {
  local expected=$1 file=$2 needle=$3 actual
  actual=$(grep -cF -- "$needle" "$file" || true)
  [ "$actual" = "$expected" ] || fail "expected $expected occurrence(s) of '$needle', got $actual"
}

render() {
  helm template manolo "$CHART_DIR" --namespace ai "$@"
}

render_enabled() {
  render -f "$TMP/two-homes.yaml" --set updates.enabled=true "$@"
}

render_model_proxy() {
  render -f "$TMP/model-proxy.yaml" "$@"
}

extract_resource() {
  local file=$1 kind=$2 name=$3
  awk -v kind="$kind" -v name="$name" '
    BEGIN { RS="---" }
    index($0, "kind: " kind) && $0 ~ ("\n  name: " name "\n") { print }
  ' "$file"
}

expect_fail() {
  local label=$1 pattern=$2
  shift 2
  if helm template manolo "$CHART_DIR" --namespace ai "$@" \
      >"$TMP/$label.out" 2>"$TMP/$label.err"; then
    fail "expected render failure: $label"
  fi
  grep -qiE -- "$pattern" "$TMP/$label.err" || {
    cat "$TMP/$label.err" >&2
    fail "render failure for '$label' did not match /$pattern/"
  }
  echo "  rejected: $label"
}

cat >"$TMP/two-homes.yaml" <<EOF
images:
  gateway:
    repository: $GW_REPO
    digest: "$GW_DIGEST"
    pullPolicy: IfNotPresent
  home:
    repository: $HOME_REPO
    digest: "$HOME_DIGEST"
    pullPolicy: IfNotPresent
homes:
  - id: alice
    secret: manolo-alice
  - id: bob
    secret: manolo-bob
EOF

render -f "$TMP/two-homes.yaml" >"$TMP/base.out"
OUT="$TMP/base.out"

assert_contains "$OUT" "name: manolo-gateway"
assert_contains "$OUT" "name: manolo-alice"
assert_contains "$OUT" "name: manolo-bob"

assert_count 3 "$OUT" "kind: Deployment"
assert_count 3 "$OUT" "kind: Service"
assert_count 2 "$OUT" "kind: PersistentVolumeClaim"
assert_count 2 "$OUT" "kind: NetworkPolicy"
assert_count 0 "$OUT" "kind: ConfigMap"
assert_count 10 "$OUT" "  namespace: ai"
# Chart labels stay on resource metadata, never on pod templates.
version=$(helm show chart "$CHART_DIR" | awk '$1 == "version:" { print $2 }')
[[ -n $version ]] || fail "missing chart version"
assert_count 10 "$OUT" "helm.sh/chart: manolo-${version//+/_}"

assert_not_contains "$OUT" 'GIT_'
awk '/^    secret: manolo-alice$/ { print; print "    gitIdentity: {name: Alice Example, email: alice@example.test}"; next } 1' \
  "$TMP/two-homes.yaml" >"$TMP/git.yaml"
render -f "$TMP/git.yaml" >"$TMP/git.out"
extract_resource "$TMP/git.out" Deployment manolo-alice >"$TMP/git-alice.out"
for role in AUTHOR COMMITTER; do
  for field in NAME EMAIL; do
    assert_count 1 "$TMP/git.out" "- name: GIT_${role}_${field}"
    assert_contains "$TMP/git-alice.out" "- name: GIT_${role}_${field}"
  done
done
assert_count 2 "$TMP/git-alice.out" 'value: "Alice Example"'
assert_count 2 "$TMP/git-alice.out" 'value: "alice@example.test"'
assert_not_contains "$TMP/git.out" 'GH_TOKEN'
for invalid in 'name: Alice' 'email: alice@example.test' 'name: Alice, email: wrong' 'name: $(HOME), email: alice@example.test'; do
  awk -v fields="$invalid" '/^    gitIdentity:/ {print "    gitIdentity: {" fields "}"; next} 1' "$TMP/git.yaml" >"$TMP/bad-git.yaml"
  expect_fail bad-git 'gitIdentity' -f "$TMP/bad-git.yaml"
done

# Optional per-home owner display name, validated and scoped to one Deployment.
awk '/^    secret: manolo-alice$/ { print; print "    ownerName: \"Alice Example\""; next } 1' \
  "$TMP/two-homes.yaml" >"$TMP/owner.yaml"
render -f "$TMP/owner.yaml" >"$TMP/owner.out"
extract_resource "$TMP/owner.out" Deployment manolo-alice >"$TMP/owner-alice.out"
extract_resource "$TMP/owner.out" Deployment manolo-bob >"$TMP/owner-bob.out"
assert_count 1 "$TMP/owner.out" "- name: MANOLO_OWNER_NAME"
assert_count 1 "$TMP/owner-alice.out" 'value: "Alice Example"'
assert_not_contains "$TMP/owner-bob.out" "MANOLO_OWNER_NAME"
assert_not_contains "$OUT" "MANOLO_OWNER_NAME"
expect_fail bad-owner-empty ownerName -f "$TMP/owner.yaml" --set-string 'homes[0].ownerName='
expect_fail bad-owner-leading ownerName -f "$TMP/owner.yaml" --set-string 'homes[0].ownerName= Alice'
expect_fail bad-owner-trailing ownerName -f "$TMP/owner.yaml" --set-string 'homes[0].ownerName=Alice '
expect_fail bad-owner-long ownerName -f "$TMP/owner.yaml" --set-string "homes[0].ownerName=$(printf 'a%.0s' {1..201})"
expect_fail bad-owner-type ownerName -f "$TMP/owner.yaml" --set 'homes[0].ownerName=42'
awk '/^    ownerName: "Alice Example"$/ { print "    ownerName: \"Alice\\nExample\""; next } 1' \
  "$TMP/owner.yaml" >"$TMP/bad-owner-control.yaml"
expect_fail bad-owner-control ownerName -f "$TMP/bad-owner-control.yaml"

# No routes, OIDC policies, ingress, Secret objects or disabled update mounts.
assert_not_contains "$OUT" "kind: HTTPRoute"
assert_not_contains "$OUT" "kind: SecurityPolicy"
assert_not_contains "$OUT" "kind: Ingress"
assert_not_contains "$OUT" "kind: Secret"
assert_not_contains "$OUT" "MANOLO_DEMO"
assert_not_contains "$OUT" "fixture"
assert_not_contains "$OUT" "MANOLO_UPDATE"
assert_not_contains "$OUT" "/etc/manolo"
assert_not_contains "$OUT" "/etc/pi"
assert_not_contains "$OUT" "manolo-model-proxy"

# Independent immutable images: one gateway image, one per home.
assert_count 1 "$OUT" "$GW_REPO@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
assert_count 2 "$OUT" "$HOME_REPO@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
assert_count 3 "$OUT" "workingDir: /opt/manolo"
assert_count 1 "$OUT" "- gateway/server.mjs"
assert_count 1 "$OUT" "command:" # gateway only; homes must inherit ENTRYPOINT and CMD
assert_not_contains "$OUT" "args:"
assert_count 2 "$OUT" "path: /healthz"
assert_count 2 "$OUT" "path: /__roam_proxy/healthz"
assert_count 2 "$OUT" "path: /__roam_proxy/readyz"
assert_count 2 "$OUT" "type: Recreate"

extract_resource "$OUT" Deployment manolo-gateway >"$TMP/base-gw.yaml"
extract_resource "$OUT" Deployment manolo-alice >"$TMP/base-alice.yaml"
extract_resource "$OUT" Deployment manolo-bob >"$TMP/base-bob.yaml"
assert_not_contains "$TMP/base-gw.yaml" "$HOME_REPO"
assert_not_contains "$TMP/base-alice.yaml" "$GW_REPO"
assert_not_contains "$TMP/base-bob.yaml" "$GW_REPO"
assert_count 1 "$TMP/base-gw.yaml" "helm.sh/chart"
assert_count 1 "$TMP/base-alice.yaml" "helm.sh/chart"
assert_count 1 "$TMP/base-bob.yaml" "helm.sh/chart"

# Gateway defaults and secret references.
assert_contains "$OUT" "- name: MANOLO_ORIGIN"
assert_contains "$OUT" 'value: "https://manolo.lanquarden.com"'
assert_contains "$OUT" "- name: GOOGLE_CLIENT_ID"
assert_contains "$OUT" "key: client-id"
assert_contains "$OUT" "- name: MANOLO_HOMES"
assert_contains "$OUT" "key: homes.json"
assert_count 1 "$OUT" "key: admin-subject"
assert_count 3 "$OUT" 'name: "manolo-gateway"'

# Per-home wiring: HOME, key reference and independent mounted PVC.
assert_count 3 "$OUT" "- name: HOME"
assert_count 3 "$OUT" "value: /home/roam"
assert_count 2 "$OUT" "- name: MANOLO_HOME_KEY"
assert_count 2 "$OUT" "key: home-key"
assert_count 2 "$OUT" "key: admin-binding"
assert_count 2 "$OUT" 'name: "manolo-alice"'
assert_count 2 "$OUT" 'name: "manolo-bob"'
assert_count 2 "$OUT" "mountPath: /home/roam"
assert_count 3 "$OUT" "mountPath: /tmp"
assert_count 3 "$OUT" "emptyDir: {}"
assert_count 2 "$OUT" "persistentVolumeClaim:"
assert_count 1 "$OUT" "claimName: manolo-alice-home"
assert_count 1 "$OUT" "claimName: manolo-bob-home"
assert_count 2 "$OUT" "helm.sh/resource-policy: keep"
assert_count 2 "$OUT" 'storageClassName: "longhorn"'
assert_count 2 "$OUT" 'storage: "10Gi"'

# Hardening for every pod/container.
assert_count 3 "$OUT" "automountServiceAccountToken: false"
assert_count 3 "$OUT" "runAsUser: 10001"
assert_count 3 "$OUT" "runAsGroup: 10001"
assert_count 3 "$OUT" "readOnlyRootFilesystem: true"
assert_count 3 "$OUT" "allowPrivilegeEscalation: false"

# Only the gateway should be egress-isolated; homes keep unrestricted egress.
assert_count 1 "$OUT" "- Egress"
assert_count 1 "$OUT" "  egress:"
assert_count 1 "$OUT" "gateway.envoyproxy.io/owning-gateway-name: envoy-internal"
assert_count 1 "$OUT" "gateway.envoyproxy.io/owning-gateway-namespace: network"
assert_count 1 "$OUT" "kubernetes.io/metadata.name: network"
assert_contains "$OUT" "kubernetes.io/metadata.name: kube-system"
assert_contains "$OUT" "k8s-app: kube-dns"
assert_contains "$OUT" "cidr: 0.0.0.0/0"
assert_contains "$OUT" "- 172.16.0.0/12"
assert_contains "$OUT" "port: 443"

awk 'BEGIN{RS="---"} /  name: manolo-homes/ {print}' "$OUT" >"$TMP/homes-policy.yaml"
assert_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/component: home"
assert_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/name: manolo-gateway"
assert_contains "$TMP/homes-policy.yaml" "- Ingress"
assert_contains "$TMP/homes-policy.yaml" "port: 8080"
assert_not_contains "$TMP/homes-policy.yaml" "Egress"
assert_not_contains "$TMP/homes-policy.yaml" "egress:"
assert_not_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/name: manolo-alice"
assert_not_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/name: manolo-bob"

# Real render comparisons: a gateway-only digest change never mutates home
# Deployments (pod templates), and a home-only digest change never mutates the
# gateway Deployment.
render -f "$TMP/two-homes.yaml" --set images.gateway.digest="$GW_DIGEST_CHANGED" >"$TMP/gw-changed.out"
[ "$(extract_resource "$TMP/gw-changed.out" Deployment manolo-gateway)" != "$(cat "$TMP/base-gw.yaml")" ] \
  || fail "gateway digest change did not update the gateway Deployment"
for name in manolo-alice manolo-bob; do
  case "$name" in
    manolo-alice) before="$TMP/base-alice.yaml" ;;
    manolo-bob) before="$TMP/base-bob.yaml" ;;
  esac
  [ "$(extract_resource "$TMP/gw-changed.out" Deployment "$name")" = "$(cat "$before")" ] \
    || fail "gateway-only digest change mutated $name Deployment/PodTemplate"
done

render -f "$TMP/two-homes.yaml" --set images.home.digest="$HOME_DIGEST_CHANGED" >"$TMP/home-changed.out"
[ "$(extract_resource "$TMP/home-changed.out" Deployment manolo-gateway)" = "$(cat "$TMP/base-gw.yaml")" ] \
  || fail "home-only digest change mutated the gateway Deployment"
[ "$(extract_resource "$TMP/home-changed.out" Deployment manolo-alice)" != "$(cat "$TMP/base-alice.yaml")" ] \
  || fail "home digest change did not update home Deployments"

# Optional updates: enabled only on home pods with exact policy JSON.
render_enabled >"$TMP/updates.out"
UP="$TMP/updates.out"
assert_count 1 "$UP" "command:"
assert_not_contains "$UP" "args:"
assert_count 2 "$UP" "kind: ConfigMap"
assert_count 2 "$UP" "MANOLO_UPDATE_REPOSITORY"
assert_count 2 "$UP" "MANOLO_UPDATE_INTERVAL"
assert_count 2 "$UP" "MANOLO_UPDATE_POLICY"
assert_count 2 "$UP" "MANOLO_UPDATE_KEYS"
assert_count 2 "$UP" "value: /etc/manolo-updates/policy.json"
assert_count 2 "$UP" "value: /etc/manolo-keys"
assert_count 2 "$UP" 'value: "ghcr.io/lanquarden/manolo-capabilities"'
assert_count 2 "$UP" 'value: "300"'
assert_count 2 "$UP" "mountPath: /etc/manolo-updates"
assert_count 2 "$UP" "mountPath: /etc/manolo-keys"
assert_count 4 "$UP" "readOnly: true"
assert_count 2 "$UP" 'secretName: "manolo-release-keys"'
assert_count 2 "$UP" "key: canary.pem"
assert_count 2 "$UP" "path: canary.pem"
assert_count 2 "$UP" "key: stable.pem"
assert_count 2 "$UP" "path: stable.pem"
assert_count 2 "$UP" "$DEFAULT_POLICY"
assert_not_contains "$UP" "subPath"
assert_not_contains "$UP" "/etc/manolo-registry"
assert_not_contains "$UP" "MANOLO_UPDATE_CREDENTIALS"
extract_resource "$UP" Deployment manolo-gateway >"$TMP/up-gw.yaml"
assert_not_contains "$TMP/up-gw.yaml" "MANOLO_UPDATE"
assert_not_contains "$TMP/up-gw.yaml" "/etc/manolo"

# Registry credentials mount only when configured.
render_enabled --set updates.registrySecret=manolo-registry >"$TMP/registry.out"
REG="$TMP/registry.out"
assert_count 2 "$REG" "MANOLO_UPDATE_CREDENTIALS"
assert_count 2 "$REG" "value: /etc/manolo-registry"
assert_count 2 "$REG" "mountPath: /etc/manolo-registry"
assert_count 2 "$REG" 'secretName: "manolo-registry"'
assert_count 2 "$REG" "key: username"
assert_count 2 "$REG" "path: username"
assert_count 2 "$REG" "key: password"
assert_count 2 "$REG" "path: password"

# Channel/grant changes alter only the policy ConfigMap, never the pod template.
cat >"$TMP/channels.yaml" <<EOF
images:
  gateway:
    repository: $GW_REPO
    digest: "$GW_DIGEST"
    pullPolicy: IfNotPresent
  home:
    repository: $HOME_REPO
    digest: "$HOME_DIGEST"
    pullPolicy: IfNotPresent
updates:
  enabled: true
homes:
  - id: alice
    secret: manolo-alice
    updates:
      channel: canary
      grants:
        manolo.home: [checkpoints]
  - id: bob
    secret: manolo-bob
    updates:
      channel: pinned
      digest: $PINNED_DIGEST
EOF
render -f "$TMP/channels.yaml" >"$TMP/channels.out"
CH="$TMP/channels.out"
assert_contains "$CH" '{"channel":"canary","grants":{"manolo.home":["checkpoints"]}}'
assert_contains "$CH" "{\"channel\":\"pinned\",\"digest\":\"$PINNED_DIGEST\",\"grants\":{\"manolo-updates\":[\"update-request\"],\"manolo.home\":[\"checkpoints\"]}}"
for name in manolo-gateway manolo-alice manolo-bob; do
  [ "$(extract_resource "$UP" Deployment "$name")" = "$(extract_resource "$CH" Deployment "$name")" ] \
    || fail "channel/grant change mutated $name Deployment/PodTemplate"
done
[ "$(extract_resource "$UP" ConfigMap manolo-alice-updates)" != "$(extract_resource "$CH" ConfigMap manolo-alice-updates)" ] \
  || fail "channel/grant change did not update the per-home policy ConfigMap"
[ "$(extract_resource "$UP" ConfigMap manolo-bob-updates)" != "$(extract_resource "$CH" ConfigMap manolo-bob-updates)" ] \
  || fail "pinned channel did not update the per-home policy ConfigMap"

# Optional per-home model proxy: provider config and default model only on that home.
MP_MODELS_PREFIX='{"providers":{"manolo-model-proxy":{"api":"openai-completions","apiKey":"!cat /etc/manolo-model/api-key","baseUrl":"http://model-proxy.ai.svc.cluster.local:8317/v1","models":[{"id":"z-first-model"},{"id":"a-second-model"},'
MP_PI_JSON='{"kinds":{"pi.sessions.defaults":{"value":{"model":{"model":"z-first-model","provider":{"thing":"pi.providers.compatible:manolo-model-proxy"},"thinking":"medium"}}}}}'
cat >"$TMP/model-proxy.yaml" <<EOF
images:
  gateway:
    repository: $GW_REPO
    digest: "$GW_DIGEST"
    pullPolicy: IfNotPresent
  home:
    repository: $HOME_REPO
    digest: "$HOME_DIGEST"
    pullPolicy: IfNotPresent
homes:
  - id: alice
    secret: manolo-alice
    modelProxy:
      secret: manolo-alice-model
      models:
        - z-first-model
        - a-second-model
        - opencode-go/deepseek-v4.1-flash
        - gpt-6.3-astra
        - gpt-6.2-sol
        - gpt-6-luna
        - glm-5.4
  - id: bob
    secret: manolo-bob
EOF
render_model_proxy >"$TMP/modelproxy.out"
MP="$TMP/modelproxy.out"
assert_count 1 "$MP" "kind: ConfigMap"
assert_count 3 "$MP" "kind: Deployment"
assert_count 3 "$MP" "kind: Service"
assert_contains "$MP" "name: manolo-alice-pi"
extract_resource "$MP" Deployment manolo-gateway >"$TMP/mp-gw.yaml"
extract_resource "$MP" Deployment manolo-alice >"$TMP/mp-alice.yaml"
extract_resource "$MP" Deployment manolo-bob >"$TMP/mp-bob.yaml"
extract_resource "$MP" ConfigMap manolo-alice-pi >"$TMP/mp-config.yaml"
assert_not_contains "$TMP/mp-gw.yaml" "/etc/pi"
assert_not_contains "$TMP/mp-gw.yaml" "/etc/manolo-model"
assert_not_contains "$TMP/mp-gw.yaml" "manolo-alice-model"
assert_not_contains "$TMP/mp-bob.yaml" "/etc/pi"
assert_not_contains "$TMP/mp-bob.yaml" "/etc/manolo-model"
assert_not_contains "$TMP/mp-bob.yaml" "manolo-alice-model"
assert_contains "$TMP/mp-alice.yaml" "name: pi-config"
assert_contains "$TMP/mp-alice.yaml" "mountPath: /etc/pi/pi.json"
assert_contains "$TMP/mp-alice.yaml" "mountPath: /etc/pi/models.json"
assert_contains "$TMP/mp-alice.yaml" "subPath: pi.json"
assert_contains "$TMP/mp-alice.yaml" "subPath: models.json"
assert_contains "$TMP/mp-alice.yaml" "memory: 4Gi"
assert_contains "$TMP/mp-alice.yaml" "memory: 1Gi"
assert_contains "$TMP/mp-alice.yaml" "manolo.lanquarden.com/pi-config:"
assert_contains "$TMP/mp-alice.yaml" "name: manolo-alice-pi"
assert_contains "$TMP/mp-alice.yaml" "key: models.json"
assert_contains "$TMP/mp-alice.yaml" "path: models.json"
assert_contains "$TMP/mp-alice.yaml" "key: pi.json"
assert_contains "$TMP/mp-alice.yaml" "path: pi.json"
assert_contains "$TMP/mp-alice.yaml" "name: model-proxy"
assert_contains "$TMP/mp-alice.yaml" "mountPath: /etc/manolo-model"
assert_contains "$TMP/mp-alice.yaml" 'secretName: "manolo-alice-model"'
assert_contains "$TMP/mp-alice.yaml" "key: api-key"
assert_contains "$TMP/mp-alice.yaml" "path: api-key"
assert_count 3 "$TMP/mp-alice.yaml" "readOnly: true"
assert_not_contains "$TMP/mp-alice.yaml" "MANOLO_MODEL"
assert_contains "$TMP/mp-config.yaml" "$MP_MODELS_PREFIX"
assert_contains "$TMP/mp-config.yaml" '"off":"none"'
assert_contains "$TMP/mp-config.yaml" '"off":null'
assert_contains "$TMP/mp-config.yaml" '"contextWindow":1000000,"cost":{"cacheRead":0.003,"cacheWrite":0,"input":0.15,"output":0.6},"id":"opencode-go/deepseek-v4.1-flash","input":["text","image"],"maxTokens":384000,"name":"DeepSeek V4.1 Flash 1214","reasoning":true'
assert_contains "$TMP/mp-config.yaml" '"contextWindow":272000,"cost":{"cacheRead":0.4,"cacheWrite":10,"input":8,"output":40,"tiers":[{"cacheRead":0.8,"cacheWrite":20,"input":16,"inputTokensAbove":272000,"output":60}]},"id":"gpt-6.3-astra","input":["text","image"],"maxTokens":128000,"name":"GPT-6.3 Astra","reasoning":true'
assert_contains "$TMP/mp-config.yaml" '"contextWindow":272000,"cost":{"cacheRead":0.1,"cacheWrite":2.5,"input":2,"output":10,"tiers":[{"cacheRead":0.2,"cacheWrite":5,"input":4,"inputTokensAbove":272000,"output":15}]},"id":"gpt-6.2-sol","input":["text","image"],"maxTokens":128000,"name":"GPT-6.2 Sol","reasoning":true'
assert_contains "$TMP/mp-config.yaml" '"contextWindow":272000,"cost":{"cacheRead":0.01,"cacheWrite":0.125,"input":0.1,"output":0.5,"tiers":[{"cacheRead":0.02,"cacheWrite":0.25,"input":0.2,"inputTokensAbove":272000,"output":0.75}]},"id":"gpt-6-luna","input":["text","image"],"maxTokens":128000,"name":"GPT-6 Luna","reasoning":true'
assert_contains "$TMP/mp-config.yaml" '"contextWindow":1000000,"cost":{"cacheRead":0.26,"cacheWrite":0,"input":1.4,"output":4.4},"id":"glm-5.4","input":["text","image"],"maxTokens":131072,"name":"GLM-5.4","reasoning":true'
render_model_proxy --set 'homes[0].modelProxy.models={glm-5.4}' >"$TMP/glm.out"
assert_contains "$TMP/glm.out" '"thinking":"high"'
assert_contains "$TMP/mp-config.yaml" "$MP_PI_JSON"
assert_not_contains "$TMP/mp-config.yaml" '"plugins"'
assert_not_contains "$TMP/mp-config.yaml" '"deny"'
assert_not_contains "$TMP/mp-config.yaml" '"allow"'
assert_not_contains "$TMP/mp-config.yaml" '"make":"none"'
assert_not_contains "$TMP/mp-config.yaml" '"pi.providers.model-provider"'
assert_not_contains "$TMP/mp-config.yaml" "ops/pi.json"
assert_not_contains "$MP" "kind: Secret"

# Model files are subPath mounts, so roll only the affected home.
cat >"$TMP/model-proxy-changed.yaml" <<EOF
images:
  gateway:
    repository: $GW_REPO
    digest: "$GW_DIGEST"
    pullPolicy: IfNotPresent
  home:
    repository: $HOME_REPO
    digest: "$HOME_DIGEST"
    pullPolicy: IfNotPresent
homes:
  - id: alice
    secret: manolo-alice
    modelProxy:
      secret: manolo-alice-model
      models:
        - changed-first-model
        - a-second-model
  - id: bob
    secret: manolo-bob
EOF
render -f "$TMP/model-proxy-changed.yaml" >"$TMP/modelproxy-changed.out"
MPC="$TMP/modelproxy-changed.out"
[ "$(extract_resource "$MP" Deployment manolo-alice)" != "$(extract_resource "$MPC" Deployment manolo-alice)" ] \
  || fail "model list change did not refresh the affected home"
for name in manolo-gateway manolo-bob; do
  [ "$(extract_resource "$MP" Deployment "$name")" = "$(extract_resource "$MPC" Deployment "$name")" ] \
    || fail "modelProxy model change mutated $name Deployment/PodTemplate"
done
[ "$(extract_resource "$MP" ConfigMap manolo-alice-pi)" != "$(extract_resource "$MPC" ConfigMap manolo-alice-pi)" ] \
  || fail "modelProxy model change did not update the per-home ConfigMap"
assert_contains "$MPC" '"model":"changed-first-model"'
assert_contains "$MPC" '"models":[{"id":"changed-first-model"},{"id":"a-second-model"}]'

# Changing the model Secret name changes the home pod template only.
render_model_proxy --set homes[0].modelProxy.secret=manolo-alice-model-rotated >"$TMP/modelproxy-secret.out"
MPS="$TMP/modelproxy-secret.out"
[ "$(extract_resource "$MP" Deployment manolo-alice)" != "$(extract_resource "$MPS" Deployment manolo-alice)" ] \
  || fail "modelProxy secret change did not update alice Deployment"
[ "$(extract_resource "$MP" Deployment manolo-gateway)" = "$(extract_resource "$MPS" Deployment manolo-gateway)" ] \
  || fail "modelProxy secret change mutated gateway Deployment"
[ "$(extract_resource "$MP" Deployment manolo-bob)" = "$(extract_resource "$MPS" Deployment manolo-bob)" ] \
  || fail "modelProxy secret change mutated bob Deployment"
[ "$(extract_resource "$MP" ConfigMap manolo-alice-pi)" = "$(extract_resource "$MPS" ConfigMap manolo-alice-pi)" ] \
  || fail "modelProxy secret change mutated the projected config"
assert_contains "$MPS" 'secretName: "manolo-alice-model-rotated"'

# Rejection paths: fail closed on unsafe or incomplete values.
cat >"$TMP/empty-homes.yaml" <<EOF
homes: []
EOF
expect_fail empty-homes "homes|empty" -f "$TMP/two-homes.yaml" -f "$TMP/empty-homes.yaml"

cat >"$TMP/missing-home-secret.yaml" <<EOF
homes:
  - id: alice
EOF
expect_fail missing-home-secret "homes\\[0\\]\\.secret" -f "$TMP/two-homes.yaml" -f "$TMP/missing-home-secret.yaml"

cat >"$TMP/non-list-homes.yaml" <<EOF
homes: alice
EOF
expect_fail non-list-homes "homes must be a list" -f "$TMP/two-homes.yaml" -f "$TMP/non-list-homes.yaml"

expect_fail no-gateway-digest "images\\.gateway\\.digest" \
  -f "$TMP/two-homes.yaml" --set images.gateway.digest=""
expect_fail no-home-digest "images\\.home\\.digest" \
  -f "$TMP/two-homes.yaml" --set images.home.digest=""
expect_fail short-gateway-digest "images\\.gateway\\.digest" \
  -f "$TMP/two-homes.yaml" --set images.gateway.digest="@sha256:abcd"
expect_fail tag-home-digest "images\\.home\\.digest" \
  -f "$TMP/two-homes.yaml" --set images.home.digest="latest"
expect_fail empty-gateway-repository "images\\.gateway\\.repository" \
  -f "$TMP/two-homes.yaml" --set images.gateway.repository=""

expect_fail http-origin "origin" \
  -f "$TMP/two-homes.yaml" --set origin=http://manolo.lanquarden.com
expect_fail trailing-slash-origin "origin" \
  -f "$TMP/two-homes.yaml" --set origin=https://manolo.lanquarden.com/
expect_fail invalid-home-id "homes\\[0\\]\\.id|DNS label" \
  -f "$TMP/two-homes.yaml" --set 'homes[0].id=../alice'
expect_fail reserved-home-id "gateway|reserved" \
  -f "$TMP/two-homes.yaml" --set homes[0].id=gateway
expect_fail duplicate-home-id "duplicate home id" \
  -f "$TMP/two-homes.yaml" --set homes[1].id=alice
expect_fail duplicate-secret "independent Secret|duplicate secret" \
  -f "$TMP/two-homes.yaml" --set homes[1].secret=manolo-alice
expect_fail gateway-secret-reuse "separate Secret|gateway" \
  -f "$TMP/two-homes.yaml" --set homes[0].secret=manolo-gateway

expect_fail pinned-without-digest "pinned|digest" \
  -f "$TMP/two-homes.yaml" --set homes[0].updates.channel=pinned
expect_fail pinned-bad-digest "digest" \
  -f "$TMP/two-homes.yaml" --set homes[0].updates.channel=pinned --set homes[0].updates.digest=sha256:abcd
expect_fail digest-on-stable "pinned" \
  -f "$TMP/two-homes.yaml" --set homes[0].updates.digest="$PINNED_DIGEST"
expect_fail invalid-channel "channel" \
  -f "$TMP/two-homes.yaml" --set homes[0].updates.channel=nightly
expect_fail invalid-interval "intervalSeconds" \
  -f "$TMP/two-homes.yaml" --set updates.enabled=true --set updates.intervalSeconds=29
expect_fail excessive-interval "intervalSeconds" \
  -f "$TMP/two-homes.yaml" --set updates.enabled=true --set updates.intervalSeconds=86401
expect_fail invalid-grants "grants" \
  -f "$TMP/two-homes.yaml" --set homes[0].updates.grants.manolo.home=checkpoints

expect_fail model-proxy-not-map "modelProxy must be a mapping" \
  -f "$TMP/two-homes.yaml" --set homes[0].modelProxy=alice
cat >"$TMP/model-proxy-missing-secret.yaml" <<EOF
homes:
  - id: alice
    secret: manolo-alice
    modelProxy:
      models: [m]
EOF
expect_fail model-proxy-missing-secret "modelProxy\\.secret" \
  -f "$TMP/two-homes.yaml" -f "$TMP/model-proxy-missing-secret.yaml"
expect_fail model-proxy-bad-secret "modelProxy\\.secret" \
  -f "$TMP/model-proxy.yaml" --set homes[0].modelProxy.secret=../bad
expect_fail model-proxy-gateway-secret "separate Secret from the gateway" \
  -f "$TMP/model-proxy.yaml" --set homes[0].modelProxy.secret=manolo-gateway
expect_fail model-proxy-home-secret "separate Secret from its home Secret" \
  -f "$TMP/model-proxy.yaml" --set homes[0].modelProxy.secret=manolo-alice
expect_fail model-proxy-other-home-secret "separate Secret from every modelProxy Secret" \
  -f "$TMP/model-proxy.yaml" --set homes[0].modelProxy.secret=manolo-bob
cat >"$TMP/model-proxy-duplicate-secret.yaml" <<EOF
homes:
  - id: alice
    secret: manolo-alice
    modelProxy:
      secret: shared-model
      models: [m]
  - id: bob
    secret: manolo-bob
    modelProxy:
      secret: shared-model
      models: [m]
EOF
expect_fail model-proxy-duplicate-secret "duplicate secret" \
  -f "$TMP/two-homes.yaml" -f "$TMP/model-proxy-duplicate-secret.yaml"
cat >"$TMP/model-proxy-missing-models.yaml" <<EOF
homes:
  - id: alice
    secret: manolo-alice
    modelProxy:
      secret: manolo-alice-model
EOF
expect_fail model-proxy-missing-models "modelProxy\\.models" \
  -f "$TMP/two-homes.yaml" -f "$TMP/model-proxy-missing-models.yaml"
expect_fail model-proxy-empty-models "modelProxy\\.models" \
  -f "$TMP/model-proxy.yaml" --set 'homes[0].modelProxy.models={}'
expect_fail model-proxy-bad-model-type "modelProxy\\.models\\[0\\]" \
  -f "$TMP/model-proxy.yaml" --set homes[0].modelProxy.models[0]=123
expect_fail model-proxy-bad-model-space "modelProxy\\.models\\[0\\]" \
  -f "$TMP/model-proxy.yaml" --set 'homes[0].modelProxy.models[0]=bad model'
expect_fail model-proxy-duplicate-model "duplicate model" \
  -f "$TMP/model-proxy.yaml" --set 'homes[0].modelProxy.models={same,same}'

echo "PASS: helm/manolo renders split images, independent pod templates, home-only updates, per-home model proxy config and rejections"
