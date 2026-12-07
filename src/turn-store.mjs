import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isPrincipal } from './principal.mjs';
import { withImmediateTransaction } from './sqlite.mjs';
import {
  MAX_TURN_INPUT, MAX_TURN_HISTORY, MAX_TURN_TOOLS, MAX_TOOL_IMAGE_BASE64, TOOL_IMAGE_TYPE,
} from './view-limits.mjs';

// The worker-side owner of web turn state (design §2, §4 and §9/S1). It replaces the relay's `web_turns`,
// `web_tool_images` and `liveTurns`: one volume, one writer, and no relay import.
//
// Two keys travel between the processes and both are derived here exactly as `relay-store.mjs` derives them, so an ID
// minted by the relay matches: the turn key is `sha256(['web', owner, agent, clientId])` and the session key is
// `sha256(['web-session', owner, agent])`. `turns.id` stores the turn key; `turns.client_id` is the client-visible ID the
// browser and the relay speak, and it is the ID the client-facing paths hand back.
//
// Every read is scoped. `turn`, `row`, `history`, `image`, `live`, `setLive` and `clearLive` name the owner, the agent and
// the client-visible turn ID and derive the stored key themselves; `visibleTurnId` takes a stored key but re-checks which
// scope it belongs to and answers nothing when it does not match. So a route handler cannot read across owners by
// forwarding `:id`, which is the only reason the relay's old `webLiveId(owner, id)` was safe. `advance()` is the one
// bare-key writer, and it is the worker's own turn loop acting on a row it just admitted.
export const TURN_STATES = ['submit', 'wait', 'done', 'failed'];
const PENDING = ['submit', 'wait'];
const MAX_OUTPUT = 32_000;
const MAX_HISTORY_LIMIT = 100;
const MAX_TURN_IMAGES = 100;
const MAX_IMAGE_INDEX = 999;
const MAX_STORED_IMAGE_BYTES = 8_000_000;
const MAX_LIVE_TURNS = 100;
const MAX_LIVE_BYTES = 256 * 1024;
// The transcript is read on every history load, so its text stays small once the images are out of it.
const MAX_TRANSCRIPT_BYTES = 512 * 1024;
// One admission token: a kid, a canonical payload and a signature. The authority module's own bound, restated here because
// the store refuses an over-long value before it writes one rather than storing something no verifier would accept.
const MAX_ADMISSION = 4096;
// The worker's own bound on the Task notices one admission may carry (`MAX_TASK_NOTICES` in the worker), restated so a
// caller cannot hand this store a list the worker route would never have accepted.
const MAX_NOTICES = 8;
// The images the owner pasted into the composer share `turn_images` with the tool images, under indices past the tool
// range (a turn stores at most `MAX_TURN_IMAGES` of those, so 0-99). A tool result can then never address, overwrite or
// clear an attachment the owner sent, and the two kinds stay distinguishable by index alone: `turns.images` names the
// prompt's own indices so a reload renders exactly those.
const PROMPT_IMAGE_BASE = 900;
const MAX_PROMPT_IMAGES = 4;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const TURN_KEY = /^[0-9a-f]{64}$/;
// The relay owns Inbox continuation IDs; a browser cannot preempt one. Kept from the relay's own admission rule.
const CONTINUATION = /^inbox-answer-[0-9a-f]{64}$/;

const bad = (statusCode, message) => Object.assign(new Error(message), { statusCode });

