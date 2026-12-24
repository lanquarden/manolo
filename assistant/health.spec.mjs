import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/pi-roam/v1';
import { testServer } from '@earendil-works/pi-roam/v1/testing';

test('health probe exercises the assistant planner codec without credentials', { timeout: 15000 }, async (t) => {
  const before = process.env.TMPDIR;
  const dir = mkdtempSync(join(import.meta.dirname, '.health-'));
  process.env.TMPDIR = dir;
  const context = withAbortSignal(AbortSignal.timeout(12000), BACKGROUND_CONTEXT);
  let server;
  t.after(async () => {
    try {
      await server?.close(BACKGROUND_CONTEXT);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  server = await testServer({ plugins: ['assistant/plugin'] }, context);
  const response = await fetch(`http://127.0.0.1:${server.port}/__manolo/health/manolo.assistant`, {
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
});
