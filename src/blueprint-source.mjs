/**
 * Where a Blueprint comes from: this agent's own local bundle store, or the GitOps bundle the deployment mounts.
 *
 * The rule of this slice is one sentence - **a local bundle, once imported, is the only source**. There is no per-id
 * fallback to GitOps, because a fallback would let an owner's edit to Blueprint X be silently undone by an operator's
 * older copy of X. A Blueprint the active local bundle does not define is *unavailable*, with a reason that says so, and
 * a profile this worker cannot resolve is unavailable with a reason too rather than being swapped for another.
 *
 * Before the first import the GitOps bundle is used exactly as it always was, including the fact that it is read at
 * startup (and again for each new conversation turn) rather than on every call. A local revision is the opposite: its
 * pointer is read on every use, so an owner's publish applies to the next selection. That difference is the point -
 * a running Task never re-reads anything, because it pins a snapshot of its Blueprint and profile in the ledger.
 *
 * Two ceilings stay exactly where they were, and the store cannot move them:
 *
 *  - the closed manifest schema and the loader's own rules (known tool names, one conversation Blueprint, the
 *    task/conversation and orchestrator rules) decide what a bundle may contain, because a staged revision is judged by
 *    that same loader;
 *  - a repository is a *deployment* fact. A locally published bundle may only name a repository the GitOps bundle already
 *    permits, with the same remote, base and handoff. The pod's own volume can therefore never point a Task at a remote an
 *    operator did not allow.
 */
import { join } from 'node:path';
import { openBlueprintStore, readBundleDirectory, MAX_REVISIONS } from './blueprint-store.mjs';
import { loadWorkBlueprints, MAX_BLUEPRINTS, MAX_PROFILES } from './work-blueprints.mjs';

const invalid = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clip = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : undefined);

/**
 * The source. `resolveProfiles` is the worker's own catalog resolver (`resolveProfiles` in `worker-runtime.mjs`), injected
 * rather than imported so this module holds no model provider and stays readable on its own; `describeCatalog` labels the
 * catalog in a refusal. `log` receives the provenance warning when a revision was changed outside the owner UI.
 */
