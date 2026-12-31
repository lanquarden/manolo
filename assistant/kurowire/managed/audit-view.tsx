import { useState } from 'react';
import { epochNow, type EpochMs } from '@earendil-works/pi-roam/v1';
import { ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import type { Grant } from './coordination.ts';
import { WINDOW, LOOKBACK, TTL, AuditOwner, type Scope, type Receipt } from './auditor.ts';

const kinds: Scope['kinds'] = ['anchor', 'handoff', 'compaction', 'tool', 'usage', 'failure'];
const key = (g: Grant) => [g.source, g.agent, g.target, g.operator].join(':');
export function AuditView({
  grants,
  name,
}: {
  grants: readonly Grant[];
  name: (grid: string, session: string) => string;
}) {
  const hold = useHeld(AuditOwner, {}, []);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const [selected, select] = useState('');
  const [events, setEvents] = useState<Scope['kinds']>([]);
  const [rows, setRows] = useState<Receipt[]>([]);
  const [historical, setHistorical] = useState(false);
  const [until, setUntil] = useState('');
  const [minutes, setMinutes] = useState('15');
  const [anchor, setAnchor] = useState('');
  const endTime = Date.parse(until + 'Z');
  const startTime = endTime - Number(minutes) * 60_000;
  const invalid =
    historical &&
    (!Number.isSafeInteger(endTime) ||
      endTime > Date.now() ||
      startTime < Date.now() - LOOKBACK ||
      !Number.isInteger(Number(minutes)) ||
      Number(minutes) < 1 ||
      Number(minutes) > 15 ||
      (anchor !== '' && (!/^[1-9]\d*$/.test(anchor) || !Number.isSafeInteger(Number(anchor) + 1))));
  const [message, setMessage] = useState('');
  const route = grants.find((g) => key(g) === selected);
  if (!held) return null;
  const api = held.plain;
  async function refresh() {
    const result = await action.run((ctx) => api.history({}, ctx));
    if (result.kind === 'done') setRows([...result.value]);
  }
  return (
    <details style={{ overflowWrap: 'anywhere' }}>
      <summary>Lead metadata audits</summary>
      <p>
        Only main conversation 1. Default: previous 15 minutes. Expires in five minutes. Partial coverage.
        Metadata can remain in the Auditor’s history after revocation.
      </p>
      <span>
        Auditor → Lead{' '}
        <select
          aria-label="Auditor → Lead"
          value={selected}
          onChange={(e) => {
            select(e.target.value);
            setEvents([]);
            setAnchor('');
            setMessage('');
          }}
        >
          <option value="">Choose an existing route</option>
          {grants.map((g) => (
            <option key={key(g)} value={key(g)}>
              {name(g.source, g.agent)} → {name(g.target, g.operator)}
            </option>
          ))}
        </select>
      </span>
      {route && (
        <p>
          Auditor {route.agent} on {route.source} → Lead {route.operator} on {route.target}
        </p>
      )}
      <p>
        <label>
          <input
            type="checkbox"
            checked={historical}
            onChange={(e) => {
              setHistorical(e.target.checked);
              setMessage('');
            }}
          />
          Choose a past window
        </label>
      </p>
      {historical && (
        <fieldset>
          <legend>Last seven days · UTC</legend>
          <label>
            End (UTC, exclusive){' '}
            <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
          </label>
          <label>
            Minutes before end{' '}
            <input
              type="number"
              min="1"
              max="15"
              value={minutes}
              onChange={(e) => setMinutes(e.target.value)}
            />
          </label>
          <label>
            Upper entry ID (optional){' '}
            <input inputMode="numeric" value={anchor} onChange={(e) => setAnchor(e.target.value)} />
          </label>
          <p>
            To skip later activity, open Context handed off or Context compacted in the Lead’s desktop
            transcript. Enter the number from the Handoff # or Summary # tab. The scan starts there, including
            that entry, and moves backwards.
          </p>
          {invalid ? (
            <p>
              Choose a past end and 1–15 minutes within the last seven days. Use only a positive entry number
              or leave blank.
            </p>
          ) : (
            <p>
              {new Date(startTime).toISOString()} to {new Date(endTime).toISOString()}
            </p>
          )}
        </fieldset>
      )}
      {kinds.map((k) => (
        <label key={k}>
          <input
            type="checkbox"
            checked={events.includes(k)}
            onChange={(e) => setEvents(e.target.checked ? [...events, k] : events.filter((v) => v !== k))}
          />
          {k}{' '}
        </label>
      ))}
      <button
        disabled={!route || !events.length || invalid || action.pending}
        onClick={async () => {
          if (!route) return;
          const { source, agent, target, operator } = route;
          const now = epochNow();
          const end = historical ? (endTime as EpochMs) : now;
          setMessage('');
          const result = await action.run((ctx) =>
            api.authorize(
              {
                source,
                agent,
                target,
                operator,
                conversation: ROOT_MAIN,
                start: (historical ? startTime : end - WINDOW) as EpochMs,
                ...(historical ? { historical: true, ...(anchor ? { upper: Number(anchor) } : {}) } : {}),
                end,
                expires: (now + TTL) as EpochMs,
                kinds: events,
              },
              ctx,
            ),
          );
          if (result.kind === 'done') {
            setMessage(
              `Tell Auditor ${agent} to use audit_lead with grid ${target}, grant ${result.value.grant}, page 1.`,
            );
            await refresh();
          }
        }}
      >
        Grant five-minute audit
      </button>
      <p>{message}</p>
      <button disabled={action.pending} onClick={() => void refresh()}>
        Refresh audit receipts
      </button>
      <p>Last recorded authorizations, not proof of delivery. Route changes can invalidate grants.</p>
      {rows.filter(({record})=>!record.investigation).map(({ record: r, retired }) => (
        <p key={r.grant} data-audit={r.grant}>
          {r.grant} · {r.scope.agent} → {r.scope.operator} · {r.scope.kinds.join(', ')} ·{' '}
          {r.scope.upper && `through #${r.scope.upper} · `}
          {new Date(r.scope.start).toISOString()} to {new Date(r.scope.end).toISOString()} · expires{' '}
          {new Date(r.scope.expires).toISOString()} · attempts {r.attempts} · authorized pages{' '}
          {r.authorized.length} ·{' '}
          {r.revoked ? (
            'revoked'
          ) : retired ? (
            'retired'
          ) : r.scope.expires <= Date.now() ? (
            'expired'
          ) : (
            <button
              disabled={action.pending}
              onClick={async () => {
                const result = await action.run((ctx) => api.revoke({ grant: r.grant }, ctx));
                if (result.kind === 'done') {
                  setMessage('');
                  await refresh();
                }
              }}
            >
              Revoke audit
            </button>
          )}
        </p>
      ))}
      {action.error && <p>Unknown. Refresh receipts before acting.</p>}
    </details>
  );
}
