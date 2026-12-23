#!/usr/bin/env bash
# Offline render checks for helm/manolo.
# Dependencies: bash, helm, grep, mktemp (coreutils). No cluster, network, yq, jq or Python.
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

DIGEST="@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
REPO="ghcr.io/lanquarden/manolo"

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
image:
  repository: $REPO
  digest: "$DIGEST"
homes:
  - id: alice
    secret: manolo-alice
  - id: bob
    secret: manolo-bob
EOF

render -f "$TMP/two-homes.yaml" >"$TMP/two-homes.out"

OUT="$TMP/two-homes.out"

assert_contains "$OUT" "helm.sh/chart: manolo-0.2.0"
assert_contains "$OUT" "name: manolo-gateway"
assert_contains "$OUT" "name: manolo-alice"
assert_contains "$OUT" "name: manolo-bob"

assert_count 3 "$OUT" "kind: Deployment"
assert_count 3 "$OUT" "kind: Service"
assert_count 2 "$OUT" "kind: PersistentVolumeClaim"
assert_count 2 "$OUT" "kind: NetworkPolicy"
assert_count 10 "$OUT" "  namespace: ai"

# No routes, OIDC policies, ingress, or Secret objects are baked into the chart.
assert_not_contains "$OUT" "kind: HTTPRoute"
assert_not_contains "$OUT" "kind: SecurityPolicy"
assert_not_contains "$OUT" "kind: Ingress"
assert_not_contains "$OUT" "kind: Secret"
assert_not_contains "$OUT" "MANOLO_DEMO"
assert_not_contains "$OUT" "fixture"

# Shared immutable image, commands and probes.
assert_count 3 "$OUT" "$REPO@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
assert_count 3 "$OUT" "workingDir: /opt/manolo"
assert_count 1 "$OUT" "- gateway/server.mjs"
assert_count 2 "$OUT" "- runtime/home.mjs"
assert_count 2 "$OUT" "path: /healthz"
assert_count 2 "$OUT" "path: /__roam_proxy/healthz"
assert_count 2 "$OUT" "path: /__roam_proxy/readyz"
assert_count 2 "$OUT" "type: Recreate"

# Gateway defaults and secret references.
assert_contains "$OUT" "- name: MANOLO_ORIGIN"
assert_contains "$OUT" 'value: "https://manolo.lanquarden.com"'
assert_contains "$OUT" "- name: GOOGLE_CLIENT_ID"
assert_contains "$OUT" "key: client-id"
assert_contains "$OUT" "- name: MANOLO_HOMES"
assert_contains "$OUT" "key: homes.json"
assert_count 2 "$OUT" 'name: "manolo-gateway"'

# Per-home wiring: HOME, key reference and independent mounted PVC.
assert_count 3 "$OUT" "- name: HOME"
assert_count 3 "$OUT" "value: /home/roam"
assert_count 2 "$OUT" "- name: MANOLO_HOME_KEY"
assert_count 2 "$OUT" "key: home-key"
assert_count 1 "$OUT" 'name: "manolo-alice"'
assert_count 1 "$OUT" 'name: "manolo-bob"'
assert_count 2 "$OUT" "mountPath: /home/roam"
assert_count 3 "$OUT" "mountPath: /tmp"
assert_count 3 "$OUT" "emptyDir: {}"
assert_count 2 "$OUT" "persistentVolumeClaim:"
assert_count 1 "$OUT" "claimName: manolo-alice-home"
assert_count 1 "$OUT" "claimName: manolo-bob-home"
assert_count 2 "$OUT" "helm.sh/resource-policy: keep"
assert_count 2 "$OUT" "storageClassName: \"longhorn\""
assert_count 2 "$OUT" "storage: \"10Gi\""

# Hardening for every pod/container.
assert_count 3 "$OUT" "automountServiceAccountToken: false"
assert_count 3 "$OUT" "runAsUser: 10001"
assert_count 3 "$OUT" "runAsGroup: 10001"
assert_count 3 "$OUT" "readOnlyRootFilesystem: true"
assert_count 3 "$OUT" "allowPrivilegeEscalation: false"

