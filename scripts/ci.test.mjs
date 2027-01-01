import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { changedPaths, classify } from './ci-changes.mjs';
import { proveReuse } from './ci-integration.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const caller = '.github/workflows/ci.yaml';
const callee = '.github/workflows/_validation.yaml';
const workflow = read(caller);
const validation = read(callee);
const repo = { id: 1465677496, full_name: 'lanquarden/manolo' };
const [before, after, head, merge, baseTree, finalTree] = 'abcdef'.split('').map(x => x.repeat(40));
const commit = (sha, tree, ...parents) => ({ sha, tree: { sha: tree }, parents: parents.map(sha => ({ sha })) });
const prNumber = 29;
const prId = 99;
const headRef = 'fixture-head';
const prLookup = `/commits/${after}/pulls?per_page=100`;
const complete = { status: 'completed', conclusion: 'success' };
const path = '/actions/runs/42';
const candidate = '/actions/workflows/435967017/runs?event=pull_request&head_sha=' + head + '&per_page=100';
const tree = sha => ({ sha, truncated: false, tree: [caller, callee, 'scripts/ci-integration.mjs', 'scripts/ci-changes.mjs',
  'scripts/check.mjs', 'scripts/orchestration.mjs', 'trial.mjs', 'mise.toml', 'package.json', 'bridge/package.json']
  .map((path, i) => ({ path, mode: '100644', type: 'blob', sha: (i + 1).toString(16).repeat(40) })) });
const namedSteps = yaml => [...yaml.matchAll(/^      - name: (.+)$/gm)].map(([, name]) => ({ name, ...complete }));
const job = (name, steps, conclusion = 'success') => ({ name, steps, ...complete, conclusion, run_id: 42, run_attempt: 1, head_sha: head });

function fixture() {
  const run = {
    id: 42, run_attempt: 1, event: 'pull_request', path: caller, workflow_id: 435967017, check_suite_id: 431,
    repository: repo, head_repository: repo, head_sha: head, head_branch: headRef, ...complete, pull_requests: [],
    referenced_workflows: [{ path: `${repo.full_name}/${callee}@${merge}`, ref: 'refs/pull/29/merge', sha: merge }],
  };
  const [hostYaml, imageYaml] = validation.split(/^  images:/m);
  const jobs = [job('validation / host', namedSteps(hostYaml)), job('validation / images', namedSteps(imageYaml)),
    job('check', [{ name: 'Require complete validation', ...complete }]),
    ...['evidence', 'publish', 'capabilities'].map(name => job(name, [], 'skipped'))].map((j, i) => ({ ...j, id: i + 1 }));
  const routes = structuredClone({
    '/branches/main': { name: 'main', protected: true, commit: { sha: after } },
    [`/git/commits/${before}`]: commit(before, baseTree), [`/git/commits/${after}`]: commit(after, finalTree, before),
    [`/git/commits/${merge}`]: commit(merge, finalTree, before, head),
    [`/git/trees/${baseTree}?recursive=1`]: tree(baseTree), [`/git/trees/${finalTree}?recursive=1`]: tree(finalTree),
    [`/commits/${after}/pulls?per_page=100`]: [{ number: 29 }],
    '/pulls/29': { number: prNumber, id: prId, state: 'closed', merged: true, merge_commit_sha: after,
      base: { ref: 'main', sha: before, repo }, head: { sha: head, ref: headRef, repo } },
    [candidate]: { total_count: 1, workflow_runs: [run] }, [path]: run, [`${path}/attempts/1`]: run,
    [`${path}/attempts/1/jobs?per_page=100`]: { total_count: jobs.length, jobs },
  });
  // Model separate API responses so changing one never mutates the others.
  for (const key of [candidate, path, `${path}/attempts/1`]) routes[key] = structuredClone(routes[key]);
  return { routes, jobs: routes[`${path}/attempts/1/jobs?per_page=100`].jobs, args: {
    event: { before, after, ref: 'refs/heads/main', forced: false, created: false, deleted: false, repository: { ...repo } },
    after, localHead: before, eventName: 'push', ref: 'refs/heads/main', refProtected: 'true', attempt: '1',
    get: async route => { if (!Object.hasOwn(routes, route)) throw Error('API unavailable'); return routes[route]; },
  } };
}

function linkedPr() {
  return { number: prNumber, id: prId, base: { ref: 'main', sha: before, repo: { id: repo.id } },
    head: { ref: headRef, sha: head, repo: { id: repo.id } } };
}

