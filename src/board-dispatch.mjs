// An operator pins exact first-generation assignments. Only a separate, signed
// owner decision for a placed Conversation turn can commit it to this worker.
// No discovery, handover or authority from Board text.
import { createHmac, createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { blueprintSnapshot, sealBlueprintSnapshot, verifyBlueprintSnapshot } from './work-blueprints.mjs';
import { isBrowserOwner } from './principal.mjs';
import { MAX_TASK_INPUT } from './view-limits.mjs';
import { outcomeBytes, outcomeLocator, outcomeNote } from './board-outcome.mjs';
import { boardHolds } from './board-hold.mjs';
import { sharedGrantHash } from './shared-plan.mjs';
import { boardTransport, matchesAssignment } from './board-transport.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = tuple => hash(JSON.stringify(tuple));
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(value);
const requireThat = (ok, statusCode = 409) => {
  if (!ok) throw Object.assign(new Error('Board dispatch refused'), { statusCode });
};
const MAX_JOINED_ROOTS = 16;
const fields = ['owner', 'agent', 'instance', 'board', 'url', 'channel', 'id', 'principal',
  'profile', 'actor', 'blueprint', 'model', 'input'];

export function readDispatchGrant(env, { owners, agent }) {
  const { MANOLO_BOARD_DISPATCH: raw, MANOLO_BOARD_DISPATCH_TOKEN: token, MANOLO_BOARD_DISPATCH_KEY: pem } = env;
  if ([raw, token, pem].every(value => value === undefined)) return;
  const config = JSON.parse(raw);
  if (!Array.isArray(config)) return assignment(config, token, pem, env, owners, agent);
  // A bounded set of exact roots, never a subscription. One credential per
  // Board; no alias or endpoint can acquire extra turns by changing instance.
  requireThat(config.length > 0 && config.length <= MAX_JOINED_ROOTS);
  const credentials = JSON.parse(token);
  requireThat(credentials && typeof credentials === 'object' && !Array.isArray(credentials));
  const assignments = config.map(g => {
    requireThat(Object.hasOwn(credentials, g.board));
    const a = assignment(g, credentials[g.board], pem, env, owners, agent);
    return Object.freeze({ ...a, grantHash: digest(['manolo.board.joined.v1', a.grantHash]) });
  });
  const { owner } = assignments[0];
  const boards = new Map();
  const roots = new Set();
  for (const a of assignments) {
    requireThat(a.owner === owner && !roots.has(a.root)
      && Object.values(credentials).every(key => !a.input.includes(key)));
    roots.add(a.root);
    for (const b of boards.values()) {
      if (a.board === b.board) requireThat(a.instance === b.instance && a.url === b.url
        && a.channel === b.channel && a.principal === b.principal);
      else requireThat(a.instance !== b.instance && a.url !== b.url && a.token !== b.token);
    }
    boards.set(a.board, a);
  }
  requireThat(boards.size === Object.keys(credentials).length);
  return Object.freeze({ owner, assignments: Object.freeze(assignments) });
}

function assignment(g, token, pem, env, owners, agent) {
  requireThat(g && Object.keys(g).length === fields.length && fields.every(k => typeof g[k] === 'string'));
  boardTransport({ ...g, token }); // Validate the credential, endpoint, channel and exact actor at boot.
  requireThat(g.agent === agent && isBrowserOwner(g.owner) && owners.has(g.owner)
    && [g.board, g.agent, g.actor, g.profile, g.blueprint, g.model].every(alias)
    && /^[a-f0-9]{64}$/.test(g.instance)
    && g.input.trim() && g.input.length <= MAX_TASK_INPUT && g.input.isWellFormed()
    && !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/u.test(g.input));
  requireThat(token.length >= 32 && token !== env.MANOLO_AGENT_TOKEN && !g.input.includes(token));
  const privateKey = createPrivateKey(pem);
  requireThat(privateKey.asymmetricKeyType === 'ed25519');
  const publicKey = createPublicKey(privateKey);
  const keyHash = hash(publicKey.export({ type: 'spki', format: 'der' }));
  for (const entry of Object.values(JSON.parse(env.MANOLO_ADMISSION_PUBLIC_KEYS))) {
    const key = entry.key ?? entry.publicKey ?? entry;
    requireThat(!publicKey.equals(createPublicKey(typeof key === 'string' ? key : { key, format: 'jwk' })));
  }
  return Object.freeze({ ...g, token, keyHash, privateKey, assigned: g.principal + '+' + g.profile,
    root: digest([g.instance, g.id]), grantHash: digest([...fields.map(k => g[k]), keyHash]) });
}

// Deliberately no shell, repository, memory, delegation or arbitrary tools.
// Even a well-formed assignment block cannot select a pin.
function resolvePin(g, catalog) {
  const recipe = catalog.blueprints.get(g.blueprint);
  const resolved = catalog.profiles.get(recipe?.profile?.id);
  requireThat(recipe?.id === g.blueprint && recipe.role === 'task' && !recipe.legacy && !recipe.globalContext
    && !recipe.orchestrator && !recipe.repositoryConfig && !recipe.memoryNamespace
    && isDeepStrictEqual(recipe.tools?.slice().sort(), ['finish', 'post_inbox', 'report_progress'])
    && resolved && resolved.id === recipe.profile.id && resolved.model.modelId === g.model && alias(resolved.id));
  const profile = { id: resolved.id, description: resolved.description, model: g.model, provider: resolved.model.provider,
    ...(resolved.thinkingLevel && { thinkingLevel: resolved.thinkingLevel }) };
  return verifyBlueprintSnapshot(sealBlueprintSnapshot({
    ...blueprintSnapshot(recipe), catalogRevision: recipe.revision, profile,
  }));
}

// The first approval hash is durable, the bearer capability is not. Ed25519
// is deterministic. A restart can reproduce the 32 random-looking bytes only
// with this worker's original key. Never send the signature itself to Board.
function claimToken(g, decision, approvalHash, epoch = 1) {
  if (g.planNeeds) {
    return createHmac('sha256', g.token).update(JSON.stringify([
      'manolo.shared.claim.v1', g.grantHash, decision, approvalHash, epoch,
    ])).digest('base64url');
  }
  const challenge = Buffer.from(JSON.stringify(epoch === 1 ? ['manolo.board.claim.v1', decision, approvalHash]
    : ['manolo.board.claim.v2', decision, approvalHash, epoch]));
  return createHash('sha256').update(sign(null, challenge, g.privateKey)).digest('base64url');
}

function holds(g, message, lease, now) {
  const t = message?.task;
  return matchesAssignment(g, message) && t.state === 'claimed' && Number.isSafeInteger(lease?.epoch) && lease.epoch > 0 && t.epoch === lease.epoch
    && t.claim?.actor === g.assigned && Date.parse(t.claim.until) >= lease.until && lease.until > now + 2500;
}

function completionResult(g, record, task) {
  const pin = verifyBlueprintSnapshot(JSON.parse(task.blueprint_snapshot));
  requireThat(task.id === record.task_id && task.owner === g.owner && task.agent === g.agent
    && (g.planNeeds ? digest(task.input) === g.inputHash : task.input === g.input && !task.review_snapshot)
    && task.status === 'done' && task.finish_accepted_at
    && task.execution_id && task.admitted_submission_id && !task.admission_pending && !task.admission_withdrawn
    && (g.planNeeds || pin.id === g.blueprint && pin.profile.model === g.model)
    && pin.id === task.blueprint_id && pin.revision === task.blueprint_revision
    && isDeepStrictEqual(pin, g.planNeeds ? g.pin : JSON.parse(record.snapshot))
    && isDeepStrictEqual(pin.profile, JSON.parse(task.profile_snapshot)));
  // "passed" certifies only the pinned lifecycle finish gate, never review or human approval.
  const commitment = digest(['manolo.board.finish.v1', record.decision, record.approval_hash,
    task.id, task.execution_id, task.admitted_submission_id, task.finish_accepted_at]);
  // No public review, verdict, artifact, or independently verifiable
  // lifecycle attestation for plans. Just correlate our exact completion.
  if (g.planNeeds) return 'manolo.shared.finish.v1:' + commitment;
  const epoch = JSON.parse(record.lease).epoch;
  const note = outcomeNote({ agent: g.agent, actor: g.actor, blueprint: pin.id, revision: pin.revision,
    catalogRevision: pin.catalogRevision, profile: pin.profile.id, model: g.model, outcome: 'passed' }, commitment,
    epoch === 1 ? 'manolo.outcome.v2' : 'manolo.outcome.v3');
  return note + ':' + sign(null, outcomeBytes({ ...g, epoch }, note), g.privateKey).toString('base64url');
}

export function openBoardDispatch(options) {
  const { grant, sharedPlan, ledger, now = Date.now, transportFor = boardTransport } = options;
  const assignments = grant?.assignments ?? (grant ? [grant] : []);
  const allowed = new Set(assignments.map(g => g.grantHash));
  const target = sharedPlan?.target;
  const planHash = target && sharedGrantHash(sharedPlan);
  if (target) allowed.add(planHash);
  // Removing or replacing a grant fences any unfinished assignment before
  // scheduler recovery. A cancellation is not a claim that Pi has stopped.
  for (const row of ledger.db.prepare("SELECT t.scope,t.id,b.grant_hash FROM board_dispatch b JOIN task_ledger t ON t.id=b.task_id " +
    "WHERE t.status NOT IN ('done','cancelled','failed')").all()) {
    if (!allowed.has(row.grant_hash)) ledger.cancel(row.scope, row.id, now());
  }
  if (!target && !grant) return;
  if (!target && !grant.assignments) return openAssignment(options);
  const entries = assignments.map(g => openAssignment({ ...options, grant: g, joined: !!grant.assignments,
    transport: transportFor(g) }));
  const roots = new Map(entries.map((entry, i) => [assignments[i].root, entry]));
  // Only signed local receipts, never a Board listing. Load new filings on
  // demand and retain live observations only while an obligation exists.
  const plans = new Map();
  const activePlans = target && ledger.db.prepare(`SELECT b.root,l.board_id FROM board_dispatch b
    JOIN shared_plan_links l ON l.task_id=b.task_id JOIN task_ledger t ON t.id=b.task_id
    WHERE b.grant_hash=? AND l.instance=? AND b.state IN ('linked','publishing')
      AND (b.lease IS NOT NULL OR t.status IN ('queued','failed','cancelled'))`);
  let timer;
  let stopped = false;
  function refreshPlans() {
    if (!target || stopped) return;
    const active = new Set();
    for (const row of activePlans.all(planHash, target.instance)) {
      const { root, board_id: id } = row;
      requireThat(root === digest([target.instance, id]));
      active.add(root);
      if (plans.has(root)) continue;
      const { snapshot } = ledger.db.prepare('SELECT snapshot FROM board_dispatch WHERE root=?').get(root);
      const { input, inputHash, needs, pin } = JSON.parse(snapshot);
      const g = { ...target, token: sharedPlan.token, id, root, grantHash: planHash, input, inputHash,
        planNeeds: needs, pin, assigned: target.principal + '+' + target.profile };
      const entry = openAssignment({ ...options, grant: g, scope: options.planScope,
        joined: true, transport: transportFor(g) });
      plans.set(root, entry);
    }
    for (const [root, entry] of plans) if (!active.has(root)) {
      entry.stop();
      plans.delete(root);
    }
  }
  const lookup = root => plans.get(root) ?? roots.get(root);
  async function reconcilePlans() {
    refreshPlans();
    return Promise.all([...plans.values()].map(entry => entry.reconcile()));
  }
  function select(context) {
    if (grant && !grant.assignments) return entries[0];
    const index = assignments.findIndex(g => context.board === g.board && context.id === g.id);
    requireThat(index !== -1, 403);
    return entries[index];
  }
  // The scheduler starts at most one queued acquisition at a time. Never
  // wait on that I/O in the Task loop: private work and recovery keep moving.
  let pending;
  return {
    owner: grant?.owner,
    taskState(owner, taskId) {
      if (owner !== grant?.owner && owner !== target?.owner) return;
      const link = ledger.db.prepare('SELECT root,grant_hash,state FROM board_dispatch WHERE task_id=?').get(taskId);
      if (!link) return;
      if (target && link.grant_hash === planHash) {
        if (owner !== target.owner) return;
        // Final receipts outlive their in-memory reconciler. Require the exact private scope.
        if (!ledger.db.prepare('SELECT 1 FROM task_ledger WHERE id=? AND scope=? AND owner=? AND agent=?')
          .get(taskId, options.planScope, owner, target.agent)) return;
        if (['published', 'released', 'conflict'].includes(link.state)) return link.state;
        return plans.get(link.root)?.taskState(owner, taskId) ?? 'unknown';
      }
      return roots.get(link.root)?.taskState(owner, taskId);
    },
    preview: context => select(context).preview(context),
    approve: async (context, body, token) => select(context).approve(context, body, token),
    canAdmit: (link, task) => lookup(link.root)?.canAdmit(link, task) === true,
    queue: {
      get assignments() {
        refreshPlans();
        return [...assignments.map(({ root, instance, grantHash }) => ({ root, instance, grantHash, localStops: !grant.assignments })),
          ...Array.from(plans.keys(), root => ({ root, instance: target.instance, grantHash: planHash }))];
      },
      eligible: (root, task) => !pending && lookup(root)?.eligible(task),
      prepare(root) {
        if (pending) return;
        pending = lookup(root).prepare().finally(() => { pending = undefined; });
        // A failed local read (e.g. shutdown) must not terminate the worker.
        void pending.catch(() => {});
      },
      idle: () => pending,
    },
    ownerTaskId(locator) {
      for (const entry of entries) {
        const id = entry.ownerTaskId(locator);
        if (id) return id;
      }
    },
    reconcile: () => Promise.all([...entries.map(entry => entry.reconcile()), reconcilePlans()]),
    start() {
      entries.forEach(entry => entry.start());
      if (!target || timer || stopped) return;
      const tick = () => void reconcilePlans().catch(() => {});
      timer = setInterval(tick, 3000);
      timer.unref();
      tick();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const entry of [...entries, ...plans.values()]) entry.stop();
    },
  };
}

