# H1 Household interface (stock Roam 1.11.0)

Everything lives under `roam/household/`. The pilot is untouched. Use Node 26 (`roam/node_modules/node-linux-x64/bin/node`).

## Service entrypoint

```js
import { startHousehold } from "./roam/household/service.mjs";
const house = await startHousehold({ file, members, owner, port, now, booking, bookingFile, retentionMs });
// house: { url, close(), revoke(name), removeMember(name), booking }
```

- `file`: SQLite path (durable list, membership revocations, scheduling, preferences, bookings/receipts).
- `members`: `{ [name]: bearerToken }` (pilot shape). Tokens are never returned or logged.
- `owner`: optional member name allowed to approve bookings; defaults to the first member key.
- `now`: optional epoch-ms clock (tests); `retentionMs` accepted but individual responses are deleted as soon as a round completes, expires or is invalidated.
- `booking`: optional `createFakeBooking(...)` adapter; otherwise the service opens one at `bookingFile ?? file + ".booking.sqlite"` and owns it.
- `revoke(name)` (alias `removeMember`) persists revocation, bumps membership version, and invalidates every open round. All checks recheck current membership before commit.

CLI: `node roam/household/server.mjs`

Env: `PI_HOUSEHOLD_FILE` (default `./household.sqlite`), `PI_HOUSEHOLD_MEMBERS` (JSON map) or
`PI_HOUSEHOLD_MEMBERS_FILE` (`{members, owner}`), `PI_HOUSEHOLD_OWNER`, `PI_HOUSEHOLD_PORT` (default 8787),
`PI_HOUSEHOLD_BOOKING_FILE`, and opt-in `PI_HOUSEHOLD_HOST` (default `127.0.0.1`; set `0.0.0.0` for Kubernetes).
Prints only `household service listening on http://<host>:<port>`.

## HTTP contract

Auth is `Authorization: Bearer <token>` on every route; missing/unknown = 401, revoked = 403. JSON bodies are
strict (unknown fields = 400), max 16 KiB. `Expect: 100-continue` is handled like the pilot.

### Shared list (unchanged pilot contract)

`GET /list` -> `{revision, items:[{id,text,done}]}`; `POST /list` exact add/check payloads with revision, delivery
replay and conflict semantics from `pilots/roam/household.mjs`.

### Scheduling

All scheduling successes return the caller's addressed snapshot `{requests:[RequestView]}` (200; 202 when a booking
reply was lost and its intent is pending). Errors are `{error}`.

RequestView (all fields always present):
```
{id,type,creator,recipients:[name],candidates:[YYYY-MM-DD],status,pending:[name],declinedBy:[name],
 shortlist:[YYYY-MM-DD],preference:"",canRespond:bool,canBook:bool,isOwner:bool,youResponded:bool,
 expiresAt,contributionExpiresAt,bookingId:"",bookingDate:"",
 bookingStatus:"none"|"pending"|"confirmed"|"reconciled",bookingReceiptId:"",bookingReconciledAt:0}
```
Status is `pending | shortlist | declined | invalidated | expired`. Only `shortlist` publishes dates, and only the
intersection. Individual availability responses are never in a view and are deleted on completion/expiry/invalidation.
Coordinator visibility: while a round is pending the service store contains each responded member's bounded date
subset (candidate dates only), request metadata, response names and operation hashes. Event titles/markers never reach
the service. On completion the subset rows are deleted and only the shortlist remains; on expiry or membership change
the subset rows are deleted and the shortlist is cleared. Preferences and bookings hold only shortlist dates,
idempotency keys and receipts.

- `GET /schedule/requests`: addressed requests only (recipient filter).
- `POST /schedule/requests`: `{op:"create",id:<uuid>,type:"common-weekends",recipients?:[names],candidates:[dates],
  expiresAt,contributionExpiresAt?,retentionMs?}`. `candidates` 1..8 unique valid dates; `recipients` defaults to all
  current members; creator must be a recipient. `expiresAt > now`, `contributionExpiresAt <= expiresAt`.
- `POST /schedule/requests/:id/respond`: `{op:"respond",id:<uuid>,request:<pathId>,dates?:[dates] | decline:true}`.
  Exactly one of `dates` (unique subset of request candidates) or `decline:true`. A decline makes status `declined`.
  Completion intersects dates in candidate order. Responses after `contributionExpiresAt` or expiry are 410.
- `POST /schedule/requests/:id/prefer`: `{op:"prefer",id:<uuid>,request,date}`. `date` must be in the current
  shortlist. This records a preference only; it cannot book. Exact replay is idempotent; changed payload under the
  same `id` is 409.
- `POST /schedule/requests/:id/book`: `{op:"book",id:<uuid>,request,date}`. Owner only (else 403 `forbidden`).
  Rechecks current membership, non-expiry, shortlist and date membership, then records a pending intent + idempotency
  key before calling the fake booking destination. Success is `confirmed` with a receipt; a destination that commits
  then loses its reply leaves `pending` and returns 202. Replay of the same op never creates a second effect.
- `POST /schedule/bookings/:id/reconcile`: `{op:"reconcile",id:<uuid>,booking}`. Owner only. Reads the destination by
  idempotency key; a found effect becomes `reconciled` with one durable receipt, otherwise 409 `not found`. Repeated
  reconcile is idempotent.
- Membership change/revocation invalidates old rounds before publication; a removed member's queued write is 403.
- Expired request/contribution cannot respond/book.

### Home-local disclosure

`roam/household/disclosure.mjs`:
```js
discloseAvailability({ requestId, operationId, candidates, calendar, policy })
```
`calendar = {events:[{date, busy:true/false, title?, marker?}]}`, `policy = {mode:"free-dates"|"decline",
maxDates?}`. It returns the exact `respond` body containing only bounded candidate dates (or `decline:true`); event
titles/markers are never copied. The plugin server facet calls this before posting; the service rejects dates outside
the request candidates and bounds schema length.

### Fake booking destination

`roam/household/fake-booking.mjs`: `createFakeBooking({file, now, failAfterCommit})` returns
`{book, lookup, effects(), failNextReply(), close()}`. Effects live in its own SQLite file keyed by idempotency key;
`failNextReply()` commits and throws to simulate a lost reply.

## Stock Roam 1.11.0 plugin

Mount `roam/household/plugin` as a Roam plugin (manifest `manolo.household`, version `1.1.0`, independent of Roam).
The plugin is self-contained (its disclosure logic lives inside `plugin/`). Provide the member fixture at
`PI_HOUSEHOLD_MEMBER_FILE` or default `/pilot-member.json`:
`{url, token, calendarFile? | calendar?, disclosure?}`. `calendarFile` resolves relative to the config file.
One app: `/?app=manolo.household.shopping` (shopping list + scheduling; no duplicate app/role controls).

Selectors (accessible):
- Shopping (pilot-compatible): textbox `Item`, button `Add`, checkbox named by item text.
- Scheduling: heading `Find common weekends`, textbox `Weekend dates`, button `New weekend request`,
  request section `Request <id>` with visible `Status: <status>`, `Pending: ...`, button `Share availability`,
  button `Decline`, buttons `Choose <date>`, buttons `Approve booking <date>` (only when `canBook`), button
  `Reconcile booking`, booking line `Booking: <date> (<status>)` with `receipt <id>`.

Focused tests live outside `test/` as `*.spec.mjs`: `roam/node_modules/node-linux-x64/bin/node --test roam/household/checks/*.spec.mjs`.
