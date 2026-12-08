import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverSkills, MAX_SKILL_SECTION_CHARS, readCapabilities, skillSection } from '../src/capabilities.mjs';
import { loadWorkBlueprints } from '../src/work-blueprints.mjs';
import { RELAY_ENV, ownerHeaders, turnHeaders, workerEnv } from '../fixtures/admission.mjs';

const cwd = new URL('../', import.meta.url);
const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));

async function temp(t, prefix = 'manolo-capabilities-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function skillFile(name, description) {
  const frontmatter = description === undefined ? `name: ${name}` : `name: ${name}\ndescription: ${description}`;
  return `---\n${frontmatter}\n---\n\n# ${name}\n`;
}

async function writeSkill(directory, name, description) {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'SKILL.md'), skillFile(name, description));
}

const fakeRegistry = (tools, extension = 'fixture-tools') => ({
  snapshot: () => ({ tools: () => tools.map(tool => ({ extension: { name: extension }, tool })) }),
});

test('repository skills are discovered from .agents/skills up to the repository root', async t => {
  const base = await temp(t);
  const root = join(base, 'repo');
  await mkdir(join(root, '.git'), { recursive: true });
  const skills = join(root, '.agents', 'skills');
  await writeSkill(join(skills, 'alpha'), 'alpha', 'Summarise release notes.');
  await writeSkill(join(skills, 'group', 'beta'), 'beta', 'Review a patch before it ships.');
  await writeSkill(join(skills, 'silent'), 'silent'); // Skipped: no description.
  await writeSkill(join(skills, 'Bad_Name'), 'Bad_Name', 'Invalid name.'); // Skipped: not a safe name.
  await writeSkill(join(skills, 'huge'), 'huge', 'x'.repeat(1025)); // Skipped: over the 1024-character limit.
  await writeSkill(join(skills, 'deep', 'one', 'two', 'gamma'), 'gamma', 'Too deep to be discovered.');
  await writeSkill(join(base, '.agents', 'skills', 'outside'), 'outside', 'Outside the repository root.');

  const found = await discoverSkills(root);
  assert.deepEqual(found.map(skill => skill.name).sort(), ['alpha', 'beta']);
  assert.deepEqual(found.find(skill => skill.name === 'alpha'), {
    name: 'alpha', description: 'Summarise release notes.', path: '.agents/skills/alpha/SKILL.md', source: 'workspace',
  });
  assert.deepEqual(found.find(skill => skill.name === 'beta'), {
    name: 'beta', description: 'Review a patch before it ships.', path: '.agents/skills/group/beta/SKILL.md', source: 'workspace',
  });
});

