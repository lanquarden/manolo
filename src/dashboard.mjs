import { createHash } from 'node:crypto';

const MAX_HISTORY = 20;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_WIDGETS = 20;
const MAX_TITLE = 120;
const MAX_TEXT = 2_000;
const MAX_SPEC_BYTES = 16_384;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const MARKUP = /<\s*(?:\/?[a-z][\w:-]*(?=[\s/>])|[!?])/iu;
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/|\/\/[a-z\d[]|\bwww\.\S|\b(?:https?|ftp|javascript|vbscript|data|file|blob|mailto|tel|sms|urn):\S/iu;

function statusError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function validateAgent(agentId) {
  if (typeof agentId !== 'string' || agentId.length > 200 || !agentId.trim()
    || /[\u0000-\u001f\u007f]/u.test(agentId)) {
    throw statusError(400, 'Invalid agent ID.');
  }
}

function validateRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw statusError(400, 'Revision must be a positive integer.');
  }
}

function ownData(object, key) {
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}

function hasExactFields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null)
    && Reflect.ownKeys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function isPlainText(value, max) {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0
    && !CONTROL.test(value) && !MARKUP.test(value) && !URL_PATTERN.test(value);
}

function validateSpec(spec) {
  if (!hasExactFields(spec, ['title', 'widgets'])) {
    throw statusError(400, 'Dashboard must contain only title and widgets.');
  }
  const title = ownData(spec, 'title');
  const widgets = ownData(spec, 'widgets');
  if (!isPlainText(title, MAX_TITLE)) {
    throw statusError(400, `Title must be plain text (1–${MAX_TITLE} characters, no URLs or HTML).`);
  }
  if (!Array.isArray(widgets) || widgets.length > MAX_WIDGETS
    || Reflect.ownKeys(widgets).length !== widgets.length + 1) {
    throw statusError(400, `Widgets must be an array of up to ${MAX_WIDGETS} items.`);
  }

  const clean = [];
  for (let i = 0; i < widgets.length; i++) {
    const widget = ownData(widgets, i);
    if (!hasExactFields(widget, ['kind', 'text'])) {
      throw statusError(400, 'Widgets must contain only kind and text.');
    }
    const kind = ownData(widget, 'kind');
    const text = ownData(widget, 'text');
    if ((kind !== 'note' && kind !== 'heading') || !isPlainText(text, MAX_TEXT)) {
      throw statusError(400, `Widgets must be notes or headings with plain text (1–${MAX_TEXT} characters, no URLs or HTML).`);
    }
    clean.push({ kind, text });
  }
  const json = JSON.stringify({ title, widgets: clean });
  if (Buffer.byteLength(json, 'utf8') > MAX_SPEC_BYTES) {
    throw statusError(400, 'Dashboard specification is too large.');
  }
  return json;
}

const sha256 = value => createHash('sha256').update(value).digest('hex');

// Browser confirmation names the revision, the exact preview, and the publication it would replace. Binding the
// last field makes even a rollback approval unusable after a successful write or an intervening publication.
export function dashboardConfirmation(value) {
  if (!hasExactFields(value, ['revision', 'digest', 'currentRevision'])) {
    throw statusError(400, 'Dashboard confirmation is required.');
  }
  validateRevision(value.revision);
  if (value.currentRevision !== null) validateRevision(value.currentRevision);
  if (typeof value.digest !== 'string' || !DIGEST.test(value.digest)) throw statusError(400, 'Invalid preview digest.');
  return { revision: value.revision, digest: value.digest, currentRevision: value.currentRevision };
}

export function dashboardApprovalDigest({ revision, digest, currentRevision }) {
  return sha256(JSON.stringify([revision, digest, currentRevision]));
}

// Revalidate the worker's projection at the trusted web boundary and derive the preview digest from what is rendered.
export function dashboardView(value) {
  const version = item => {
    validateRevision(item?.revision);
    const json = validateSpec(item.spec);
    return { revision: item.revision, spec: JSON.parse(json), digest: sha256(json) };
  };
  if (!value || !Array.isArray(value.history) || value.history.length > MAX_HISTORY) {
    throw statusError(400, 'Invalid dashboard state.');
  }
  return {
    current: value.current === null ? null : version(value.current),
    draft: value.draft === null ? null : version(value.draft),
    history: value.history.map(version),
  };
}

