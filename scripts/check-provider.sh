#!/usr/bin/env bash
# Prove the chart's per-home /etc/pi/models.json and /etc/manolo-model/api-key
# load in the real home image. Runs offline in rootless Podman with a local mock
# HTTP fixture standing in for the in-cluster model proxy.
set -euo pipefail

usage() {
  printf 'Usage: bash scripts/check-provider.sh [home-image]\n'
}

case ${1-} in
  -h|--help) usage; exit 0 ;;
esac
if (($# > 1)); then
  usage >&2
  exit 2
fi

for cmd in podman helm awk mktemp od tr chmod mkdir cat; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "missing dependency: $cmd" >&2
    exit 2
  }
done

image=${1:-localhost/manolo-home:check}
if ! podman image exists "$image" >/dev/null 2>&1; then
  echo "missing image: $image (build with: podman build --target home -t $image .)" >&2
  exit 2
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
container="manolo-provider-check-$$"
cleanup() {
  podman rm -f "$container" >/dev/null 2>&1 || true
  podman unshare rm -rf "$TMP" >/dev/null 2>&1 || rm -rf "$TMP" >/dev/null 2>&1 || true
}
trap cleanup EXIT

mkdir -p "$TMP/home" "$TMP/etc-pi" "$TMP/model" "$TMP/scripts" "$TMP/out"

# Render the chart's real per-home config and extract the projected files.
cat >"$TMP/values.yaml" <<'EOF'
images:
  gateway:
    repository: ghcr.io/lanquarden/manolo-gateway
    digest: "@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  home:
    repository: ghcr.io/lanquarden/manolo-home
    digest: "@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
homes:
  - id: check
    secret: manolo-check
    modelProxy:
      secret: manolo-check-model
      models:
        - z-first-model
        - a-second-model
EOF
helm template manolo "$repo_root/helm/manolo" --namespace ai \
  -f "$TMP/values.yaml" --show-only templates/homes.yaml >"$TMP/homes.yaml"

extract_config_key() {
  local key=$1 out=$2
  awk -v line="  $key: |" '
    $0 == line { on = 1; next }
    on && /^    / { sub(/^    /, ""); print; next }
    on { on = 0 }
  ' "$TMP/homes.yaml" >"$out"
  [ -s "$out" ] || {
    echo "chart render did not project $key" >&2
    exit 1
  }
}
extract_config_key models.json "$TMP/etc-pi/models.json"
extract_config_key pi.json "$TMP/etc-pi/pi.json"

export MANOLO_HOME_KEY="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
api_key="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
[ "${#api_key}" -ge 48 ] || { echo "failed to generate disposable API key" >&2; exit 1; }
printf '%s' "$api_key" >"$TMP/model/api-key"

cat >"$TMP/scripts/mock.mjs" <<'JS'
import http from "node:http";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const key = readFileSync('/etc/manolo-model/api-key', 'utf8').trim();

const log = "/out/requests.jsonl";
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  appendFileSync(log, JSON.stringify({
    method: req.method,
    url: req.url,
    authenticated: req.headers.authorization === `Bearer ${key}`,
    model: body && JSON.parse(body).model,
  }) + "\n");
  if (req.method === "POST" && req.url === "/v1/decisions") {
    const parsed = JSON.parse(body);
    if (parsed.model !== 'opencode-go/jev-1.16' || parsed.input !== '{"n":1}' || parsed.questions[0]?.type !== 'predicate' ||
        req.headers.authorization !== `Bearer ${key}`) return res.writeHead(400).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ answers: [{ name: 'positive', type: 'predicate', probability: 0.875 }] }));
    return;
  }
  if (req.method === "GET" && req.url.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "z-first-model" }, { id: "a-second-model" }] }));
    return;
  }
  if (req.method === "POST" && req.url.endsWith("/chat/completions")) {
    const parsed = JSON.parse(body || "{}");
    const model = parsed.model ?? "z-first-model";
    const id = "chatcmpl-provider-check";
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const results = parsed.messages.filter(message => message.role === "tool");
      if (results.some(m => m.tool_call_id === 'call_jev' && JSON.stringify(m.content).includes('0.875'))) writeFileSync('/out/classified', 'ok');
      if (!results.length || (results.length === 1 && !process.env.DECISIONS_ONLY)) {
        // Make the actual stock agent shell prove what survives both launchers.
        const command = `set -eu
          test -z "\${MANOLO_HOME_KEY-}\${GH_TOKEN-}\${GIT_CONFIG_GLOBAL-}"
          gh --version >/dev/null
          mise --version >/dev/null
          test "$(shims-check)" = available
          cd "$(mktemp -d)"
          git init -q
          git commit -qm test --allow-empty
          # Leave an interrupted tool's grandchild for PID 1, not the next session.
          sh -c 'sleep 60 </dev/null >/dev/null 2>&1 & echo $! >/out/tool-pid; kill -TERM $$' || :
          git log -1 --format='%an <%ae>%n%cn <%ce>' >/out/git-ident`;
        const code = `const providers = await tools.pi__providers__model_provider__models({});
          const ids = providers.flatMap(p => p.models.map(m => m.model)).sort();
          if (ids.join(',') !== 'a-second-model,z-first-model') throw Error('Unexpected chat catalog');
          return await tools.manolo__decisions__classify({state:{n:1},questions:{
            positive:{type:'bool',instructions:'Positive?',criteria:{true:'Yes',false:'No'}}}})`;
        const tool = !results.length
          ? { index: 0, id: 'call_jev', type: 'function', function: { name: 'codemode', arguments: JSON.stringify({ code }) } }
          : { index: 0, id: 'call_git', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } };
        for (const [delta, finish_reason] of [[{ role: "assistant", tool_calls: [tool] }, null], [{}, "tool_calls"]]) {
          res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id,
        object: "chat.completion",
        created: 1,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    }
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});
server.listen(8317, "127.0.0.1");
JS

