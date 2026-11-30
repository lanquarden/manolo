import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const exporter = fileURLToPath(new URL('../tools/export-global-context.mjs', import.meta.url));
const prefix = '.agents/skills/';
const skill = (name, body, explicit = false) => [
  '---', `name: ${name}`, 'description: Fixture skill.',
  ...(explicit ? ['disable-model-invocation: true'] : []), '---', '', body,
].join('\n');

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'manolo-global-export-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const put = (path, content) => {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  return {
    home,
    put,
    add: (path, content) => put(`${prefix}${path}`, content),
    run: (...args) => spawnSync(process.execPath, [exporter, ...args], {
      env: { ...process.env, HOME: home }, encoding: 'utf8',
    }),
  };
}

function readOutput(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const body = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(body), ['files']);
  return body.files;
}

function fails(result, diagnosis) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, diagnosis);
}

test('exports only allowlisted skills as an importable text map and adapts the portable variants', t => {
  const { add, put, run } = fixture(t);
  const unchanged = Buffer.from(`\uFEFF${skill('domain-modeling', 'Café\r\n')}`);
  add('domain-modeling/SKILL.md', unchanged);
  add('domain-modeling/ADR-FORMAT.md', 'sample');
  add('grilling/SKILL.md', skill('grilling', 'Interview.'));
  add('verification/SKILL.md', skill('verification', 'Verify.'));
  add('writing-for-agents/SKILL.md', skill('writing-for-agents', 'Write.'));
  add('orchestration/SKILL.md', skill('orchestration', '## pi specifics\n\n`run_in_background`\n\n## Gates\n\nVerify.'));
  const grill = skill('grill-with-docs', [
    '`~/.agents/skills/grilling/SKILL.md`', '`~/.agents/skills/domain-modeling/SKILL.md`',
  ].join('\n'), true);
  add('grill-with-docs/SKILL.md', grill);
  const chart = skill('statechart', '```sh\n<skill dir>/scripts/statechart SPEC.tla\n```\n', true);
  add('statechart/SKILL.md', chart);
  add('statechart/scripts/statechart', 'this must only be read, not executed\n');
  add('statechart/scripts/test/oversize', Buffer.alloc(70_000));
  add('statechart/scripts/statechart.test.ts', Buffer.alloc(70_000));
  add('omarchy/SKILL.md', 'workstation only');
  add('grilling/.env', 'not exported');
  const agents = put('instructions.md', '# Instructions\n');
  put('.agents/AGENTS.md', 'not included by default');

  const result = run('--agents-md', agents);
  const files = readOutput(result);
  assert.equal(result.stdout, run('--agents-md', agents).stdout, 'stable ordering');
  assert.equal(Object.keys(files).length, 10);
  assert.equal(files['AGENTS.md'], '# Instructions\n');
  assert.equal(readOutput(run())['AGENTS.md'], undefined);
  const get = path => files[`${prefix}${path}`];
  assert.deepEqual(Buffer.from(get('domain-modeling/SKILL.md')), unchanged);
  assert.equal(get('domain-modeling/ADR-FORMAT.md'), 'sample');
  assert.equal(get('statechart/scripts/statechart'), 'this must only be read, not executed\n');
  assert.match(get('orchestration/SKILL.md'), /delegate_work.*owner.*browser/);
  assert.match(get('orchestration/SKILL.md'), /cannot re-delegate/);
  assert.match(get('orchestration/SKILL.md'), /## Gates\n\nVerify/);
  assert.doesNotMatch(get('orchestration/SKILL.md'), /pi specifics|run_in_background/);
  assert.equal(get('grill-with-docs/SKILL.md'), grill.replaceAll('~/.agents/skills/', '../'));
  assert.equal(get('statechart/SKILL.md'), chart.replace('<skill dir>/scripts/statechart SPEC.tla', 'sh <skill dir>/scripts/statechart SPEC.tla'));
});

test('fails closed when a selected path traverses a symlink or is not UTF-8 text', t => {
  const { add, home, put, run } = fixture(t);
  const target = put('private.txt', 'must not leak');
  add('verification/SKILL.md', skill('verification', 'Verify.'));
  const link = join(home, `${prefix}verification/reference.md`);
  symlinkSync(target, link);
  fails(run(), /symbolic link.*reference\.md/i);
  rmSync(link);
  symlinkSync(join(home, prefix), join(home, 'linked-skills'), 'dir');
  fails(run('--skills-dir', join(home, 'linked-skills')), /symbolic link.*linked-skills/i);
  symlinkSync(join(home, prefix, 'verification'), join(home, prefix, 'grilling'), 'dir');
  fails(run(), /symbolic link.*grilling/i);
  rmSync(join(home, prefix, 'grilling'));
  add('verification/not-text', Buffer.from([0xff]));
  fails(run(), /not-text.*UTF-8/);
});

test('refuses stale portability rewrites and an explicit-only skill that lost its frontmatter flag', t => {
  const { add, run } = fixture(t);
  add('statechart/SKILL.md', skill('statechart', '<skill dir>/scripts/statechart SPEC.tla'));
  fails(run(), /statechart.*disable-model-invocation/);
  add('statechart/SKILL.md', skill('statechart', 'Changed command.', true));
  fails(run(), /statechart.*(rewrite|update)/);
});

test('enforces all three bundle limits before writing any JSON', t => {
  const { add, put, run } = fixture(t);
  const maxFile = 64 * 1024;
  const start = skill('verification', 'Verify.');
  add('verification/SKILL.md', start);
  const instructions = '# Instructions\n';
  const agents = put('instructions.md', instructions);
  const withAgents = () => run('--agents-md', agents);
  for (let i = 0; i < 126; i++) add(`verification/${i}.md`, '');
  assert.equal(Object.keys(readOutput(withAgents())).length, 128);
  const extra = add('verification/extra.md', '');
  fails(withAgents(), /128 files/);
  rmSync(extra);

  add('verification/0.md', 'é'.repeat(maxFile / 2));
  add('verification/1.md', 'a'.repeat(maxFile));
  add('verification/2.md', 'a'.repeat(maxFile));
  add('verification/3.md', 'a'.repeat(maxFile - Buffer.byteLength(start + instructions)));
  const bytes = Object.values(readOutput(withAgents())).reduce((sum, value) => sum + Buffer.byteLength(value), 0);
  assert.equal(bytes, 256 * 1024);
  add('verification/4.md', 'a');
  fails(withAgents(), /256 KiB/);
  add('verification/0.md', 'é'.repeat(maxFile / 2 + 1));
  fails(withAgents(), /0\.md.*64 KiB/);
  put('instructions.md', 'é'.repeat(4001));
  fails(withAgents(), /AGENTS\.md.*4,000 characters/);
});