# Network boundaries: Envoy internal selectors, DNS, model-proxy, external HTTPS.
assert_count 2 "$OUT" "kind: NetworkPolicy"
assert_count 1 "$OUT" "gateway.envoyproxy.io/owning-gateway-name: envoy-internal"
assert_count 1 "$OUT" "gateway.envoyproxy.io/owning-gateway-namespace: network"
assert_count 1 "$OUT" "kubernetes.io/metadata.name: network"
assert_contains "$OUT" "kubernetes.io/metadata.name: kube-system"
assert_contains "$OUT" "k8s-app: kube-dns"
assert_contains "$OUT" "kubernetes.io/metadata.name: ai"
assert_contains "$OUT" "app.kubernetes.io/name: model-proxy"
assert_contains "$OUT" "port: 8317"
assert_contains "$OUT" "cidr: 0.0.0.0/0"
assert_contains "$OUT" "- 172.16.0.0/12"
assert_contains "$OUT" "port: 443"

# Homes policy selects all homes but ingress only from the gateway, not peers.
awk 'BEGIN{RS="---"} /  name: manolo-homes/ {print}' "$OUT" >"$TMP/homes-policy.yaml"
assert_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/component: home"
assert_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/name: manolo-gateway"
assert_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/name: model-proxy"
assert_not_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/name: manolo-alice"
assert_not_contains "$TMP/homes-policy.yaml" "app.kubernetes.io/name: manolo-bob"

# Rejection paths: fail closed on unsafe or incomplete values.
cat >"$TMP/empty-homes.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
homes: []
EOF
expect_fail empty-homes "homes|empty" -f "$TMP/empty-homes.yaml"

cat >"$TMP/no-repository.yaml" <<EOF
image:
  digest: "$DIGEST"
homes:
  - id: alice
    secret: manolo-alice
EOF
expect_fail no-repository "image.repository" -f "$TMP/no-repository.yaml"

cat >"$TMP/no-digest.yaml" <<EOF
image:
  repository: $REPO
homes:
  - id: alice
    secret: manolo-alice
EOF
expect_fail no-digest "image.digest" -f "$TMP/no-digest.yaml"

cat >"$TMP/short-digest.yaml" <<EOF
image:
  repository: $REPO
  digest: "@sha256:abcd"
homes:
  - id: alice
    secret: manolo-alice
EOF
expect_fail short-digest "image.digest" -f "$TMP/short-digest.yaml"

cat >"$TMP/tag-digest.yaml" <<EOF
image:
  repository: $REPO
  digest: "latest"
homes:
  - id: alice
    secret: manolo-alice
EOF
expect_fail tag-digest "image.digest" -f "$TMP/tag-digest.yaml"

cat >"$TMP/http-origin.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
origin: http://manolo.lanquarden.com
homes:
  - id: alice
    secret: manolo-alice
EOF
expect_fail http-origin "origin" -f "$TMP/http-origin.yaml"

cat >"$TMP/trailing-slash-origin.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
origin: https://manolo.lanquarden.com/
homes:
  - id: alice
    secret: manolo-alice
EOF
expect_fail trailing-slash-origin "origin" -f "$TMP/trailing-slash-origin.yaml"

cat >"$TMP/invalid-home-id.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
homes:
  - id: ../alice
    secret: manolo-alice
EOF
expect_fail invalid-home-id "homes\\[0\\]\\.id|DNS label" -f "$TMP/invalid-home-id.yaml"

cat >"$TMP/reserved-home-id.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
homes:
  - id: gateway
    secret: manolo-alice
EOF
expect_fail reserved-home-id "gateway|reserved" -f "$TMP/reserved-home-id.yaml"

cat >"$TMP/duplicate-home-id.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
homes:
  - id: alice
    secret: manolo-alice
  - id: alice
    secret: manolo-alice-two
EOF
expect_fail duplicate-home-id "duplicate home id" -f "$TMP/duplicate-home-id.yaml"

cat >"$TMP/duplicate-secret.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
homes:
  - id: alice
    secret: manolo-shared
  - id: bob
    secret: manolo-shared
EOF
expect_fail duplicate-secret "independent Secret|duplicate secret" -f "$TMP/duplicate-secret.yaml"

cat >"$TMP/missing-home-secret.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
homes:
  - id: alice
EOF
expect_fail missing-home-secret "homes\\[0\\]\\.secret" -f "$TMP/missing-home-secret.yaml"

cat >"$TMP/gateway-secret-reuse.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
homes:
  - id: alice
    secret: manolo-gateway
EOF
expect_fail gateway-secret-reuse "separate Secret|gateway" -f "$TMP/gateway-secret-reuse.yaml"

cat >"$TMP/non-list-homes.yaml" <<EOF
image:
  repository: $REPO
  digest: "$DIGEST"
homes: alice
EOF
expect_fail non-list-homes "homes must be a list" -f "$TMP/non-list-homes.yaml"

echo "PASS: helm/manolo renders two homes and rejects invalid/empty configurations"