// The bounds a pasted image is held to, restated from the tool-image path because both kinds land in `turn_images`:
// four of the types the image route serves, base64 within the per-image characters and the per-turn bytes a transcript
// may carry. The worker checks these before it admits anything and this module checks them again, because it is the
// writer: a caller that never went through the worker cannot reach the table with a blob nobody bounded.
// Each entry comes back as `{ mimeType, data, blob }`, the blob being the exact bytes that will be stored.
export function promptImages(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_PROMPT_IMAGES) throw bad(400, 'Invalid turn images');
  let budget = MAX_STORED_IMAGE_BYTES;
  return value.map(image => {
    const mimeType = typeof image?.mimeType === 'string' && TOOL_IMAGE_TYPE.test(image.mimeType) ? image.mimeType : undefined;
    const data = typeof image?.data === 'string' && BASE64.test(image.data) ? image.data : undefined;
    if (!mimeType || !data || data.length > MAX_TOOL_IMAGE_BASE64) throw bad(400, 'Invalid turn image');
    const blob = Buffer.from(data, 'base64');
    if (blob.length === 0) throw bad(400, 'Invalid turn image');
    if (blob.length > budget) throw bad(413, 'Turn images are too large');
    budget -= blob.length;
    return { mimeType, data, blob };
  });
}
const conflict = () => bad(409, 'Turn ID was already used');
const derive = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const turnKey = (owner, agent, clientId) => derive('web', owner, agent, clientId);
const sessionKeyOf = (owner, agent) => derive('web-session', owner, agent);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, max) => {
  const text = String(value).toWellFormed();
  return text.length > max ? text.slice(0, max).toWellFormed() : text;
};

// `now` is injected everywhere it decides a stored timestamp, so a caller can drive the clock in a test.
function stamp(now) {
  const ms = now === undefined ? Date.now() : now instanceof Date ? now.getTime() : typeof now === 'number' ? now : NaN;
  if (!Number.isFinite(ms) || ms < 0 || ms > 8.64e15) throw bad(400, 'Invalid timestamp');
  return new Date(ms).toISOString();
}

function owner(value) {
  if (!isPrincipal(value)) throw bad(400, 'Invalid owner');
  return value;
}

function agentName(value) {
  if (typeof value !== 'string' || !NAME.test(value)) throw bad(400, 'Invalid agent');
  return value;
}

function clientId(value) {
  if (typeof value !== 'string' || !NAME.test(value)) throw bad(400, 'Invalid turn ID');
  return value;
}

function storedKey(value) {
  if (typeof value !== 'string' || !TURN_KEY.test(value)) throw bad(400, 'Invalid turn key');
  return value;
}

function count(value, label, max) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw bad(400, `Invalid ${label}`);
  return value;
}

const toolList = row => {
  if (row.state !== 'done' || typeof row.tools !== 'string') return {};
  try {
    const tools = JSON.parse(row.tools);
    return Array.isArray(tools) && tools.length > 0 ? { tools } : {};
  } catch {
    return {};
  }
};
// A turn's token aggregate is two counters or it is not a total: a missing counter is not a zero, and a partial pair is a
// number the model never reported. `turns.usage` holds the compact pair once the turn settled, or `NO_USAGE` for the
// decision that it reported none. An empty column means nobody has asked Pi yet.
const NO_USAGE = 'none';
const compactUsage = value => isObject(value) && Number.isSafeInteger(value.input) && value.input >= 0 &&
  Number.isSafeInteger(value.output) && value.output >= 0 ? { input: value.input, output: value.output } : undefined;
const recordedUsage = row => {
  if (typeof row.usage !== 'string' || row.usage === '' || row.usage === NO_USAGE) return {};
  try {
    const usage = compactUsage(JSON.parse(row.usage));
    return usage ? { usage } : {};
  } catch {
    return {};
  }
};
const activity = row => row.state === 'submit' ? 'queued' : 'running';
const turnStatus = (row, includeActivity) => {
  if (row.state === 'done') return { status: 'done', text: row.output, ...toolList(row), ...recordedUsage(row) };
  if (row.state === 'failed') {
    return { status: 'failed', text: 'This turn could not be completed.', ...recordedUsage(row) };
  }
  return { status: 'pending', ...(includeActivity && { activity: activity(row) }) };
};
const visibleClientId = row => typeof row.client_id === 'string' && NAME.test(row.client_id) ? row.client_id : undefined;
// One row of the history projection: the fields the relay serves, in the shape it serves them.
const historyRow = row => ({
  id: row.client_id, text: row.input, createdAt: row.created_at,
  status: turnStatus(row).status,
  ...(PENDING.includes(row.state) && { activity: activity(row) }),
  ...(row.state === 'done' && { reply: row.output }), ...promptList(row), ...toolList(row), ...recordedUsage(row),
});
// The prompt's images are blobs in `turn_images`; the row keeps references only (`{mimeType, index}`), so the history the
// browser loads stays small and no base64 of an attachment is ever part of it.
function promptList(row) {
  if (typeof row.images !== 'string' || row.images === '') return {};
  try {
    const images = JSON.parse(row.images);
    return Array.isArray(images) && images.length > 0 ? { images } : {};
  } catch {
    return {};
  }
}

