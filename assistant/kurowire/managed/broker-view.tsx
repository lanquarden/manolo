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
  async function decide(decision: 'approve' | 'revoke') {
    if (!snapshot || !held) return;
    setReceipt('');
    const result = await action.run((ctx) => held.plain.decide({ review: snapshot.review, decision }, ctx));
    if (result.kind !== 'done') return;
    show(decision === 'approve' ? { ...snapshot, status: 'approved' } : undefined);
    setReceipt(decision === 'approve' ? 'Approved once' : 'Revoked');
  }
  return (
    <details>
      <summary>Synthetic status trial</summary>
      <p>Simulated only. Anyone directing this session could use the approval once before expiry.</p>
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
          {snapshot.status === 'inspect' ? null : snapshot.status === 'approved' ? (
            'Already approved'
          ) : (
            <button disabled={action.pending} onClick={() => decide('approve')}>
              Approve status once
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
