import { useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import { LeadNoticeOwner, type Pair } from './lead-notices.ts';
import { useState } from 'react';
import type { Static } from '@earendil-works/pi-roam/v1';

type Setting = Static<typeof Pair>;
export function LeadNoticeView({ name }: { name: (thing: string, agent: string, operator?: boolean) => string }) {
  const hold = useHeld(LeadNoticeOwner, {}, []);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const [pairs, setPairs] = useState<Setting[] | null>(null);
  async function load() {
    if (!held) return;
    await action.run(async ctx => { setPairs(await held.plain.pairs({}, ctx)); });
  }
  async function save(change: Setting) {
    if (!held) return;
    await action.run(async ctx => {
      await held.plain.configure(change, ctx);
      setPairs(await held.plain.pairs({}, ctx));
    });
  }
  return <details>
    <summary>Proactive Lead inbox settings</summary>
    <p>Off by default. Allow only the designated Lead to send data to the named coordinator on this existing route for seven days. This is separate from task and question wakes. Replacing a setting retires its notices. Turn it off before removing this capability.</p>
    <button disabled={!held || action.pending} onClick={() => void load()}>Refresh Lead inbox settings</button>
    {action.error && <p role="alert">{action.error}</p>}
    {pairs?.length === 0 && <p>No existing routes.</p>}
    {pairs?.map(pair => <div key={pair.expected}>
      <p>{name(pair.target, pair.operator, true)} → {name(pair.source, pair.agent, true)} · {pair.mode}</p>
      <button disabled={action.pending} onClick={() => void save({ ...pair, mode: 'manual' })}>Allow manual inbox only</button>{' '}
      <button disabled={action.pending} onClick={() => void save({ ...pair, mode: 'wake' })}>Allow inbox and up to six metadata wakeups</button>{' '}
      <button disabled={action.pending} onClick={() => void save({ ...pair, mode: 'off' })}>Turn off and retire inbox</button>
    </div>)}
  </details>;
}
