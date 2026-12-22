// Reproducible E3 proof: positive, relevant negatives, pure gate rules and concurrency.
// Run with Node 26: roam/node_modules/node-linux-x64/bin/node roam/review/proof.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateProgressionGate,
  evaluateTargetGate,
  formatChecks,
  normalizeVerdict,
  ACCEPTED_VERDICTS,
  REVIEW_VERDICT_UNSTATED,
} from './gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PIPELINE = join(HERE, 'pipeline.mjs');
const NODE = process.execPath;
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'safe.directory=*', ...args], {
    cwd, env: gitEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function commitAll(cwd, message) {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=E3 Fixture', '-c', 'user.email=e3@example.invalid',
    'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function makeProject(root, name, token) {
  const seed = join(root, `${name}-seed`);
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), `# ${name}\n`);
  const rootCommit = commitAll(seed, 'root');
  writeFileSync(join(seed, 'app.mjs'), `export const answer = () => 0;\n`);
  writeFileSync(join(seed, 'test.mjs'),
    `import assert from 'node:assert/strict';\n` +
    `import { answer } from './app.mjs';\n` +
    `assert.equal(answer(), 0);\nconsole.log(${JSON.stringify(token + '-base')});\n`);
  const base = commitAll(seed, 'base');
  // The pre-existing E1-style implementation: one commit on the fixed base.
  writeFileSync(join(seed, 'app.mjs'), `export const answer = () => 42; // ${token}\n`);
  writeFileSync(join(seed, 'test.mjs'),
    `import assert from 'node:assert/strict';\n` +
    `import fs from 'node:fs';\n` +
    `import { answer } from './app.mjs';\n` +
    `assert.equal(process.cwd(), '/work');\n` +
    `assert.equal(process.env.HOME, '/tmp');\n` +
    `assert.equal(fs.existsSync('/home'), false);\n` +
    `assert.equal(answer(), 42);\n` +
    `await new Promise(resolve => setTimeout(resolve, 150));\n` +
    `console.log(${JSON.stringify(token + '-validation-pass')});\n`);
  const commit = commitAll(seed, `implement ${name}`);
  const target = join(root, `${name}-target`);
  git(seed, 'worktree', 'add', '-q', '--detach', target, commit);
  assert.equal(git(target, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(target, 'status', '--porcelain'), '');
  return { seed, target, rootCommit, base, commit, token };
}

function writeTarget(root, name, project, overrides = {}) {
  const target = {
    taskId: `task-${name}`,
    worktree: project.target,
    base: project.base,
    commit: project.commit,
    validate: ['node', 'test.mjs'],
    review: { requiredPaths: ['app.mjs'] },
    access: { granted: 'yes' },
    cancelled: 'no',
    ...overrides,
  };
  const path = join(root, `${name}-target.json`);
  writeFileSync(path, JSON.stringify(target, null, 2));
  return path;
}

function runPipeline(targetPath, outputDir, extra = []) {
  return spawnSync(NODE, [PIPELINE, '--target', targetPath, '--output', outputDir, ...extra], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 45_000,
  });
}

function spawnPipeline(targetPath, outputDir) {
  return new Promise(resolve => {
    const child = spawn(NODE, [PIPELINE, '--target', targetPath, '--output', outputDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ status: code, stdout, stderr }));
  });
}

function readEvidence(outputDir) {
  const path = join(outputDir, 'evidence.json');
  assert.ok(existsSync(path), `missing ${path}`);
  const evidence = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(evidence), ['taskId', 'commit', 'base', 'verdict', 'checks', 'draft', 'nextAllowedAction']);
  for (const key of Object.keys(evidence)) assert.equal(typeof evidence[key], 'string', `${key} must be a string`);
  return evidence;
}

function expectBlocked(result, outputDir, code, expectedVerdict = REVIEW_VERDICT_UNSTATED) {
  assert.equal(result.status, 1, `expected blocked exit 1, got ${result.status}: ${result.stderr}`);
  const evidence = readEvidence(outputDir);
  assert.equal(evidence.verdict, expectedVerdict);
  assert.equal(evidence.draft, '');
  assert.match(evidence.checks, new RegExp(`fail:${code}`));
  assert.equal(existsSync(join(outputDir, 'draft.md')), false, 'blocked run must not write draft.md');
  assert.equal(existsSync(join(outputDir, 'draft.json')), false, 'blocked run must not write draft.json');
  const inbox = JSON.parse(readFileSync(join(outputDir, 'inbox.json'), 'utf8'));
  assert.equal(evidence.nextAllowedAction, inbox.nextAllowedAction);
  assert.ok(inbox.nextAllowedAction && inbox.nextAllowedAction !== 'human_review_local_draft');
  const resultJson = JSON.parse(readFileSync(join(outputDir, 'result.json'), 'utf8'));
  assert.equal(resultJson.modelCalls, 0);
  assert.deepEqual(resultJson.authority, { merge: false, deploy: false });
  return { evidence, inbox };
}