chmod 755 "$TMP/etc-pi" "$TMP/model" "$TMP/scripts"
chmod 644 "$TMP/etc-pi/models.json" "$TMP/etc-pi/pi.json" "$TMP/model/api-key" "$TMP/scripts/mock.mjs"
# Kubernetes projects each data file via a ..data symlink, not a regular file.
for dir in "$TMP/etc-pi" "$TMP/model"; do
  mkdir -m 755 "$dir/..revision"
  ln -s ..revision "$dir/..data"
  for file in "$dir"/*; do
    mv "$file" "$dir/..revision/"
    ln -s "..data/${file##*/}" "$file"
  done
done
mkdir -p "$TMP/home/.local/share/mise/shims"
printf '%s\n' '#!/bin/sh' 'echo available' >"$TMP/home/.local/share/mise/shims/shims-check"
chmod +x "$TMP/home/.local/share/mise/shims/shims-check"
mkdir -p "$TMP/home/.config/pi/server/default/plugins"
cp -R "$repo_root/decisions/plugin" "$TMP/home/.config/pi/server/default/plugins/manolo.decisions"
podman unshare chown -R 10001:10001 "$TMP/home" "$TMP/out"

podman run -d --name "$container" \
  --network none \
  --user 10001:10001 \
  --read-only \
  --tmpfs /tmp:mode=1777 \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  --add-host model-proxy.ai.svc.cluster.local:127.0.0.1 \
  -e MANOLO_HOME_KEY -e DECISIONS_ONLY="${DECISIONS_ONLY:-}" \
  -e GIT_AUTHOR_NAME='Example Author' -e GIT_AUTHOR_EMAIL=author@example.test \
  -e GIT_COMMITTER_NAME='Example Committer' -e GIT_COMMITTER_EMAIL=committer@example.test \
  -e GH_TOKEN=not-a-credential -e GIT_CONFIG_GLOBAL=/dev/null \
  -v "$TMP/home:/home/roam:rw" \
  -v "$TMP/etc-pi/..revision/models.json:/etc/pi/models.json:ro" \
  -v "$TMP/etc-pi/..revision/pi.json:/etc/pi/pi.json:ro" \
  -v "$TMP/model:/etc/manolo-model:ro" \
  -v "$TMP/scripts:/scripts:ro" \
  -v "$TMP/out:/out:rw" \
  "$image" /bin/sh -c 'node /scripts/mock.mjs & exec node /opt/manolo/runtime/home.mjs' >/dev/null

