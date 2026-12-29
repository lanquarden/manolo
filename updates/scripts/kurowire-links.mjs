// Narrow seams in the pinned engine. Stop packaging on any upstream drift.
export function connectDelegations(path, source) {
  function replace(marker, value) {
    if (source.split(marker).length !== 2) throw Error(`Review delegation hook in ${path}: ${marker}`);
    source = source.replace(marker, () => value);
  }
  if (path === 'worker.ts') {
    source =
      `import { HarnessPlugins } from '@earendil-works/pi-roam/v1/worker/harness';\nimport { noticeLock } from './notice-lock.ts';\n` +
      source;
    replace('serveQueue(host);', 'self.contribute(HarnessPlugins, [noticeLock]);\n  serveQueue(host);');
  }
  if (path === 'queue-contract.ts') {
    replace(
      'methods: {',
      `methods: {
      context: method(obj({}), obj({ main: str(), inputs: arr(str()) })),`,
    );
    replace('alone: bool(),', 'alone: bool(), main: opt(str()),');
    replace(
      'stands: method(obj({ requests: arr(str()) })',
      'stands: method(obj({ requests: arr(str()), main: opt(str()) })',
    );
  }
  if (path === 'stands.ts') {
    replace('request: string): Promise<Stand', 'request: string, isolated = false): Promise<Stand');
    replace(
      'return answered(tx, id, input.entry, input.answer);',
      `if (isolated) {
        const next = await firstAfter(tx, id, input.entry, entry => isInput(entry) || entry.model?.[0]?.role === 'user');
        if (next && next.id < input.answer) return { kind: 'ended', reason: 'Mixed inputs', read: true };
      }
      const result = await answered(tx, id, input.entry, input.answer);
      if (isolated && result.kind === 'answered' && result.entry !== input.answer)
        return { kind: 'ended', reason: 'Unverified continuation', read: true };
      return result;`,
    );
  }
  if (path === 'queue.ts') {
    // Durable applies queued writes before users. They can otherwise become
    // run.first even with a sole input. Test the inbox in the same commit;
    // submission() after admit is forbidden (read after table write).
    replace('type ConversationId, LiveDoc', 'type ConversationId, InboxDoc, LiveDoc');
    replace('async function sayIn(', 'export async function sayIn(');
    replace(
      'const { run, runFailure } = await tx.doc(LiveDoc, id);',
      `const { run, runFailure } = await tx.doc(LiveDoc, id);
        const isolated = request.startsWith('manolo:') || (alone && since === null &&
          (request.includes('kurowire:back:') || request.startsWith('kurowire:asked:')));
        if (isolated && (await tx.doc(InboxDoc, id)).items.length) return 'busy';`,
    );
    // Verify that the admission actually started a run alone. Throwing here
    // rolls the entire commit back if Pi merged queued inputs from a failure.
    replace(
      'await conversation.admit(tx, draft);',
      `const admitted = await conversation.admit(tx, draft);
        if (isolated) {
          const live = await tx.doc(LiveDoc, id);
          if (live.run?.inputs.length !== 1 || live.run.inputs[0] !== admitted) throw Error('Mixed admission');
        }`,
    );
    replace('await standOf(tx, id, request);', 'await standOf(tx, id, request, expected !== undefined);');
    replace('conversationId, type InputAuthor', 'conversationKey, conversationId, type InputAuthor');
    replace(
      'withdraw: async',
      `context: async (_, ctx) => {
          const at = sure(await main(ctx));
          return at.durable.commit(async tx => {
            const live = await tx.doc(LiveDoc, at.id);
            const inputs = [];
            for (const id of live.run?.inputs ?? []) inputs.push((await tx.submission(id))?.requestId ?? '');
            return { main: conversationKey(at.id), inputs };
          }, ctx);
        },
        withdraw: async`,
    );
    replace(
      'await at.open.ready(ctx);',
      `if (asked.main !== undefined && asked.main !== conversationKey(at.id)) return 'lost';
          await at.open.ready(ctx);`,
    );
    replace('stands: async ({ requests }, ctx)', 'stands: async ({ requests, main: expected }, ctx)');
    replace(
      '// In one commit:',
      `if (expected !== undefined && expected !== conversationKey(id)) return [];
          // In one commit:`,
    );
  }
  if (path === 'server/tasks.ts') {
    source = `import { linkTasks, signal, rejectNotice } from '../trace-links.ts';\n` + source;
    replace('// To a cell:', 'await rejectNotice(from, root);\n        // To a cell:');
    replace(
      'await give(grid, me, given, root);',
      `await linkTasks(grid, from, given, root);
        await give(grid, me, given, root);`,
    );
    replace(
      'return null;\n\t\t\t}),\n\t\tcheck:',
      `if (state === 'blocked' || state === 'review') await signal(grid, sessionOfAgent(caller), state, '', root);
        return null;
      }),
      check:`,
    );
  }
  if (path === 'questions/store.ts') {
    replace(
      'put: method(Asked),',
      'one: method(obj({ id: AskedId }), union([Asked, nul()])), put: method(Asked),',
    );
    replace(
      'put: (asked, ctx) =>',
      `one: ({id}, ctx) => self.tx(async tx => (await tx.get(table, {id}))?.asked ?? null, ctx),
      put: (asked, ctx) =>`,
    );
  }
  if (path === 'questions/calls.ts') {
    source = `import { signal } from '../trace-links.ts';\n` + source;
    replace(
      'const task = await taskAtHand(session, root);',
      `const task = await taskAtHand(session, root);
        await signal(grid, session, 'question', id, root);`,
    );
  }
  // Operators with outstanding delegations, like native task takers, need
  // separate runs for each return. Don't steer unrelated returns into them.
  if (path === 'deliver.ts') {
    replace(
      'how: Pick<Telling, "alone" | "wakes">',
      'how: Pick<Telling, "alone" | "wakes"> & { isolated?: boolean }',
    );
    replace(
      'since: first.at, ...how',
      'since: how.isolated ? null : first.at, alone: how.alone, wakes: how.wakes',
    );
  }
  if (path === 'questions/bringing.ts') {
    replace('alone: boolean,\n\troot: Root,', 'alone: boolean, root: Root, isolated = false,');
    replace('since: one.at,', 'since: isolated ? null : one.at,');
  }
  if (path === 'ops/turns.ts') {
    source = `import { activeFor } from '../trace-links.ts';\n` + source;
    replace(
      'const there = await stillOn(has.tasks, isThere, root);',
      `const there = await stillOn(has.tasks, isThere, root);
      const isolated = (has.asked.length || has.backs.length) && (await activeFor(session, root)).length > 0;`,
    );
    replace('has.asked, has.isAwaited, root', 'has.asked, !!isolated || has.isAwaited, root, !!isolated');
    replace('alone: there.length > 0', 'isolated: !!isolated, alone: !!isolated || there.length > 0');
  }
  return source;
}
