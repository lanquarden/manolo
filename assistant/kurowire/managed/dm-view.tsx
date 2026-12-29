import { useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import { useState } from 'react';
import { PersonalDM } from './dm.ts';

export function DMView() {
  const hold = useHeld(PersonalDM, {}, []);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const [review, show] = useState<{ description: string; digest: string; active: boolean }>();
  if (!held) return null;
  return (
    <details>
      <summary>Personal WhatsApp DM</summary>
      <p>
        Only use a dedicated private agent. Confirming blocks grid messages, tasks, checks, cross-grid access,
        tools, automatic compaction and retries under this plugin, even after revocation. Stop and archive before
        plugin removal. Review the linked note again after edits. No history is copied.
      </p>
      <button
        disabled={action.pending}
        onClick={async () => {
          show(undefined);
          const result = await action.run((ctx) => held.plain.review({}, ctx));
          if (result.kind === 'done') show(result.value);
        }}
      >
        Review destination
      </button>
      {review && (
        <>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{review.description}</pre>
          {review.active ? (
            'Confirmed at review'
          ) : (
            <button
              disabled={action.pending}
              onClick={async () => {
                await action.run((ctx) => held.plain.confirm({ digest: review.digest }, ctx));
                show(undefined);
              }}
            >
              Confirm and disable tools
            </button>
          )}
        </>
      )}
      <button
        disabled={action.pending}
        onClick={async () => {
          await action.run((ctx) => held.plain.revoke({}, ctx));
          show(undefined);
        }}
      >
        Revoke personal DM
      </button>
      {action.error && <p role="alert">Unavailable. Check Home Ops configuration and review again.</p>}
    </details>
  );
}
