// Test driver runs in the testServer process, not in an agent, web page or tool.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { join } from 'node:path';
import { callerKeyOf, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { OwnerAccess, SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { ROOT_MAIN, AgentKind } from '@earendil-works/pi-roam/v1/sessions';
function requireProof(ok) {
  if (!ok) throw Error('Inspection required');
}
const event = 'lead-v1-complete:1';
export function direct(trace, pin) {
  const { agent, target, operator, generation, request } = pin;
  return (
    !!trace &&
    !trace.active &&
    trace.agent === agent &&
    trace.operator === operator &&
    trace.target === target &&
    trace.generation === generation &&
    trace.request === request &&
    trace.origin === ROOT_MAIN &&
    trace.destination === ROOT_MAIN &&
    same(trace.graph, {
      links: [
        { session: operator, input: request, parent: '', kind: 'root', id: '' },
        { session: operator, input: request, parent: request, kind: 'lead-v1-complete', id: '' },
      ],
      delivered: [event],
    })
  );
}
export const dispatchFor = (grid, slug) =>
  `return await tools.manolo__kurowire__grid__delegate_to_grid({grid:${JSON.stringify(grid)},request:'${slug}',task:'Inspect synthetic sample only'})`;
export async function checklist({ dir, owner, binding, slug, allowed }) {
  binding = Object.freeze({ ...binding });
  const load = (file) => import(join(dir, file + '.ts'));
  const { Traces } = await load('trace-store'),
    { Queue } = await load('queue-contract'),
    { GrantStore, wakes } = await load('coordination-store');
  const { endpoint } = await load('coordination-server'),
    { progress } = await load('notifications');
  const { AskedStore } = await load('questions/store'),
    { KurowireStore } = await load('store'),
    { RunStore } = await load('runs/store');
  const { agent, operator, source, target, generation } = binding;
  requireProof(
    /^[a-z0-9-]{1,48}$/.test(slug) &&
      binding.owner === owner &&
      binding.delegate &&
      wakes(generation) &&
      agent !== operator &&
      source !== target,
  );
  const request = `manolo:grid:${generation}:${slug}`,
    key = { request };
  const callerKey = callerKeyOf({ kind: 'person', person: owner });
  async function live(root) {
    requireProof(allowed() === true);
    const access = await root.get(OwnerAccess, { callerKey });
    requireProof(access.state.value.kind === 'live' && access.owner.value);
    const checks = [() => access.state.value.kind === 'live' && access.owner.value];
    for (const [session, grid, project] of [
      [agent, source, binding.from],
      [operator, target, binding.to],
    ]) {
      const { place, board, member } = await endpoint(owner, grid, session, root);
      requireProof(
        place === project && member.operator && board.agents.length === 1 && board.settings.hourly === 0,
      );
      const space = await root.get(Workspace, { workspace: session });
      const rights = await root.get(SessionAccess, { session, callerKey });
      const thing = rights.answer.value?.agentThing;
      requireProof(thing);
      const settings = withTicks(await root.get(AgentKind.contract, { workspace: session, thing }), 'read');
      checks.push(
        () =>
          space.state.value.kind === 'live' &&
          space.info.value.present &&
          space.info.value.private &&
          space.info.value.parent === project &&
          rights.state.value.kind === 'live' &&
          rights.answer.value?.agentThing === thing &&
          rights.answer.value.ticks.includes('read') &&
          rights.answer.value.ticks.includes('send') &&
          settings?.state.value.kind === 'live' &&
          settings.main.value === ROOT_MAIN,
      );
      requireProof(checks.every((check) => check()));
      const state = await (await root.get(Queue, { session })).context({}, root);
      requireProof(!state.busy && !state.stopped && !state.inputs.length && state.main === ROOT_MAIN);
    }
    // One disposable private installation. Refuse even unrelated active native
    // work rather than infer a safe absence across page boundaries.
    for (const query of [
      (await root.get(AskedStore, {})).asked.live,
      (await root.get(KurowireStore, {})).tasks.live,
      (await root.get(RunStore, {})).runs.live,
      (await root.get(Traces, {})).pending.all,
    ]) {
      requireProof(!(await query.page({}, 1, root)).items.length);
    }
    const current = await (await root.get(GrantStore, {})).getGrant({ agent, target }, root);
    requireProof(same(current, binding) && allowed() === true && checks.every((check) => check()));
  }
  async function verify(root, ref, projecting) {
    const traces = await root.get(Traces, {});
    const item = await traces.inspect(key, root);
    requireProof(
      item &&
        item.ref === ref &&
        item.state === (projecting ? 'result-available' : 'pending') &&
        item.expires > Date.now(),
    );
    const trace = await traces.find(key, root);
    requireProof(
      direct(trace, { ...binding, request }) &&
        item.revision === trace.revision &&
        (await traces.status(key, root))?.phase === 'accepted',
    );
    await live(root);
    const proofs = [];
    for (const [session, id] of [
      [agent, `manolo:notice:${request}:${event}`],
      [operator, request],
    ]) {
      const queue = await root.get(Queue, { session });
      const args = {
        request: id,
        main: ROOT_MAIN,
        notice: session === agent,
        owner,
        dispatch: dispatchFor(target, slug),
      };
      const proof = await queue.fixtureReceipt(args, root);
      proofs.push(async () => requireProof(same(proof, await queue.fixtureReceipt(args, root))));
      if (session === operator) {
        const [row] = await queue.stands({ requests: [id], main: ROOT_MAIN, strict: true }, root);
        requireProof(
          row?.request === id &&
            row.stand.kind === 'answered' &&
            row.stand.entry === proof.answer &&
            row.stand.words.trim(),
        );
        const result = await progress(trace, root);
        requireProof(
          result.finished &&
            !result.leadQuestions.size &&
            result.events.size === 1 &&
            result.events.get(event) === operator &&
            result.receipt.state === 'answered' &&
            !result.receipt.truncated &&
            result.receipt.answer === row.stand.words,
        );
      }
    }
    for (const check of proofs) await check();
    await live(root);
    requireProof(item.expires > Date.now() && allowed() === true);
    return { request, ref, revision: item.revision };
  }
  return {
    request,
    async arm(root) {
      await live(root);
      return (await root.get(Traces, {})).arm(
        {
          request,
          ref: randomUUID(),
          generation,
          agent,
          operator,
          target,
          expires: Date.now() + 180000,
          revision: -1,
          state: 'armed',
        },
        root,
      );
    },
    async reconcile(root) {
      const traces = await root.get(Traces, {});
      const pending = await traces.pendingRefs({}, root),
        item = await traces.inspect(key, root);
      if (!item || !pending.includes(item.ref)) return false;
      const evidence = await verify(root, item.ref, false);
      return traces.available(evidence, root);
    },
    async view(root, viewer) {
      requireProof(viewer === owner);
      const item = await (await root.get(Traces, {})).inspect(key, root);
      if (!item || item.state !== 'result-available') return null;
      await verify(root, item.ref, true);
      return { ref: item.ref, state: item.state };
    },
  };
}
