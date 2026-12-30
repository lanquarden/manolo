import { useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import { useState } from 'react';
import { Discord } from './discord.ts';

export function DiscordView() {
  const hold = useHeld(Discord, {}, []);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const [route, set] = useState('');
  const [review, show] = useState<{ description: string; digest: string; active: boolean }>();
  const [status, say] = useState('');
  if (!held) return null;
  const disabled = !route || action.pending;
  return (
    <details>
      <summary>Discord channels</summary>
      <p>
        Only for fresh private channel sessions. Confirmation permanently blocks tools, automatic retries,
        compaction and grid work. Archive before plugin removal. The model and recipients may see the instructions
        and history. Use a dedicated parent with fixed permissions. Public thread history is visible to the parent
        audience, guild owner and administrators. Never include DM-only data in inherited context.
      </p>
      <p>
        These controls only authorize agent replies. They do not start or stop independently authorized incident
        alerts.
      </p>
      <label>
        Provisioned route ID{' '}
        <input
          value={route}
          maxLength={80}
          disabled={action.pending}
          onChange={(event) => {
            set(event.target.value);
            show(undefined);
            say('');
          }}
        />
      </label>
      <button
        disabled={disabled}
        onClick={async () => {
          show(undefined);
          say('');
          const result = await action.run((ctx) => held.plain.review({ route }, ctx));
          if (result.kind === 'done') show(result.value);
        }}
      >
        Review Discord route
      </button>
      {review && (
        <>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{review.description}</pre>
          {review.active ? (
            'Confirmed at review'
          ) : (
            <button
              disabled={disabled}
              onClick={async () => {
                const result = await action.run((ctx) =>
                  held.plain.confirm({ route, digest: review.digest }, ctx),
                );
                show(undefined);
                if (result.kind === 'done') say('Confirmed');
              }}
            >
              Confirm route and disable tools
            </button>
          )}
        </>
      )}
      <button
        disabled={disabled}
        onClick={async () => {
          show(undefined);
          say('');
          const result = await action.run((ctx) => held.plain.revoke({ route }, ctx));
          if (result.kind === 'done') say('Revoked');
        }}
      >
        Revoke Discord route
      </button>
      <span role="status">{status}</span>
      {action.error && <p role="alert">Unavailable. Check the provisioned route, then review again.</p>}
    </details>
  );
}
