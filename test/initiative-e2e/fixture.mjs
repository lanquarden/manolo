// Fixture-only owner Work projection installed into the unpacked disposable
// managed component. No production plugin file imports or carries this seam.
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { installScopedFixture } from '../../assistant/initiative-collaboration.mjs';

export async function installContinuityFixture(dir) {
  await installScopedFixture(dir);
  const key = `manolo.test.work.${randomUUID()}`;
  await installWorkFiles(dir, key);
  return bindWorkFixture(key);
}

export function bindWorkFixture(key) {
  if (!/^manolo\.test\.work\.[0-9a-f-]{36}$/.test(key) || key in globalThis) throw Error('Invalid Work fixture');
  // Per-server facade references only; initiative IDs are never kept here.
  // Every owner discovery query reads the bounded home-local SQLite index.
  const bindings = new Map();

  globalThis[key] = bindings;
  return {
    key,
    bind(dataDir, binding) {
      if (!dataDir || !binding || typeof binding.home?.listWork !== 'function') throw TypeError('Invalid work binding');
      bindings.set(dataDir, Object.freeze({
        homeName: binding.homeName,
        home: binding.home,
      }));
    },
    unbind(dataDir) {
      bindings.delete(dataDir);
    },
    close() {
      bindings.clear();
      delete globalThis[key];
    },
  };
}

async function installWorkFiles(dir, key) {
  const contract = `import { arr, method, obj, oneOf, opt, Server, str } from '@earendil-works/pi-roam/v1';
import { kurowirePlugin } from './plugin.ts';
export const WorkRow = obj({
  initiative: str({ min: 1, max: 128 }),
  operation: oneOf('vpn.read'),
  status: oneOf('received', 'acknowledged', 'working', 'complete', 'uncertain'),
  outcome: opt(oneOf('vpn.ok', 'vpn.down', 'vpn.unknown')),
});
export const Work = kurowirePlugin.remote('work-projection', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: { list: method(obj({}), arr(WorkRow, { max: 64 })) },
});`;

  const server = `import { constant, deny, forbidden } from '@earendil-works/pi-roam/v1';
import { admitOwner, ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { Work } from './work.ts';
export function serveWork(host) {
  host.serve(Work, (_params, principal, _admitted, self) => {
    const runtime = self.registry(ServerRuntime);
    function binding() {
      const value = globalThis[${JSON.stringify(key)}]?.get(runtime.value.dataDir);
      if (!value || principal.kind !== 'person' || !principal.signIn) throw forbidden('Work unavailable');
      return value;
    }
    return {
      list: async (_args, ctx) => {
        const value = binding();
        if (ctx.principal?.kind !== 'person' || !ctx.principal.signIn ||
            ctx.principal.person !== principal.person)
          throw forbidden('Work unavailable');
        const viewer = Object.freeze({
          home: value.homeName,
          person: ctx.principal.person,
          signIn: ctx.principal.signIn,
        });
        return value.home.listWork(viewer);
      },
    };
  }, {
    admit: (args, p, self) =>
      p.kind === 'person' && p.signIn ? admitOwner(args, p, self) : constant(deny('Sign in first')),
  });
}`;

  const view = `import { useEffect, useState } from 'react';
import { useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import { Work } from '../work.ts';
const STATUS = {
  received: 'Request received',
  acknowledged: 'Request acknowledged',
  working: 'Checking your VPN (read-only)',
  uncertain: 'Status uncertain; no automatic retry',
};
const OUTCOMES = {
  'vpn.ok': 'The read-only VPN checks passed.',
  'vpn.down': 'The read-only VPN checks found a connection problem.',
  'vpn.unknown': 'The read-only VPN checks were inconclusive.',
};
export function WorkView() {
  const hold = useHeld(Work, {}, []);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const { overlap } = useAction(held);
  const [view, setView] = useState({ kind: 'loading' });
  useEffect(() => {
    if (!held) {
      setView({ kind: hold.kind === 'loading' ? 'loading' : 'unavailable' });
      return;
    }
    let active = true;
    setView({ kind: 'loading' });
    void overlap((ctx) => held.plain.list({}, ctx)).then((result) => {
      if (!active) return;
      if (result.kind === 'done') setView({ kind: 'ready', rows: result.value });
      else setView({ kind: 'unavailable' });
    });
    return () => { active = false; };
  }, [held, overlap, hold.kind]);
  if (view.kind === 'loading')
    return <section data-manolo-work data-work-state="loading"><h2>Work</h2><p>Loading work…</p></section>;
  if (view.kind === 'unavailable')
    return <section data-manolo-work data-work-state="unavailable"><h2>Work</h2><p>Work unavailable</p></section>;
  const rows = view.rows;
  return (
    <section data-manolo-work data-work-state="ready">
      <h2>Work</h2>
      {rows.length === 0 ? <p>No work yet</p> : (
        <ul>
          {rows.map((row) => (
            <li key={row.initiative} data-work-status={row.status}>
              {row.status === 'complete'
                ? (row.outcome ? OUTCOMES[row.outcome] : 'Complete')
                : (STATUS[row.status] ?? 'Status unavailable')}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}`;

  for (const [path, content] of Object.entries({
    'work.ts': contract,
    'work-server.ts': server,
    'today/work-view.tsx': view,
  })) {
    await writeFile(join(dir, path), content, { flag: 'wx' });
  }
  async function patch(path, prefix, replacements) {
    const file = join(dir, path);
    let source = await readFile(file, 'utf8');
    for (const [needle, replacement] of replacements) {
      if (source.split(needle).length !== 2) throw Error(`Review work fixture hook in ${path}`);
      source = source.replace(needle, replacement);
    }
    await writeFile(file, prefix + '\n' + source);
  }
  await patch('server.ts', `import { serveWork } from './work-server.ts';`, [
    ['servePersonalDM(host);', 'servePersonalDM(host); serveWork(host);'],
  ]);
  await patch('today/web.tsx', `import { WorkView } from './work-view.tsx';`, [
    ['<h1>Today</h1>', '<h1>Today</h1>\n        <WorkView />'],
    [
      "  return me?.kind === 'person' && me.owner ? <Today key={me.person} /> : null;",
      "  return (\n    <div style={{ display: 'contents' }} data-manolo-shell={me === undefined || me === null ? 'loading' : me.kind === 'person' && me.owner ? 'owner' : 'denied'}>\n      {me?.kind === 'person' && me.owner ? <Today key={me.person} /> : null}\n    </div>\n  );",
    ],
  ]);
}
