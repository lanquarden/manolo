import { defineFacet } from '@earendil-works/pi-roam/v1';
import { PiSettings, useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import { useState } from 'react';
import { Secrets, trial } from './contract.ts';

function SecretsRow() {
  const hold = useHeld(Secrets, {}, []);
  return hold.kind === 'ready' ? <Editor held={hold.held} /> : null;
}
function Editor({ held }) {
  const action = useAction(held);
  const [inventory, show] = useState();
  const [ref, choose] = useState('');
  const [policy, select] = useState('Deny');
  const [review, preview] = useState();
  const [notice, say] = useState('');
  const target = inventory?.choices.find(row => row.ref === ref);
  async function run(method, args) {
    say('');
    preview(undefined);
    const result = await action.run(ctx => held.plain[method](args, ctx));
    if (result.kind !== 'done') {
      show(undefined);
      say('Unavailable or changed. Reload to verify before editing.');
    } else if (method === 'preview') preview(result.value);
    else {
      if (method === 'commit') {
        const fresh = await action.run(ctx => held.plain.list({}, ctx));
        show(fresh.kind === 'done' ? fresh.value : undefined);
        say(fresh.kind === 'done' ? 'Policy saved.' : 'Policy saved. Reload to verify current settings.');
      } else {
        show(result.value);
        choose(result.value.choices[0]?.ref ?? '');
        select('Deny');
      }
    }
  }
  return <details>
    <summary>Secrets</summary>
    <p>Offline trial. Ask requires a separate decision for each use. No credential use is enabled.</p>
    <fieldset disabled={action.pending}>
      <button onClick={() => run('list', {})}>Load policies</button>
      {inventory && <>
        <label>Vault or item<select value={ref} onChange={event => {
          choose(event.target.value); preview(undefined); select('Deny'); say('');
        }}>{inventory.choices.map(row => <option key={row.ref} value={row.ref}>{row.name} · {row.ref.slice(0, 8)}</option>)}</select></label>
        {target && <>
          <p>Effective: {target.policy} ({target.source})</p>
          <label>New policy<select value={policy} onChange={event => {
            select(event.target.value); preview(undefined); say('');
          }}>{['Deny', 'Ask', 'Allow', ...(target.item ? ['Inherit'] : [])].map(p => <option key={p}>{p}</option>)}</select></label>
          <button onClick={() => run('preview', { ref, policy, revision: inventory.revision })}>Preview change</button>
          {review && <>
            <p>{target.name}: {review.before.policy} ({review.before.source}) → {review.after.policy} ({review.after.source})</p>
            <p>Affected items: {review.affected.length}</p>
            <ul>{review.affected.map(row => <li key={row.ref}>{row.name} · {row.ref.slice(0, 8)}: {row.before} ({row.from}) → {row.after} ({row.to})</li>)}</ul>
            <button onClick={() => run('commit', { ticket: review.ticket })}>Save policy</button>
          </>}
        </>}
      </>}
    </fieldset>
    <p role="status">{notice}</p>
  </details>;
}
export default defineFacet((_host, self) => {
  self.contribute(PiSettings, [{ slot: 'this-pi', part: trial.id('secrets'), order: 12, component: SecretsRow }]);
});
