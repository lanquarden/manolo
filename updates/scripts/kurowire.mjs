import { bundleDialogs } from './kurowire-dialogs.mjs';
import { decisions } from './kurowire-decisions.mjs';
// The deployed chart and release verifier allow only manolo.* plugin IDs.
// Keep the grid engine and its Today UI in one atomic, opt-in component.
import { connectDelegations } from './kurowire-links.mjs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostVersion, sha256, verifyArtifact } from '../release.mjs';

const name = 'manolo.kurowire';
const version = '0.16.5';
const upstream = 'pasevin.kurowire';

export async function kurowireArtifact(root, { foldDialogs = true } = {}) {
  const source = dirname(fileURLToPath(import.meta.resolve('kurowire/contract')));
  const manifest = JSON.parse(await readFile(join(source, 'plugin.json'), 'utf8'));
  if (manifest.name !== upstream || manifest.version !== '0.18.0') throw Error('Review Kurowire before upgrading');
  const files = [];
  function add(path, text) {
    const bytes = Buffer.from(text);
    files.push({ path, sha256: sha256(bytes), content: bytes.toString('base64') });
  }
  const dialogs = foldDialogs ? await bundleDialogs(source) : null;
  if (dialogs) add('dialogs.tsx', dialogs.text.replaceAll(upstream, name));
  async function collect(dir, prefix = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (path === 'docs') continue;
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        await collect(file, path + '/');
        continue;
      }
      if (!entry.isFile()) throw Error(`Unexpected Kurowire entry: ${path}`);
      if (['package.json', 'plugin.json', 'tsconfig.json', 'README.md', 'CHANGELOG.md'].includes(path)) continue;
      if (path !== 'LICENSE' && !/\.(tsx?|css)$/.test(path)) throw Error(`Unexpected Kurowire source: ${path}`);
      if (dialogs?.folded.has(path)) continue;
      let text = await readFile(file, 'utf8');
      if (path !== 'LICENSE') text = text.replaceAll(upstream, name);
      // A fresh namespace must never claim legacy ghost.kurowire grids or browser storage.
      if (path === 'server.ts') text = text.replace('\tserveFormer(host);', '');
      if (path === 'web.tsx') text = text.replace('import "./kept.ts";', '');
      if (path === 'worker.ts') {
        if (text.split('hooks: NOTE_LOCK,').length !== 2) throw Error('Review Kurowire tool hooks');
        text = `import { dmFence } from './dm-worker.ts';\n` +
          text.replace('hooks: NOTE_LOCK,', 'hooks: [dmFence(host), ...NOTE_LOCK],');
        const marker = '...sharedTools(held),';
        if (text.split(marker).length !== 2) throw Error('Review Kurowire grid tool registration');
        text = `import { coordinationTools } from './coordination-tools.ts';\n` +
          text.replace(marker, marker + ' ...coordinationTools(held),');
      }
      add(path === 'web.tsx' || path === 'server.ts' ? 'engine-' + path : path, decisions(path, connectDelegations(path, text)));
    }
  }
  await collect(source);
  const today = join(root, 'assistant/kurowire');
  const app = JSON.parse(await readFile(join(today, 'plugin.json'), 'utf8'));
  add('plugin.json', JSON.stringify({ ...app, name, version, requires: app.requires.filter(id => id !== upstream) }));
  for (const path of ['orbit.tsx', 'orbit.module.css', 'orbit-painter.ts', 'constellation.ts', 'gloves.ts',
    'pulse.tsx', 'pulse.module.css', 'satellites.ts', 'watch.ts']) {
    add('today/' + path, await readFile(join(root, 'assistant/plugin', path)));
  }
  for (const path of ['web.tsx', 'web.module.css', 'summary.ts']) {
    let text = (await readFile(join(today, path), 'utf8')).replaceAll(upstream, name);
    if (path === 'web.tsx') {
      // The standalone stock pair has no guarded decision surface. Only the
      // atomic artifact replaces its jump buttons and session-wide composer.
      if (text.split('const centralDecisions = false;').length !== 2 || text.split('{grids.map((g) => (').length !== 2)
        throw Error('Review Today forms');
      text = text.replace('const centralDecisions = false;', 'const centralDecisions = true;');
      const sectors = '{g.data.sectors.map((sec) =>';
      if (text.split(sectors).length !== 2) throw Error('Review sector preview placement');
      text = text.replace(sectors, '<LifecycleView grid={g} />\n          ' + sectors);
      text = `import { LifecycleView } from '../lifecycle-view.tsx';\nimport { Decisions } from '../decision-view.tsx';\nimport { CoordinationView } from '../coordination-view.tsx';\n` +
        text.replace('{grids.map((g) => (', '<Decisions grids={grids} partial={partial} activity={activity} />\n      <CoordinationView grids={grids} />\n      {grids.map((g) => (');
    }
    add('today/' + path, text);
  }
  add('today/grid.ts', 'export { GridKind } from "../contract.ts";');
  add('today/plugin.ts', 'export { kurowirePlugin as assistant } from "../plugin.ts";');
  for (const path of ['web.tsx', 'server.ts', 'coordination.ts', 'coordination-store.ts',
    'question-invocation.ts', 'question-access.ts', 'question-access-server.ts', 'question-access-view.tsx', 'lifecycle.ts', 'lifecycle-evidence.ts', 'lifecycle-server.ts', 'lifecycle-view.tsx', 'decision.ts', 'decision-server.ts', 'decision-view.tsx', 'broker-site.ts', 'broker.ts', 'broker-server.ts', 'broker-view.tsx', 'notice-lock.ts', 'trace-store.ts', 'trace-links.ts', 'notifications.ts',
    'auditor.ts', 'audit-view.tsx', 'audit-receipts.ts', 'audit-events.ts', 'audit-server.ts',
    'lead-notices.ts', 'lead-notice-store.ts', 'lead-notice-server.ts', 'lead-notice-view.tsx', 'coordination-server.ts', 'coordination-tools.ts', 'coordination-view.tsx', 'dm.ts', 'dm-server.ts', 'dm-worker.ts', 'dm-view.tsx', 'discord.ts', 'discord-view.tsx', 'discord-server.ts']) {
    let source=await readFile(join(today,'managed',path),'utf8');
    if(path==='audit-events.ts') for(const helper of ['audit-inventory.ts','audit-aggregate.ts','audit-excerpt.ts']) {
      source+='\n'+(await readFile(join(today,'managed',helper),'utf8')).replace("import type { Event } from './auditor.ts';",'');
    }
    add(path,source);
  }
  for (const path of ['wire.mjs', 'transport.mjs', 'discord-agent.mjs']) add(path, await readFile(join(root, 'bridge', path), 'utf8'));
  for (const path of ['protocol.mjs','https.mjs']) add(path, await readFile(join(root,'assistant/broker/external',path),'utf8'));
  files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return verifyArtifact({ name, version, kind: 'plugin', files, requiresRoam: hostVersion,
    apiVersion: 1, storageVersion: 1, capabilities: ['assistant', 'orchestration'],
    changes: 'Allow optional exact-ticket metadata inspection on eligible existing outbound status wakes, with no second wake or action authority. Separate default-off owner-paired Lead inbox trial with bounded metadata wake and explicit acknowledgement. Reconcile exact durable Lead replies across proved native handoffs. Route later work through linked Kurowire assignments and jobs, not stock async subagent returns. Recover receipts independently of wakes. Preserve both historical receipt formats without altering existing table definitions. Default-off independent owner-run session investigations; no inherited grants. Experimental Kurowire 0.18.0 on Roam 1.12.0 with bundled private dialogs. Preserve isolated Lead receipts across native compaction and withhold blank finals. Owner-reviewed one-time Lead question disclosure and separate nonbinding advice. Native answers require a person. Independent opt-ins for milestone and nonblocking question notices. Inspect-only terminal failures and read-only sector preview retained. No implicit grant or prompt replay. Use instead of manolo.assistant.' });
}
