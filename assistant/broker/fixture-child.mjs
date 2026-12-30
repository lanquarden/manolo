// Offline fixture only. Never copied into the runtime image. Old functional
// tests exercise the broker protocol even when readiness should be negative.
import { existsSync } from 'node:fs';
import { serve } from './external/server.mjs';
import { lock } from './external/retained.mjs';
import { supervise } from './external/supervisor.mjs';
import { provision } from './fixture.mjs';
process.umask(0o077);
const [mode, dir, file, run] = process.argv.slice(2);
try {
  if (mode === 'supervise') await supervise(dir, file, run);
  else if (mode === 'legacy') {
    const fresh = !existsSync(file);
    if (fresh) provision(dir, file);
    const service = await serve(dir, file, lock(file), () => process.connected);
    service.activate();
    process.send('ready');
    process.on('disconnect', () => process.exit(1));
  } else process.exit(1);
} catch {
  process.exit(1);
}