export function createDashboard(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS manolo_dashboard_agents (
      agent_id TEXT PRIMARY KEY NOT NULL,
      last_revision INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manolo_dashboard_revisions (
      agent_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      spec TEXT NOT NULL,
      published_order INTEGER,
      PRIMARY KEY (agent_id, revision),
      UNIQUE (agent_id, published_order)
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS manolo_dashboard_one_draft
      ON manolo_dashboard_revisions (agent_id)
      WHERE published_order IS NULL;
  `);

  const list = db.prepare(`
    SELECT revision, spec, published_order
    FROM manolo_dashboard_revisions WHERE agent_id = ?
    ORDER BY published_order DESC
  `);
  const allocate = db.prepare(`
    INSERT INTO manolo_dashboard_agents (agent_id, last_revision) VALUES (?, 1)
    ON CONFLICT (agent_id) DO UPDATE SET last_revision = last_revision + 1
    RETURNING last_revision
  `);
  const dropDraft = db.prepare(`
    DELETE FROM manolo_dashboard_revisions WHERE agent_id = ? AND published_order IS NULL
  `);
  const insert = db.prepare(`
    INSERT INTO manolo_dashboard_revisions (agent_id, revision, spec, published_order)
    VALUES (?, ?, ?, ?)
  `);
  const nextPublication = db.prepare(`
    SELECT COALESCE(MAX(published_order), 0) + 1 AS next
    FROM manolo_dashboard_revisions WHERE agent_id = ?
  `);
  const currentPublication = db.prepare(`
    SELECT revision FROM manolo_dashboard_revisions
    WHERE agent_id = ? AND published_order IS NOT NULL ORDER BY published_order DESC LIMIT 1
  `);
  const lookupDraft = db.prepare(`
    SELECT spec FROM manolo_dashboard_revisions WHERE agent_id = ? AND revision = ? AND published_order IS NULL
  `);
  const promoteDraft = db.prepare(`
    UPDATE manolo_dashboard_revisions SET published_order = ?
    WHERE agent_id = ? AND revision = ? AND published_order IS NULL
  `);
  const lookupPublication = db.prepare(`
    SELECT spec, published_order FROM manolo_dashboard_revisions
    WHERE agent_id = ? AND revision = ? AND published_order IS NOT NULL
  `);
  const prune = db.prepare(`
    DELETE FROM manolo_dashboard_revisions WHERE agent_id = ? AND published_order <= ?
  `);

  function readState(agentId) {
    const state = { current: null, draft: null, history: [] };
    for (const row of list.all(agentId)) {
      const version = { revision: row.revision, spec: JSON.parse(row.spec) };
      if (row.published_order === null) state.draft = version;
      else if (state.current === null) state.current = version;
      else state.history.push(version);
    }
    return state;
  }

  function change(agentId, write) {
    let started = false;
    try {
      // Serialize writers even when different connections share the same database.
      db.exec('BEGIN IMMEDIATE');
      started = true;
      write();
      const state = readState(agentId);
      db.exec('COMMIT');
      return state;
    } catch (error) {
      if (started && db.isTransaction) db.exec('ROLLBACK');
      const sqliteCode = error.errcode & 0xff;
      if (sqliteCode === 5 || sqliteCode === 6) { // SQLITE_BUSY or SQLITE_LOCKED
        throw statusError(409, 'Dashboard database is busy; refresh and retry.');
      }
      throw error;
    }
  }

  function guardConfirmation(agentId, row, confirmation) {
    if (!confirmation) return; // Direct store callers need not participate in the HTTP approval protocol.
    if (!row || sha256(row.spec) !== confirmation.digest ||
        (currentPublication.get(agentId)?.revision ?? null) !== confirmation.currentRevision) {
      throw statusError(409, 'Dashboard changed since the preview.');
    }
  }

  return {
    state(agentId) {
      validateAgent(agentId);
      return readState(agentId);
    },

    draft(agentId, spec) {
      validateAgent(agentId);
      const json = validateSpec(spec);
      return change(agentId, () => {
        const { last_revision: revision } = allocate.get(agentId);
        dropDraft.run(agentId);
        insert.run(agentId, revision, json, null);
      });
    },

    publish(agentId, revision, confirmation) {
      validateAgent(agentId);
      validateRevision(revision);
      return change(agentId, () => {
        const { next } = nextPublication.get(agentId);
        if (confirmation) guardConfirmation(agentId, lookupDraft.get(agentId, revision), confirmation);
        if (promoteDraft.run(next, agentId, revision).changes !== 1) {
          throw statusError(409, 'That revision is no longer the draft.');
        }
        prune.run(agentId, next - MAX_HISTORY - 1);
      });
    },

    rollback(agentId, revision, confirmation) {
      validateAgent(agentId);
      validateRevision(revision);
      return change(agentId, () => {
        const target = lookupPublication.get(agentId, revision);
        if (!target) throw statusError(404, 'Published revision not found.');
        guardConfirmation(agentId, target, confirmation);
        const { next } = nextPublication.get(agentId);
        if (target.published_order === next - 1) {
          throw statusError(409, 'That revision is already current.');
        }
        // Restore by publication, not deletion. Leave any in-progress draft intact.
        const { last_revision: restored } = allocate.get(agentId);
        insert.run(agentId, restored, target.spec, next);
        prune.run(agentId, next - MAX_HISTORY - 1);
      });
    },
  };
}