test('GitHub-owned attempt and Git objects bind exact complete integration', async () => {
  const f = fixture();
  assert.equal(await proveReuse(f.args), true);
  for (const run of [f.routes[candidate].workflow_runs[0], f.routes[path], f.routes[`${path}/attempts/1`]]) {
    run.pull_requests = [linkedPr()];
  }
  assert.equal(await proveReuse(f.args), true);
});

function changeOnReread(args, target, mutate) {
  const get = args.get;
  let reads = 0;
  args.get = async route => {
    const response = await get(route);
    if (route !== target || ++reads !== 2) return response;
    const changed = structuredClone(response);
    mutate(changed);
    return changed;
  };
}

const negatives = {
  'manual dispatch': ({ args }) => { args.eventName = 'workflow_dispatch'; },
  'PR event despite supplied push-like fields': ({ args }) => { args.eventName = 'pull_request'; },
  'wrong event repository': ({ args }) => { args.event.repository.id = 99; },
  'unprotected event ref': ({ args }) => { args.refProtected = 'false'; },
  'force push': ({ args }) => { args.event.forced = true; },
  'rerun of main': ({ args }) => { args.attempt = '2'; },
  'untrusted local checkout': ({ args }) => { args.localHead = merge; },
  'main protection missing': ({ routes }) => { routes['/branches/main'].protected = false; },
  'main has advanced': ({ routes }) => { routes['/branches/main'].commit.sha = merge; },
  'direct push': ({ routes }) => { routes[`/commits/${after}/pulls?per_page=100`] = []; },
  'non-exact final merge association': ({ routes }) => { routes['/pulls/29'].merge_commit_sha = head; },
  'multi-commit push': ({ routes }) => { routes[`/git/commits/${after}`].parents = [{ sha: head }]; },
  'fork': ({ routes }) => { routes['/pulls/29'].head.repo.id = 99; },
  'unmerged PR': ({ routes }) => { routes['/pulls/29'].merged = false; },
  'ambiguous PR association': ({ routes }) => { routes[`/commits/${after}/pulls?per_page=100`].push({ number: 30 }); },
  'wrong PR base': ({ routes }) => { routes['/pulls/29'].base.sha = merge; },
  'stale PR test base': ({ routes }) => { routes[`/git/commits/${merge}`].parents[0].sha = after; },
  'reversed merge parents': ({ routes }) => { routes[`/git/commits/${merge}`].parents.reverse(); },
  'different final tree': ({ routes }) => { routes[`/git/commits/${merge}`].tree.sha = baseTree; },
  'caller drift': ({ routes }) => { routes[`/git/trees/${finalTree}?recursive=1`].tree[0].sha = head; },
  'callee drift': ({ routes }) => { routes[`/git/trees/${finalTree}?recursive=1`].tree[1].sha = head; },
  'policy drift': ({ routes }) => { routes[`/git/trees/${finalTree}?recursive=1`].tree[2].sha = head; },
  'test selection drift': ({ routes }) => { routes[`/git/trees/${finalTree}?recursive=1`].tree[4].sha = head; },
  'symlink policy': ({ routes }) => { routes[`/git/trees/${baseTree}?recursive=1`].tree[2].mode = '120000'; },
  'truncated tree': ({ routes }) => { routes[`/git/trees/${baseTree}?recursive=1`].truncated = true; },
  'head-only API data': ({ routes }) => { routes[`${path}/attempts/1`].referenced_workflows = []; },
  'multiple reusable references': ({ routes }) => { routes[`${path}/attempts/1`].referenced_workflows.push({}); },
  'non-local reusable path': ({ routes }) => { routes[`${path}/attempts/1`].referenced_workflows[0].path = `some/fork/${callee}@${merge}`; },
  'wrong PR merge ref': ({ routes }) => { routes[`${path}/attempts/1`].referenced_workflows[0].ref = 'refs/pull/30/merge'; },
  'wrong workflow ID': ({ routes }) => { routes[path].workflow_id = 123; },
  'wrong repository ID': ({ routes }) => { routes[path].repository.id = 123; },
  'wrong workflow path': ({ routes }) => { routes[path].path = callee; },
  'ambiguous runs': ({ routes }) => { routes[candidate].total_count = 2; },
  'rerun of PR': ({ routes }) => { routes[path].run_attempt = 2; },
  'missing check': ({ jobs }) => { jobs.splice(jobs.findIndex(j => j.name === 'check'), 1); },
  'skipped check': ({ jobs }) => { jobs.find(j => j.name === 'check').conclusion = 'skipped'; },
  'failed image lane': ({ jobs }) => { jobs.find(j => j.name === 'validation / images').conclusion = 'failure'; },
  'skipped required step in green lane': ({ jobs }) => { jobs[0].steps[0].conclusion = 'skipped'; },
  'unexpected job in attempt': ({ jobs }) => { jobs[3].name = 'extra'; },
  'unexpected failed step in otherwise green job': ({ jobs }) => {
    jobs[0].steps.push({ ...complete, name: 'Unexpected teardown', conclusion: 'failure' });
  },
  'unexpected cancelled step in otherwise green job': ({ jobs }) => {
    jobs[1].steps.push({ ...complete, name: 'Unexpected teardown', conclusion: 'cancelled' });
  },
  'contradictory listing PR number': ({ routes }) => {
    routes[candidate].workflow_runs[0].pull_requests = [{ ...linkedPr(), number: 30 }];
  },
  'duplicate detail PR association': ({ routes }) => { routes[path].pull_requests = [linkedPr(), linkedPr()]; },
  'contradictory attached base SHA': ({ routes }) => {
    const linked = linkedPr(); linked.base.sha = merge;
    routes[`${path}/attempts/1`].pull_requests = [linked];
  },
  'contradictory attached head ref': ({ routes }) => {
    const linked = linkedPr(); linked.head.ref = 'other';
    routes[path].pull_requests = [linked];
  },
  'contradictory attached repository ID': ({ routes }) => {
    const linked = linkedPr(); linked.head.repo.id++;
    routes[candidate].workflow_runs[0].pull_requests = [linked];
  },
  'missing association field is not an authoritative empty array': ({ routes }) => { delete routes[path].pull_requests; },
  'added candidate before acceptance': ({ args }) => changeOnReread(args, candidate, listing => {
    listing.total_count++; listing.workflow_runs.push({ ...listing.workflow_runs[0], id: 43 });
  }),
  'replacement candidate before acceptance': ({ args }) => changeOnReread(args, candidate, listing => {
    listing.workflow_runs[0].id = 43;
  }),
  'added PR association before acceptance': ({ args }) => changeOnReread(args, prLookup, pulls => {
    pulls.push({ number: 30 });
  }),
  'same-number commit association drifts before acceptance': ({ args }) => changeOnReread(args, prLookup, pulls => {
    pulls[0] = { ...linkedPr(), merge_commit_sha: merge };
  }),
  'PR changes before acceptance': ({ args }) => changeOnReread(args, '/pulls/29', value => { value.head.sha = merge; }),
  'attempt association changes before acceptance': ({ args }) => changeOnReread(args, `${path}/attempts/1`, run => {
    run.pull_requests = [{ ...linkedPr(), number: 30 }];
  }),
  'main protection changes before acceptance': ({ args }) => changeOnReread(args, '/branches/main', branch => {
    branch.protected = false;
  }),
  'duplicate required step': ({ jobs }) => { jobs[0].steps.push(jobs[0].steps[0]); },
  'untrusted artifact and check context instead of jobs': ({ routes }) => {
    routes[`${path}/attempts/1/jobs?per_page=100`] = { artifacts: [{ name: 'passed' }], check: 'success' };
  },
  'API unavailable': ({ routes }) => { delete routes[path]; },
  'latest attempt changes before use': ({ args, routes }) => {
    const get = args.get;
    let reads = 0;
    args.get = async route => route === path && ++reads === 2 ? { ...routes[path], run_attempt: 2 } : get(route);
  },
};
for (const [label, mutate] of Object.entries(negatives)) test(`full fallback: ${label}`, async () => {
  const f = fixture();
  mutate(f);
  assert.equal(await proveReuse(f.args), false);
});

