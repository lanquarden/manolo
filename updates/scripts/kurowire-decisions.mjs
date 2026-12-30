// Guard the native writes, including debounce/pagehide and skip. Compare the
// rendered revision inside the same transaction that records the answer.
export function decisions(path, source) {
  function replace(marker, value) {
    if (source.split(marker).length !== 2) throw Error(`Review decision hook in ${path}: ${marker}`);
    source = source.replace(marker, () => value);
  }
  if (path === 'questions/asking-contract.ts') {
    source =
      `import { Expected } from '../decision.ts';\nimport { opt, WorkspaceId } from '@earendil-works/pi-roam/v1';\n` +
      source;
    replace('version: 1,', 'version: 2,');
    for (const op of ['answer', 'keep']) {
      const marker = `${op}: method(obj({ id: AskedId,`;
      replace(marker, marker + ' expected: Expected, project: opt(WorkspaceId),');
    }
  }
  if (path === 'questions/asking.ts') {
    source =
      `import { draftKey } from '../decision.ts';\nimport { decisionMatter } from '../decision-server.ts';\n` +
      source;
    // Never resurrect a legacy draft with no evidence of the original parts.
    replace(
      'drafts: self.derive([drafts], ([{ rows }]) => rows),',
      `drafts: self.derive([drafts, all], ([{ rows }, questions]) => {
        const keys = new Set(questions.rows.map(q => draftKey(q.id, q.left)));
        return rows.filter(d => keys.has(d.id));
      }),`,
    );
    replace('answer: async ({ id, reply }, ctx)', 'answer: async ({ id, reply, expected, project }, ctx)');
    replace(
      'const matter = await matterOf(id, ctx);',
      'if (expected.session !== session) throw forbidden("Wrong session");',
    );
    replace('return (await root.get(AskedStore, {})).answer(', 'return askedStore.answer(');
    replace(
      'const at = epochNow();',
      'const askedStore = await root.get(AskedStore, {}); const matter = await decisionMatter(id, expected, project, ctx, root); const at = epochNow();',
    );
    replace('at, reply, matter }, root)', 'at, reply, matter, expected }, root)');
    replace(
      'keep: ({ id, reply }, ctx) => store.draft({ id, person: mayOf(), reply }, ctx),',
      `keep: async ({ id, reply, expected, project }, ctx) => {
        const by = mayOf();
        if (expected.session !== session) throw forbidden('Wrong session');
        return runAsServer(runtime.value.host, async root => {
          const askedStore = await root.get(AskedStore, {});
          await decisionMatter(id, expected, project, ctx, root);
          return askedStore.draft({id, person: by, reply, expected}, root);
        }, ctx);
      },`,
    );
    replace(
      'return store.see({ id }, ctx);',
      `if (!all.value.rows.some(row => row.id === id && row.closed)) throw forbidden('Wrong session'); return store.see({ id }, ctx);`,
    );
    replace('import type { Asked, Matter }', 'import type { Asked }');
    const legacy = source.match(/\/\*\* The questions of request[^]*?\n\}\n/)?.[0];
    if (!legacy) throw Error('Review question read');
    replace(legacy, '');
  }
  if (path === 'questions/store.ts') {
    source =
      `import { draftKey, Expected } from '../decision.ts';\nimport { forbidden } from '@earendil-works/pi-roam/v1';
    function matches(asked: Asked, expected: Expected) {
      return asked.id === expected.id && asked.session === expected.session && asked.grid === expected.grid && !asked.closed &&
        asked.left.length > 0 && JSON.stringify(asked.left) === JSON.stringify(expected.left);
    }\n` + source;
    replace(
      'tx.put(drafts, { id, person, session: row.session, reply });',
      `tx.delete(drafts, {id, person});
        tx.put(drafts, { id: draftKey(id, expected.left) as Asked['id'], person, session: row.session, reply });`,
    );
    replace(
      'tx.put(table, rowOf(next));\n\t\t\t\t\t}',
      `tx.put(table, rowOf(next));
        tx.deleteWhere(drafts, d => eq(d.id, draftKey(next.id, row!.asked.left) as Asked['id']));
      }`,
    );
    replace('const Answering = obj({', 'const Answering = obj({ expected: Expected,');
    replace(
      'const next = row && withAnswer(row.asked, answering);',
      `if (!row || !matches(row.asked, answering.expected) || (row.asked.left.length === 1 && answering.reply?.all)) return null;
      const next = withAnswer(row.asked, answering);`,
    );
    replace('draft: method(obj({', 'draft: method(obj({ expected: Expected,');
    replace('draft: ({ id, person, reply }, ctx)', 'draft: ({ id, person, reply, expected }, ctx)');
    replace(
      'if (row !== undefined && row.asked.left.length > 0) {',
      `if (!row || !matches(row.asked, expected) || (expected.left.length === 1 && reply.all)) throw forbidden('Question changed'); {`,
    );
    // No earlier draft (including another writer's 'all') is for the new revision.
    replace(
      'tx.delete(drafts, { id, person });',
      `tx.deleteWhere(drafts, d => eq(d.id, id));
      tx.deleteWhere(drafts, d => eq(d.id, draftKey(id, row.asked.left) as Asked['id']));`,
    );
    replace('const { id, person } = answering;', 'const { id } = answering;');
  }
  if (path === 'questions/closing.ts')
    replace(
      'await store.answer({ id,',
      'await store.answer({ expected: { id, session: one.session, grid: one.grid, left: one.left }, id,',
    );
  if (path === 'questions/held.ts') {
    replace(
      'useReply({ id, session }: Asked, matter: Matter, kept: Reply | undefined) {',
      `useReply({ id, session, grid, left }: Asked, matter: Matter, kept: Reply | undefined, project?: import('@earendil-works/pi-roam/v1').WorkspaceId) {
        const scope = { id, expected: { id, session, grid, left }, ...(project === undefined ? {} : {project}) };`,
    );
    if (source.split('there.keep({ id,').length !== 3) throw Error('Review native draft writes');
    source = source.replaceAll('there.keep({ id,', 'there.keep({ ...scope,');
    replace('there.answer({ id,', 'there.answer({ ...scope,');
  }
  if (path === 'questions/form.tsx') {
    replace('export function MatterForm({', 'export function MatterForm({ project,');
    replace(
      'readonly asked: Asked;',
      `readonly project?: import('@earendil-works/pi-roam/v1').WorkspaceId; readonly asked: Asked;`,
    );
    replace('useReply(asked, matter, kept)', 'useReply(asked, matter, kept, project)');
  }
  if (path === 'questions/dock.tsx') {
    source = `import { draftKey } from '../decision.ts';\n` + source;
    replace(
      'const keptOf = ({ id }: Asked) => drafts.find((draft) => draft.id === id)?.reply;',
      'const keptOf = ({ id, left }: Asked) => drafts.find((draft) => draft.id === draftKey(id, left))?.reply;',
    );
    replace(
      'begun.drafts.find((draft) => draft.id === id)',
      'begun.drafts.find((draft) => draft.id === draftKey(id, asked.left))',
    );
    if (source.split('<MatterForm').length !== 3) throw Error('Review native question forms');
    source = source.replaceAll('<MatterForm', '<MatterForm key={asked.id + ":" + asked.left.join(",")}');
  }
  return source;
}
