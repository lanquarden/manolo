// The gateway remains the independent route authority. Only the home restarts.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { proofBytes } from '../../bridge/deferred.mjs';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { runInitiativeDM } from '../../assistant/initiative-dm.test.mjs';
import { createScopedPair } from '../../assistant/initiative-collaboration.mjs';
import { initiativeHome } from '../initiative-home/index.mjs';
import { outcomes } from '../initiative-routing/initiative.mjs';
import { installContinuityFixture } from './fixture.mjs';

// A fresh inherited pipe per home incarnation. The child never gets the
// gateway's keys, TLS material, approved chat, or a cached admission decision.
async function incarnation({ dir, temp, key }, route, stage) {
  const { home, dataDir, binding } = route;
  const root = join(temp, `${home}-${stage}`);
  mkdirSync(root);
  writeFileSync(join(root, 'binding.json'), JSON.stringify(binding));
  const child = fork(join(import.meta.dirname, 'restart-home.mjs'), [dir, dataDir, key, stage], {
    execArgv: ['--import', '@earendil-works/pi-roam/v1/testing/register'],
    env: { HOME: root, TMPDIR: root, PATH: process.env.PATH, MANOLO_DM_DIR: root,
      MANOLO_DISCORD_DIR: root, MANOLO_STATUS_DIR: root, MANOLO_STATUS_V1: 'disabled',
      CHROMIUM_BIN: process.env.CHROMIUM_BIN || 'chrome-headless-shell' },
    timeout: 50000,
  });
  const controller = generateKeyPairSync('ed25519');
  const pending = new Map();
  let requests = 0, sends = 0, finished = false, deferred, decision;
  let monitor, snapshot;
  function versions() {
    return monitor.prepare('PRAGMA database_list').all().map(({ name }) =>
      monitor.prepare(`PRAGMA ${name}.data_version`).get().data_version);
  }
  const proveHome = challenge => new Promise(resolve => {
    if (!monitor) {
      monitor = new DatabaseSync(join(dataDir, 'personal-dm.sqlite'));
      monitor.exec('PRAGMA busy_timeout=250');
      monitor.prepare('ATTACH DATABASE ? AS work').run(join(dataDir, 'initiative-home.sqlite'));
      const files = readdirSync(join(dataDir, 'server')).filter(n => n.endsWith('.sqlite')).sort();
      assert.deepEqual(files, ['search.sqlite', 'store.sqlite']);
      files.forEach((name, i) => monitor.prepare(`ATTACH DATABASE ? AS native${i}`).run(join(dataDir, 'server', name)));
    }
    snapshot = { challenge, versions:versions() };
    pending.set(challenge.nonce, resolve);
    child.send({ challenge });
  }).finally(() => pending.delete(challenge.nonce));
  child.on('message', async ({ id, method, value }) => {
    if (method === 'pin') {
      assert.equal(deferred, undefined);
      deferred = route.openReturn({
        homeKey: createPublicKey(value), controllerKey: controller.publicKey, proveHome,
        dispatchFence(scope, start) {
          // Fixture only: validate the complete home predicate optimistically.
          // On this same connection, any concurrent commit invalidates the
          // proof. Hold the writers only through synchronous exchange start.
          const { challenge, versions:before } = snapshot;
          snapshot = undefined;
          monitor.exec('BEGIN IMMEDIATE');
          try {
            const after = versions();
            decision = same(before, after) ? 'allow' : 'invalidated';
            if (decision === 'allow' && scope.nonce === challenge.nonce &&
                scope.issued === challenge.issued && scope.revision === challenge.revision &&
                scope.code === challenge.code && same(scope.refs, challenge.refs) &&
                child.connected && route.current(scope.refs)) start();
          } finally { monitor.exec('ROLLBACK'); }
        },
        permitted: (h, kind, revision) => child.connected && h === home && kind === 'adult' && revision === binding.revision,
        proveController(challenge) {
          assert.equal(challenge.role, 'controller');
          assert.equal(challenge.revision, binding.revision);
          assert.ok(route.current(challenge.refs));
          return sign(null, proofBytes(challenge), controller.privateKey);
        },
      });
      return;
    }
    if (method === 'proof') { pending.get(id)?.(value && Buffer.from(value, 'hex')); return; }
    if (method === 'finished') { finished = true; return; }
    let answer = false;
    try {
      if (method === 'current') {
        requests++;
        answer = route.current(value);
      } else if (method === 'result' && value.phase === 'result' && route.current(value.refs)) {
        sends++;
        answer = await deferred.settle(value.refs, value.code);
      }
    } catch { /* fail closed */ }
    if (child.connected) child.send({ id, answer });
  });
  const [exit, signal] = await once(child, 'exit');
  monitor?.close();
  deferred?.close();
  assert.equal(signal, null, stage);
  assert.equal(exit, 0, stage);
  assert.ok(finished && requests > 0, stage);
  const late = stage.startsWith('late-');
  assert.equal(sends, late || ['send', 'lost'].includes(stage) ? 1 : 0);
  if (sends) assert.equal(decision, late ? 'invalidated' : 'allow');
  return child.pid;
}