test('push classifies NUL-safe deletions and both sides of renames over the actual range', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-diff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const folder of ['runtime', 'gateway', 'bridge', 'assistant/plugin']) mkdirSync(join(dir, folder), { recursive: true });
  for (const name of ['runtime/home.mjs', 'gateway/server.mjs', 'bridge/transport.mjs']) writeFileSync(join(dir, name), name);
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  unlinkSync(join(dir, 'runtime/home.mjs'));
  renameSync(join(dir, 'gateway/server.mjs'), join(dir, 'unrelated'));
  renameSync(join(dir, 'bridge/transport.mjs'), join(dir, 'assistant/plugin/transport.mjs'));
  writeFileSync(join(dir, 'filename\nDockerfile'), 'not a Dockerfile');
  git('add', '.'); git('commit', '-qm', 'changes');
  const changes = changedPaths(base, git('rev-parse', 'HEAD'), dir);
  assert.deepEqual(new Set(changes), new Set(['runtime/home.mjs', 'gateway/server.mjs', 'bridge/transport.mjs', 'assistant/plugin/transport.mjs', 'unrelated', 'filename\nDockerfile']));
  assert.deepEqual(classify(changes, new Set(['gateway/server.mjs'])), { home: true, gateway: true, whatsapp: true, canary: true });
  assert.deepEqual(classify(['filename\nDockerfile', 'Dockerfile\n', 'runtime/home.mjs\n'], new Set()),
    { home: false, gateway: false, whatsapp: false, canary: false });
  assert.throws(() => changedPaths('--help', base, dir));
});

