import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

if (import.meta.main && process.argv.length > 2) {
  assert.ok(process.argv[2] === 'compare' && process.argv.length === 3);
  const dir = mkdtempSync('/tmp/ft.');
  try {
    const child = spawnSync(process.execPath, ['--import', '@earendil-works/pi-roam/v1/testing/register',
      fileURLToPath(new URL('native.mjs', import.meta.url)), 'compare'], {
      env: { HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: dir, PATH: '/usr/bin:/bin', TOKENIZER: process.env.TOKENIZER },
      timeout: 60000, stdio: 'inherit',
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally { rmSync(dir, { recursive: true }); }
}