for (const scenario of ['delivery and revocation', 'interrupted claims', 'late revocation', 'late freeze', 'late hourly', 'late operator']) test(`fresh home process: ${scenario}`, { timeout: 135000 }, async () => {
  let fixture;
  try {
    await runInitiativeDM({
      async installScopedFixture(dir) { fixture = await installContinuityFixture(dir); },
      async configureHome(args) {
        const { home, server, authorizeOrigin, permitted, readNative, verifySettlement } = args;
        let pair;
        const ledger = initiativeHome({
          home, db: join(server.dataDir, 'initiative-home.sqlite'),
          authorize: r => r.initiative === undefined ? authorizeOrigin(r) : permitted(r),
          authorizeOwner: async () => false,
          verifyNative: async (r, n) => same(await readNative(r), n),
          verifyTask: (...args) => pair.verifyTask(...args),
          verifyOutcome: (...args) => pair.verifyOutcome(...args),
          verifySettlement,
        });
        function close() { pair?.beforeClose(); ledger.close(); }
        return {
          ...ledger,
          async afterAck(refs) {
            pair = await createScopedPair({ ...args, home: ledger, refs, observation: home === 'h0' ? 'vpn.down' : 'vpn.ok' });
            assert.equal(await pair.afterAck(refs), true);
          },
          awaitOutcome: refs => pair.awaitOutcome(refs),
          stopHome: close, beforeClose: close,
        };
      },
      async restartHomes({ stopped, dir, temp, sent }) {
        const [a, b] = stopped;
        const pids = new Set([process.pid]);
        async function run(route, stage) {
          const pid = await incarnation({ dir, temp, key: fixture.key }, route, stage);
          assert.ok(!pids.has(pid));
          pids.add(pid);
        }
        assert.equal(sent.length, 2);
        if (scenario === 'late revocation') {
          await run(a, 'late-dm');
          await run(b, 'late-grant');
          assert.equal(sent.length, 2);
        } else if (scenario.startsWith('late ')) {
          const fault = scenario.slice(5);
          await run(a, `late-endpoint-source-${fault}`);
          await run(b, `late-endpoint-target-${fault}`);
          assert.equal(sent.length, 2);
        } else if (scenario === 'interrupted claims') {
          await run(a, 'claim');
          await run(b, 'lost');
          await run(a, 'uncertain');
          await run(b, 'uncertain');
          assert.deepEqual(sent.slice(2), [['12345679@s.whatsapp.net', outcomes['vpn.ok']]]);
        } else {
          await run(a, 'probe');
          await run(a, 'send');
          await run(a, 'web');
          await run(b, 'revoke');
          await run(b, 'denied');
          assert.deepEqual(sent.slice(2), [['12345678@s.whatsapp.net', outcomes['vpn.down']]]);
        }
      },
    });
  } finally { fixture?.close(); }
});