export function openBlueprintSource({
  dataDir, gitopsDir, legacy, resolveProfiles = profiles => new Map(profiles),
  describeCatalog = () => 'this worker\'s model catalog', log = () => {},
}) {
  if (typeof dataDir !== 'string' || dataDir === '') throw new Error('The Blueprint bundle store needs a data directory.');
  // The operator's repository map: the GitOps bundle's own, read from disk so it stays available after a local bundle
  // replaced that bundle as the source. A deployment with no GitOps bundle permits no repository, so a local bundle
  // cannot introduce one. It is read on every use, never cached: the mount is the current map, and a cache would both
  // refuse a binding that an operator has just added and approve one that has just been revoked.
  function permittedRepositories() {
    if (!gitopsDir) return new Map();
    return loadWorkBlueprints(undefined, { dir: gitopsDir }).repositories;
  }

  function checkRepositories(repositories) {
    const allowed = permittedRepositories();
    for (const [name, repository] of repositories) {
      const known = allowed.get(name);
      if (!known || JSON.stringify(known) !== JSON.stringify(repository)) {
        throw invalid(400, `Repository ${name} is not permitted by the GitOps Blueprint bundle. A local bundle may only use the operator's repositories, unchanged.`);
      }
    }
  }

  const store = openBlueprintStore(dataDir, {
    // Every staged revision is loaded by the same loader the deployment uses, and then held to the operator's repository
    // map. Both refusals happen before the rename, so a refused publish leaves no revision behind.
    check: staging => checkRepositories(loadWorkBlueprints(legacy, { dir: staging }).repositories),
  });

  // The GitOps bundle is read once, exactly as a deployment without a local store reads it at startup, and *that* snapshot
  // is what Task selection uses for the rest of the process. `reload` is the per-turn read a conversation Blueprint already
  // does; it answers the turn from fresh bytes without replacing the startup snapshot, so a mounted edit reaches the next
  // conversation turn but not the next Task.
  let startup;
  function gitopsBundle({ reload = false } = {}) {
    if (reload) return loadWorkBlueprints(legacy, { dir: gitopsDir });
    if (startup === undefined) startup = loadWorkBlueprints(legacy, { dir: gitopsDir });
    return startup;
  }

  // The effective bundle and where it came from, before any profile is resolved: what the worker needs at startup, when
  // it has no model catalog yet (the catalog is created from the profile model ids this returns).
  function effective({ reload = false } = {}) {
    const state = store.active();
    if (state.revision === null) {
      return {
        source: 'gitops', revision: null, previous: null, origin: null, via: null, createdAt: null, changed: false,
        files: {}, warnings: [], bundles: gitopsBundle({ reload }),
      };
    }
    let stored;
    try { stored = store.read(state.revision); } catch (error) {
      // No fallback: the bytes on disk are the only source while a local bundle exists, so the caller - and a restart - fails
      // with the repair it can act on rather than resolving an operator's older copy behind the owner's back.
      const pointer = join(store.root, 'active.json');
      const repair = state.previous === null
        ? `Remove ${pointer} to return to the GitOps bundle, or publish the bundle again.`
        : `Point ${pointer} at the previous revision (${state.previous}), or publish the bundle again.`;
      throw invalid(409, `The agent-local Blueprint bundle revision ${state.revision} is unavailable: ${error.message} ${repair} Repairing the volume is an offline owner action; this worker never substitutes another source for it.`);
    }
    const bundles = loadWorkBlueprints(legacy, { dir: stored.dir });
    const warnings = [];
    if (stored.changed) {
      warnings.push({
        code: 'changed-on-disk',
        message: `Blueprint bundle revision ${state.revision} was changed on disk outside the owner UI. Its recorded provenance says so; the bytes on disk are what this agent resolves.`,
      });
      log(warnings[0].message);
    }
    return {
      source: 'local', revision: state.revision, previous: state.previous,
      origin: stored.origin, via: stored.via, createdAt: stored.createdAt, changed: stored.changed,
      files: stored.files, warnings, bundles,
    };
  }

  // The same effective bundle with profiles resolved against what this worker can actually reach. A Blueprint naming a
  // profile the catalog does not serve is not offered at all, and the reason is kept so a caller can say why.
  function resolve(source) {
    const profiles = resolveProfiles(source.bundles.profiles);
    const blueprints = new Map();
    const unavailable = new Map();
    for (const [id, blueprint] of source.bundles.blueprints) {
      if (blueprint.role === 'conversation') continue;
      const declared = blueprint.profile?.id;
      if (declared !== undefined && !profiles.has(declared)) {
        unavailable.set(id, `Blueprint ${id} names model profile ${declared}, which ${describeCatalog()} does not serve.`);
        continue;
      }
      blueprints.set(id, blueprint);
    }
    return { ...source, profiles, blueprints, conversation: source.bundles.conversation, unavailable };
  }

  function current(options = {}) {
    return resolve(effective(options));
  }

  // Why a Blueprint cannot be selected here. `undefined` means "not a reason this source knows": an id nothing defines
  // is the caller's own unknown-Blueprint refusal, and a Blueprint that only fails a profile belongs to the catalog.
  function unavailableReason(id, source) {
    const loaded = source ?? current();
    if (loaded.unavailable.has(id)) return loaded.unavailable.get(id);
    if (loaded.source !== 'local' || loaded.bundles.blueprints.has(id)) return undefined;
    // Only a Blueprint the GitOps bundle still defines is worth this reason: it is the case an owner can fix by importing
    // or publishing it again, and it is the case a silent fallback would have hidden.
    let gitopsBlueprints;
    try { gitopsBlueprints = gitopsBundle().blueprints; } catch { return undefined; }
    if (!gitopsBlueprints.has(id)) return undefined;
    return `Blueprint ${id} is not in this agent's local Blueprint bundle (revision ${loaded.revision}). The GitOps bundle is not used while a local bundle exists; import or publish this Blueprint to the local bundle.`;
  }

  function conversationReason(source) {
    const declared = source.conversation?.profile?.id;
    if (declared === undefined || source.profiles.has(declared)) return undefined;
    return `Conversation Blueprint model profile ${declared} is not available on this worker.`;
  }

  function profileRow(declared, profiles) {
    const resolved = profiles.get(declared.id);
    return {
      id: clip(declared.id, 64),
      description: clip(declared.description, 200) ?? '',
      model: clip(resolved ? `${resolved.model.provider}/${resolved.model.modelId}` : declared.model, 128) ?? '',
      ...(declared.provider && { provider: clip(declared.provider, 64) }),
      ...(declared.thinkingLevel && { thinkingLevel: declared.thinkingLevel }),
      available: resolved !== undefined,
    };
  }

  function blueprintRow(id, blueprint, source) {
    const declared = blueprint.profile?.id;
    const resolved = declared === undefined ? undefined : source.profiles.get(declared);
    const reason = blueprint.role === 'conversation' ? conversationReason(source) : unavailableReason(id, source);
    return {
      id: clip(id, 64),
      role: blueprint.role === 'conversation' ? 'conversation' : 'task',
      description: clip(blueprint.description, 200) ?? '',
      ...(declared !== undefined && {
        profile: {
          id: clip(declared, 64),
          model: clip(resolved ? `${resolved.model.provider}/${resolved.model.modelId}` : blueprint.profile.model, 128) ?? '',
          ...(resolved?.thinkingLevel && { thinkingLevel: resolved.thinkingLevel }),
        },
      }),
      // `null` is the legacy "worker default tool set" value, not an empty list.
      tools: Array.isArray(blueprint.tools) ? blueprint.tools.slice(0, 64).map(tool => clip(tool, 64)) : null,
      ...(blueprint.repository && { repository: { name: clip(blueprint.repository.name, 64), base: clip(blueprint.repository.base, 128) } }),
      ...(blueprint.globalContext === true && { globalContext: true }),
      ...(blueprint.orchestrator === true && { orchestrator: true }),
      files: (blueprint.fileBytes ?? []).slice(0, 8).map(file => ({ path: clip(file.path, 256), bytes: file.bytes })),
      available: reason === undefined,
      ...(reason !== undefined && { reason }),
    };
  }

  // What the owner's Blueprint panel reads: which source is in force, the bundle's own text when it is local, every
  // Blueprint and profile with whether this worker can offer it, and the revisions a Task pin can still resolve to.
  function projection() {
    const state = store.active();
    let source;
    try { source = current(); } catch (error) {
      // An unreadable local revision is reported, never swapped for GitOps: the panel has to be able to say what is
      // wrong, and a rollback is the fix.
      return {
        source: 'local', revision: state.revision, previous: state.previous, origin: null, via: null, createdAt: null,
        changed: false, unavailable: error.message, files: {}, blueprints: [], profiles: [], repositories: [], revisions: revisions(),
        warnings: [{ code: 'unreadable', message: error.message }],
      };
    }
    const blueprints = [...source.bundles.blueprints].filter(([, blueprint]) => blueprint.role !== 'conversation');
    const conversation = source.conversation;
    // Whether a repository is still permitted is read from the operator's bundle; an operator bundle the panel cannot read
    // leaves the flag unset rather than failing the read the owner came for.
    let allowed;
    try { allowed = permittedRepositories(); } catch { allowed = new Map(); }
    const repositories = [...source.bundles.repositories].map(([name, repository]) => {
      // The whole binding is compared, exactly as a write compares it: a name the operator still lists with another remote,
      // base or handoff is not a permitted binding.
      const known = allowed.get(name);
      return {
        name: clip(name, 64), base: clip(repository.base, 128),
        permitted: known !== undefined && JSON.stringify(known) === JSON.stringify(repository),
      };
    });
    return {
      source: source.source, revision: source.revision, previous: source.previous,
      origin: source.origin, via: source.via, createdAt: source.createdAt, changed: source.changed,
      files: source.files,
      blueprints: blueprints.slice(0, MAX_BLUEPRINTS).map(([id, blueprint]) => blueprintRow(id, blueprint, source)),
      ...(conversation && { conversation: blueprintRow(conversation.id, conversation, source) }),
      profiles: [...source.bundles.profiles.values()].slice(0, MAX_PROFILES).map(profile => profileRow(profile, source.profiles)),
      repositories: repositories.slice(0, 16),
      revisions: revisions(),
      warnings: source.warnings,
    };
  }

  function revisions() {
    return store.revisions().slice(0, MAX_REVISIONS);
  }

  // Publish, restore and import are owner actions on this agent's own volume. `save` refuses a stale editor by revision,
  // a full store by count, and anything the loader or the operator's repository map refuses. A save is always a save: the
  // provenance label is this module's, so a request body cannot call its own write an import or a restore.
  function publish(input) {
    if (input !== undefined && !object(input)) throw invalid(400, 'Invalid Blueprint publish request.');
    return store.save({ revision: input?.revision, files: input?.files, via: 'publish' });
  }

  function rollback(input) {
    return store.rollback(input);
  }

  // The one moment the GitOps bundle is copied: an owner asks for it, once, into revision 1. Nothing is copied at boot,
  // and an existing local bundle is never overwritten by it.
  function importGitOps(input) {
    if (input !== undefined && !object(input)) throw invalid(400, 'Invalid Blueprint import request.');
    if (!gitopsDir) throw invalid(409, 'This worker has no GitOps Blueprint bundle to import.');
    if (store.activeRevision() !== null) throw invalid(409, 'A local Blueprint bundle already exists. Publish or restore one of its revisions instead.');
    const files = readBundleDirectory(gitopsDir);
    return store.save({ revision: null, files, via: 'import' });
  }

  return {
    store, effective, current, projection, revisions, publish, rollback, importGitOps,
    unavailableReason, conversationReason, activeRevision: () => store.activeRevision(),
    // Exposed for the worker's own boot check: the same GitOps bundle the deployment mounts, read once.
    gitopsBundle: options => gitopsBundle(options),
  };
}
