import { useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import { useState } from 'react';
import { StatusOwner } from './broker.ts';

export function StatusView() {
  const hold = useHeld(StatusOwner, {}, []);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const [snapshot, show] = useState<{ review: string; status: string }>();
  const [receipt, setReceipt] = useState('');
  if (!held) return null;
  async function decide(decision: 'intent' | 'revoke') {
    if (!snapshot || !held) return;
    setReceipt('');
    const result = await action.run((ctx) => held.plain.decide({ review: snapshot.review, decision }, ctx));
    if (result.kind !== 'done') return;
    if (result.value.status === 'too-late' || result.value.status === 'unknown') {
      show(undefined);
      setReceipt(
        result.value.status === 'too-late'
          ? 'Too late to revoke: dispatch committed.'
          : 'Outcome unknown. Do not retry.',
      );
      return;
    }
    show(decision === 'intent' ? { ...snapshot, status: 'intent' } : undefined);
    setReceipt(decision === 'intent' ? 'Awaiting separate confirmation' : 'Revoked');
  }
  return (
    <details>
      <summary>One-time status check</summary>
      <p>
        The home server attests to the session. Anyone directing it or holding the workload key can use this
        once before expiry. Compare the details on the independent approval site.
      </p>
      {[false, true].map((revokeOnly) => (
        <button
          key={String(revokeOnly)}
          disabled={action.pending}
          onClick={async () => {
            show(undefined);
            setReceipt('');
            const result = await action.run((ctx) => held.plain.review({ revokeOnly }, ctx));
            if (result.kind === 'done') show(result.value);
          }}
        >
          {revokeOnly ? 'Find status to revoke' : 'Review status request'}
        </button>
      ))}
      {snapshot && (
        <>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{snapshot.review}</pre>
          {snapshot.status === 'inspect' ? null : snapshot.status === 'intent' ? (
            <a
              href={JSON.parse(snapshot.review).approval + '/#' + JSON.parse(snapshot.review).id}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open independent approval
            </a>
          ) : snapshot.status === 'approved' ? (
            'Already approved'
          ) : (
            <button disabled={action.pending} onClick={() => decide('intent')}>
              Prepare one-time approval
            </button>
          )}
          <button disabled={action.pending} onClick={() => decide('revoke')}>
            Deny or revoke status
          </button>
        </>
      )}
      {receipt && <p>{receipt}</p>}
      {action.error && <p role="alert">No eligible request or unavailable. Check before trying again.</p>}
    </details>
  );
}