function pureGateProof() {
  assert.deepEqual([...ACCEPTED_VERDICTS], ['go', 'go_with_nits']);
  for (const [input, expected] of [
    ['go', 'go'], ['go_with_nits', 'go_with_nits'], ['no_go', 'no_go'],
    ['unstated', 'unstated'], ['LGTM', 'unstated'], [undefined, 'unstated'], ['', 'unstated'],
  ]) assert.equal(normalizeVerdict(input), expected);

  const base = {
    expectedBase: 'b'.repeat(40),
    expectedCommit: 'c'.repeat(40),
    observedBase: 'b'.repeat(40),
    observedCommit: 'c'.repeat(40),
    clean: true,
    baseAncestor: true,
    accessGranted: true,
    executionLost: false,
    cancelled: false,
    validation: { ok: true },
    diffSha256: 'd'.repeat(64),
    review: {
      verdict: 'go', base: 'b'.repeat(40), commit: 'c'.repeat(40), head: 'c'.repeat(40),
      readOnly: true, diffSha256: 'd'.repeat(64),
    },
  };
  const pass = evaluateProgressionGate(base);
  assert.equal(pass.allowed, true);
  assert.equal(pass.verdict, 'go');
  assert.equal(pass.modelCalls, 0);
  assert.deepEqual(pass.authority, { merge: false, deploy: false });

  const nits = evaluateProgressionGate({ ...base, review: { ...base.review, verdict: 'go_with_nits' } });
  assert.equal(nits.allowed, true);
  assert.equal(nits.verdict, 'go_with_nits');

  // Known transitions are deterministic and cost zero model calls.
  const terminate = evaluateTargetGate({
    expectedBase: 'b'.repeat(40), expectedCommit: 'c'.repeat(40),
    observedBase: 'b'.repeat(40), observedCommit: 'c'.repeat(40),
    clean: true, baseAncestor: true, accessGranted: true, executionLost: false, cancelled: true,
  });
  assert.equal(terminate.allowed, false);
  assert.equal(terminate.modelCalls, 0);
  assert.equal(terminate.nextAllowedAction, 'stop_cancelled');

  const cases = [
    ['missing verdict', { ...base, review: null }, 'review_missing'],
    ['unstated verdict', { ...base, review: { ...base.review, verdict: undefined } }, 'unstated_verdict'],
    ['unknown verdict', { ...base, review: { ...base.review, verdict: 'ship-it' } }, 'unstated_verdict'],
    ['no_go verdict', { ...base, review: { ...base.review, verdict: 'no_go' } }, 'verdict_no_go'],
    ['commit drift', { ...base, observedCommit: 'e'.repeat(40) }, 'commit_drift'],
    ['base drift', { ...base, observedBase: 'f'.repeat(40) }, 'base_drift'],
    ['review base drift', { ...base, review: { ...base.review, base: 'f'.repeat(40) } }, 'review_binding_drift'],
    ['review commit drift', { ...base, review: { ...base.review, commit: 'e'.repeat(40) } }, 'review_binding_drift'],
    ['review head drift', { ...base, review: { ...base.review, head: 'e'.repeat(40) } }, 'review_binding_drift'],
    ['diff mismatch', { ...base, review: { ...base.review, diffSha256: '9'.repeat(64) } }, 'review_mismatch'],
    ['not read-only', { ...base, review: { ...base.review, readOnly: false } }, 'review_not_read_only'],
    ['validation failed', { ...base, validation: { ok: false, code: 'validation_failed' } }, 'validation_failed'],
    ['access revoked', { ...base, accessGranted: false }, 'access_revoked'],
    ['execution lost', { ...base, executionLost: true }, 'execution_lost'],
    ['cancelled', { ...base, cancelled: true }, 'cancelled'],
    ['dirty worktree', { ...base, clean: false }, 'dirty_worktree'],
    ['base not ancestor', { ...base, baseAncestor: false }, 'base_not_ancestor'],
    ['invalid binding', { ...base, expectedBase: base.expectedCommit }, 'invalid_binding'],
  ];
  for (const [label, snapshot, code] of cases) {
    const gate = evaluateProgressionGate(snapshot);
    assert.equal(gate.allowed, false, label);
    assert.ok(gate.failingChecks.some(f => f.code === code), `${label}: expected ${code}, got ${formatChecks(gate)}`);
    assert.equal(gate.modelCalls, 0, label);
    assert.deepEqual(gate.authority, { merge: false, deploy: false }, label);
    if (['commit drift', 'base drift', 'review base drift', 'review commit drift', 'review head drift',
      'diff mismatch', 'missing verdict', 'unknown verdict'].includes(label)) {
      assert.equal(gate.verdict, REVIEW_VERDICT_UNSTATED, `${label} must not yield a usable verdict`);
    }
    if (label === 'no_go verdict') assert.equal(gate.verdict, 'no_go');
  }
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'manolo-e3-proof-'));
  try {
    pureGateProof();
    process.stdout.write('PASS pure gate rules (closed verdict, exact binding, drift, fail-closed, zero model calls)\n');

    const project = makeProject(root, 'alpha', 'ALPHA-TOKEN');
    const positiveTarget = writeTarget(root, 'positive', project);
    const positiveOut = join(root, 'positive-out');
    const positive = runPipeline(positiveTarget, positiveOut);
    assert.equal(positive.status, 0, `positive failed: ${positive.stderr}\n${positive.stdout}`);
    const evidence = readEvidence(positiveOut);
    assert.equal(evidence.taskId, 'task-positive');
    assert.equal(evidence.commit, project.commit);
    assert.equal(evidence.base, project.base);
    assert.equal(evidence.verdict, 'go');
    assert.equal(evidence.draft, 'draft.md');
    assert.match(evidence.checks, /validation:pass/);
    assert.match(evidence.checks, /verdict:pass/);
    assert.match(evidence.checks, /review_read_only:pass/);
    assert.match(evidence.checks, /review_diff:pass/);
    const draft = readFileSync(join(positiveOut, 'draft.md'), 'utf8');
    assert.ok(draft.includes('Local PR draft: task-positive'));
    assert.ok(draft.includes(project.commit));
    assert.ok(draft.includes('no push, no remote, no network'));
    assert.ok(draft.includes('A human must review, merge and deploy'));
    const draftJson = JSON.parse(readFileSync(join(positiveOut, 'draft.json'), 'utf8'));
    assert.equal(draftJson.localOnly, true);
    assert.equal(draftJson.mergeAuthority, false);
    assert.equal(draftJson.deployAuthority, false);
    assert.equal(draftJson.files.includes('app.mjs'), true);
    const review = JSON.parse(readFileSync(join(positiveOut, 'review.json'), 'utf8'));
    assert.equal(review.readOnly, true, 'bwrap review context must refuse writes');
    assert.equal(review.base, project.base);
    assert.equal(review.commit, project.commit);
    assert.equal(review.head, project.commit);
    assert.ok(review.inspectedBytes > 0, 'reviewer must read changed content');
    assert.deepEqual(review.notes, []);
    const expectedDiff = spawnSync('git', ['-c', 'safe.directory=*', 'diff', '--binary', '--no-ext-diff',
      '--no-textconv', project.base, project.commit], {
      cwd: project.seed, env: gitEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(expectedDiff.status, 0);
    const expectedSha = createHash('sha256').update(expectedDiff.stdout, 'utf8').digest('hex');
    assert.equal(review.diffSha256, expectedSha, 'review diff hash must bind the real diff');
    const validationLog = readFileSync(join(positiveOut, 'validation.log'), 'utf8');
    assert.match(validationLog, /ALPHA-TOKEN-validation-pass/);
    assert.equal(git(project.target, 'rev-parse', 'HEAD'), project.commit);
    assert.equal(git(project.target, 'status', '--porcelain'), '', 'pipeline must not dirty target worktree');
    const result = JSON.parse(positive.stdout.trim());
    assert.equal(result.modelCalls, 0);
    assert.deepEqual(result.authority, { merge: false, deploy: false });
    const inbox = JSON.parse(readFileSync(join(positiveOut, 'inbox.json'), 'utf8'));
    assert.equal(inbox.failingChecks, 'none');
    assert.equal(evidence.nextAllowedAction, 'human_review_local_draft');
    assert.equal(inbox.nextAllowedAction, evidence.nextAllowedAction);
    process.stdout.write('PASS positive pipeline: worktree -> validation -> read-only bwrap review -> local draft/evidence\n');

    // Negative review: the actual reviewer rejects a forbidden changed path.
    const negOut = join(root, 'negative-review-out');
    const neg = runPipeline(writeTarget(root, 'negative-review', project, {
      review: { requiredPaths: ['app.mjs'], forbiddenPaths: ['app.mjs'] },
    }), negOut);
    const negEvidence = expectBlocked(neg, negOut, 'verdict_no_go', 'no_go');
    assert.equal(negEvidence.evidence.commit, project.commit);
    const negReview = JSON.parse(readFileSync(join(negOut, 'review.json'), 'utf8'));
    assert.equal(negReview.verdict, 'no_go');
    assert.ok(negReview.notes.some(note => note.includes('forbidden paths changed')));
    process.stdout.write('PASS negative review verdict blocks draft/evidence progression\n');

    // Failed validation: review never runs, no draft is produced.
    const valOut = join(root, 'validation-fail-out');
    const val = runPipeline(writeTarget(root, 'validation-fail', project, {
      validate: ['node', '-e', 'console.error("EXPECTED-FAIL"); process.exit(3)'],
    }), valOut);
    expectBlocked(val, valOut, 'validation_failed');
    assert.equal(existsSync(join(valOut, 'review.json')), false, 'review must not run after failed validation');
    assert.match(readFileSync(join(valOut, 'validation.log'), 'utf8'), /EXPECTED-FAIL/);
    process.stdout.write('PASS failed validation blocks before review\n');

    // Commit drift: bound commit does not match the target worktree HEAD.
    const driftOut = join(root, 'commit-drift-out');
    const drift = runPipeline(writeTarget(root, 'commit-drift', project, {
      commit: project.rootCommit,
    }), driftOut);
    const driftEvidence = expectBlocked(drift, driftOut, 'commit_drift');
    assert.match(driftEvidence.evidence.checks, /commit_bind:fail:commit_drift/);
    assert.equal(driftEvidence.inbox.nextAllowedAction, 'rebind_review_to_exact_commit_and_base');
    assert.equal(existsSync(join(driftOut, 'validation.log')), false);
    process.stdout.write('PASS commit drift prevents progression\n');

    // Base drift: a valid SHA that is not an ancestor comparison base.
    writeFileSync(join(project.seed, 'sibling.txt'), 'sibling\n');
    const sibling = commitAll(project.seed, 'sibling base');
    const baseDriftOut = join(root, 'base-drift-out');
    const baseDrift = runPipeline(writeTarget(root, 'base-drift', project, {
      base: sibling,
    }), baseDriftOut);
    const baseEvidence = expectBlocked(baseDrift, baseDriftOut, 'base_not_ancestor');
    assert.match(baseEvidence.evidence.checks, /ancestry:fail:base_not_ancestor/);
    process.stdout.write('PASS base drift (non-ancestor comparison base) prevents progression\n');

    // Missing prerequisites and stopped tasks never reach review.
    for (const [label, overrides, code, action] of [
      ['cancelled', { cancelled: 'yes' }, 'cancelled', 'stop_cancelled'],
      ['missing-access', { access: undefined }, 'access_revoked', 'restore_access'],
      ['invalid-commit', { commit: 'invalid' }, 'invalid_binding', 'bind_exact_commit_base'],
      ['missing-validation', { validate: undefined }, 'validation_failed', 'fix_validation'],
      ['revoked', { access: { granted: 'no' } }, 'access_revoked', 'restore_access'],
      ['lost', { execution: 'lost' }, 'execution_lost', 'reconcile_execution'],
    ]) {
      const out = join(root, `${label}-out`);
      const resultRun = runPipeline(writeTarget(root, label, project, overrides), out);
      const blocked = expectBlocked(resultRun, out, code);
      assert.equal(blocked.inbox.nextAllowedAction, action);
      assert.equal(existsSync(join(out, 'review.json')), false);
      assert.equal(existsSync(join(out, 'validation.log')), false);
    }
    process.stdout.write('PASS missing access/validation, invalid commit, cancellation, revocation and execution loss block progression\n');

    // Dirty target worktree is refused and left untouched by the pipeline.
    const dirtyOut = join(root, 'dirty-out');
    writeFileSync(join(project.target, 'uncommitted.txt'), 'dirty\n');
    const dirty = runPipeline(writeTarget(root, 'dirty', project), dirtyOut);
    expectBlocked(dirty, dirtyOut, 'dirty_worktree');
    assert.equal(existsSync(join(project.target, 'uncommitted.txt')), true);
    rmSync(join(project.target, 'uncommitted.txt'));
    process.stdout.write('PASS dirty target worktree refused\n');

    // Concurrency: two independent Projects run at once with separate worktrees/output.
    const alpha = makeProject(root, 'concurrent-alpha', 'CONCURRENT-ALPHA');
    const beta = makeProject(root, 'concurrent-beta', 'CONCURRENT-BETA');
    const alphaOut = join(root, 'concurrent-alpha-out');
    const betaOut = join(root, 'concurrent-beta-out');
    const alphaTarget = writeTarget(root, 'concurrent-alpha', alpha, {
      taskId: 'task-concurrent-alpha',
      review: { requiredPaths: ['app.mjs'] },
    });
    const betaTarget = writeTarget(root, 'concurrent-beta', beta, {
      taskId: 'task-concurrent-beta',
      review: { requiredPaths: ['app.mjs'] },
    });
    const [alphaRun, betaRun] = await Promise.all([
      spawnPipeline(alphaTarget, alphaOut),
      spawnPipeline(betaTarget, betaOut),
    ]);
    assert.equal(alphaRun.status, 0, `alpha concurrent failed: ${alphaRun.stderr}`);
    assert.equal(betaRun.status, 0, `beta concurrent failed: ${betaRun.stderr}`);
    const alphaEvidence = readEvidence(alphaOut);
    const betaEvidence = readEvidence(betaOut);
    assert.notEqual(alphaEvidence.taskId, betaEvidence.taskId);
    assert.notEqual(alphaEvidence.commit, betaEvidence.commit);
    assert.equal(alphaEvidence.taskId, 'task-concurrent-alpha');
    assert.equal(alphaEvidence.commit, alpha.commit);
    assert.equal(alphaEvidence.base, alpha.base);
    assert.equal(betaEvidence.taskId, 'task-concurrent-beta');
    assert.equal(betaEvidence.commit, beta.commit);
    assert.equal(betaEvidence.base, beta.base);
    const alphaDraft = readFileSync(join(alphaOut, 'draft.md'), 'utf8');
    const betaDraft = readFileSync(join(betaOut, 'draft.md'), 'utf8');
    assert.ok(alphaDraft.includes('task-concurrent-alpha') && alphaDraft.includes(alpha.commit));
    assert.ok(!alphaDraft.includes('task-concurrent-beta') && !alphaDraft.includes(beta.commit));
    assert.ok(betaDraft.includes('task-concurrent-beta') && betaDraft.includes(beta.commit));
    assert.ok(!betaDraft.includes('task-concurrent-alpha') && !betaDraft.includes(alpha.commit));
    const alphaLog = readFileSync(join(alphaOut, 'validation.log'), 'utf8');
    const betaLog = readFileSync(join(betaOut, 'validation.log'), 'utf8');
    assert.ok(alphaLog.includes('CONCURRENT-ALPHA') && !alphaLog.includes('CONCURRENT-BETA'));
    assert.ok(betaLog.includes('CONCURRENT-BETA') && !betaLog.includes('CONCURRENT-ALPHA'));
    assert.notEqual(JSON.parse(readFileSync(join(alphaOut, 'review.json'), 'utf8')).diffSha256,
      JSON.parse(readFileSync(join(betaOut, 'review.json'), 'utf8')).diffSha256);
    assert.equal(git(alpha.target, 'rev-parse', 'HEAD'), alpha.commit);
    assert.equal(git(beta.target, 'rev-parse', 'HEAD'), beta.commit);
    process.stdout.write('PASS concurrent independent Projects without mixed files, prompts or evidence\n');

    process.stdout.write('E3 PROOF PASS\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  process.stderr.write(`E3 PROOF FAIL: ${error?.stack || error}\n`);
  process.exitCode = 1;
});
