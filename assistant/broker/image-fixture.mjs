// Build disposable loopback TLS/credential material only. No credentials from
// the environment or host. The private parent dir stays 0700 on the host;
// only these synthetic files cross the user namespace via read-only mounts.
import { fixture, provision } from './fixture.mjs';
import { chmodSync, copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2];
const config = join(dir, 'config');
mkdirSync(config, { mode: 0o700 });
const f = await fixture();
try {
  provision(f.secure, f.ledger);
  for (const name of readdirSync(f.secure)) {
    if (name === 'connect.token') continue;
    const path = join(config, name);
    copyFileSync(join(f.secure, name), path);
    chmodSync(path, 0o444);
  }
  chmodSync(config, 0o555);
  const ledger = join(dir, 'fixture.sqlite');
  copyFileSync(f.ledger, ledger);
  chmodSync(ledger, 0o444);
} finally {
  await f.close();
}
