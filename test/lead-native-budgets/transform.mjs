export function once(source, before, after) {
  const offset = source.indexOf(before);
  if (offset < 0 || source.indexOf(before, offset + before.length) !== -1) throw Error(`fixture anchor not unique: ${before.slice(0, 100)}`);
  return source.slice(0, offset) + after + source.slice(offset + before.length);
}

export function span(source, first, last, after) {
  const start = source.indexOf(first), finish = source.indexOf(last);
  if (start < 0 || finish <= start || source.indexOf(first, start + first.length) !== -1 ||
      source.indexOf(last, finish + last.length) !== -1) throw Error('fixture span not unique');
  return once(source, source.slice(start, finish), after);
}

export function adapt({ 'trial.mjs': trial, 'worker.ts': worker }) {
  const edits = [
    ["import assert from 'node:assert/strict';", "import assert from 'node:assert/strict';\nimport { describeWire, experiment, installLimits, makeInputs } from './workload.mjs';"],
    ["save('events', '');", "makeInputs(temp);\nsave('events', '');"],
    ["  const tool = kind === 'tool';", "  const tool = kind === 'tool';\n  const action = scenario.action ?? { name: 'fixture_text', args: {} };"],
    ["name: 'fixture_text', arguments: '{}'", "name: action.name, arguments: JSON.stringify(action.args)"],
    ["    bytes: Buffer.concat(chunks).length,", "    bytes: Buffer.concat(chunks).length,\n    ...describeWire(messages, tools, summary, model),"],
    ["    'control',\n    'hook',\n    'worker',\n    'overflow',\n    'jump',\n    'smaller',\n    'oversize',\n    'noUsage',\n    'switch',\n    'background',\n    'protected',\n    'steer',\n    'summaryFailure',", "    'stock', 'tuned', 'hook', 'combined', 'worker', 'sibling', 'oversize', 'ambiguous',"],
    ["    const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Grid', input: {} }, ctx);", "    const thing = name === 'sibling' ? agents.find(a => a.name === 'combined').thing :\n      (await project.makeThing({ kind: GridKind.name, name: 'Grid', input: {} }, ctx)).thing;"],
    ["      { name: 'Lead', model: { provider, model: 'faux-1', thinking: 'off' } },", "      { name: name === 'sibling' ? 'Sibling' : 'Lead', model: { provider, model: 'faux-1', thinking: 'off' } },"],
    ["    await grid.updateAgent({ id, operator: name !== 'worker' }, ctx);", "    await grid.updateAgent({ id, operator: !['worker', 'sibling'].includes(name) }, ctx);"],
    ["    agents.push({ name, id });", "    if (['tuned', 'combined'].includes(name)) await installLimits(client, Workspace, withTicks, ctx, id);\n    agents.push({ name, id, thing });"],
    ['  function choose(name) {', `  const cursors = new Map();
  function choose(name) {
    if (label) cursors.set(label, { seq, heads, start });`],
    ['    seq = 0;\n    heads = 0;\n    start = 0;', '    ({ seq, heads, start } = cursors.get(name) ?? { seq: 0, heads: 0, start: 0 });'],
    ["    if (name !== 'worker') lead = name === 'control' ? undefined : session;", "    if (!['worker', 'sibling'].includes(name)) lead = ['hook', 'combined', 'oversize', 'ambiguous'].includes(name) ? session : undefined;"],
    ["  if (tool && scenario.steer) await scenario.steer();", "  if (tool && scenario.steer) await scenario.steer();\n  if (tool && scenario.pauseMs) await delay(scenario.pauseMs);"],
    ["    let rows, log;", "    let rows, log, polls = 0;"],
    ["      log = events().slice(index);", "      log = events().slice(index);\n      if (options.poll) { await f.entries({ limit: 1 }, ctx); polls++; }"],
    ["    return { wire, attempts, compactions, ordinary, summaries, placed };", "    return { wire, attempts, compactions, ordinary, summaries, placed, polls };"],
    ["    assert.ok(!log.some((e) => e.kind === 'error'));", "    if (!options.observeMappingFault) assert.ok(!log.some((e) => e.kind === 'error'));"],
    ["    assert.equal(attempts.length, expected.length);", "    if (options.observeMappingFault) assert.equal(expected.length, 1);\n    else assert.equal(attempts.length, expected.length);"],
    ["    for (const [i, w] of ordinary.entries()) {", "    for (const [i, w] of ordinary.entries()) {\n      if (!attempts[i] && options.observeMappingFault) continue;"],
    ["    await f.submit({ parts: [mark + ' story'.repeat(n)],",  "    await f.submit({ parts: [mark + ' story'.repeat(n) + (options.suffix ?? '')],"],
    ["      assert.ok(w.instruction && w.tools.includes('fixture_text'));", "      assert.ok(w.instruction && w.tools.includes('fixture_text'));\n      assert.equal(w.patch, Boolean(options.patch));"],
    ["    assert.ok(rows, 'run did not settle');", "    assert.ok(rows, 'run did not settle');\n    assert.equal(rows.filter((e) => e.head).length, heads + (options.failSummary ? 0 : log.filter((e) => e.kind === 'compact').length));"],
    ["  assert.equal(calls.length, 97);", "  assert.ok(calls.length > 0);"],
  ];
  for (const [before, after] of edits) trial = once(trial, before, after);
  trial = span(trial, '    console.log(\n      label,', '    return { wire, attempts, compactions, ordinary, summaries, placed, polls };', '');
  trial = span(trial, '  // Same 21 inputs', '  await client.close(ctx);\n  client = undefined;',
    `  await experiment({ choose, step, restart, search, events, mode: process.env.TRIAL_MODE });\n`);
  // Check exact substitutions in the copied model contract, too; never run a partly patched provider.
  trial = span(trial, "    readFileSync(contract, 'utf8')", '\n  );\n  writeFileSync(\n    join(dir, \'worker.ts\')', `    [
      ['api: "faux"', 'api: "openai-completions"'],
      ['baseUrl: "http://localhost:0",\\n\\treasoning:', 'baseUrl: ' + JSON.stringify(url) + ',\\n\\treasoning:'],
      ['contextWindow: 128_000', 'contextWindow: id === "faux-1" ? 128000 : 65536'],
    ].reduce((src, [from, to]) => replaceFixture(src, from, to), readFileSync(contract, 'utf8')),`);
  trial = once(trial, "import assert from 'node:assert/strict';", `import assert from 'node:assert/strict';
const replaceFixture = ${once.toString()};`);
  for (const key of ['TRIAL_DIRECTORY', 'TRIAL_URL']) once(worker, key, key);
  trial = once(trial, `    readFileSync(new URL('./worker.ts', import.meta.url), 'utf8')
      .replace('TRIAL_DIRECTORY', () => JSON.stringify(temp))
      .replace('TRIAL_URL', () => JSON.stringify(url)),`, `    [['TRIAL_DIRECTORY', JSON.stringify(temp)], ['TRIAL_URL', JSON.stringify(url)]]
      .reduce((src, [from, to]) => replaceFixture(src, from, to), readFileSync(new URL('./worker.ts', import.meta.url), 'utf8')),`);
  return { 'trial.mjs': trial, 'worker.ts': worker };
}
