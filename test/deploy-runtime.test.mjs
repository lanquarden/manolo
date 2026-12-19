import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Stage 7b of slice S1 (docs/relay-split.md §11): the chart has to deploy the split, not only the image that implements it.
// What is checked here is the env and secret contract each component is started with, the read-only mount a Device API
// ceiling arrives on, that no signing key reaches a worker, and that the pre-existing duplicate `manolo-runtimes` Service
// is gone. `helm template` is the renderer, because the repo's deploy tests already use it; where it is missing the file
// skips rather than passing silently.
const chart = new URL('../archive/pi/helm/manolo', import.meta.url).pathname;
const helm = spawnSync('helm', ['version', '--short'], { encoding: 'utf8' });
const missingHelm = helm.error?.code === 'ENOENT';
const digest = letter => `example.com/manolo@sha256:${letter.repeat(64)}`;
// A real Ed25519 public JWK, and the private one only as material the chart must refuse to render.
const PUBLIC_X = '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo';
const publicKey = { kty: 'OKP', crv: 'Ed25519', x: PUBLIC_X };
const base = {
  relayImage: digest('a'),
  admissionKid: 'fixture-1',
  admissionPublicKeys: { 'fixture-1': publicKey },
  agents: {
    primary: {
      image: digest('b'), secret: 'manolo-primary', tokenEnv: 'MANOLO_PRIMARY_TOKEN', fixture: true,
      owners: ['owner', 'telegram:101'],
    },
    canary: {
      image: digest('c'), secret: 'manolo-canary', tokenEnv: 'MANOLO_CANARY_TOKEN', fixture: true,
      owners: ['tester', 'device:tablet'], deviceConfig: { configMap: 'manolo-device-grants' },
    },
  },
};