test('release selection rules do not broaden or silence the existing selectors', () => {
  const allow = new Set(read('scripts/gateway-files.txt').split('\n').filter(Boolean));
  for (const [files, active] of [
    [['package-lock.json'], ['home', 'gateway', 'whatsapp']], [['updates/controller.mjs'], ['home']],
    [['scripts/gateway-files.txt'], ['gateway']], [['gateway/server.mjs'], ['gateway']],
    [['gateway/whatsapp-pair.mjs'], ['gateway', 'whatsapp']], [['gateway/whatsapp-web.mjs'], ['gateway', 'whatsapp']], [['bridge/wire.mjs'], ['gateway', 'whatsapp', 'canary']],
    [['updates/scripts/publish.mjs'], ['canary']],
    [['runtime/home.mjs', 'gateway/whatsapp-web.mjs', 'assistant/plugin/contract.ts'], ['home', 'gateway', 'whatsapp', 'canary']], [['docs/deployment.md', caller, callee], []],
  ]) assert.deepEqual(Object.keys(classify(files, allow)).filter(key => classify(files, allow)[key]), active);
});

test('host checkout retains history required by the personal DM and feedback upgrade fixtures', () => {
  const [host, images] = validation.split(/^  images:\s*$/m);
  assert.match(host, /- name: Check out integration\n[\s\S]*?\n          fetch-depth: 0\n      - name: Verify integration checkout/);
  assert.match(host, /run: node --import .* assistant\/personal-dm\.test\.mjs$/m);
  assert.match(host, /run: npm run check -- --ci$/m);
  assert.doesNotMatch(images, /fetch-depth:/);
});

