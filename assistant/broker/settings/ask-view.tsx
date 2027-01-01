import { useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import { useState } from 'react';
import { Secrets } from './contract.ts';

export function AskCard() {
  const hold = useHeld(Secrets, {}, []);
  return hold.kind === 'ready' ? <Decision held={hold.held} /> : null;
}
function Decision({ held }) {
  const action = useAction(held);
  const [review, show] = useState();
  const [notice, say] = useState('');
  async function decide(decision) {
    show(undefined);
    const result = await action.run(ctx => held.plain.decide({ review, decision }, ctx));
    const status = result.kind === 'done' ? result.value.status : 'unknown';
    say(status === 'done' ? 'Simulated check completed once.' : status === 'denied' ? 'Denied.' :
      'Outcome uncertain. Do not retry. Reconcile with the operator.');
  }
  return <section aria-label="One-time secret use">
    <strong>Check service status · simulation</strong>
    {!review && !notice && <button disabled={action.pending} onClick={async () => {
      const result = await action.run(ctx => held.plain.review({}, ctx));
      if (result.kind === 'done') show(result.value);
      else say('No eligible request.');
    }}>Review one use</button>}
    {review && <>
      <p>{review.requester} requests {review.name} · version {review.version}</p>
      <p>{review.action} {review.destination} · Parameters: {review.parameters}</p>
      <p>Result: {review.audience} · Expires {new Date(review.expires).toISOString()}</p>
      <details><summary>Exact binding</summary>
        <p>Home {review.home} · generation {review.generation}</p>
        <p>Item {review.ref}</p><p>Policy revision {review.revision}</p><p>Request {review.request}</p>
      </details>
      <button disabled={action.pending} onClick={() => decide('approve')}>Approve once</button>
      <button disabled={action.pending} onClick={() => decide('deny')}>Deny</button>
    </>}
    <p role="status">{notice}</p>
  </section>;
}
