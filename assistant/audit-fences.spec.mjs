import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atGate, finish, gate } from './kurowire/check-fences.mjs';

// Exercise the exact fragment injected into the disposable server. No worker
// or credentials: delayed delivery and timeout are controlled by this test.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const execute = new Function(
    'grant',
    'writeFileSync',
    'existsSync',
    'pause',
    'denied',
    `return (async()=>{${gate(dir)}})()`,
  );
  return { dir, run: (pause) => execute('trial', writeFileSync, existsSync, pause, () => Error('denied')) };
}

test('primary assertion survives release, tool rejection and failing cleanup; no abandoned poll', async (t) => {
  const { dir, run } = fixture(t);
  const order = [];
  await assert.rejects(
    atGate(
      dir,
      'trial',
      async () => {
        await run(delay);
        order.push('drained');
        throw Error('secondary');
      },
      () => assert.fail('FIXTURE_PRIMARY'),
      () => {
        order.push('restore');
        throw Error('cleanup');
      },
    ),
    { code: 'ERR_ASSERTION', message: 'FIXTURE_PRIMARY' },
  );
  assert.deepEqual(order, ['drained', 'restore']);
  assert.ok(existsSync(join(dir, 'gate-trial.released')));
});

test('barrier cannot mistake early settlement or swallowed timeout for denial', async (t) => {
  const { dir, run } = fixture(t);
  const noop = () => {};
  await assert.rejects(
    atGate(
      dir,
      'early',
      async () => {
        throw Error('before wait');
      },
      noop,
      noop,
    ),
    /before wait/,
  );
  await assert.rejects(
    atGate(
      dir,
      'trial',
      async () => {
        await run(async () => {}).catch(() => {});
        return { denied: true };
      },
      () => delay(10),
      noop,
    ),
    /timed out|ended before/,
  );
  assert.ok(existsSync(join(dir, 'gate-trial.timeout')));
});

test('client failure cannot skip server shutdown or become a pass', async () => {
  let closed = false;
  await assert.rejects(
    finish(false, {
      client() {
        throw Error('close failed');
      },
      server() {
        closed = true;
      },
    }),
    /close failed/,
  );
  assert.ok(closed);
});
