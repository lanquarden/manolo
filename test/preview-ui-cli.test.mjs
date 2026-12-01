import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../tools/preview-ui', import.meta.url));
const repo = 'lanquarden/manolo';
const api = `repos/${repo}`;
const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const run = { id: 101, event: 'push', head_branch: 'main', head_sha: sha, path: '.github/workflows/ci.yaml',
  head_repository: { full_name: repo }, status: 'completed', conclusion: 'failure' };
const job = { run_id: run.id, head_sha: sha, name: 'Workspace artifact (signed)', status: 'completed', conclusion: 'success' };
const nextJob = { ...job, name: 'Next workspace artifact (signed)' };
const comparison = { status: 'ahead', base_commit: { sha }, merge_base_commit: { sha } };
const artifact = { manifest: { revision: sha, backend: 'c'.repeat(64), bundleId: 'd'.repeat(64) },
  assets: { 'index.html': 'QQ==' }, approval: 'e'.repeat(86), signature: 'f'.repeat(86) };
const bundle = JSON.stringify(artifact) + '\n';
const nextArtifact = { ...artifact, format: 'next-v2', revision: sha, manifest: { ...artifact.manifest, format: 'next-v2' } };
const nextBundle = JSON.stringify(nextArtifact) + '\n';
const compareArgs = ['api', '--hostname', 'github.com', `${api}/compare/${sha}...heads/main`];
const listArgs = ['api', '--hostname', 'github.com',
  `${api}/actions/workflows/ci.yaml/runs?branch=main&head_sha=${sha}&per_page=100`, '--paginate', '--slurp'];
const jobArgs = id => ['api', '--hostname', 'github.com',
  `${api}/actions/runs/${id}/jobs?filter=latest&per_page=100`, '--paginate', '--slurp'];
const downloadArgs = (dir, next = false) => ['run', 'download', String(run.id), '--repo', `github.com/${repo}`,
  '--name', `workspace-${next ? 'next-' : ''}${sha}`, '--dir', dir];
const kubectlArgs = ['-n', 'manolo', 'exec', '-i', 'deploy/manolo-pepijn', '-c', 'worker', '--',
  'manolo-update', 'ui', 'activate', sha];

// Both gh and kubectl are intercepted; unexpected commands fail instead of using the network.
const stub = `
const fs = require('node:fs');
const path = require('node:path');
const command = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const config = JSON.parse(process.env.PREVIEW_FIXTURE);
const record = value => fs.appendFileSync(process.env.PREVIEW_LOG, JSON.stringify(value) + '\\n');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
if (command === 'kubectl') {
  record({ command, args, stdin: fs.readFileSync(0, 'utf8') });
  process.exit(config.kubeExit ?? 0);
}
record({ command, args });
const api = config.responses.find(r => same(r.args, args));
if (api) {
  process.stdout.write(JSON.stringify(api.response));
} else if (same(args.slice(0, -1), config.download)) {
  if (config.bundle === null) process.exit(1);
  if (config.bundle !== undefined) fs.writeFileSync(path.join(args.at(-1), 'workspace.json'), config.bundle);
} else {
  console.error('Unexpected gh invocation: ' + JSON.stringify(args));
  process.exit(1);
}
`;

function invoke({ args = [sha], runs = [run], jobs = [job, nextJob], compare = comparison, payload = bundle, kubeExit } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'preview-ui-test-'));
  try {
    for (const command of ['gh', 'kubectl']) {
      writeFileSync(join(dir, command), `#!${process.execPath}\n${stub}`, { mode: 0o700 });
    }
    const log = join(dir, 'calls');
    writeFileSync(log, '');
    const result = spawnSync('bash', [helper, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env,
      PATH: `${dir}:${process.env.PATH}`, TMPDIR: dir, PREVIEW_LOG: log,
      PREVIEW_FIXTURE: JSON.stringify({ bundle: payload === false ? undefined : payload, kubeExit,
        responses: [{ args: compareArgs, response: compare }, { args: listArgs, response: [{ workflow_runs: runs }] },
          ...runs.map(({ id }) => ({ args: jobArgs(id), response: [{ jobs: jobs.filter(j => j.run_id === id) }] }))],
        download: downloadArgs('', args[0] === '--next').slice(0, -1) }),
    }});
    if (result.error) throw result.error;
    assert.deepEqual(readdirSync(dir).sort(), ['calls', 'gh', 'kubectl'], 'temp directory was not removed');
    const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { ...result, calls };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

for (const event of ['push', 'workflow_dispatch']) {
  test(`preview-ui uses the successful ${event} job even when Image fails`, () => {
    const result = invoke({ runs: [{ ...run, event }] });
    assert.equal(result.status, 0, result.stderr);
    const downloadDir = result.calls[3].args.at(-1);
    assert.match(basename(downloadDir), /^manolo-preview-ui\./);
    assert.deepEqual(result.calls, [compareArgs, listArgs, jobArgs(run.id), downloadArgs(downloadDir)]
      .map(args => ({ command: 'gh', args })).concat({ command: 'kubectl', args: kubectlArgs, stdin: bundle }));
  });
}