export function openTurnStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    -- The harness opens this same file on its own connection, and a durable write there can hold the write lock for a
    -- moment. Waiting briefly is better than failing a turn on a lock: a DatabaseSync call throws immediately without
    -- this, which is what made a transient lock a request failure - and, in the Inbox drainer, a process exit. Only this
    -- process's own connection is changed; the harness's connection keeps the semantics it was given.
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY NOT NULL,
      client_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      input TEXT NOT NULL,
      created_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('submit','wait','done','failed')),
      output TEXT,
      tools TEXT,
      next_at INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      pi_turn TEXT NOT NULL DEFAULT '',
      images TEXT,
      usage TEXT
    );
    CREATE INDEX IF NOT EXISTS turns_scope ON turns(owner, agent, created_at);
    CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id);
    CREATE TABLE IF NOT EXISTS turn_images (
      turn_seq TEXT NOT NULL, idx INTEGER NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY(turn_seq, idx)
    );
    CREATE TABLE IF NOT EXISTS turn_admissions (
      turn TEXT PRIMARY KEY NOT NULL, token TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turn_notices (
      turn TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(turn, seq)
    );
  `);
  // Pi admits a turn under the ID the relay scoped it to, which is not the ID the owner was shown. Both are on the row, so
  // a client-facing read can find the row by the visible ID and still name the turn Pi knows. A row written before the two
  // IDs were recorded together was admitted under the visible ID itself.
  const columns = new Set(db.prepare('PRAGMA table_info(turns)').all().map(column => column.name));
  if (!columns.has('pi_turn')) {
    db.exec("ALTER TABLE turns ADD COLUMN pi_turn TEXT NOT NULL DEFAULT ''");
    db.exec("UPDATE turns SET pi_turn = id WHERE pi_turn = ''");
  }
  // Which indices of `turn_images` are the prompt's. A row written before pasted images existed has none, and answers a
  // history without them rather than guessing.
  if (!columns.has('images')) db.exec('ALTER TABLE turns ADD COLUMN images TEXT');
  // `usage` holds the settled token aggregate (`{"input":N,"output":N}`) or `NO_USAGE`. A row written before it existed
  // leaves it empty, which is how a later read knows the ledger has not been asked for this turn yet.
  if (!columns.has('usage')) db.exec('ALTER TABLE turns ADD COLUMN usage TEXT');

  const insert = db.prepare(`INSERT INTO turns(id,client_id,owner,agent,session_id,input,created_at,state,pi_turn)
    VALUES(?,?,?,?,?,?,?,'submit',?) ON CONFLICT(id) DO NOTHING`);
  const byKey = db.prepare('SELECT * FROM turns WHERE id=?');
  const byScope = db.prepare('SELECT * FROM turns WHERE owner=? AND agent=? ORDER BY rowid DESC LIMIT ?');
  const update = db.prepare('UPDATE turns SET state=?, output=?, tools=?, next_at=?, attempts=? WHERE id=?');
  // Only the tool range is replaced by a transcript: the prompt's attachments live above `PROMPT_IMAGE_BASE` and no
  // transcript a turn produces may clear the images its owner sent.
  const clearImages = db.prepare('DELETE FROM turn_images WHERE turn_seq=? AND idx < ?');
  const addImage = db.prepare('INSERT OR REPLACE INTO turn_images(turn_seq,idx,mime,data) VALUES(?,?,?,?)');
  const readImage = db.prepare('SELECT mime, data FROM turn_images WHERE turn_seq=? AND idx=?');
  const setPromptImages = db.prepare('UPDATE turns SET images=? WHERE id=?');
  const setUsage = db.prepare('UPDATE turns SET usage=? WHERE id=?');
  // The relay's admission token for a turn lives in its own table, not on the turn row. A projection, a history entry and
  // the raw row the worker assembles notices from are all shapes that could one day carry an extra column to a client; a
  // separate table with one statement reading it cannot. It is inserted once, on admission, and never replaced.
  const admitToken = db.prepare('INSERT OR IGNORE INTO turn_admissions(turn, token, created_at) VALUES(?,?,?)');
  const admissionOf = db.prepare('SELECT token FROM turn_admissions WHERE turn=?');
  // The Task notices an admission actually carried (design §6 "Notice binding"). They are recorded in the same
  // transaction as the row that carried them, keyed by the turn, so "delivered" is a fact about one admitted turn rather
  // than a claim about a request: a replay of that turn reports the same notices and can never stamp one it did not carry,
  // and a notice that was not attached here stays undelivered for the conversation's next turn.
  const addNotice = db.prepare('INSERT OR IGNORE INTO turn_notices(turn, seq) VALUES(?,?)');
  const noticesOf = db.prepare('SELECT seq FROM turn_notices WHERE turn=? ORDER BY seq');
  const visible = db.prepare('SELECT owner, agent, client_id FROM turns WHERE id=?');
  // Live snapshots are process-local by design: a relay restart used to drop them, and it still does.
  const live = new Map();

  // Images are blobs served per turn, so the stored transcript keeps a `{ mimeType, index }` reference and stays small
  // enough for a history load. A replay that carries no inline data rewrites nothing, so this is safe to call twice.
  const inlineImages = tools => tools.some(tool => Array.isArray(tool?.images) && tool.images.some(image => typeof image?.data === 'string'));
  const referencesImages = tools => tools.some(tool => Array.isArray(tool?.images) && tool.images.length > 0);
  function extract(key, tools) {
    const selected = tools.slice(0, MAX_TURN_TOOLS).filter(isObject);
    if (inlineImages(selected)) {
      const images = [];
      let budget = MAX_STORED_IMAGE_BYTES;
      const stored = selected.map(tool => {
        if (!Array.isArray(tool.images)) return tool;
        const kept = tool.images.flatMap(image => {
          const mime = typeof image?.mimeType === 'string' && TOOL_IMAGE_TYPE.test(image.mimeType) ? image.mimeType : undefined;
          const data = typeof image?.data === 'string' ? image.data : undefined;
          if (!mime || !data || data.length > MAX_TOOL_IMAGE_BASE64 || images.length >= MAX_TURN_IMAGES) return [];
          const blob = Buffer.from(data, 'base64');
          if (blob.length === 0 || blob.length > budget) return [];
          budget -= blob.length;
          images.push([key, images.length, mime, blob]);
          return [{ mimeType: mime, index: images.length - 1 }];
        });
        const { images: _dropped, ...rest } = tool;
        return kept.length > 0 ? { ...rest, images: kept } : rest;
      });
      return { images, stored, reset: true };
    }
    // A replay carrying only `{ mimeType, index }` references keeps the blobs; a transcript that now names no image
    // at all clears them, which is what storing that transcript means.
    return { images: [], stored: selected, reset: !referencesImages(selected) };
  }

  return {
    db,
    admit({ owner: ownerName, agent, clientId: id, piTurn, text, now, includeActivity = false, continuation = false, admission,
      notices = [], recoverNotices = false, images } = {}) {
      owner(ownerName);
      agentName(agent);
      clientId(id);
      // The turn Pi admitted, named by the caller that admitted it. It defaults to the client-visible ID, which is what a
      // caller with no separate scope has.
      const turnId = piTurn === undefined ? id : clientId(piTurn);
      if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TURN_INPUT || text.trim().length === 0) {
        throw bad(400, 'Invalid turn text');
      }
      // The submitted text is what the admission token signed, as a digest of these exact bytes, and what every replay
      // compares against, so it has to be stored exactly. SQLite stores TEXT as UTF-8, which turns an unpaired surrogate
      // into U+FFFD: the row would hold text nobody admitted, and the *first* admission would fail the different-text
      // check with a 409 no retry can clear. Refused here instead, before the insert, so nothing is written at all.
      if (text.toWellFormed() !== text) throw bad(400, 'Invalid turn text');
      // The relay owns Inbox continuation IDs. `continuation` is that one mint and nothing else: S1 keeps a web Inbox
      // answer creating a new chat turn (design §10), while a browser submitting the same ID is still refused.
      if (continuation) {
        if (!CONTINUATION.test(id)) throw bad(400, 'Invalid continuation turn ID');
      } else if (!ownerName.startsWith('device:') && CONTINUATION.test(id)) {
        throw conflict();
      }
      // The notices this admission carries are identities the caller was told to attach. A caller that names nothing
      // attaches nothing, which is what keeps every other admission path identical to before.
      if (!Array.isArray(notices) || notices.length > MAX_NOTICES ||
          notices.some(seq => !Number.isSafeInteger(seq) || seq < 0)) throw bad(400, 'Invalid notices');
      // The images the owner pasted travel with the text they were pasted into, and are bounded here before anything is
      // written. The indices they occupy are the store's to choose: they are the settlement that keeps a tool result from
      // ever landing on one.
      const attachments = promptImages(images);
      const references = attachments.map((image, index) => ({ mimeType: image.mimeType, index: PROMPT_IMAGE_BASE + index }));
      const key = turnKey(ownerName, agent, id);
      return withImmediateTransaction(db, () => {
        const created = insert.run(key, id, ownerName, agent, sessionKeyOf(ownerName, agent), text, stamp(now), turnId).changes === 1;
        const row = byKey.get(key);
        // The client generated this ID; identical text is the same admission, different text is an ambiguous replay.
        if (row.input !== text) throw conflict();
        // A replay is the same turn only if it carries the same attachments: the text alone cannot tell them apart, and
        // keeping the first set silently would render an image this submission did not send. The blobs are compared by
        // the reference list a reload would read, not by re-hashing megabytes.
        if (created) {
          if (attachments.length > 0) {
            attachments.forEach((image, index) => {
              addImage.run(key, PROMPT_IMAGE_BASE + index, image.mimeType, image.blob);
            });
            setPromptImages.run(JSON.stringify(references), key);
          }
        } else {
          const stored = promptList(row).images ?? [];
          if (stored.length !== references.length ||
              stored.some((image, index) => image.mimeType !== references[index].mimeType || image.index !== references[index].index)) {
            throw conflict();
          }
        }
        // Ordinary replays cannot add notices. Recovery may restore a receipt co-committed by the row's own Pi
        // submission, including when a replay created the turn row first.
        if (created || (recoverNotices && (row.pi_turn || row.client_id) === turnId)) {
          for (const seq of notices) addNotice.run(key, seq);
        }
        if (admission !== undefined) {
          if (typeof admission !== 'string' || admission.length === 0 || admission.length > MAX_ADMISSION) {
            throw bad(400, 'Invalid admission token');
          }
          admitToken.run(key, admission, stamp(now));
        }
        return turnStatus(row, includeActivity);
      });
    },
    // The notices an admitted turn carried. Empty for a turn that carried none and for a turn this owner does not have, so
    // a caller cannot learn about another owner's notices by naming an ID.
    notices({ owner: ownerName, agent, id } = {}) {
      owner(ownerName);
      agentName(agent);
      return noticesOf.all(turnKey(ownerName, agent, clientId(id))).map(row => row.seq);
    },
    // The stored key this store will file a turn under, derived exactly as every read derives it. A Task notice is claimed
    // against this key by whoever selects it, before the turn exists: the claim has to name the same turn the authority
    // (`turn_notices.turn`) will, or the projection could never be repaired from it.
    key({ owner: ownerName, agent, id } = {}) {
      owner(ownerName);
      agentName(agent);
      return turnKey(ownerName, agent, clientId(id));
    },
    turn({ owner: ownerName, agent, id, includeActivity = false } = {}) {
      owner(ownerName);
      agentName(agent);
      const row = byKey.get(turnKey(ownerName, agent, clientId(id)));
      return row && turnStatus(row, includeActivity);
    },
    // The raw row, so the worker can assemble task scope and notices from the same transaction that admitted it.
    row({ owner: ownerName, agent, id } = {}) {
      owner(ownerName);
      agentName(agent);
      return byKey.get(turnKey(ownerName, agent, clientId(id)));
    },
    // The admission token the relay minted for this turn and this scope. Scoped exactly like every other read, because the
    // one caller - the runtime tool running inside this turn - holds the scope it was admitted under and nothing else. It
    // has no client-facing route and no projection: a turn read never carries it (design §1, §4, "Non-negotiables").
    admission({ owner: ownerName, agent, id } = {}) {
      owner(ownerName);
      agentName(agent);
      return admissionOf.get(turnKey(ownerName, agent, clientId(id)))?.token;
    },
    // The turn Pi admitted, from a row the caller already scoped. Empty on the row of a caller that never had two IDs.
    piTurn(row) {
      return row && typeof row.pi_turn === 'string' && row.pi_turn !== '' ? row.pi_turn : row?.client_id;
    },
    history({ owner: ownerName, agent, limit = MAX_TURN_HISTORY } = {}) {
      owner(ownerName);
      agentName(agent);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) throw bad(400, 'Invalid history limit');
      return byScope.all(ownerName, agent, limit).reverse().map(historyRow);
    },
    // One history row, for a caller that reconciles a single turn with Pi before it serves the list.
    entry({ owner: ownerName, agent, id } = {}) {
      owner(ownerName);
      agentName(agent);
      const row = byKey.get(turnKey(ownerName, agent, clientId(id)));
      return row && historyRow(row);
    },
    // The settled token aggregate of one turn, written once and read with every projection of that turn. It is kept on
    // the row because the history is read as a list: thirty turns must not become thirty ledger reads on the worker, let
    // alone on the browser. `usage === undefined` records the decision that the turn reported none, so a turn without a
    // ledger is asked about once rather than on every load. A pair that is not two counters is refused here, at the writer,
    // rather than served later as a total.
    recordUsage({ owner: ownerName, agent, id, usage } = {}) {
      owner(ownerName);
      agentName(agent);
      const key = turnKey(ownerName, agent, clientId(id));
      let value = NO_USAGE;
      if (usage !== undefined) {
        const compact = compactUsage(usage);
        if (!compact) throw bad(400, 'Invalid turn usage');
        value = JSON.stringify(compact);
      }
      if (setUsage.run(value, key).changes !== 1) throw bad(404, 'Unknown turn');
    },
    // `id` is the stored turn key unless both `owner` and `agent` are given, in which case it is the client ID.
    advance({ id, owner: ownerName, agent, state, output = null, tools = null, next = 0, attempts = 0, now } = {}) {
      if (!TURN_STATES.includes(state)) throw bad(400, 'Invalid turn state');
      // Accepted for call-site symmetry with the other mutators; this table has no updated_at column to stamp.
      stamp(now);
      const key = ownerName === undefined && agent === undefined
        ? storedKey(id) : turnKey(owner(ownerName), agentName(agent), clientId(id));
      count(next, 'turn next_at', Number.MAX_SAFE_INTEGER);
      count(attempts, 'turn attempts', Number.MAX_SAFE_INTEGER);
      const text = output === null || output === undefined ? null : bounded(output, MAX_OUTPUT);
      const extracted = Array.isArray(tools) ? extract(key, tools) : { images: [], stored: tools, reset: false };
      const stored = extracted.stored === null || extracted.stored === undefined ? null : JSON.stringify(extracted.stored);
      if (stored !== null && Buffer.byteLength(stored) > MAX_TRANSCRIPT_BYTES) throw bad(413, 'Tool transcript is too large');
      return withImmediateTransaction(db, () => {
        if (extracted.reset) clearImages.run(key, PROMPT_IMAGE_BASE);
        for (const image of extracted.images) addImage.run(...image);
        if (update.run(state, text, stored, next, attempts, key).changes !== 1) throw bad(404, 'Unknown turn');
        if (!PENDING.includes(state)) live.delete(key);
        return byKey.get(key);
      });
    },
    // Live snapshots are the one client-serving read that used to be keyed on the internal stored key, which left the
    // owner binding to a caller's convention: a handler that forwarded `:id` from the route to a bare-key lookup would
    // stream another owner's output to whoever learned their turn ID. It is scoped like every other read instead - owner,
    // agent and the client-visible turn ID - and a bare key is not an accepted argument at all. Today the relay reaches a
    // snapshot only through `webTurn` plus `webLiveId(owner, id)`, so this is the same scope, kept in the module.
    live({ owner: ownerName, agent, id } = {}) {
      owner(ownerName);
      agentName(agent);
      return live.get(turnKey(ownerName, agent, clientId(id)));
    },
    // A write is scoped for the same reason as a read: the worker always holds the scope it admitted the turn under, so
    // there is no path here that can publish a snapshot into somebody else's turn.
    setLive({ owner: ownerName, agent, id } = {}, snapshot) {
      const key = turnKey(owner(ownerName), agentName(agent), clientId(id));
      if (!isObject(snapshot)) throw bad(400, 'Invalid live snapshot');
      let size;
      try {
        size = Buffer.byteLength(JSON.stringify(snapshot));
      } catch {
        throw bad(400, 'Invalid live snapshot');
      }
      if (size > MAX_LIVE_BYTES) throw bad(413, 'Live snapshot is too large');
      if (live.has(key)) live.delete(key);
      else if (live.size >= MAX_LIVE_TURNS) live.delete(live.keys().next().value);
      live.set(key, snapshot);
    },
    clearLive({ owner: ownerName, agent, id } = {}) {
      live.delete(turnKey(owner(ownerName), agentName(agent), clientId(id)));
    },
    image({ owner: ownerName, agent, id, index } = {}) {
      owner(ownerName);
      agentName(agent);
      const key = turnKey(ownerName, agent, clientId(id));
      if (!Number.isSafeInteger(index) || index < 0 || index > MAX_IMAGE_INDEX) throw bad(400, 'Invalid image index');
      if (!byKey.get(key)) return undefined;
      const image = readImage.get(key, index);
      return image && { mimeType: image.mime, data: image.data };
    },
    // The only thing the Sessions projection needs from this store is the scope it is addressed by: `GET
    // /v1/work-sessions/:scope` (design §4) takes this key, and the relay derived it inline at `relay.mjs:418`. Deriving
    // it here keeps the two keys that cross the process boundary in one place. The projection entry itself - `{id,
    // parentTurnId, status, target, title, blueprint?}`, built from the work-session store's row and `visibleTurnId` -
    // is the route handler's, because it is the work-session store's shape and not this table's.
    sessionKey({ owner: ownerName, agent } = {}) {
      owner(ownerName);
      agentName(agent);
      return sessionKeyOf(ownerName, agent);
    },
    // Replaces the relay's `webClientTurnId`: resolve a stored turn key to the client-visible ID, in this scope only.
    visibleTurnId({ owner: ownerName, agent, turnId } = {}) {
      owner(ownerName);
      agentName(agent);
      const row = visible.get(storedKey(turnId));
      if (!row || row.owner !== ownerName || row.agent !== agent) return undefined;
      return visibleClientId(row);
    },
    // The one lookup that answers *which* scope a stored key belongs to, because that is the question: the relay holds a
    // relay-scoped key (a Pi turn ID, or the parent of a Task or an Inbox question) and does not know whose turn it is.
    // It is not a read path. Every client-facing route is addressed by an owner and derives the key itself, so a handler
    // cannot use this to serve one owner another owner's turn; the worker's own internal routes use it to attach the
    // client-visible ID to state the relay keeps scoped, and the relay still decides whether that owner may be addressed
    // for this agent.
    scopeOf({ turnId } = {}) {
      const row = visible.get(storedKey(turnId));
      const id = row && visibleClientId(row);
      return id === undefined ? undefined : { owner: row.owner, agent: row.agent, id };
    },
  };
}
