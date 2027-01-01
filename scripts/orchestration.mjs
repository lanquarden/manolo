// Share the deterministic gates between check/CI and focused branch replays.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tests = (...files) => ['--test', '--test-concurrency=2', ...files];
const cases = {
  broker: tests("assistant/broker/*.test.mjs"),
  brokerToday: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--broker"],
  gridChannel: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/whatsapp-grid.test.mjs"],
  decisions: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--decisions"],
  receiptCompatibility: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check-receipt-compatibility.mjs"],
  investigationFault: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--audit", "--investigation", "--investigation-fault"],
  investigation: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--audit", "--investigation"],
  auditBarrier: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--audit", "--audit-barrier"],
  auditFault: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--audit", "--audit-fault"],
  auditor: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--audit"],
  questionAccess: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--question-access"],
  questionBarrier: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed", "--question-barrier"],
  managedGrid: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs", "--managed"],
  kurowire: ["--import", "@earendil-works/pi-roam/v1/testing/register", "assistant/kurowire/check.mjs"],
  controls: tests('assistant/kurowire/audit-inventory.test.mjs', 'test/audit-excerpt.test.mjs', 'test/lead-context-contract.test.mjs', 'assistant/*.spec.mjs', 'scripts/model-smoke.test.mjs'),
  initiativeHome: ['--import', '@earendil-works/pi-roam/v1/testing/register', ...tests('test/initiative-home/*.test.mjs')],
  initiativeE2E: ['--import', '@earendil-works/pi-roam/v1/testing/register', ...tests('--test-skip-pattern=^fresh home process: late (revocation|freeze|hourly|operator)$', 'test/initiative-e2e/*.test.mjs')],
  initiativeRouting: tests('test/initiative-routing/*.test.mjs'),
  initiativeLateRevocation: ['--import', '@earendil-works/pi-roam/v1/testing/register',
    ...tests('--test-name-pattern=^fresh home process: late (revocation|freeze|hourly|operator)$', 'test/initiative-e2e/restart.test.mjs')],
  isolation: tests('gateway/*.test.mjs', 'runtime/*.test.mjs', 'test/entrypoint.test.mjs'),
  orbit: ['assets/brand/orbit/browser.mjs'],
  cards: ['assistant/reports.browser.mjs'],
  plan: ['assistant/task-form.browser.mjs'],
  routing: ['assistant/route.browser.mjs'],
  lifecycle: ['assistant/browser.mjs'],
  clipboard: tests('assistant/clipboard.browser.mjs'),
};
const args = process.argv.slice(2);
const selected = args.length ? args : Object.keys(cases);
if (selected.some(k => !Object.hasOwn(cases, k)) || new Set(selected).size !== selected.length) {
  console.error(`Usage: mise exec -- node scripts/orchestration.mjs [${Object.keys(cases).join(' ')}]`);
  process.exit(2);
}
process.chdir(join(import.meta.dirname, '..'));
process.umask(0o077);
const results = [];
mkdirSync('.check', { recursive: true });
let interrupted = false;
for (const name of selected) {
  const dir = mkdtempSync(join(tmpdir(), 'replay-'));
  const start = Date.now();
  console.log(`Running ${name}`);
  // Only collect numeric summaries and repository stack locations. Neither browser
  // errors nor assertions are safe to print verbatim (even for synthetic accounts).
  const child = spawn('prlimit', ['--cpu=120', '--core=0', '--', process.execPath, ...cases[name]], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: dir, PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC',
      CHROMIUM_BIN: process.env.CHROMIUM_BIN || 'chrome-headless-shell', NODE_OPTIONS: '--max-old-space-size=768' },
  });
  let tail = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    tail = (tail + chunk).slice(-65536);
  });
  function killGroup() {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }
  function cancel() { interrupted = true; killGroup(); }
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  let timeout = false;
  const timer = setTimeout(() => { timeout = true; killGroup(); }, 180000);
  try {
    const exit = await new Promise(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    let status = interrupted ? 'cancelled' : timeout ? 'timeout' : exit === 0 ? 'pass' : 'fail';
    const counts = Object.fromEntries([...tail.matchAll(/^(?:ℹ|#) (tests|pass|fail|skipped|cancelled) (\d+)$/gm)]
      .map(([, key, n]) => [key, Number(n)]));
    if (name === 'initiativeLateRevocation' && status === 'pass' && counts.pass !== 4) status = 'fail';
    const sites = [...new Set([...tail.matchAll(/\b(?:(?:assistant|test|runtime|gateway|scripts|assets\/brand\/orbit)\/[\w.-]+|assistant\/kurowire\/check(?:-coordination|-audit|-fences|-receipt-compatibility)?)\.mjs:\d+:\d+/g)].map(m => m[0]))].slice(-6);
    // Remote Chord errors can have no local stack. Only accept fixed
    // checkpoints and exception categories, never error text or arguments.
    const result = { name, status, exit, ms: Date.now() - start, counts, sites };
    if (status !== 'pass' && ['auditor','auditFault','auditBarrier','investigation','investigationFault'].includes(name)) {
      result.category = /\bERR_ASSERTION\b/.test(tail) ? 'assertion'
        : /^  code: 'forbidden',?$/m.test(tail) ? 'forbidden'
        : /^  code: 'released',?$/m.test(tail) ? 'released'
        : /\bTimeoutError\b/.test(tail) ? 'timeout' : 'other';
      const stages = [...tail.matchAll(/^audit phase: (completion|audience|reader|expiry|renewal)$/gm)];
      const last = stages.at(-1);
      if (last) {
        result.phase = last[1];
        result.gate = [...tail.slice(last.index).matchAll(/^audit gate: (reach|mutate|verify|provider-timeout)$/gm)].at(-1)?.[1];
      }
      result.cleanup = [...tail.matchAll(/^fixture cleanup: (unblock|drain|restore|guest|worker|broker|browser|client|server|sockets|temp)$/gm)].map(m => m[1]);
    }
    if (name === 'managedGrid' && status !== 'pass') {
      result.stage = [...tail.matchAll(/^managedGrid stage: (grants|manual|daemon|notice|worker|outcomes|lineage|fifo|restart|decision|revocation)$/gm)].at(-1)?.[1] ?? 'setup';
      result.category = /\bERR_ASSERTION\b/.test(tail) ? 'assertion'
        : /^  code: 'forbidden',?$/m.test(tail) ? 'forbidden'
        : /\bTimeoutError\b/.test(tail) ? 'timeout' : 'other';
    }
    results.push(result);
    console.log(JSON.stringify(result));
    writeFileSync('.check/orchestration.json', JSON.stringify({ node: process.version, selected, results }, null, 2) + '\n');
    if (status !== 'pass') {
      process.exitCode = 1;
      console.error(`Replay: mise exec -- node scripts/orchestration.mjs ${name}`);
    }
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    killGroup();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  if (interrupted) break;
}
