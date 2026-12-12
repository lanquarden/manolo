// The pilot's private work: the pod's own Task ledger (`src/task-store.mjs`), opened on its own
// temporary SQLite file. It is a different file from the Board's `local.db` and imports no Board
// module, so the pilot can show one property with the real ledger: an unavailable shared Board
// does not gate private work. Filing, claiming and reporting progress are local writes; nothing
// here dispatches an execution, and no Board row is read back as authority.
import { DatabaseSync } from 'node:sqlite'
import { openTaskStore } from '../../src/task-store.mjs'

const SCOPE = 'pilot-private'
const OWNER = 'pilot:owner'
const AGENT = 'pilot:agent'
// The pilot's own submission identity. Pi mints one per run; here it is a constant so a reopened
// ledger still names the writer of an execution this file claimed.
const SUBMISSION = 'pilot-submission'

/**
 * Opens the private ledger at `file`. The store owns every write, so a caller never touches the
 * SQLite handle: it files a Task, claims it, records the admission it is working under, and appends
 * progress notes. `close` releases the file; a second `openPrivateWork(file)` reads it back.
 */
export function openPrivateWork(file) {
  const db = new DatabaseSync(file)
  const store = openTaskStore(db)
  const base = { owner: OWNER, agent: AGENT, scope: SCOPE, originTurnId: 'pilot-turn' }
  let closed = false
  return {
    // Filing is keyed, so a replayed call is the Task it already filed rather than a second one.
    file({ title, input, key, now = Date.now() }) {
      return store.create({ ...base, title, input, key, now })
    },
    // The ledger's own claim: a queued Task becomes running with one execution identity.
    claim(now = Date.now()) {
      return store.claim(now)
    },
    // The admission a progress note has to name. `false` means this execution is not the current
    // one, which is the same answer the worker gets.
    admit({ taskId, executionId, now = Date.now() }) {
      return store.recordAdmission({ taskId, executionId, submissionId: SUBMISSION, now })
    },
    progress({ taskId, executionId, note, key, now = Date.now() }) {
      return store.progress({ taskId, executionId, note, key, submissionId: SUBMISSION, now })
    },
    read(taskId, now = Date.now()) {
      return store.get(SCOPE, taskId, now)
    },
    list(now = Date.now()) {
      return store.list(SCOPE, {}, now)
    },
    close() {
      if (closed) return
      closed = true
      db.close()
    },
  }
}
