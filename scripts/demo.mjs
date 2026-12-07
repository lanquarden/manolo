import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'manolo-demo-'));
const children = [];
const secret = () => randomBytes(24).toString('hex');

// The only UI page is `/`, and it is always a Next export: a signed release, the image bundle, or this local build. A
// source checkout ships no image bundle, so the demo points the relay at `web/out` unless the operator names another
// export, and it refuses to start with nothing to render rather than bringing up a relay whose page is a 503.
const repo = fileURLToPath(new URL('../', import.meta.url));
const requested = process.env.MANOLO_NEXT_WORKSPACE_DIR ?? 'web/out';
const exportDir = resolve(repo, requested);
const built = existsSync(join(exportDir, 'index.html'));
const bundled = existsSync(join(repo, 'workspace', 'bundled-next.json'));
const BUILD = 'Build the web workspace first:\n  npm --prefix web install\n  npm --prefix web run build';

const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
// The relay mints owner admission and each worker verifies it, so the demo runs with the same asymmetric pair a
// deployment does - generated here because this is a throwaway offline instance.
const admissionPair = generateKeyPairSync('ed25519');
const admission = {
  privateKey: JSON.stringify(admissionPair.privateKey.export({ format: 'jwk' })),
  publicKeys: JSON.stringify({ demo: admissionPair.publicKey.export({ format: 'jwk' }) }),
};
const primary = secret();
const canary = secret();
const owner = 'owner';
const tester = 'tester';
const config = join(root, 'relay.json');
const host = '127.0.0.1';
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const active = children.filter(p => p.exitCode === null && p.signalCode === null);
  const waits = active.map(p => once(p, 'exit'));
  for (const p of active) p.kill('SIGTERM');
  await Promise.allSettled(waits);
  await rm(root, { recursive: true, force: true });
}

for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, stop);
function run(entry, vars) {
  const p = spawn(process.execPath, [`src/${entry}.mjs`], {
    cwd: new URL('../', import.meta.url), env: { ...env, HOST: host, ...vars }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(p);
  p.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(`${entry} stopped unexpectedly (${code ?? signal})`);
      process.exitCode = 1;
      void stop();
    }
  });
  return p;
}

function ready(p, pattern) {
  const signal = AbortSignal.timeout(15_000);
  return new Promise((settle, reject) => {
    let out = '';
    signal.addEventListener('abort', () => reject(new Error('Manolo demo did not start')), { once: true });
    p.once('error', reject);
    p.once('exit', () => reject(new Error('Manolo demo process stopped')));
    p.stdout.on('data', chunk => {
      out += chunk;
      const found = pattern.exec(out);
      if (found) settle(Number(found[1]));
    });
  });
}

try {
  // Checked before any process is spawned: a missing export is an instruction, not a relay with a 503 at `/`.
  if (!built && process.env.MANOLO_NEXT_WORKSPACE_DIR !== undefined) {
    throw new Error(`MANOLO_NEXT_WORKSPACE_DIR has no built Next export (${exportDir}/index.html).\n${BUILD}\n` +
      'Or unset it to serve the bundled image build.');
  }
  if (!built && !bundled) {
    throw new Error(`No Next workspace export to serve at /, and this checkout has no bundled image build.\n${BUILD}\n` +
      'Then run the demo again, or set MANOLO_NEXT_WORKSPACE_DIR to a built export.');
  }
  const agents = {};
  for (const [id, token, tokenEnv] of [['primary', primary, 'PRIMARY_TOKEN'], ['canary', canary, 'CANARY_TOKEN']]) {
    const p = run('worker', {
      MANOLO_AGENT_ID: id, MANOLO_AGENT_TOKEN: token, MANOLO_DATA_DIR: join(root, id), MANOLO_MODE: 'fixture', PORT: '0',
      MANOLO_ADMISSION_PUBLIC_KEYS: admission.publicKeys, MANOLO_OWNERS: `${owner},${tester}`,
    });
    agents[id] = { url: `http://${host}:${await ready(p, /worker listening on (\d+)/)}`, tokenEnv };
  }
  await writeFile(config, JSON.stringify({
    agents, owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' }, tester: { agent: 'canary', passwordEnv: 'TESTER_PASSWORD' } },
    routes: [], inbox: [{ from: 'primary', to: 'canary' }],
  }));
  const relay = run('relay', {
    MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(root, 'relay'), MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0',
    MANOLO_ADMISSION_PRIVATE_KEY: admission.privateKey, MANOLO_ADMISSION_KID: 'demo',
    PRIMARY_TOKEN: primary, CANARY_TOKEN: canary, OWNER_PASSWORD: owner, TESTER_PASSWORD: tester,
    PORT: '0', MANOLO_INTERNAL_PORT: '0',
    // Only when a build was actually found: the relay refuses the variable outside the demo posture, so an absent export
    // must stay absent from its environment rather than default to a path it cannot resolve.
    ...(built && { MANOLO_NEXT_WORKSPACE_DIR: exportDir }),
  });
  const port = await ready(relay, /web listening on .*:(\d+)/);
  const page = built ? `local build ${requested}` : 'bundled image build';
  console.log(`Manolo offline demo: http://${host}:${port}\nowner / ${owner}\ntester / ${tester}\n` +
    `Workspace page: / (${page}${built ? ', demo only' : ''})\nTemporary logins and state are removed at exit. Ctrl+C to stop.`);
} catch (error) {
  if (!stopping) { console.error(error.message); process.exitCode = 1; }
  await stop();
}
