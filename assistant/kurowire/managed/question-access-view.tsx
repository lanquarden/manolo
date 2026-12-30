import { useEffect, useState } from 'react';
import type { WorkspaceId } from '@earendil-works/pi-roam/v1';
import { useHeld, useAction } from '@earendil-works/pi-roam/v1/web';
import { QuestionOwner, type Record, type Review, type Purpose } from './question-access.ts';
import type { Expected } from './decision.ts';
import type { Matter } from './questions/kept.ts';

// Always available to a signed owner, including after a freeze, closure or route removal.
export function QuestionHistory() {
  const hold = useHeld(QuestionOwner, {}, []);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const [rows, set] = useState<Record[]>();
  if (!held) return null;
  return (
    <details>
      <summary>Question grants · review or revoke</summary>
      <button
        disabled={action.pending}
        onClick={async () => {
          set(undefined);
          const r = await action.run((ctx) => held.plain.history({}, ctx));
          if (r.kind === 'done') set([...r.value]);
        }}
      >
        Refresh question grants
      </button>
      <p>Last recorded state only. Refresh after changes. Revocation cannot recall disclosed data.</p>
      {rows?.map((row) => (
        <p key={row.grant} style={{ overflowWrap: 'anywhere' }}>
          {row.action} · {row.state} · expires {new Date(row.expires).toISOString()} · question {row.question}{' '}
          · agent {row.agent} · grid {row.grid} · grant {row.grant}{' '}
          {!row.state.includes('revoked') && (
            <button
              disabled={action.pending}
              onClick={async () => {
                const r = await action.run((ctx) => held.plain.revoke({ grant: row.grant }, ctx));
                if (r.kind === 'done') set(rows.map((old) => (old.grant === row.grant ? r.value : old)));
              }}
            >
              Revoke question grant
            </button>
          )}
        </p>
      ))}
      {action.error && <p>Unknown. Refresh before acting.</p>}
    </details>
  );
}

export function QuestionAccess({
  project,
  expected,
  matter,
}: {
  project: WorkspaceId;
  expected: Expected;
  matter: Matter;
}) {
  const hold = useHeld(QuestionOwner, {}, ['revoked']);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const [review, show] = useState<Review>();
  const [receipt, report] = useState('');
  const [advice, set] = useState<Record[]>([]);
  useEffect(() => {
    if (!advice.length) return;
    const next = Math.min(...advice.map((row) => row.expires));
    const timer = setTimeout(() => set([]), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [advice]);
  if (
    !held ||
    matter.questions.length !== 1 ||
    !matter.questions[0]!.choices ||
    matter.questions[0]!.several ||
    matter.look?.length
  )
    return null;
  async function prepare(actionName: Purpose) {
    if (!held) return;
    show(undefined);
    report('');
    const r = await action.run((ctx) => held.plain.review({ project, expected, action: actionName }, ctx));
    if (r.kind === 'done') show(r.value);
    else report('Not eligible. Answer directly.');
  }
  return (
    <details
      onToggle={() => {
        show(undefined);
        set([]);
      }}
    >
      <summary>One-time question access</summary>
      <p>
        Only for a traced Lead question. A read shares the full question with anyone directing the source
        session, including its model. Advice permits one numbered suggestion, not a read. Neither answers for
        you. Do not share sensitive or owner-only decisions.
      </p>
      <button disabled={action.pending} onClick={() => prepare('read')}>
        Review one read
      </button>{' '}
      <button disabled={action.pending} onClick={() => prepare('recommend')}>
        Review one recommendation
      </button>
      {review && (
        <>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', direction: 'ltr' }}>
            {review.text}
          </pre>
          <button
            disabled={action.pending}
            onClick={async () => {
              show(undefined);
              const r = await action.run((ctx) => held.plain.authorize(review, ctx));
              report(
                r.kind === 'done'
                  ? `Granted ${r.value.action} once. Tell the source session the grid ${r.value.grid}, request ${r.value.request} and grant ${r.value.grant}.`
                  : 'Unknown. Refresh question grants; do not retry.',
              );
            }}
          >
            Grant this exact access once
          </button>{' '}
          <button onClick={() => show(undefined)}>Cancel review</button>
        </>
      )}
      <p aria-live="polite" style={{ overflowWrap: 'anywhere' }}>
        {receipt}
      </p>
      <button
        disabled={action.pending}
        onClick={async () => {
          set([]);
          const r = await action.run((ctx) => held.plain.advice({ project, expected }, ctx));
          if (r.kind === 'done') set([...r.value]);
        }}
      >
        Check nonbinding advice
      </button>
      {advice
        .filter((row) => row.expires > Date.now() && !held.data.revoked.includes(row.grant))
        .map((row) => (
          <p key={row.grant}>
            Nonbinding suggestion from {row.agent}: {matter.questions[0]!.choices![row.choice - 1]} · not an
            answer
          </p>
        ))}
    </details>
  );
}