function openAssignment({ grant: g, ledger, catalog, admission, evidence, scope, now = Date.now,
  paused = () => false, transport = boardTransport(g), joined = false }) {
  const { db } = ledger;
  const receipt = () => db.prepare('SELECT * FROM board_dispatch WHERE root=?').get(g.root);
  const local = record => db.prepare('SELECT * FROM task_ledger WHERE id=?').get(record.task_id);
  const setState = state => db.prepare('UPDATE board_dispatch SET state=? WHERE root=?').run(state, g.root);
  const saveLease = ({ epoch, until }, releasing = false) => db.prepare('UPDATE board_dispatch SET lease=? WHERE root=?')
    .run(JSON.stringify({ epoch, until, ...(releasing && { releasing }) }), g.root);
  let liveUntil = 0;
  let unavailable = false;
  let retryAt = 0;
  let busy = false;
  let stopped = false;
  let timer;
  const active = () => !stopped && !paused();
  const stops = joined && boardHolds({
    ledger, transport, evidence, active, now, local, grant: g, scope,
    // Plan roots contain an opaque commitment, never the private assignment.
    matchesInput: task => g.planNeeds ? pinMatches(g.pin, task) : task.input === g.input,
  });
  let observedEpoch;
  function observe(lease) {
    observedEpoch = lease.epoch;
    unavailable = false;
    liveUntil = Math.min(now() + 10_000, lease.until - 2500);
  }
  function conflict(task) {
    liveUntil = 0;
    if (task && !['done', 'cancelled', 'failed'].includes(task.status)) ledger.cancel(scope, task.id, now());
    setState('conflict');
  }
  function stateOf(record, pin) {
    if (!record) {
      const room = joined ? ledger.boardRoom(pin.profile.id, now()) : ledger.boardCapacity(pin.profile.id, now());
      return room ? 'ready' : 'capacity';
    }
    if (record.state === 'published' || record.state === 'conflict') return record.state;
    const task = local(record);
    if (record.state === 'released' && ['cancelled', 'failed'].includes(task?.status)) return task.status;
    if (unavailable) return 'unavailable';
    if (record.state === 'linked' && JSON.parse(record.lease)?.releasing) return 'releasing';
    if (task?.status === 'failed' || task?.status === 'cancelled') return task.status;
    if (record.state === 'claiming') return 'claiming';
    if (!task) return 'conflict';
    return workState(task, joined && stops.read(record));
  }
  function workState(task, stop) {
    if (task.hold_code || task.blocked_reason || stop?.unblock_cursor === null) return 'held';
    if (task.status === 'waiting') return 'waiting';
    if (joined && task.status === 'queued') return busy ? 'claiming' : 'queued';
    return task.status === 'done' ? 'publishing' : 'running';
  }

  // The host supplies the exact Pi placement, never a client session or actor.
  function review({ origin, turn, board: selected, id: selectedId }) {
    requireThat(joined ? selected === g.board && selectedId === g.id
      : selected === undefined && selectedId === undefined, 403);
    requireThat(turn?.workSessions === true && turn.isRoom === false && turn.sessionId === scope
      && turn.conversationId && turn.submissionId && origin, 403);
    const record = receipt();
    requireThat(!record || record.grant_hash === g.grantHash);
    const pin = record ? verifyBlueprintSnapshot(JSON.parse(record.snapshot)) : resolvePin(g, catalog());
    const decision = digest(['manolo.board.dispatch.v1', g.grantHash, origin, scope,
      String(turn.conversationId), String(turn.submissionId), pin.revision, 1]);
    requireThat(!record || record.decision === decision);
    const { instance, board, channel, id, agent, actor, blueprint, model, input, url, assigned, keyHash } = g;
    const view = { instance, board, channel, id, agent, actor, blueprint, model, input, url, assigned, keyHash,
      catalogRevision: pin.catalogRevision, revision: pin.revision, profile: pin.profile.id,
      digest: decision, state: stateOf(record, pin), taskId: record?.task_id ?? null };
    return { view, record, pin };
  }

  async function approve(context, body, token) {
    const { view, record, pin } = review(context);
    requireThat(body?.decision === 'approve' && body.digest === view.digest && Object.keys(body).length === 2);
    const verify = () => admission.verifyApproval({ token, owner: g.owner, agent: g.agent,
      action: 'board.dispatch', digest: view.digest, skewMs: 0 });
    verify();
    if (record?.task_id) return view;
    requireThat(active() && !busy && (!record || record.state === 'claiming'));
    if (joined) {
      // The admitted decision authorizes this exact queued obligation, not
      // an execution slot. Task and receipt land together before any I/O.
      ledger.create({ owner: g.owner, agent: g.agent, scope, originTurnId: context.origin,
        parentSessionId: context.turn.conversationId, title: 'Board ' + g.board + ' #' + g.id, input: g.input,
        blueprint: pin, blueprintSnapshot: pin, profile: pin.profile, now: now(),
        boardQueueEntry: { root: g.root, grantHash: g.grantHash, decision: view.digest, approvalHash: hash(token) } });
      return review(context).view;
    }
    requireThat(ledger.boardCapacity(pin.profile.id, now()));
    busy = true;
    try {
      // 0.75.0 accepts a caller-generated claim token. Commit the
      // derivation inputs first, so an ambiguous POST can be recovered.
      const approvalHash = record?.approval_hash ?? hash(token);
      let lease = { ...JSON.parse(record?.lease ?? '{}'), token: claimToken(g, view.digest, approvalHash) };
      if (!record) db.prepare("INSERT INTO board_dispatch(root,grant_hash,decision,approval_hash,snapshot,state) " +
        "VALUES(?,?,?,?,?,'claiming')").run(g.root, g.grantHash, view.digest, approvalHash, JSON.stringify(pin));
      if (!lease.epoch) {
        const message = await transport.read();
        const t = message?.task;
        const fresh = t?.state === 'ready' && t.epoch === 0 && t.claim === null;
        const recovering = record && t?.state === 'claimed' && t.epoch === 1 && t.claim?.actor === g.assigned;
        if (!matchesAssignment(g, message) || !(fresh || recovering)) {
          conflict();
          return review(context).view;
        }
        verify();
        requireThat(active() && ledger.boardCapacity(pin.profile.id, now()) && resolvePin(g, catalog()).revision === pin.revision);
        const acquired = await transport.claim(lease.token);
        requireThat(acquired.token === lease.token);
        saveLease(acquired);
        lease = acquired;
        // A different claim may have come and gone during the HTTP hop.
        // Relinquish only the exact capability we just obtained.
        if (lease.epoch !== 1) {
          conflict();
          await transport.release(lease);
          return review(context).view;
        }
      }
      if (lease.epoch !== 1 || !holds(g, await transport.read(), lease, now())) {
        conflict();
        return review(context).view;
      }
      // A claim acknowledgment is not authorization. Revalidate consent, the
      // current pin and capacity after the remote awaits, before any Task exists.
      verify();
      requireThat(active() && resolvePin(g, catalog()).revision === pin.revision);
      ledger.create({ owner: g.owner, agent: g.agent, scope, originTurnId: context.origin,
        parentSessionId: context.turn.conversationId, title: 'Board ' + g.board + ' #' + g.id, input: g.input,
        blueprint: pin, blueprintSnapshot: pin, profile: pin.profile, boardDecision: view.digest, now: now() });
      observe(lease);
      return review(context).view;
    } finally {
      busy = false;
    }
  }

  // A plan already carries its own sealed execution snapshot. Never
  // reinterpret its private Blueprint through the operator canary policy.
  function pinMatches(pin, task) {
    if (!g.planNeeds) return resolvePin(g, catalog()).revision === pin.revision;
    return digest(task.input) === g.inputHash && g.allowedBlueprints.includes(pin.id) && pin.id === task.blueprint_id
      && pin.revision === task.blueprint_revision && isDeepStrictEqual(pin, JSON.parse(task.blueprint_snapshot))
      && isDeepStrictEqual(pin.profile, JSON.parse(task.profile_snapshot));
  }

  function eligible(task) {
    const record = receipt();
    const stop = joined && record && stops.read(record);
    const lease = JSON.parse(record?.lease ?? 'null');
    return joined && active() && !busy && retryAt <= now() && record?.state === 'linked'
      && record.grant_hash === g.grantHash && record.task_id === task.id && task.status === 'queued'
      && task.owner === g.owner && task.agent === g.agent && task.scope === scope
      && (stop ? !!stop.unblock_cursor && stops.matches(task, stop) && (lease.pending || lease.epoch === stop.epoch)
        : !task.execution_id && (!lease || lease.pending === true));
  }

  // Called only for a queue winner after the ledger has checked capacity.
  // boardTransport repeats the exact assignment and epoch preflight before
  // sending the same recoverable capability, even after a lost response.
  async function prepare() {
    const record = receipt();
    if (!record || !eligible(local(record))) return;
    busy = true;
    try {
      const pin = verifyBlueprintSnapshot(g.planNeeds ? g.pin : JSON.parse(record.snapshot));
      if (!pinMatches(pin, local(record))) return conflict(local(record));
      const stop = stops.read(record);
      const epoch = (stop?.epoch ?? 0) + 1;
      const token = claimToken(g, record.decision, record.approval_hash, epoch);
      const current = () => active() && local(record).status === 'queued' && (!stop || stops.matches(local(record), stop));
      if (stop && (!await stops.prove(record, stop) || !current())) {
        unavailable = true;
        retryAt = now() + 5000;
        return;
      }
      const pending = () => db.prepare('UPDATE board_dispatch SET lease=? WHERE root=?')
        .run(JSON.stringify({ pending: true }), g.root);
      if (!g.planNeeds) pending();
      const lease = await transport.claim(token, () => {
        const task = local(record);
        if (!current() || task.hold_code || task.not_before > now() || task.next_at > now()
            || !ledger.boardRoom(pin.profile.id, now()) || !pinMatches(pin, task)) return false;
        // For plans, a failed read must not create an uncertain POST debt.
        // Persist it in the final synchronous preflight, before sending.
        if (g.planNeeds) pending();
        return true;
      }, stop);
      if (lease === undefined) {
        // A preflight veto says nothing about an earlier, uncertain POST.
        if (!record.lease) db.prepare('UPDATE board_dispatch SET lease=NULL WHERE root=?').run(g.root);
        return;
      }
      requireThat(lease.token === token);
      saveLease(lease);
      if (lease.epoch !== epoch) {
        conflict(local(record));
        await transport.release(lease);
        return;
      }
      const message = await transport.read();
      if (!holds(g, message, lease, now())) return conflict(local(record));
      if (current()) observe(lease);
    } catch (error) {
      if ([403, 404, 409].includes(error.statusCode)) return conflict(local(record));
      liveUntil = 0;
      unavailable = true;
      retryAt = now() + 5000;
    } finally { busy = false; }
  }

  // Run off the scheduler. No new claim on a timer, even after expiry.
  async function reconcile() {
    if (busy || !active()) return;
    const record = receipt();
    if (!record || record.grant_hash !== g.grantHash || !['linked', 'publishing'].includes(record.state)) return;
    const stop = joined ? stops.read(record) : undefined;
    // Until the attributed unblock is receipted, only the old generation
    // can be addressed. Afterwards only the scheduler may ask for the next.
    const generation = stop ? stop.epoch + (stop.unblock_cursor ? 1 : 0) : 1;
    const saved = JSON.parse(record.lease);
    if (joined && (!saved || saved.pending || (stop?.unblock_cursor && saved.epoch === stop.epoch))) {
      // After unblock the scheduler may not get capacity for a long time.
      // Resolve a lost answer even here, without acquiring a new claim.
      if (stop?.item_id && local(record)?.status === 'queued') {
        busy = true;
        try { unavailable = !await stops.prove(record, stop); }
        finally { busy = false; }
        return;
      }
      // Before the first POST there is no release debt. After an ambiguous
      // POST never acquire to clean up: release only the matching generation.
      if (!['cancelled', 'failed'].includes(local(record)?.status)) return;
      if (!saved?.pending) return setState('released');
      busy = true;
      try {
        const message = await transport.read();
        if (!matchesAssignment(g, message)) return conflict();
        if (message.task.epoch === generation - 1 && message.task.state === 'ready') {
          // A delayed POST could still arrive. No release proof yet.
          if (g.planNeeds) { unavailable = true; return; }
          return setState('released');
        }
        const lease = { epoch: generation, until: Date.parse(message.task.claim?.until) };
        if (!holds(g, message, lease, now())) return conflict();
        saveLease(lease);
      } catch { unavailable = true; }
      finally { busy = false; }
      return;
    }
    busy = true;
    try {
      const lease = { ...saved, token: claimToken(g, record.decision, record.approval_hash, generation) };
      const message = await transport.read();
      if (!active()) return;
      const task = local(record);
      unavailable = false;
      if (!task || !matchesAssignment(g, message) || message.task.epoch !== generation
          || lease.epoch !== generation || (stop && stop.execution_id !== task.execution_id)) return conflict(task);
      const stoppedTask = task.status === 'failed' || task.status === 'cancelled';
      if (lease.releasing) {
        liveUntil = 0;
        if (!stoppedTask || task.abort_pending || task.slot_held) return conflict(task);
        // A ready root alone may mean expiry. Only the exact attributed
        // release repairs the receipt, even when the response was lost.
        if (message.task.state === 'ready' && message.task.claim === null) {
          if (await transport.released(lease)) setState('released');
          else unavailable = true;
          return;
        }
      }
      if (stop && !stop.unblock_cursor && (!stoppedTask || message.task.state !== 'claimed')) {
        liveUntil = 0;
        if (stoppedTask || (message.task.state === 'blocked' && (message.task.claim !== null
            || message.task.blocked?.kind !== stop.kind || message.task.blocked.reason !== stop.reason))
            || (message.task.state === 'claimed' && !holds(g, message, lease, now()))
            || (message.task.state === 'ready' && !stop.unblock_at)) return conflict(task);
        const pin = verifyBlueprintSnapshot(g.planNeeds ? g.pin : JSON.parse(record.snapshot));
        if (task.blueprint_revision !== pin.revision || !isDeepStrictEqual(pin, JSON.parse(task.blueprint_snapshot))
            || !isDeepStrictEqual(pin.profile, JSON.parse(task.profile_snapshot))
            || !pinMatches(pin, task)) return conflict(task);
        unavailable = !await stops.reconcile(record, stop, lease, message.task.state);
        return;
      }
      if (message.task.state === 'completed') {
        if (!record.result || record.result !== message.task.result || message.task.claim !== null
            || completionResult(g, record, task) !== record.result) return conflict(task);
        if (await transport.confirmed(lease, record.result)) setState('published');
        else unavailable = true;
        return;
      }
      if (!holds(g, message, lease, now())) return conflict(task);
      if (stoppedTask) {
        liveUntil = 0;
        if (!task.abort_pending && !task.slot_held) {
          if (!lease.releasing) saveLease(lease, true);
          await transport.release(lease);
        }
        return;
      }
      // Restart after a successful reacquisition but before the scheduler
      // spent it: the stop must still name this exact parked Pi execution.
      if (stop && task.status === 'queued') {
        liveUntil = 0;
        requireThat(await stops.prove(record, stop)
          && active() && stops.matches(local(record), stop) && holds(g, message, lease, now()));
      } else if (task.status === 'done' || lease.until - now() < 20_000) {
        requireThat(!task.admission_pending && !task.admission_withdrawn && task.admitted_submission_id
          && await evidence(task));
        const latest = local(record);
        requireThat(active() && latest.status === task.status && latest.execution_id === task.execution_id
          && latest.admitted_submission_id === task.admitted_submission_id && !latest.admission_pending
          && !latest.admission_withdrawn && holds(g, message, lease, now()));
      }
      if (lease.until - now() < 20_000) {
        const renewed = await transport.renew(lease);
        requireThat(renewed.epoch === lease.epoch && renewed.token === lease.token && renewed.until > now() + 2500);
        saveLease(renewed);
        observe(renewed);
        return;
      }
      observe(lease);
      if (task.status !== 'done') return;
      const result = completionResult(g, record, task);
      if (record.result && record.result !== result) return conflict(task);
      if (!record.result) db.prepare("UPDATE board_dispatch SET state='publishing',result=? WHERE root=?")
        .run(result, g.root);
      await transport.complete(lease, result);
      // A successful HTTP answer and a lost acknowledgment have the same
      // recovery: the next pass reads the exact root and attributed event.
    } catch (error) {
      // An explicit denial is different from an ambiguous network outage.
      if (error.statusCode === 403 && record.state === 'linked') return conflict(local(record));
      unavailable = true;
      liveUntil = 0;
    } finally {
      busy = false;
    }
  }

  return {
    // Never use the Board id as a local lookup. A current grant, a recorded
    // publication and the same terminal admission must all agree.
    ownerTaskId(locator) {
      const record = receipt();
      if (record?.state !== 'published' || record.grant_hash !== g.grantHash || !record.result
          || locator !== outcomeLocator(g.url, record.result)) return;
      const task = local(record);
      if (task?.scope === scope && completionResult(g, record, task) === record.result) return task.id;
    },
    // Private detail is a snapshot, not review or reconciliation. Never resolve
    // a pin, probe capacity, refresh a lease or ask the transport for evidence.
    taskState(owner, taskId) {
      if (owner !== g.owner) return;
      const task = db.prepare(`SELECT b.state, b.lease, t.status, t.hold_code, t.blocked_reason
        FROM board_dispatch b JOIN task_ledger t ON t.id=b.task_id
        WHERE b.task_id=? AND b.root=? AND b.grant_hash=? AND t.scope=? AND t.owner=? AND t.agent=?`)
        .get(taskId, g.root, g.grantHash, scope, owner, g.agent);
      if (!task) return;
      if (['published', 'released', 'conflict'].includes(task.state)) return task.state;
      const stop = joined && db.prepare(`SELECT epoch, unblock_at, unblock_cursor FROM board_hold
        WHERE task_id=? ORDER BY epoch DESC LIMIT 1`).get(taskId);
      if (stop && stop.unblock_at !== null && !stop.unblock_cursor) return 'unblock_unknown';
      if (unavailable) return 'unavailable';
      let lease;
      try { lease = JSON.parse(task.lease); } catch { return 'unknown'; }
      if (lease?.releasing) return 'releasing';
      if (task.status === 'cancelled' || task.status === 'failed') return 'release_pending';
      const state = workState(task, stop);
      if (state === 'held' || state === 'waiting') return state;
      // A joined queue can legitimately have no lease or only the surrendered
      // generation. A persisted claim alone never proves it is still live.
      if (joined && task.status === 'queued') {
        if (lease?.pending) return busy ? 'claiming' : 'unknown';
        if (!lease || lease.epoch === stop?.epoch) return state;
      }
      if (!lease?.epoch || !active() || now() >= liveUntil || observedEpoch !== lease.epoch) return 'unknown';
      return task.status === 'queued' ? 'queued' : state;
    },
    owner: g.owner, approve, preview: context => review(context).view, reconcile, eligible, prepare,
    canAdmit(link, task) {
      const record = receipt();
      const stop = joined && record && stops.read(record);
      return active() && now() < liveUntil && link.root === g.root && link.decision === record?.decision
        && (!stop || (!!stop.unblock_cursor && observedEpoch === stop.epoch + 1
          && stop.execution_id === task.execution_id && (task.status !== 'queued' || stops.matches(task, stop))))
        && !(joined && !stop && task.status === 'queued' && task.execution_id)
        && record.grant_hash === g.grantHash && record.task_id === task.id && record.state === 'linked'
        && (!g.planNeeds || pinMatches(g.pin, task))
        && task.scope === scope && task.owner === g.owner && task.agent === g.agent;
    },
    start() {
      if (timer || stopped) return;
      const tick = () => void reconcile().catch(() => { liveUntil = 0; unavailable = true; });
      timer = setInterval(tick, 3000);
      timer.unref();
      tick();
    },
    stop() { stopped = true; clearInterval(timer); },
  };
}