test('skills are scoped to the workspace chain that stops at the repository root', async t => {
  const base = await temp(t);
  const root = join(base, 'repo');
  const workspace = join(root, 'work');
  await mkdir(join(root, '.git'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeSkill(join(workspace, '.agents', 'skills', 'local'), 'local', 'Workspace skill.');
  await writeSkill(join(root, '.agents', 'skills', 'shared'), 'shared', 'Repository skill.');
  await writeSkill(join(base, '.agents', 'skills', 'outside'), 'outside', 'Not reachable.');

  assert.deepEqual((await discoverSkills(workspace)).map(({ name, path, source }) => ({ name, path, source })), [
    { name: 'local', path: '.agents/skills/local/SKILL.md', source: 'workspace' },
    { name: 'shared', path: '../.agents/skills/shared/SKILL.md', source: 'repository' },
  ]);
  // With no repository root anywhere above it, only the workspace is scanned: a missing directory is not an error.
  assert.deepEqual(await discoverSkills(join(base, 'unowned')), []);
  assert.deepEqual(await discoverSkills(join(base, 'missing')), []);
});

test('at most twelve skills are listed', async t => {
  const root = await temp(t);
  await mkdir(join(root, '.git'), { recursive: true });
  for (let index = 0; index < 14; index += 1) {
    const name = `skill-${String(index).padStart(2, '0')}`;
    await writeSkill(join(root, '.agents', 'skills', name), name, `Skill ${index}.`);
  }
  const found = await discoverSkills(root);
  assert.equal(found.length, 12);
  assert.deepEqual(found.map(skill => skill.name).sort(), Array.from({ length: 12 }, (_, index) => `skill-${String(index).padStart(2, '0')}`));
});

test('the skill scan is cached per directory and invalidated by an mtime change', async t => {
  const root = await temp(t);
  await mkdir(join(root, '.git'), { recursive: true });
  await writeSkill(join(root, '.agents', 'skills', 'alpha'), 'alpha', 'First.');
  const first = await discoverSkills(root);
  assert.strictEqual(await discoverSkills(root), first, 'a second admission reads from the cache');

  await writeSkill(join(root, '.agents', 'skills', 'beta'), 'beta', 'Second.');
  const later = new Date(Date.now() + 5000);
  await utimes(join(root, '.agents', 'skills'), later, later);
  const second = await discoverSkills(root);
  assert.notStrictEqual(second, first, 'a changed directory mtime forces a rescan');
  assert.deepEqual(second.map(skill => skill.name).sort(), ['alpha', 'beta']);

  // Editing an existing SKILL.md also invalidates the cache, so a description change reaches the next turn.
  await writeSkill(join(root, '.agents', 'skills', 'alpha'), 'alpha', 'Changed.');
  await utimes(join(root, '.agents', 'skills', 'alpha', 'SKILL.md'), later, later);
  assert.deepEqual((await discoverSkills(root)).map(skill => skill.description).sort(), ['Changed.', 'Second.']);
});

test('AGENTS.md files are reported by relative path and size only', async t => {
  const base = await temp(t);
  const root = join(base, 'repo');
  const workspace = join(root, 'work');
  await mkdir(join(root, '.git'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const local = '# Local guidance\nNever reveal the secret marker.';
  const ancestor = '# Repository guidance\nAnother private marker.';
  await writeFile(join(workspace, 'AGENTS.md'), local);
  await writeFile(join(root, 'AGENTS.md'), ancestor);

  const result = await readCapabilities({
    workspaceDir: workspace, registry: fakeRegistry([]), cfg: { agentId: 'primary', instructions: 'Base prompt' }, blueprints: new Map(),
  });
  assert.deepEqual(result.agentsFiles, [
    { path: 'AGENTS.md', bytes: Buffer.byteLength(local) },
    { path: '../AGENTS.md', bytes: Buffer.byteLength(ancestor) },
  ]);
  for (const file of result.agentsFiles) assert.deepEqual(Object.keys(file).sort(), ['bytes', 'path']);
  const json = JSON.stringify(result);
  assert.doesNotMatch(json, /secret marker|private marker/);
  assert.deepEqual(result.skills, []);
  assert.ok(Buffer.byteLength(json) <= 8192);
});

test('capabilities carry the owner-visible prompt and tool sources inside the byte budget', async t => {
  const root = await temp(t);
  await mkdir(join(root, '.git'), { recursive: true });
  const names = Array.from({ length: 140 }, (_, index) => `tool-${String(index).padStart(3, '0')}`);
  const tools = names.map(name => ({ name, description: `First line of ${name}.\nSecond line must be dropped.` }));
  const result = await readCapabilities({
    workspaceDir: root,
    registry: fakeRegistry(tools),
    blueprints: new Map([['review', { id: 'review', description: 'Review short notes' }]]),
    cfg: { agentId: 'primary', instructions: 'x'.repeat(5000) },
    workSessionRules: 'Delegate carefully.',
  });
  assert.deepEqual(result.agent, { id: 'primary', instructions: 'x'.repeat(4000), workSessionRules: 'Delegate carefully.' });
  assert.deepEqual(result.blueprints, [{ id: 'review', role: 'task', description: 'Review short notes', tools: null, files: [] }]);
  assert.deepEqual(result.tools[0], { name: 'tool-000', description: 'First line of tool-000.', source: 'fixture-tools' });
  assert.ok(result.tools.length > 0 && result.tools.length <= 128, JSON.stringify(result.tools.length));
  assert.deepEqual(result.tools.map(tool => tool.name), names.slice(0, result.tools.length), 'the list keeps discovery order');
  for (const tool of result.tools) {
    assert.deepEqual(Object.keys(tool).sort(), ['description', 'name', 'source']);
    assert.ok(tool.description.length <= 160);
    assert.doesNotMatch(tool.description, /\n/);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
});

test('the skills prompt section is bounded and lists every skill', () => {
  assert.equal(skillSection([]), '');
  assert.equal(skillSection(undefined), '');
  assert.equal(skillSection([{ name: 'alpha', description: 'Short.', path: '.agents/skills/alpha/SKILL.md', source: 'workspace' }]),
    'Repository skills found in the pod workspace. When a task matches one, read its SKILL.md and follow it.\n- alpha: Short. (.agents/skills/alpha/SKILL.md)');

  const skills = Array.from({ length: 12 }, (_, index) => ({
    name: `skill-${index}`, description: 'd'.repeat(1024), path: `.agents/skills/skill-${index}/SKILL.md`, source: 'workspace',
  }));
  const section = skillSection(skills);
  assert.ok(section.length <= MAX_SKILL_SECTION_CHARS, `${section.length} characters`);
  assert.match(section, /^Repository skills found in the pod workspace\. When a task matches one, read its SKILL\.md and follow it\./);
  for (const skill of skills) assert.ok(section.includes(`- ${skill.name}: `), skill.name);
});

// A minimal runnable relay and worker pair: enough to prove the owner route forwards and a stopped worker is a 503.
function startProcess(t, command, args, env) {
  // A worker verifies admission with public keys, a relay mints with the private half; give each the fixture's half.
  const role = args.some(arg => arg.endsWith('relay.mjs')) ? RELAY_ENV : workerEnv();
  const child = spawn(command, args, { cwd, env: { PATH: process.env.PATH, ...role, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const exited = once(child, 'close');
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  };
  t.after(stop);
  return {
    stop,
    async listen(pattern) {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        assert.equal(child.exitCode, null, log);
        const match = pattern.exec(log);
        if (match) return Number(match[1]);
        await sleep(25);
      }
      assert.fail(`Timed out waiting for ${pattern}: ${log}`);
    },
  };
}

test('the relay forwards capabilities for the owner and reports a stopped worker as 503', { timeout: 60_000 }, async t => {
  const root = await temp(t, 'manolo-capabilities-relay-');
  const token = randomBytes(24).toString('hex');
  const password = randomBytes(24).toString('hex');
  const bundles = join(root, 'bundles');
  await mkdir(bundles, { recursive: true });
  await writeFile(join(bundles, 'IDENTITY.md'), 'Task identity.\n');
  await writeFile(join(bundles, 'CHAT.md'), 'Chat identity.\n');
  await writeFile(join(bundles, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: { fast: { description: 'Fast alias', model: 'fixture-fast', thinkingLevel: 'low' } },
    blueprints: {
      chat: {
        description: 'Main Chat conversation', role: 'conversation', profile: 'fast', files: ['CHAT.md'], tools: ['read'],
      },
      general: { description: 'Generic Task', role: 'task', profile: 'fast', files: ['IDENTITY.md'], tools: ['report_progress', 'post_inbox', 'finish'] },
    },
  }));
  const worker = startProcess(t, process.execPath, [workerPath], {
    MANOLO_DATA_DIR: join(root, 'data'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: 'primary', MANOLO_AGENT_TOKEN: token, PORT: '0',
    MANOLO_BLUEPRINTS_DIR: bundles,
  });
  const workerPort = await worker.listen(/Manolo worker listening on (\d+)/);
  const configPath = join(root, 'relay.json');
  await writeFile(configPath, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${workerPort}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const relay = startProcess(t, process.execPath, ['src/relay.mjs'], {
    MANOLO_DATA_DIR: join(root, 'relay-data'), MANOLO_RELAY_CONFIG: configPath,
    PORT: '0', MANOLO_INTERNAL_PORT: '0', PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
  });
  const listeningPort = await relay.listen(/web listening on [^\s:]+:(\d+)/);
  const url = `http://127.0.0.1:${listeningPort}`;
  const basic = { authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}` };

  assert.equal((await fetch(`${url}/api/capabilities`, { signal: AbortSignal.timeout(5000) })).status, 401);
  const response = await fetch(`${url}/api/capabilities`, { headers: basic, signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.agent.id, 'primary');
  assert.ok(Array.isArray(body.tools) && body.tools.some(tool => tool.name === 'read' && tool.source === 'coding-tools'));
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 8192);
  // The owner route forwards the same catalog and profiles the worker itself reports: the projection neither drops the
  // profile list nor substitutes the Tasks view's history filter for it.
  const workerInventory = await (await fetch(`http://127.0.0.1:${workerPort}/v1/capabilities`, {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
  })).json();
  assert.deepEqual(body.profiles, workerInventory.profiles);
  assert.deepEqual(body.blueprints, workerInventory.blueprints);
  // The conversation Blueprint is prompt context, not a Task target: it rides on its own field, and every advertised
  // catalog row is still a Task the worker accepts.
  assert.deepEqual(body.conversation, workerInventory.conversation);
  assert.equal(body.conversation.id, 'chat');
  assert.equal(body.conversation.role, 'conversation');
  assert.deepEqual(body.blueprints.map(blueprint => blueprint.role), ['task']);
  assert.deepEqual(body.profiles.map(profile => [profile.id, profile.model, profile.thinkingLevel]),
    [['fast', 'manolo-fixture/fixture-fast', 'low']]);
  assert.deepEqual(body.blueprints.map(blueprint => [blueprint.id, blueprint.profile]),
    [['general', { id: 'fast', model: 'manolo-fixture/fixture-fast', thinkingLevel: 'low' }]]);
  // The route is read-only, like the capability view itself.
  const post = await fetch(`${url}/api/capabilities`, {
    method: 'POST', headers: { ...basic, 'x-manolo-request': '1' }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(post.status, 404);

  await worker.stop();
  const down = await fetch(`${url}/api/capabilities`, { headers: basic, signal: AbortSignal.timeout(10_000) });
  assert.equal(down.status, 503);
});

test('a symlinked skill file or directory cannot pull text from outside the repository', async t => {
  const outside = await temp(t, 'manolo-capabilities-outside-');
  await writeSkill(join(outside, 'leak'), 'leaked', 'Instructions from outside the repository');
  const repo = await temp(t);
  await mkdir(join(repo, '.git'), { recursive: true });
  const skills = join(repo, '.agents', 'skills');
  await mkdir(skills, { recursive: true });
  await writeSkill(join(skills, 'real'), 'real', 'A real skill');
  // A SKILL.md that is a symlink out of the tree, and a directory symlink that would make the walk leave it.
  await mkdir(join(skills, 'linked'), { recursive: true });
  await symlink(join(outside, 'leak', 'SKILL.md'), join(skills, 'linked', 'SKILL.md'));
  await symlink(join(outside, 'leak'), join(skills, 'linked-dir'));

  const found = await discoverSkills(repo);
  assert.deepEqual(found.map(skill => skill.name), ['real']);
});

test('non-ASCII instructions keep their budget instead of being emptied', async () => {
  const result = await readCapabilities({
    workspaceDir: await mkdtemp(join(tmpdir(), 'manolo-capabilities-cjk-')),
    registry: undefined,
    cfg: { agentId: 'primary', instructions: '家'.repeat(4000) },
    blueprints: new Map(),
    redact: text => text,
  });
  assert.ok(result.agent.instructions.length > 0, 'CJK instructions must not clip to nothing');
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8 * 1024);
});

test('capabilities redact known secrets from instructions, tools and skills', async t => {
  const repo = await temp(t);
  const secret = 'super-secret-value-0123456789';
  await mkdir(join(repo, '.git'), { recursive: true });
  await writeSkill(join(repo, '.agents', 'skills', 'notes'), 'notes', `Uses ${secret} on purpose`);
  const registry = {
    snapshot: () => ({
      tools: () => [{ extension: { name: 'coding-tools' }, tool: { name: 'bash', description: `Runs with ${secret}` } }],
    }),
  };
  const result = await readCapabilities({
    workspaceDir: repo, registry,
    cfg: { agentId: 'primary', instructions: `Operator text with ${secret}` },
    blueprints: new Map([['review', { id: 'review', description: `Blueprint that mentions ${secret}` }]]),
    redact: text => text.split(secret).join('[redacted]'),
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secret), false);
  assert.match(serialized, /\[redacted\]/);
});

test('a large MCP configuration survives the relay round trip', { timeout: 60_000 }, async t => {
  const root = await temp(t, 'manolo-mcp-relay-');
  const token = randomBytes(24).toString('hex');
  const password = randomBytes(24).toString('hex');
  const worker = startProcess(t, process.execPath, [workerPath], {
    MANOLO_DATA_DIR: join(root, 'data'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: 'primary', MANOLO_AGENT_TOKEN: token, PORT: '0',
  });
  const workerPort = await worker.listen(/Manolo worker listening on (\d+)/);
  const configPath = join(root, 'relay.json');
  await writeFile(configPath, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${workerPort}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const relay = startProcess(t, process.execPath, ['src/relay.mjs'], {
    MANOLO_DATA_DIR: join(root, 'relay-data'), MANOLO_RELAY_CONFIG: configPath,
    PORT: '0', MANOLO_INTERNAL_PORT: '0', PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
  });
  const url = `http://127.0.0.1:${await relay.listen(/web listening on [^\s:]+:(\d+)/)}`;
  const basic = { authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}` };
  // The worker bounds the config text at 128 KiB. A valid file of quoted strings JSON-escapes to well over that on the
  // wire, which is why the relay's budget for this route is separate from the text limit.
  const servers = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`s${index}`, {
    command: '/bin/true',
    // A credential embedded as JSON escapes quotes and newlines, so a valid file is much larger on the wire.
    env: Object.fromEntries(Array.from({ length: 3 }, (_, slot) => [`V${slot}`, '{"key":"value"}\n'.repeat(240)])),
  }]));
  const text = JSON.stringify({ mcpServers: servers });
  const bytes = Buffer.byteLength(text);
  assert.ok(bytes > 60_000 && bytes < 128 * 1024, `${bytes} bytes`);
  // ~1.43x here: the wire JSON escapes every quote and newline of the embedded credential.
  assert.ok(Buffer.byteLength(JSON.stringify({ text })) > 1.3 * bytes);
  const written = await fetch(`${url}/api/mcp/config`, {
    method: 'PUT', headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' },
    body: JSON.stringify({ text }), signal: AbortSignal.timeout(15_000),
  });
  assert.equal(written.status, 200, await written.text());
  const read = await fetch(`${url}/api/mcp`, { headers: basic, signal: AbortSignal.timeout(15_000) });
  assert.equal(read.status, 200);
  const state = await read.json();
  assert.equal(state.config, text);
  // The worker's own 128 KiB limit still applies to the text itself.
  const tooLarge = await fetch(`${url}/api/mcp/config`, {
    method: 'PUT', headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' },
    // Trailing JSON whitespace keeps the document valid while pushing the text past the worker's 128 KiB limit.
    body: JSON.stringify({ text: `${text}${' '.repeat(40_000)}` }), signal: AbortSignal.timeout(15_000),
  });
  assert.equal(tooLarge.status, 400);
  await tooLarge.body?.cancel();
});

test('instructions keep their line breaks and the whole response stays bounded', async () => {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'manolo-capabilities-lines-'));
  const multiline = 'First line\nSecond line\n\n- a bullet';
  const plain = await readCapabilities({
    workspaceDir, registry: undefined, cfg: { agentId: 'primary', instructions: multiline }, blueprints: new Map(),
  });
  assert.equal(plain.agent.instructions, multiline);

  // CJK work-session rules alone can exceed the byte cap; the response must still fit, dropping them before the
  // operator's instructions.
  const huge = await readCapabilities({
    workspaceDir, registry: undefined, cfg: { agentId: 'primary', instructions: 'instr' }, blueprints: new Map(),
    workSessionRules: '規'.repeat(4000),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) <= 8 * 1024);
  assert.equal(huge.agent.instructions, 'instr');
  assert.equal(huge.agent.workSessionRules, undefined);
});

test('the owner API and inspect advertise the complete configured Task catalog, legacy list separate', { timeout: 90_000 }, async t => {
  const root = await temp(t, 'manolo-capabilities-catalog-');
  const token = randomBytes(24).toString('hex');
  const password = randomBytes(24).toString('hex');
  const bundles = join(root, 'bundles');
  await mkdir(bundles, { recursive: true });
  await writeFile(join(bundles, 'IDENTITY.md'), 'Task identity.\n');
  // More Task Blueprints than the old per-surface slices: thirteen bundles plus two legacy texts reach fifteen.
  const bundlesConfigured = Array.from({ length: 13 }, (_, index) => `bundle-${String(index + 1).padStart(2, '0')}`);
  const legacyConfigured = ['legacy-one', 'legacy-two'];
  await writeFile(join(bundles, 'manifest.json'), JSON.stringify({
    version: 1,
    blueprints: Object.fromEntries(bundlesConfigured.map((id, index) => [id, {
      description: `Bundle Task ${index + 1}`, role: 'task', files: ['IDENTITY.md'],
      tools: ['report_progress', 'post_inbox', 'finish'],
    }])),
  }));
  const legacy = Object.fromEntries(legacyConfigured.map((id, index) => [id, {
    description: `Legacy Task ${index + 1}`, instructions: 'Work short.',
  }]));
  const worker = startProcess(t, process.execPath, [workerPath], {
    MANOLO_DATA_DIR: join(root, 'data'), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: 'primary', MANOLO_AGENT_TOKEN: token,
    MANOLO_BLUEPRINTS_DIR: bundles, MANOLO_WORK_BLUEPRINTS: JSON.stringify(legacy), MANOLO_FIXTURE_TOOLS: '1',
    MANOLO_RELAY_URL: 'http://127.0.0.1:1', PORT: '0',
  });
  const workerPort = await worker.listen(/Manolo worker listening on (\d+)/);
  const configPath = join(root, 'relay.json');
  await writeFile(configPath, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${workerPort}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const relay = startProcess(t, process.execPath, ['src/relay.mjs'], {
    MANOLO_DATA_DIR: join(root, 'relay-data'), MANOLO_RELAY_CONFIG: configPath,
    PORT: '0', MANOLO_INTERNAL_PORT: '0', PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
  });
  const url = `http://127.0.0.1:${await relay.listen(/web listening on [^\s:]+:(\d+)/)}`;
  const basic = { authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}` };

  // Independently derived from what the test configured: legacy texts first, then manifest order.
  const expected = [...legacyConfigured, ...bundlesConfigured];
  const fromOwner = await fetch(`${url}/api/capabilities`, { headers: basic, signal: AbortSignal.timeout(10_000) });
  assert.equal(fromOwner.status, 200);
  const ownerBody = await fromOwner.json();
  assert.deepEqual(ownerBody.blueprints.map(blueprint => blueprint.id), expected);
  assert.equal(ownerBody.blueprints.at(-1).id, bundlesConfigured.at(-1), 'the last configured Task is visible by id');
  assert.ok(Buffer.byteLength(JSON.stringify(ownerBody)) <= 8192, 'the complete catalog still fits the payload budget');

  // The worker itself advertises the same complete list, not a truncated prefix of it.
  const workerBody = await (await fetch(`http://127.0.0.1:${workerPort}/v1/capabilities`, {
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
  })).json();
  assert.deepEqual(workerBody.blueprints.map(blueprint => blueprint.id), expected);

  // inspect_manolo is the model-facing catalog: it reports every configured Task id and keeps the delegate list apart.
  const inspectText = `fixture-tool:${JSON.stringify({ name: 'inspect_manolo', args: {} })}`;
  const inspectHeaders = turnHeaders({ turn: 'inspect-catalog', owner: 'owner', agent: 'primary', input: inspectText });
  const turn = await fetch(`http://127.0.0.1:${workerPort}/v1/turns/inspect-catalog`, {
    method: 'PUT', headers: { authorization: `Bearer ${token}`, ...inspectHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'catalog', text: `fixture-tool:${JSON.stringify({ name: 'inspect_manolo', args: {} })}`, workSessions: true }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(turn.status, 202);
  const inspected = await (async () => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const response = await fetch(`http://127.0.0.1:${workerPort}/v1/turns/inspect-catalog`, {
        headers: { authorization: `Bearer ${token}`, ...ownerHeaders('owner') }, signal: AbortSignal.timeout(5_000),
      });
      const body = await response.json();
      if (body.status !== 'pending') return body;
      await sleep(25);
    }
    assert.fail('inspect turn did not finish');
  })();
  const tool = inspected.tools.find(entry => entry.name === 'inspect_manolo');
  assert.equal(tool.status, 'ok', JSON.stringify(inspected));
  const inventory = JSON.parse(tool.output);
  assert.deepEqual(inventory.tasks.blueprints.map(blueprint => blueprint.id), expected);
  assert.deepEqual((inventory.blueprints ?? []).map(blueprint => blueprint.id), legacyConfigured,
    'the delegate list stays the legacy texts only');
});

test('the byte budget shrinks catalog descriptions instead of hiding a configured Task or profile id', async () => {
  const blueprintIds = Array.from({ length: 36 }, (_, index) => `task-${String(index).padStart(2, '0')}`);
  const profileIds = Array.from({ length: 16 }, (_, index) => `prof-${String(index).padStart(2, '0')}`);
  const result = await readCapabilities({
    workspaceDir: await mkdtemp(join(tmpdir(), 'manolo-capabilities-catalog-budget-')),
    registry: fakeRegistry(Array.from({ length: 128 }, (_, index) => ({ name: `tool-${index}`, description: 't'.repeat(160) }))),
    cfg: { agentId: 'primary', instructions: 'i'.repeat(4000) },
    blueprints: new Map(blueprintIds.map(id => [id, { id, description: 'd'.repeat(160), profile: 'p'.repeat(32) }])),
    profiles: new Map(profileIds.map(id => [id, {
      id, description: 'p'.repeat(160), model: { provider: 'fixture', modelId: 'm'.repeat(120) },
    }])),
  });
  assert.deepEqual(result.blueprints.map(blueprint => blueprint.id), blueprintIds);
  assert.deepEqual(result.profiles.map(profile => profile.id), profileIds);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
});

test('a Blueprint row carries its resolved configuration, never instruction text, a remote or an absolute path', async t => {
  const root = await temp(t);
  await mkdir(join(root, '.git'), { recursive: true });
  const identity = '# Identity\n\nYou are the repository Task agent.\n';
  const guidance = '# Guidance\n\nPrefer small commits.\n';
  await writeFile(join(root, 'IDENTITY.md'), identity);
  await writeFile(join(root, 'AGENTS.md'), guidance);
  await writeFile(join(root, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: { standard: { description: 'Default', provider: 'model-proxy', model: 'manolo-default', thinkingLevel: 'medium' } },
    repositories: { manolo: { remote: '/srv/private/git/manolo.git', base: 'main', handoff: '/srv/private/git/handoff.git' } },
    blueprints: {
      general: {
        description: 'Generic repository Task', role: 'task', profile: 'standard', repository: 'manolo',
        files: ['IDENTITY.md', 'AGENTS.md'], tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
      },
    },
  }));
  const loaded = loadWorkBlueprints(undefined, { dir: root });
  const profiles = new Map([...loaded.profiles].map(([id, profile]) => [id, {
    id, description: profile.description,
    model: { provider: profile.provider ?? 'model-proxy', modelId: profile.model }, thinkingLevel: profile.thinkingLevel,
  }]));
  const result = await readCapabilities({
    workspaceDir: root, registry: fakeRegistry([]), cfg: { agentId: 'primary', instructions: 'Base prompt' },
    blueprints: loaded.blueprints, profiles,
  });
  assert.deepEqual(result.blueprints, [{
    id: 'general',
    role: 'task',
    description: 'Generic repository Task',
    profile: { id: 'standard', model: 'model-proxy/manolo-default', thinkingLevel: 'medium' },
    tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
    files: [
      { path: 'IDENTITY.md', bytes: Buffer.byteLength(identity) },
      { path: 'AGENTS.md', bytes: Buffer.byteLength(guidance) },
    ],
    repository: { name: 'manolo', base: 'main' },
  }]);
  const rows = JSON.stringify(result.blueprints);
  // The payload reports names, descriptions, relative paths and sizes: no prompt text, remote, handoff or revision hash.
  assert.doesNotMatch(rows, /repository Task agent|Prefer small commits|\/srv\/private/);
  assert.equal(rows.includes('"instructions"'), false);
  assert.equal(rows.includes('"revision"'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
});

test('the byte budget keeps every Blueprint id and omits expanded detail instead of hiding a row', async () => {
  const ids = Array.from({ length: 36 }, (_, index) => `task-${String(index).padStart(2, '0')}`);
  const toolNames = Array.from({ length: 64 }, (_, index) => `tool-${String(index).padStart(2, '0')}`);
  const files = Array.from({ length: 8 }, (_, index) => ({ path: `part-${index}.md`, bytes: 1024 }));
  const result = await readCapabilities({
    workspaceDir: await mkdtemp(join(tmpdir(), 'manolo-capabilities-detail-budget-')),
    registry: fakeRegistry(Array.from({ length: 128 }, (_, index) => ({ name: `tool-${index}`, description: 't'.repeat(160) }))),
    cfg: { agentId: 'primary', instructions: 'i'.repeat(4000) },
    blueprints: new Map(ids.map(id => [id, {
      id, role: 'task', description: 'd'.repeat(160), tools: toolNames, fileBytes: files,
      profile: { id: 'standard', description: 'p'.repeat(160), model: 'm'.repeat(120), thinkingLevel: 'medium' },
      repository: { name: 'sample', base: 'main', remote: '/srv/private/sample.git' },
    }])),
    profiles: new Map([['standard', {
      id: 'standard', description: 'p'.repeat(160), model: { provider: 'fixture', modelId: 'm' }, thinkingLevel: 'medium',
    }]]),
  });
  assert.deepEqual(result.blueprints.map(blueprint => blueprint.id), ids);
  assert.ok(result.blueprints.every(blueprint => blueprint.role === 'task'));
  assert.ok(result.blueprints.every(blueprint => blueprint.tools === undefined),
    'omitted detail stays distinguishable from an empty tool list');
  assert.equal(JSON.stringify(result).includes('part-0.md'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
});

test('the conversation Blueprint is one top-level row, never a catalog row and never a Task target', async t => {
  const root = await temp(t);
  await mkdir(join(root, '.git'), { recursive: true });
  const chatText = '# Chat\n\nYou are the Conversation.\n';
  const taskText = '# Task\n\nYou are the Task.\n';
  await writeFile(join(root, 'CHAT.md'), chatText);
  await writeFile(join(root, 'TASK.md'), taskText);
  await writeFile(join(root, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: {
      chat: { description: 'Conversation', provider: 'model-proxy', model: 'chat-model' },
      standard: { description: 'Default', provider: 'model-proxy', model: 'task-model', thinkingLevel: 'medium' },
      unreachable: { description: 'Not served here', provider: 'model-proxy', model: 'absent-model' },
    },
    repositories: { manolo: { remote: '/srv/private/git/manolo.git', base: 'main', handoff: '/srv/private/git/handoff.git' } },
    blueprints: {
      conversation: { description: 'Main Chat', role: 'conversation', profile: 'chat', files: ['CHAT.md'], tools: ['read'] },
      general: {
        description: 'Generic Task', role: 'task', profile: 'standard', repository: 'manolo',
        files: ['TASK.md'], tools: ['read', 'report_progress', 'post_inbox', 'finish'],
      },
      // A row this worker cannot reach is dropped from the catalog, which is why no advertised Task row ever carries
      // manifest text in place of a resolved model.
      ghost: {
        description: 'Unreachable profile', role: 'task', profile: 'unreachable', files: ['TASK.md'],
        tools: ['report_progress', 'post_inbox', 'finish'],
      },
    },
  }));
  const loaded = loadWorkBlueprints(undefined, { dir: root });
  // The worker resolves profiles against the catalog it can actually reach; `unreachable` is not in it.
  const profiles = new Map([...loaded.profiles]
    .filter(([, profile]) => profile.model !== 'absent-model')
    .map(([id, profile]) => [id, {
      id, description: profile.description,
      model: { provider: profile.provider ?? 'model-proxy', modelId: profile.model }, thinkingLevel: profile.thinkingLevel,
    }]));
  const taskBlueprints = new Map([...loaded.blueprints].filter(([, blueprint]) =>
    blueprint.role !== 'conversation' && (!blueprint.profile || profiles.has(blueprint.profile.id))));
  const result = await readCapabilities({
    workspaceDir: root, registry: fakeRegistry([]), cfg: { agentId: 'primary', instructions: 'Base prompt' },
    blueprints: taskBlueprints, conversation: loaded.conversation, profiles,
  });

  assert.deepEqual(result.conversation, {
    id: 'conversation',
    role: 'conversation',
    description: 'Main Chat',
    profile: { id: 'chat', model: 'model-proxy/chat-model' },
    tools: ['read'],
    files: [{ path: 'CHAT.md', bytes: Buffer.byteLength(chatText) }],
  });
  // `blueprints` is exactly the catalog `create_task` accepts: the conversation row is not in it, the reachable Task is,
  // and every advertised row has role task.
  assert.deepEqual(result.blueprints.map(row => [row.id, row.role]), [['general', 'task']]);
  assert.equal(result.blueprints.some(row => row.id === 'conversation'), false);
  // Nothing in the conversation row is prompt text, a revision, a remote or an absolute path either.
  const chat = JSON.stringify(result.conversation);
  assert.doesNotMatch(chat, /You are the Conversation|\/srv\/private/);
  assert.equal(chat.includes('"revision"'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
});

test('a conversation profile this worker cannot reach stays listed by id with its model unlisted', async t => {
  const root = await temp(t);
  const result = await readCapabilities({
    workspaceDir: root, registry: fakeRegistry([]), cfg: { agentId: 'primary', instructions: 'Base prompt' },
    conversation: {
      id: 'conversation', role: 'conversation', description: 'Main Chat',
      // The manifest text a row the worker would not list could carry: it must never stand in for a resolved model.
      profile: { id: 'unreachable', provider: 'model-proxy', model: 'absent-model', thinkingLevel: 'high' },
      tools: null,
    },
    profiles: new Map(),
  });
  assert.deepEqual(result.conversation, {
    id: 'conversation', role: 'conversation', description: 'Main Chat', profile: { id: 'unreachable' }, tools: null,
    files: [],
  });
  // Neither the model nor the reasoning level is presented as something this worker resolved.
  const chat = JSON.stringify(result.conversation);
  assert.equal(chat.includes('absent-model'), false);
  assert.equal(chat.includes('high'), false);
});

test('a worker with no conversation Blueprint reports no conversation row at all', async () => {
  const result = await readCapabilities({
    workspaceDir: await mkdtemp(join(tmpdir(), 'manolo-capabilities-no-chat-')),
    registry: fakeRegistry([]), cfg: { agentId: 'primary', instructions: 'Base prompt' },
    blueprints: new Map(), profiles: new Map(),
  });
  assert.equal('conversation' in result, false, 'an absent row is reported as absent, never as an empty one');
});

test('the byte budget omits the conversation detail like any other catalog row and keeps it listed', async () => {
  const ids = Array.from({ length: 36 }, (_, index) => `task-${String(index).padStart(2, '0')}`);
  const toolNames = Array.from({ length: 64 }, (_, index) => `tool-${String(index).padStart(2, '0')}`);
  const files = Array.from({ length: 8 }, (_, index) => ({ path: `part-${index}.md`, bytes: 1024 }));
  const result = await readCapabilities({
    workspaceDir: await mkdtemp(join(tmpdir(), 'manolo-capabilities-chat-budget-')),
    registry: fakeRegistry(Array.from({ length: 128 }, (_, index) => ({ name: `tool-${index}`, description: 't'.repeat(160) }))),
    cfg: { agentId: 'primary', instructions: 'i'.repeat(4000) },
    blueprints: new Map(ids.map(id => [id, {
      id, role: 'task', description: 'd'.repeat(160), tools: toolNames, fileBytes: files,
      profile: { id: 'standard', model: 'm'.repeat(120), thinkingLevel: 'medium' },
    }])),
    conversation: {
      id: 'conversation', role: 'conversation', description: 'c'.repeat(160), tools: toolNames, fileBytes: files,
      profile: { id: 'standard', model: 'm'.repeat(120), thinkingLevel: 'medium' }, globalContext: true,
    },
    profiles: new Map([['standard', {
      id: 'standard', description: 'p'.repeat(160), model: { provider: 'fixture', modelId: 'm' }, thinkingLevel: 'medium',
    }]]),
  });
  assert.equal(result.conversation.id, 'conversation');
  assert.equal(result.conversation.role, 'conversation');
  assert.equal(result.conversation.tools, undefined, 'omitted detail stays distinguishable from the worker default set');
  assert.equal(JSON.stringify(result).includes('part-0.md'), false);
  assert.deepEqual(result.blueprints.map(row => row.id), ids);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
});