if ! podman exec -i "$container" node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createHost, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { WebSocket } from "ws";
import { idOf, ThingKindsView, ThingsList, Workspace } from "@earendil-works/pi-roam/v1";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { AgentConversation, ROOT_MAIN, SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";

const { ModelProviderModels } = await import("/opt/manolo/node_modules/@earendil-works/pi-roam/dist/plugins/providers/own.js");
const apiKey = (await readFile("/etc/manolo-model/api-key", "utf8")).trim();
assert.ok(apiKey.length >= 32, "mounted api-key is empty or short");

const proxy = "http://127.0.0.1:8080";
for (let i = 0; i < 300; i++) {
  if ((await fetch(proxy + "/__roam_proxy/readyz").catch(() => null))?.ok) break;
  await delay(200);
}
assert.equal((await fetch(proxy + "/__roam_proxy/readyz")).status, 200, "home proxy did not become ready");
const session = await fetch(proxy + "/__manolo/session", {
  method: "POST",
  headers: { "x-manolo-key": process.env.MANOLO_HOME_KEY },
});
assert.equal(session.status, 200, "owner session mint failed");
const { token } = await session.json();

const ws = new WebSocket("ws://127.0.0.1:8799/chord", { headers: { authorization: `Bearer ${token}` } });
const client = createHost({ onError: (error) => console.error("client:", error) });
client.connect(webSocketLink(ws), { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
await client.load([], BACKGROUND_CONTEXT);
const ctx = BACKGROUND_CONTEXT;

// The mounted device policy keeps owners unrestricted: no provider kind is refused and they can still make one.
const kinds = await client.get(ThingKindsView, {}, ctx);
const refused = Object.keys(kinds.policies.value).filter((kind) => kind.includes("provider"));
assert.deepEqual(refused, [], `device policy restricts model providers: ${refused.join(", ")}`);
assert.ok(kinds.kinds.value["pi.providers.compatible"]?.make, "compatible provider kind is not makeable");
const pi = await client.get(Workspace, { workspace: "" }, ctx);
const piId = pi.info.value.workspace;
assert.ok(pi.makes.value.includes("pi.providers.compatible"), "owners cannot make compatible providers");
assert.ok(pi.makes.value.includes("pi.providers.openai"), "owners cannot make built-in providers");
console.log("PASS mounted policy keeps owners unrestricted for model providers");

// The real server loaded the provider and both configured models from /etc/pi/models.json.
const models = await client.get(SessionModels, { workspace: piId, agents: "new" }, ctx);
let listed;
for (let i = 0; i < 60; i++) {
  const watch = await models.listed.watch(ctx);
  listed = watch.value.rows;
  await watch.stop();
  if (listed.length > 0) break;
  await delay(250);
}
assert.equal(listed.length, 1, `expected one listed provider, got ${listed.length}`);
const provider = listed[0];
assert.equal(provider.name, "manolo-model-proxy");
assert.equal(provider.at, 0);
const account = await client.get(ModelProviderModels, { provider: provider.provider }, ctx);
const modelWatch = await account.models.watch(ctx);
const rows = modelWatch.value.rows;
await modelWatch.stop();
assert.deepEqual(rows.map((row) => row.model).sort(), ["a-second-model", "z-first-model"]);
console.log("PASS models.json loaded the OpenAI-compatible provider and its models");

// The first listed model is the default even though model rows sort by display name.
const defaultsList = await client.get(ThingsList, { workspace: "", kind: "pi.sessions.defaults", from: "" }, ctx);
const listWatch = await defaultsList.list.watch(ctx);
const row = listWatch.value.rows.findLast((each) => !each.hidden);
await listWatch.stop();
assert.ok(row, "session defaults thing not found");
const defaultsThing = idOf(SessionDefaultsKind, row);
const defaults = await client.get(SessionDefaultsKind.contract, { workspace: piId, thing: defaultsThing }, ctx);
for (let i = 0; i < 60; i++) {
  const model = defaults.defaults.value.model;
  if (model?.provider === provider.provider && model?.model === "z-first-model" && model?.thinking === "medium") break;
  await delay(250);
}
assert.deepEqual(defaults.defaults.value.model, {
  provider: provider.provider,
  model: "z-first-model",
  thinking: "medium",
});
console.log("PASS first configured model is the default session model");

// A new session with no explicit model sends a request to the mock proxy with the mounted key.
const made = await pi.makeWorkspace({
  kind: "pi.sessions.session",
  name: "Provider check",
  input: { shared: false, location: null },
}, ctx);
const conversation = await client.get(AgentConversation, {
  session: made.workspace,
  conversation: ROOT_MAIN,
}, ctx);
await conversation.submit({
  parts: ["Reply with ok."],
  whenBusy: "followUp",
  requestId: "provider-check-1",
}, ctx);

let matched;
for (let i = 0; i < 120 && matched === undefined; i++) {
  let text = "";
  try {
    text = await readFile("/out/requests.jsonl", "utf8");
  } catch {
    // fixture has not written a request yet
  }
  for (const line of text.split("\n").filter(Boolean)) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      continue;
    }
    if (request.method !== "POST" || !request.url.endsWith("/v1/chat/completions")) continue;
    if (request.authenticated && request.model === "z-first-model") {
      matched = request;
      break;
    }
  }
  if (matched === undefined) await delay(250);
}
assert.ok(matched, "no chat completion reached the local mock with the mounted api-key and default model");
for (let i = 0; i < 80; i++) {
  if (await readFile('/out/classified', 'utf8').catch(() => '')) break;
  await delay(250);
}
assert.equal(await readFile('/out/classified', 'utf8'), 'ok');
console.log('PASS stock worker called Jev via codemode and received the mock Decisions answer');
if (!process.env.DECISIONS_ONLY) {
  for (let i = 0; i < 80; i++) {
    if (await readFile("/out/git-ident", "utf8").catch(() => "")) break;
    await delay(250);
  }
  assert.equal(await readFile("/out/git-ident", "utf8"), "Example Author <author@example.test>\nExample Committer <committer@example.test>\n");
  console.log("PASS agent bash used gh, mise, PVC shims and both Git identities without inheriting launcher credentials");
}
await client.close(ctx);
if (!process.env.DECISIONS_ONLY) {
  const { existsSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const tool = Number(await readFile('/out/tool-pid', 'utf8'));
  assert.ok(Number.isInteger(tool) && tool > 1);
  assert.match(await readFile(`/proc/${tool}/status`, 'utf8'), /^PPid:\s+1$/m);
  process.kill(tool, 'SIGTERM');
  const processes = execFileSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
  const worker = processes.match(/^\s*(\d+) .*\/pi-roam\/dist\/worker\.js$/m);
  assert.ok(worker, 'expected a stock session worker');
  process.kill(Number(worker[1]), 'SIGKILL');
  for (const pid of [tool, worker[1]]) {
    for (let i = 0; i < 50 && existsSync(`/proc/${pid}`); i++) await delay(100);
    assert.ok(!existsSync(`/proc/${pid}`), 'interrupted process was not reaped');
  }
  assert.ok((await fetch(proxy + '/__roam_proxy/readyz')).ok);
  console.log('PASS interrupted agent tool and killed stock worker were reaped; home still ready');
}
console.log("PASS real provider resolved !cat /etc/manolo-model/api-key and called the mock proxy");
JS
then
  echo "provider check failed; container logs:" >&2
  podman logs "$container" >&2 || true
  exit 1
fi

[ -s "$TMP/out/requests.jsonl" ] || { echo "mock fixture recorded no requests" >&2; exit 1; }
echo "PASS scripts/check-provider.sh: mounted configuration, default model, mounted key and mock HTTP request verified offline"