test('workflow graph and required gate preserve full, reuse, and failure paths', () => {
  const section = name => workflow.match(new RegExp(`^  ${name}:\\n((?:^(?:    .*|)\\n)+)`, 'm'))?.[1] ?? '';
  const evidence = section('evidence');
  assert.match(evidence, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && github\.ref_protected/);
  assert.match(evidence, /ref: \$\{\{ github\.event\.before \}\}/);
  const reuse = evidence.match(/reuse: \$\{\{ (.+) \}\}/)?.[1];
  assert.ok(reuse);
  const proofOutput = new Function('steps', `return ${reuse};`);
  for (const [outcome, output, accepted] of [['success', 'true', true], ['success', '', false],
    ['failure', 'true', false], ['cancelled', 'true', false], ['skipped', 'true', false]]) {
    assert.equal(proofOutput({ proof: { outcome, outputs: { reuse: output } } }), accepted);
  }
  assert.equal([...evidence.matchAll(/^        continue-on-error: true$/gm)].length, 2);
  assert.doesNotMatch(evidence, /^    continue-on-error:/m);
  assert.doesNotMatch(evidence, /secrets\.|: write|mise|npm|\$\{\{ github\.sha/);
  const call = section('validation');
  assert.match(call, /needs: evidence/);
  const full = call.match(/if: \$\{\{ (.+) \}\}/)?.[1];
  assert.ok(full);
  const fullRun = new Function('cancelled', 'needs', `return ${full};`);
  for (const [result, reuse, isCancelled, run] of [['success', 'true', false, false],
    ['success', 'false', false, true], ['success', '', false, true], ['skipped', '', false, true],
    ['failure', 'true', false, true], ['cancelled', 'true', true, false]]) {
    assert.equal(fullRun(() => isCancelled, { evidence: { result, outputs: { reuse } } }), run);
  }
  assert.match(call, /uses: \.\/\.github\/workflows\/_validation\.yaml/);
  assert.doesNotMatch(call, /secrets:|with:/);
  assert.match(validation, /^on: workflow_call$/m);
  assert.doesNotMatch(validation, /needs:|if:|continue-on-error|node_modules/);
  assert.equal([...validation.matchAll(/^  (host|images):$/gm)].length, 2);
  assert.equal([...validation.matchAll(/ref: \$\{\{ github\.sha \}\}/g)].length, 2);
  const check = section('check');
  assert.match(check, /needs: \[evidence, validation\]/);
  assert.match(check, /if: cancelled\(\)\n\s+run: exit 1/);
  assert.match(check, /id: changes\n\s+if: github\.event_name == 'push'/);
  for (const output of ['home', 'gateway', 'whatsapp', 'canary']) {
    assert.match(check, new RegExp(`${output}: \\$\\{\\{ steps\\.changes\\.outputs\\.${output} \\}\\}`));
    assert.match(workflow, new RegExp(`needs\\.check\\.outputs\\.${output} == 'true'`));
  }
  for (const publisher of ['publish', 'capabilities']) assert.match(section(publisher), /needs: check/);
  // Exercise the real gate shell, not a second implementation of the decision.
  const gate = check.match(/run: \|\n((?:^ {10}.*\n)+)/m)?.[1];
  assert.ok(gate);
  for (const [EVIDENCE, REUSE, VALIDATION, expected] of [
    ['skipped', '', 'success', 0], ['failure', '', 'success', 1], ['success', '', 'success', 0],
    ['failure', 'true', 'success', 1], ['cancelled', 'true', 'success', 1], ['skipped', 'true', 'skipped', 1],
    ['success', 'false', 'skipped', 1], ['failure', 'true', 'skipped', 1],
    ['success', 'true', 'skipped', 0], ['success', 'true', 'failure', 1],
    ['success', '', 'failure', 1], ['skipped', '', 'cancelled', 1],
  ]) assert.equal(spawnSync('bash', ['-c', gate], { env: { EVIDENCE, REUSE, VALIDATION } }).status, expected);
});

// The two job conditions use the common JS/Actions boolean subset. Evaluate
// the conditions read from the YAML, with Actions' missing input defaults.
function publisherCondition(name) {
  const condition = workflow.match(new RegExp(`^  ${name}:\\n    needs: check\\n    if: >-\\n((?:^ {6}[^\\n]+\\n)+)`, 'm'))?.[1].trim();
  assert.ok(condition);
  assert.match(condition, /^!cancelled\(\) && needs\.check\.result == 'success'/);
  return new Function('cancelled', 'needs', 'github', 'inputs', 'vars', `return Boolean(${condition});`);
}

test('actual publication expressions require a successful gate, regardless of skipped ancestors', () => {
  const publish = publisherCondition('publish');
  const capabilities = publisherCondition('capabilities');
  function evaluate({ result = 'success', cancelled = false, event = 'push', ref = 'refs/heads/main',
    outputs = {}, inputs = {}, enabled = 'true' } = {}) {
    const args = [() => cancelled, { check: { result, outputs }, evidence: { result: 'skipped' },
      validation: { result: 'skipped' } }, { ref, event_name: event }, inputs, { MANOLO_RELEASES_ENABLED: enabled }];
    return [publish(...args), capabilities(...args)];
  }
  const both = { home: 'true', canary: 'true' };
  for (const result of ['failure', 'skipped', 'cancelled', '']) {
    assert.deepEqual(evaluate({ result, outputs: both }), [false, false]);
    assert.deepEqual(evaluate({ result, event: 'workflow_dispatch', inputs: { images: 'both', release: 'stable' } }), [false, false]);
  }
  assert.deepEqual(evaluate({ outputs: both, cancelled: true }), [false, false]);
  assert.deepEqual(evaluate({ outputs: both, ref: 'refs/heads/other' }), [false, false]);
  for (const event of ['pull_request', 'schedule']) assert.deepEqual(evaluate({ event, outputs: both,
    inputs: { images: 'both', publishChart: true, release: 'stable' } }), [false, false]);
  assert.deepEqual(evaluate({ outputs: both }), [true, true]);
  assert.deepEqual(evaluate({ outputs: both, enabled: 'false' }), [true, false]);
  assert.deepEqual(evaluate({ outputs: { home: 'false', canary: 'false' } }), [false, false]);
  assert.deepEqual(evaluate({ inputs: { images: 'both', publishChart: true, release: 'stable' } }), [false, false]);
  for (const images of ['home', 'gateway', 'both']) assert.deepEqual(evaluate({ event: 'workflow_dispatch', inputs: { images } }), [true, false]);
  for (const release of ['canary', 'stable']) assert.deepEqual(evaluate({ event: 'workflow_dispatch', inputs: { release } }), [false, true]);
  assert.deepEqual(evaluate({ event: 'workflow_dispatch', inputs: { publishChart: true } }), [true, false]);
  assert.deepEqual(evaluate({ event: 'workflow_dispatch', outputs: both }), [false, false]);
  assert.deepEqual(evaluate({ event: 'workflow_dispatch', inputs: { release: 'stable' }, enabled: 'false' }), [false, false]);
});