async function render(t, overrides) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-helm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const values = join(dir, 'values.json');
  await writeFile(values, JSON.stringify(overrides));
  const result = spawnSync('helm', ['template', 't', chart, '-f', values], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

// One rendered document per chunk, so an assertion can name the workload that carries an env var instead of finding it
// somewhere in the output. The chart writes one resource per `---`, which is enough to tell a relay from a worker.
function documents(stdout) {
  return stdout.split(/^---$/m).map(chunk => chunk.trim()).filter(Boolean);
}

function workload(stdout, name) {
  const match = documents(stdout).filter(chunk =>
    /^kind: Deployment$/m.test(chunk) && new RegExp(`^  name: ${name}$`, 'm').test(chunk));
  assert.equal(match.length, 1, `exactly one Deployment named ${name}`);
  return match[0];
}

// An env var's value as the manifest spells it. The chart always emits a quoted scalar, so the value is read the way the
// kubelet will read it, and a JSON-valued variable is then parsed by the caller instead of by string surgery here.
const env = (manifest, name) => {
  const quoted = new RegExp(`- \\{name: ${name}, value: (.*)\\}$`, 'm').exec(manifest)?.[1];
  return quoted === undefined ? undefined : JSON.parse(quoted);
};

test('workspace verification key goes only to the relay and supervised workers', {
  skip: missingHelm && 'helm unavailable', timeout: 60_000,
}, async t => {
  const values = { ...base, agents: { ...base.agents, canary: { ...base.agents.canary, inPlaceUpdates: true } } };
  const result = await render(t, { ...values, workspacePublicKey: PUBLIC_X });
  assert.equal(result.status, 0, result.stderr);
  for (const name of ['manolo-relay', 'manolo-canary']) {
    assert.equal(env(workload(result.stdout, name), 'MANOLO_WORKSPACE_PUBLIC_KEY'), PUBLIC_X);
  }
  assert.equal(env(workload(result.stdout, 'manolo-primary'), 'MANOLO_WORKSPACE_PUBLIC_KEY'), undefined);
  const invalid = await render(t, { ...values, workspacePublicKey: 'private-key-pem-is-not-a-public-key' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /workspacePublicKey must be an Ed25519 public JWK x value/);
});

test('the chart deploys the split: admission keys, owners, runtime host and the device ceiling', {
  skip: missingHelm && 'helm unavailable', timeout: 60_000,
}, async t => {
  const rendered = await render(t, { ...base, runtimeAgent: 'primary', runtimeIngressFrom: [{ podSelector: { matchLabels: { app: 'companion' } } }] });
  assert.equal(rendered.status, 0, rendered.stderr);

  // The relay holds the signing key, so it is the one workload given a kid - and the private half never appears in values
  // at all: it arrives through the existing Secret reference, which is the only pattern the chart uses for secrets.
  const relay = workload(rendered.stdout, 'manolo-relay');
  assert.equal(env(relay, 'MANOLO_ADMISSION_KID'), 'fixture-1');
  assert.doesNotMatch(rendered.stdout, /MANOLO_ADMISSION_PRIVATE_KEY/);
  assert.match(relay, /envFrom:\n\s+- secretRef: \{name: manolo-relay\}/);
  assert.equal(env(relay, 'MANOLO_RUNTIME_AGENT'), 'primary');

  // Both workers get the published half and only the principals they act for - never another agent's.
  const primary = workload(rendered.stdout, 'manolo-primary');
  const canary = workload(rendered.stdout, 'manolo-canary');
  for (const worker of [primary, canary]) {
    const published = JSON.parse(env(worker, 'MANOLO_ADMISSION_PUBLIC_KEYS'));
    // A worker with signing material could mint admission for any owner, which is the hole the asymmetric token closes.
    for (const [kid, jwk] of Object.entries(published)) {
      assert.equal(kid, 'fixture-1');
      assert.deepEqual(jwk, publicKey);
      assert.equal(Object.hasOwn(jwk, 'd'), false, 'a worker is never given a private JWK');
    }
    assert.doesNotMatch(worker, /"d":/, 'no private key material in a worker manifest');
  }
  assert.equal(env(primary, 'MANOLO_OWNERS'), 'owner,telegram:101');
  assert.equal(env(canary, 'MANOLO_OWNERS'), 'tester,device:tablet');
  // The runtime agent is the worker that serves the runtime surface, and only that one.
  assert.equal(env(primary, 'MANOLO_RUNTIME_AGENT'), 'primary');
  assert.equal(env(canary, 'MANOLO_RUNTIME_AGENT'), undefined);
  // Command execution is gated off by default (docs/relay-split.md §13.16), and the manifest says so rather than leaving
  // an operator to infer it from an absent variable. Only the runtime agent is given the gate at all.
  assert.equal(env(primary, 'MANOLO_RUNTIME_EXEC'), 'off');
  assert.equal(env(canary, 'MANOLO_RUNTIME_EXEC'), undefined);
  const enabled = await render(t, {
    ...base, runtimeAgent: 'primary', runtimeIngressFrom: [{ podSelector: { matchLabels: { app: 'companion' } } }], runtimeExec: 'on',
  });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(env(workload(enabled.stdout, 'manolo-primary'), 'MANOLO_RUNTIME_EXEC'), 'on');
  assert.equal(env(workload(enabled.stdout, 'manolo-canary'), 'MANOLO_RUNTIME_EXEC'), undefined);

  // The Device API ceiling is one mounted document on the agent that serves it, read-only, and nowhere else.
  assert.equal(env(canary, 'MANOLO_DEVICE_CONFIG'), '/devices/devices.json');
  assert.equal(env(primary, 'MANOLO_DEVICE_CONFIG'), undefined);
  assert.match(canary, /- \{name: devices, mountPath: \/devices, readOnly: true\}/);
  assert.match(canary, /configMap: \{name: "manolo-device-grants", items: \[\{key: "devices.json", path: "devices.json"\}\]\}/);
  assert.doesNotMatch(primary, /mountPath: \/devices/);

  // Secret-sourced ceilings and a renamed key render the path the worker is told to read.
  const secret = await render(t, {
    ...base,
    agents: { ...base.agents, canary: { ...base.agents.canary, deviceConfig: { secret: 'device-grants', key: 'grants.json' } } },
  });
  assert.equal(secret.status, 0, secret.stderr);
  assert.equal(env(workload(secret.stdout, 'manolo-canary'), 'MANOLO_DEVICE_CONFIG'), '/devices/grants.json');
  assert.match(workload(secret.stdout, 'manolo-canary'), /secret: \{secretName: "device-grants", items: \[\{key: "grants.json", path: "grants.json"\}\]\}/);

  // An agent that serves no device routes says nothing at all, which is the fail-closed default.
  const none = await render(t, {
    ...base,
    agents: {
      primary: { ...base.agents.primary },
      canary: { ...base.agents.canary, deviceConfig: {} },
    },
  });
  assert.equal(none.status, 0, none.stderr);
  assert.doesNotMatch(none.stdout, /MANOLO_DEVICE_CONFIG/);
  assert.doesNotMatch(none.stdout, /MANOLO_RUNTIME_AGENT/);
});

test('in-place supervision is opt-in per worker and unavailable on the paired runtime worker', {
  skip: missingHelm && 'helm unavailable', timeout: 60_000,
}, async t => {
  const defaults = await render(t, base);
  assert.equal(defaults.status, 0, defaults.stderr);
  assert.doesNotMatch(defaults.stdout, /manolo-update/);

  const optedIn = { ...base, agents: { ...base.agents, canary: { ...base.agents.canary, inPlaceUpdates: true } } };
  const rendered = await render(t, optedIn);
  assert.equal(rendered.status, 0, rendered.stderr);
  const dev = workload(rendered.stdout, 'manolo-canary');
  assert.match(dev, /args: \["manolo-update", "supervise"\]/);
  assert.match(dev, /automountServiceAccountToken: false/);
  assert.match(dev, /readOnlyRootFilesystem: true/);
  assert.match(workload(rendered.stdout, 'manolo-primary'), /args: \["node", "src\/worker\.mjs"\]/);
  assert.match(workload(rendered.stdout, 'manolo-relay'), /args: \["node", "src\/relay\.mjs"\]/);
  const runtime = await render(t, {
    ...optedIn, runtimeAgent: 'canary', runtimeIngressFrom: [{ podSelector: { matchLabels: { app: 'companion' } } }],
    agents: { ...optedIn.agents, canary: { ...optedIn.agents.canary, deviceConfig: {} } },
  });
  assert.notEqual(runtime.status, 0);
  assert.match(runtime.stderr, /inPlaceUpdates is not supported on the paired runtime worker/);
});

test('the chart refuses private key material, unpublished kids and malformed principals', {
  skip: missingHelm && 'helm unavailable', timeout: 60_000,
}, async t => {
  const cases = [
    // The published set is public: a JWK carrying `d` is a signing key.
    [{ admissionPublicKeys: { 'fixture-1': { ...publicKey, d: 'cHJpdmF0ZQ' } } }, /private key material/],
    [{ admissionPublicKeys: { 'fixture-1': { kty: 'EC', crv: 'P-256', x: PUBLIC_X, y: PUBLIC_X } } }, /Ed25519 public JWK/],
    [{ admissionPublicKeys: { 'fixture-2': publicKey } }, /must publish the key the relay signs with/],
    [{ admissionKid: '' }, /admissionKid must be the kid/],
    [{ admissionKid: 'not a kid' }, /admissionKid must be the kid/],
    // A browser owner may not contain a colon, and a transport principal is namespaced once.
    [{ agents: { ...base.agents, canary: { ...base.agents.canary, owners: ['telegram:1:2'] } } }, /not an owner or a device:/],
    [{ agents: { ...base.agents, canary: { ...base.agents.canary, owners: 'owner' } } }, /must be a list of principals/],
    // A device ceiling on the runtime agent is refused at render time rather than crash-looping the pod.
    [{
      runtimeAgent: 'primary', runtimeIngressFrom: [{ podSelector: { matchLabels: { app: 'companion' } } }],
      agents: { ...base.agents, primary: { ...base.agents.primary, deviceConfig: { configMap: 'x' } } },
    }, /cannot also accept Device API submissions/],
    // A worker started with `envFrom` the relay's own Secret imports MANOLO_ADMISSION_PRIVATE_KEY: every pod would hold the
    // power to mint owner admission for any turn, which is the one thing an asymmetric token exists to prevent.
    [{ agents: { ...base.agents, canary: { ...base.agents.canary, secret: 'manolo-relay' } } }, /relay's own Secret/],
    // The same Secret through a volume mount, which never shows up as an env var: a Blueprint bundle mounted from the
    // relay's Secret hands the pod the admission private key just as surely as `envFrom` does, so it is refused at render.
    [{
      agents: { ...base.agents, canary: { ...base.agents.canary, blueprintsMount: { secret: 'manolo-relay' } } },
    }, /blueprintsMount.secret is the relay's own Secret/],
    [{
      runtimeAgent: 'primary', runtimeIngressFrom: [{ podSelector: { matchLabels: { app: 'companion' } } }],
      agents: { ...base.agents, primary: { ...base.agents.primary, blueprintsMount: { secret: 'manolo-relay' } } },
    }, /blueprintsMount.secret is the relay's own Secret/],
    // An empty owner list on a worker the relay addresses is a pod that boots and refuses every turn. A worker nobody
    // addresses may keep one, which is the fail-closed default; these two are indistinguishable in a manifest and fatal at
    // the first turn, so the render refuses them.
    [{ agents: { ...base.agents, canary: { ...base.agents.canary, owners: [] } } }, /owners is empty but the relay addresses it/],
    [{
      relayConfig: { owners: {}, routes: [{ agent: 'canary', chatId: '1' }], rooms: [], inbox: [] },
      agents: { ...base.agents, canary: { ...base.agents.canary, owners: [] } },
    }, /owners is empty but the relay addresses it/],
    // The execution gate is a switch with two positions, and it only means something on the worker that hosts execution.
    [{ runtimeExec: 'sometimes' }, /runtimeExec must be on or off/],
    [{ ...base, runtimeExec: 'on' }, /runtimeExec=on requires runtimeAgent/],
  ];
  for (const [overrides, pattern] of cases) {
    const result = await render(t, { ...base, ...overrides });
    assert.notEqual(result.status, 0, JSON.stringify(overrides));
    assert.match(result.stderr, pattern);
  }
});

test('a runtime agent may serve a direct route but not a Telegram room', {
  skip: missingHelm && 'helm unavailable', timeout: 60_000,
}, async t => {
  // A direct route is one pinned transport identity already trusted with the worker's shell, so pairing the machine it
  // reaches is allowed; a room has many senders and none is accountable, so it still fails closed at render.
  const runtime = { runtimeAgent: 'primary', runtimeIngressFrom: [{ podSelector: { matchLabels: { app: 'companion' } } }] };
  const direct = await render(t, { ...base, ...runtime, relayConfig: { owners: {}, rooms: [], inbox: [],
    routes: [{ transport: 'telegram', userId: '123', chatId: '123', agent: 'primary' }] } });
  assert.equal(direct.status, 0, direct.stderr);
  const room = await render(t, { ...base, ...runtime, relayConfig: { owners: {}, routes: [], inbox: [],
    rooms: [{ transport: 'telegram', chatId: '-1001234567890', agent: 'primary', wake: 'all', members: ['123'] }] } });
  assert.notEqual(room.status, 0);
  assert.match(room.stderr, /must not serve a Telegram room/);
});

test('every Service is rendered once, including manolo-runtimes', {
  skip: missingHelm && 'helm unavailable', timeout: 60_000,
}, async t => {
  const rendered = await render(t, {
    ...base, runtimeAgent: 'primary', runtimeIngressFrom: [{ podSelector: { matchLabels: { app: 'companion' } } }],
  });
  assert.equal(rendered.status, 0, rendered.stderr);
  const names = [];
  for (const chunk of documents(rendered.stdout)) {
    if (!/^kind: Service$/m.test(chunk)) continue;
    const name = /^  name: (.+)$/m.exec(chunk)?.[1];
    assert.ok(name, chunk);
    names.push(name);
  }
  // The pre-existing bug: the runtime Service was rendered twice, which `helm install` tolerates and an operator reading
  // the diff cannot. Uniqueness is asserted over every Service so the next duplicate fails here too.
  assert.deepEqual(names.sort(), ['manolo-canary', 'manolo-primary', 'manolo-relay', 'manolo-runtimes']);
  assert.equal(names.filter(name => name === 'manolo-runtimes').length, 1);
});

// The relay answers `/inbox` in a private chat with the workspace's public origin, so the origin has to reach the relay's
// own container - not only the workers that use it for MCP OAuth. Unset, it is simply absent and the command answers
// neutrally rather than pointing at an address nobody configured.
test('the relay is given the public origin the /inbox answer names', {
  skip: missingHelm && 'helm unavailable', timeout: 60_000,
}, async t => {
  const rendered = await render(t, { ...base, publicUrl: 'https://manolo.example' });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.equal(env(workload(rendered.stdout, 'manolo-relay'), 'MANOLO_PUBLIC_URL'), 'https://manolo.example');
  assert.equal(env(workload(rendered.stdout, 'manolo-primary'), 'MANOLO_PUBLIC_URL'), 'https://manolo.example',
    'the worker keeps it for MCP OAuth');
  const without = await render(t, { ...base });
  assert.equal(without.status, 0, without.stderr);
  assert.equal(env(workload(without.stdout, 'manolo-relay'), 'MANOLO_PUBLIC_URL'), undefined);
});