test('preview-ui ignores other refs, repos, events, and SHAs, and checks each eligible run for the named job', () => {
  const runs = [
    { ...run, id: 107, head_branch: 'release' },
    { ...run, id: 106, event: 'pull_request' },
    { ...run, id: 105, head_repository: { full_name: 'someone/manolo' } },
    { ...run, id: 104, head_sha: otherSha },
    { ...run, id: 103, path: '.github/workflows/other.yaml' },
    { ...run, id: 102 },
    run,
  ];
  const jobs = [{ ...job, run_id: 102, conclusion: 'skipped' },
    { ...job, run_id: 102, name: 'Workspace artifact' }, { ...job, run_id: 102, name: 'Image' }, job];
  const result = invoke({ runs, jobs });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.slice(0, 4).map(({ args }) => args), [compareArgs, listArgs, jobArgs(102), jobArgs(101)]);
  assert.equal(result.calls[4].args[2], String(run.id));
});

for (const [label, options, lastCall, error] of [
  ['a short SHA', { args: [sha.slice(0, 8)] }, undefined, /Usage:/],
  ['an off-main SHA', { compare: { ...comparison, status: 'diverged', merge_base_commit: { sha: otherSha } } }, 'api', /main/],
  ['a mismatch when resolving the SHA', { compare: { ...comparison, base_commit: { sha: otherSha } } }, 'api', /main/],
  ['a failed workspace job in a successful workflow', { runs: [{ ...run, conclusion: 'success' }], jobs: [{ ...job, conclusion: 'failure' }] }, 'api', /successful Workspace artifact/],
  ['a job for a different SHA', { jobs: [{ ...job, head_sha: otherSha }] }, 'api', /successful Workspace artifact/],
  ['a missing artifact', { payload: null }, 'run', /download/],
  ['a missing workspace.json', { payload: false }, 'run', /workspace\.json/],
  ['invalid JSON', { payload: '{' }, 'run', /invalid or mismatched/],
  ['multiple JSON documents', { payload: bundle + bundle }, 'run', /invalid or mismatched/],
  ['an unsigned artifact', { payload: JSON.stringify({ ...artifact, signature: null }) }, 'run', /invalid or mismatched/],
  ['an artifact for a different SHA', { payload: JSON.stringify({ ...artifact, manifest: { ...artifact.manifest, revision: otherSha } }) }, 'run', /invalid or mismatched/],
]) {
  test(`preview-ui rejects ${label} before kubectl`, () => {
    const result = invoke(options);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
    assert.ok(result.calls.every(call => call.command === 'gh'));
    assert.equal(result.calls.at(-1)?.args[0], lastCall);
  });
}

test('a failed signed Next job cannot block retrieving the successful legacy artifact (or vice versa)', () => {
  const failed = job => ({ ...job, conclusion: 'failure' });
  const legacy = invoke({ jobs: [job, failed(nextJob)] });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.calls.at(-1).stdin, bundle);
  const next = invoke({ args: ['--next', sha], payload: nextBundle, jobs: [failed(job), nextJob] });
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.calls.at(-1).stdin, nextBundle);
  const wrongJob = invoke({ args: ['--next', sha], payload: nextBundle, jobs: [job, failed(nextJob)] });
  assert.notEqual(wrongJob.status, 0);
  assert.match(wrongJob.stderr, /no successful Next workspace artifact/);
  assert.ok(wrongJob.calls.every(call => call.command === 'gh'));
});

test('preview-ui --next downloads the Next artifact for the same verified SHA', () => {
  const result = invoke({ args: ['--next', sha], payload: nextBundle });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls[3].args, downloadArgs(result.calls[3].args.at(-1), true));
  assert.deepEqual(result.calls.at(-1), { command: 'kubectl', args: kubectlArgs, stdin: nextBundle });
});

test('preview-ui rejects a different workspace format or Next wire revision before kubectl', () => {
  for (const [args, payload] of [
    [[sha], nextBundle],
    [['--next', sha], bundle],
    [['--next', sha], JSON.stringify({ ...nextArtifact, revision: otherSha })],
  ]) {
    const result = invoke({ args, payload });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid or mismatched/);
    assert.ok(result.calls.every(call => call.command === 'gh'));
  }
});

test('preview-ui propagates activation failure and cleans up without another cluster command', () => {
  const result = invoke({ kubeExit: 23 });
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(result.calls.filter(call => call.command === 'kubectl'), [{ command: 'kubectl', args: kubectlArgs, stdin: bundle }]);
});
