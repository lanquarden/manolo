import { allow, bool, callerKeyOf, constant, contribute, deny, PersonId, SessionId, sleep, ThingId, withAbortSignal, WorkspaceId } from '@earendil-works/pi-roam/v1';
import { admitOwner, OwnerAccess, ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { runAsServer } from './as-server.ts';
import { type Binding, GrantStore, MAX_GRANTS, serializeLeadNotice } from './coordination-store.ts';
import { kurowireAuthor } from './deliver.ts';
import { LeadNoticeOwner, LeadNoticeWorker, noticeCall, type Compose } from './lead-notices.ts';
import { live, newPermission, receipt, serializeNoticeBoards, unavailable, type Item, type Permission } from './lead-notice-store.ts';
import { heldForNative } from './notifications.ts';
import { kurowirePlugin } from './plugin.ts';
import { Queue } from './queue-contract.ts';
import type { PluginHost, Root } from './root.ts';
import { KurowireStore } from './store.ts';
import { legacyLeadNoticePrefix, noticePrefix } from './trace-links.ts';

const exact = (a: Binding, b: Permission) => a.generation === b.generation && a.owner === b.owner &&
  a.source === b.source && a.agent === b.agent && a.target === b.target && a.operator === b.operator &&
  a.from === b.from && a.to === b.to;
const pin = ({ generation, permission }: Permission) => ({ generation, permission });
function check(ok: unknown): asserts ok { if (!ok) throw unavailable(); }
function clean({ key, category, text }: Compose): Compose {
  // Data only; do not carry attachments, markdown links, or control characters.
  const value = text.normalize('NFKC').replace(/ +/g, ' ').trim();
  if (!/^[a-zA-Z0-9][\w.-]{0,63}$/.test(key) || !value || value.length > 400 ||
      /[\p{C}\p{Zl}\p{Zp}<>@`{}\\]|:\/\/|\b(?:www\.|bearer\b|password|passphrase|secret|token|authorization|cookie|api[-_ ]?key|private key)/iu.test(text + ' ' + value)) throw unavailable();
  return { key, category, text: value };
}

const Endpoints = kurowirePlugin.local('lead-notice-board-guard', {
  version: 1,
  params: { owner: PersonId, source: ThingId, target: ThingId, agent: SessionId, operator: SessionId,
    from: WorkspaceId, to: WorkspaceId },
  members: { valid: bool() },
});
function boardGuard({ owner, source, target, agent, operator, from, to }: Permission, root: Root) {
  return root.get(Endpoints, { owner, source, target, agent, operator, from, to });
}
function onBoards<T>(p: Permission, root: Root, action: () => Promise<T>) {
  return serializeNoticeBoards([p.source, p.target], root, action);
}

export function serveLeadNotices(host: PluginHost, route: (binding: Binding, root: Root) => Promise<void>) {
  host.serve(Endpoints, ({ owner, source, target, agent, operator, from, to }, self) => {
    const boards = self.get(KurowireStore, {}).boards.one;
    const a = self.liveQuery(boards, { grid: source }, { first: 1 });
    const b = self.liveQuery(boards, { grid: target }, { first: 1 });
    const authority = self.get(OwnerAccess, { callerKey: callerKeyOf({ kind: 'person', person: owner }) });
    return { valid: self.derive([a, b, authority.owner], ([x, y, owned]) => {
      const first = x.rows[0], second = y.rows[0];
      return owned && first?.grid === source && first.place === from && second?.grid === target &&
        second.place === to && !first.board.settings.frozen && !second.board.settings.frozen &&
        !first.board.settings.hourly && !second.board.settings.hourly &&
        first.board.agents.some(m => m.id === agent && m.operator) &&
        second.board.agents.some(m => m.id === operator && m.operator);
    }) };
  });
  async function current(p: Permission, root: Root) {
    check(live(p, p.permission));
    const grants = await root.get(GrantStore, {});
    const g = await grants.getGrant({ agent: p.agent, target: p.target }, root);
    check(g && exact(g, p));
    await route(g, root);
    const coordinator = await root.get(Queue, { session: p.agent });
    const lead = await root.get(Queue, { session: p.operator });
    const [a, b] = await Promise.all([coordinator.context({}, root), lead.context({}, root)]);
    check(a.main === p.origin && b.main === p.destination);
    return { coordinator, lead, a };
  }
  async function prove(p: Permission, side: 'lead' | 'coordinator', nonce: string, call: string, root: Root) {
    const at = await current(p, root);
    check(await at[side].proveQuestion({ nonce, call, owner: p.owner,
      main: side === 'lead' ? p.destination : p.origin, direct: true }, root));
  }
  const active = new Set<string>();
  async function wake(p: Permission, row: Item, root: Root) {
    if (active.has(row.id)) return;
    active.add(row.id);
    try {
      await serializeLeadNotice(p.generation, async () => {
        const store = await root.get(GrantStore, {});
        const key = { ...pin(p), id: row.id };
        const request = `${noticePrefix}lead-inbox:${row.id}`;
        if (row.phase === 'claiming') {
          // A crash before or after send is indistinguishable without a positive
          // receipt. Check both exact keys, but never resend an uncertain
          // admission, even across a reset.
          const { coordinator } = await current(p, root);
          const entry = await coordinator.auditSubmission({ conversation: p.origin, requests: [request, `${legacyLeadNoticePrefix}${row.id}`] }, root);
          await store.phase({ ...key, op: entry > 0 ? 'admitted' : 'uncertain' }, root);
          return;
        }
        await onBoards(p, root, async () => {
          const { coordinator, a } = await current(p, root);
          if (a.busy || a.stopped || await heldForNative(p.agent, root)) return;
          if (!(await store.phase({ ...key, op: 'claim' }, root))) return;
          // Recheck after the durable claim. Expiry and destination cursor
          // are checked in the worker's admission commit as well.
          await current(p, root);
          const state = await coordinator.say({ main: p.origin, cursor: a.cursor, request,
            author: kurowireAuthor('Cross-grid status'), alone: true, since: null, wakes: false,
            expires: Math.min(row.until, p.expires),
            text: 'Lead inbox status only. An unread Lead notice is stored. Nothing was acknowledged. No tools this turn; use the Lead inbox on a later ordinary owner turn.' }, root);
          await store.phase({ ...key, op: state === 'said' ? 'admitted' : state === 'lost' ? 'uncertain' : 'retry' }, root);
        });
      });
    } finally { active.delete(row.id); }
  }
  host.serve(LeadNoticeOwner, (_, principal, _admitted, self) => {
    check(principal.kind === 'person');
    const owner = principal.person, runtime = self.registry(ServerRuntime);
    function asOwner<T>(ctx: Root, fn: (root: Root) => Promise<T>) {
      check(ctx.principal?.kind === 'person' && ctx.principal.signIn && ctx.principal.person === owner);
      return runAsServer(runtime.value.host, fn, ctx);
    }
    function view(g: Binding, p?: Permission) {
      const { source, agent, target, operator, generation } = g;
      return { source, agent, target, operator, expected: `${generation}:${p?.permission ?? ''}`,
        mode: !p || !live(p, p.permission) ? 'off' as const : p.wake ? 'wake' as const : 'manual' as const };
    }
    return {
      pairs: (_, ctx) => asOwner(ctx, async root => {
        const grants = await root.get(GrantStore, {});
        const { items } = await grants.grants.byOwner.page({ owner }, MAX_GRANTS, root);
        const pairs = await (await root.get(GrantStore, {})).pairs({}, root);
        return items.map(g => view(g, pairs.find(p => exact(g, p))));
      }),
      configure: (args, ctx) => asOwner(ctx, async root => {
        const { source, agent, target, operator, expected, mode } = args;
        const grants = await root.get(GrantStore, {});
        const g = await grants.getGrant({ agent, target }, root);
        check(g && g.owner === owner && g.source === source && g.operator === operator);
        const pairs = await (await root.get(GrantStore, {})).pairs({}, root);
        const p = pairs.find(p => exact(g, p));
        check(expected === view(g, p).expected);
        const next = { source, agent, target, operator, owner, from: g.from, to: g.to, generation: g.generation,
          ...newPermission(), wake: mode === 'wake', origin: '', destination: '' };
        if (mode !== 'off') {
          await route(g, root);
          const [a, b] = await Promise.all([agent, operator].map(async session =>
            (await root.get(Queue, { session })).context({}, root)));
          next.origin = a!.main; next.destination = b!.main;
          check(next.origin && next.destination);
        }
        await serializeLeadNotice(g.generation, async () => {
          const save = () => grants.configureNotice({ pair: next, expected: p?.permission ?? null, off: mode === 'off' }, root);
          if (mode === 'off') await save();
          else await onBoards(next, root, async () => {
            await current(next, root);
            await save();
          });
        });
        return null;
      }),
    };
  }, { admit: admitOwner });
  host.serve(LeadNoticeWorker, (_, _principal, { session }, self) => {
    const runtime = self.registry(ServerRuntime);
    function run<T>(ctx: Root, fn: (root: Root) => Promise<T>) {
      check(ctx.principal?.kind === 'worker' && ctx.principal.session === session);
      return runAsServer(runtime.value.host, fn, ctx);
    }
    async function pairs(root: Root, side: 'agent' | 'operator') {
      return (await (await root.get(GrantStore, {})).pairs({}, root)).filter(p => p[side] === session && live(p, p.permission));
    }
    return {
      send: ({ item, nonce }, ctx) => run(ctx, async root => {
        const matches = await pairs(root, 'operator');
        check(matches.length === 1);
        const p = matches[0]!;
        const payload = clean(item);
        check(payload.text === item.text);
        return serializeLeadNotice(p.generation, () => onBoards(p, root, async () => {
          await prove(p, 'lead', nonce, noticeCall('send', p.target, payload), root);
          return receipt(await (await root.get(GrantStore, {})).persist({ ...pin(p), item: payload }, root));
        }));
      }),
      read: ({ nonce }, ctx) => run(ctx, async root => {
        const out: { id: string; category: Compose['category']; text: string; at: number; wakeAdmitted: boolean; receipt: string }[] = [];
        const checked: Permission[] = [];
        const store = await root.get(GrantStore, {});
        for (const p of await pairs(root, 'agent')) {
          if (!(await prove(p, 'coordinator', nonce, noticeCall('read', p.source), root).then(() => true, () => false))) continue;
          const rows = await serializeLeadNotice(p.generation, async () => {
            await prove(p, 'coordinator', nonce, noticeCall('read', p.source), root);
            const rows = await store.read({ ...pin(p), limit: 8 - out.length }, root);
            await prove(p, 'coordinator', nonce, noticeCall('read', p.source), root);
            return rows;
          });
          checked.push(p);
          out.push(...rows.map(r => ({ id: r.id, category: r.category, text: r.text, at: r.at,
            wakeAdmitted: r.phase === 'admitted', receipt: r.receipt! })));
          if (out.length === 8) break;
        }
        check(checked.length);
        // Multi-route reads build one reply. A pair checked earlier can be
        // retired while another worker is being inspected. Reprove the full
        // batch, then take one snapshot of every exact permission so the
        // response linearizes before or after a concurrent revoke, not both.
        const guards = await Promise.all(checked.map(p => boardGuard(p, root)));
        await Promise.all(checked.map(p => prove(p, 'coordinator', nonce, noticeCall('read', p.source), root)));
        check(await store.verifyNoticeRead({ pairs: checked.map(pin) }, root));
        // Chord adopts live board queries in the same commit batch as native
        // board writes. Read their current values without another await.
        check(guards.every(g => g.state.value.kind === 'live' && g.valid.value));
        return out;
      }),
      acknowledge: ({ id, receipt: token, nonce }, ctx) => run(ctx, async root => {
        const store = await root.get(GrantStore, {});
        for (const p of await pairs(root, 'agent')) {
          const result = await serializeLeadNotice(p.generation, () => onBoards(p, root, async () => {
            await prove(p, 'coordinator', nonce, noticeCall('ack', p.source, { id, receipt: token }), root);
            return store.acknowledge({ ...pin(p), id, receipt: token }, root);
          })).catch(() => undefined);
          if (result) return result;
        }
        throw unavailable();
      }),
    };
  }, { admit: (_, p) => constant(p.kind === 'worker' ? allow({ session: p.session }) : deny('Session workers only')) });
  contribute(host, kurowirePlugin.id('lead-inbox-wakes'), self => {
    const runtime = self.registry(ServerRuntime);
    self.onLive(async ctx => {
      while (!ctx.abortSignal?.aborted) {
        await runAsServer(runtime.value.host, async root => {
          const store = await root.get(GrantStore, {});
          for (const p of await store.pairs({}, root)) {
            if (!p.wake || !live(p, p.permission)) continue;
            const pending = await store.pending(pin(p), root);
            for (const row of pending) {
              const attempt = withAbortSignal(AbortSignal.timeout(6000), ctx);
              await runAsServer(runtime.value.host, scope => wake(p, row, scope), attempt).catch(() => {});
            }
          }
        }, ctx).catch(() => {});
        await sleep(5000, ctx);
      }
    });
  });
}
