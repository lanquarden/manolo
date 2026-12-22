#!/usr/bin/env node
// E3 deterministic pipeline: disposable target worktree -> validation -> independent
// read-only review in bubblewrap -> local PR draft and trusted evidence.
// No network, no remote push, no writes to the target worktree or home shell.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateControlGate,
  evaluateProgressionGate,
  evaluateTargetGate,
  evaluateValidationGate,
  failingSummary,
  formatChecks,
  isCommitSha,
} from './gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REVIEWER = join(HERE, 'reviewer.mjs');
const NODE_BIN = process.execPath;

function usage(message) {
  if (message) process.stderr.write(`e3: ${message}\n`);
  process.stderr.write('usage: node roam/review/pipeline.mjs --target <target.json> --output <evidence-dir> [--cancel-file <path>]\n');
  process.exit(2);
}

function parseCli(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!['--target', '--output', '--cancel-file'].includes(flag)) usage(`unknown argument ${flag}`);
    const value = argv[i + 1];
    if (typeof value !== 'string' || value.length === 0) usage(`${flag} needs a value`);
    options[flag.slice(2)] = value;
    i += 1;
  }
  if (!options.target || !options.output) usage('--target and --output are required');
  return options;
}

function safeTaskId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function accessGranted(access) {
  return (access?.granted === 'yes' || access?.granted === true) &&
    (access.revoked === undefined || access.revoked === false || access.revoked === 'no');
}

function safeRelativePath(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('/') &&
    !value.split('/').includes('..') && !/[\u0000-\u001f\u007f]/.test(value);
}

let targetGitCommonEnv;

function git(target, args, { input, maxBuffer = 16 * 1024 * 1024 } = {}) {
  const result = spawnSync('git', ['-c', 'safe.directory=*', ...args], {
    cwd: target,
    env: targetGitCommonEnv,
    input,
    encoding: 'utf8',
    maxBuffer,
  });
  return {
    ok: result.status === 0 && !result.error,
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

function observeTarget(worktree, expectedBase) {
  if (!existsSync(worktree)) return { exists: false, executionLost: true };
  const inside = git(worktree, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') return { exists: true, executionLost: true };
  const headResult = git(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const head = headResult.ok ? headResult.stdout.trim() : '';
  const baseResult = isCommitSha(expectedBase)
    ? git(worktree, ['rev-parse', '--verify', `${expectedBase}^{commit}`])
    : { ok: false, stdout: '' };
  const resolvedBase = baseResult.ok ? baseResult.stdout.trim() : '';
  const status = git(worktree, ['status', '--porcelain=v1', '--untracked-files=all']);
  const clean = status.ok && status.stdout.trim() === '';
  let ancestor = false;
  if (isCommitSha(expectedBase) && isCommitSha(head)) {
    ancestor = git(worktree, ['merge-base', '--is-ancestor', expectedBase, head]).ok;
  }
  return {
    exists: true,
    executionLost: false,
    clean,
    observedCommit: head,
    observedBase: resolvedBase,
    baseAncestor: ancestor,
  };
}

function detectObjectFormat(worktree) {
  const result = git(worktree, ['rev-parse', '--show-object-format']);
  const format = result.ok ? result.stdout.trim() : 'sha1';
  return format === 'sha256' ? 'sha256' : 'sha1';
}

function materialize(worktree, base, commit, destination, objectFormat) {
  const init = spawnSync('git', ['init', '-q', `--object-format=${objectFormat}`, destination], {
    env: targetGitCommonEnv,
    encoding: 'utf8',
  });
  if (init.status !== 0) throw new Error(`snapshot init failed: ${init.stderr}`);
  const fetch = git(destination, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', worktree, base, commit]);
  if (!fetch.ok) throw new Error(`snapshot fetch failed: ${fetch.stderr.trim()}`);
  const refBase = git(destination, ['update-ref', 'refs/e3/base', base]);
  const refCommit = git(destination, ['update-ref', 'refs/e3/commit', commit]);
  const checkout = git(destination, ['checkout', '-q', '--detach', commit]);
  if (!refBase.ok || !refCommit.ok || !checkout.ok) {
    throw new Error(`snapshot checkout failed: ${refBase.stderr}${refCommit.stderr}${checkout.stderr}`);
  }
  const head = git(destination, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const resolvedBase = git(destination, ['rev-parse', '--verify', `${base}^{commit}`]);
  const storedBase = git(destination, ['rev-parse', '--verify', 'refs/e3/base']);
  const ancestor = git(destination, ['merge-base', '--is-ancestor', base, commit]);
  if (!head.ok || head.stdout.trim() !== commit || !resolvedBase.ok || resolvedBase.stdout.trim() !== base ||
      !storedBase.ok || storedBase.stdout.trim() !== base || !ancestor.ok) {
    throw new Error('independent snapshot does not match exact base/commit');
  }
}

function sandboxCommon(root, nodeBin) {
  const etc = join(root, 'etc');
  mkdirSync(etc, { recursive: true, mode: 0o700 });
  writeFileSync(join(etc, 'passwd'), 'root:x:0:0:root:/tmp:/bin/sh\n', { mode: 0o600 });
  writeFileSync(join(etc, 'group'), 'root:x:0:\n', { mode: 0o600 });
  writeFileSync(join(etc, 'hosts'), '127.0.0.1 localhost\n::1 localhost\n', { mode: 0o600 });
  return [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/dev/shm', '--tmpfs', '/tmp',
    '--dir', '/e3',
    '--ro-bind', nodeBin, '/e3/node',
    '--ro-bind', etc, '/etc',
    '--setenv', 'HOME', '/tmp',
    '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'PATH', '/e3:/usr/bin:/bin',
    '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
    '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null',
    '--setenv', 'GIT_TERMINAL_PROMPT', '0',
  ];
}

function mappedCommand(command) {
  if (!Array.isArray(command) || command.length === 0) return null;
  const copy = command.map(part => String(part));
  if (copy[0] === 'node' || copy[0] === NODE_BIN || copy[0] === resolve(NODE_BIN)) copy[0] = '/e3/node';
  return copy;
}

function runValidation(root, validateRepo, validateCommand) {
  if (!Array.isArray(validateCommand) || validateCommand.length === 0) {
    return { ok: false, code: 'validation_failed', command: '', log: '' };
  }
  const command = mappedCommand(validateCommand);
  const args = [
    ...sandboxCommon(root, NODE_BIN),
    '--bind', validateRepo, '/work',
    '--chdir', '/work',
    '--', ...command,
  ];
  const result = spawnSync('bwrap', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  const log = [result.stdout ?? '', result.stderr ?? ''].join('').slice(0, 32_000);
  if (result.error?.code === 'ETIMEDOUT') {
    return { ok: false, code: 'validation_timeout', command: command.join(' '), log };
  }
  if (result.error || result.status !== 0) {
    return { ok: false, code: 'validation_failed', command: command.join(' '), log };
  }
  return { ok: true, code: 'validation_pass', command: command.join(' '), log };
}

function runReviewer(root, reviewRepo, base, commit, reviewPolicy) {
  const args = [
    ...sandboxCommon(root, NODE_BIN),
    '--ro-bind', reviewRepo, '/work',
    '--ro-bind', REVIEWER, '/e3/reviewer.mjs',
    '--chdir', '/work',
    '--',
    '/e3/node', '/e3/reviewer.mjs',
    '--base', base,
    '--commit', commit,
  ];
  for (const path of reviewPolicy.required) args.push('--required', path);
  for (const path of reviewPolicy.forbidden) args.push('--forbidden', path);
  const result = spawnSync('bwrap', args, {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 30_000,
  });
  const raw = result.stdout ?? '';
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  return {
    ok: result.status === 0 && !result.error,
    status: result.status ?? -1,
    error: result.error?.message ?? '',
    stderr: (result.stderr ?? '').slice(0, 8_000),
    review: parsed && typeof parsed === 'object' ? parsed : null,
  };
}

function diffHash(repo, base, commit) {
  const result = git(repo, ['diff', '--binary', '--no-ext-diff', '--no-textconv', base, commit], { maxBuffer: 32 * 1024 * 1024 });
  if (!result.ok || result.stdout.length === 0) return '';
  return createHash('sha256').update(result.stdout, 'utf8').digest('hex');
}

function atomicWrite(path, body) {
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, body, { mode: 0o600 });
  renameSync(temporary, path);
}

function draftText({ taskId, base, commit, verdict, checks, files, diffSha256, validationCommand }) {
  const fileList = files.length > 0 ? files.map(path => `- \`${path}\``).join('\n') : '- (none)';
  return [
    `# Local PR draft: ${taskId}`,
    '',
    '- Status: local draft only (no push, no remote, no network)',
    `- Base commit: \`${base}\``,
    `- Commit: \`${commit}\``,
    `- Verdict: \`${verdict}\``,
    `- Checks: \`${checks}\``,
    `- Diff sha256: \`${diffSha256}\``,
    `- Validation: ${validationCommand}`,
    '',
    '## Changed files',
    '',
    fileList,
    '',
    '## Human handoff',
    '',
    'A human must review, merge and deploy. This draft grants no merge or deploy authority.',
    '',
  ].join('\n');
}

function publish(output, outcome) {
  const evidence = {
    taskId: String(outcome.taskId),
    commit: String(outcome.commit),
    base: String(outcome.base),
    verdict: String(outcome.verdict),
    checks: String(outcome.checks),
    draft: outcome.allowed ? 'draft.md' : '',
    nextAllowedAction: outcome.gate.nextAllowedAction,
  };
  for (const key of Object.keys(evidence)) {
    if (typeof evidence[key] !== 'string') throw new Error(`evidence field ${key} is not a string`);
  }
  const inbox = {
    verdict: evidence.verdict,
    failingChecks: failingSummary(outcome.gate.failingChecks),
    nextAllowedAction: outcome.gate.nextAllowedAction,
  };
  const result = {
    allowed: outcome.allowed,
    modelCalls: outcome.gate.modelCalls,
    authority: outcome.gate.authority,
    nextAllowedAction: outcome.gate.nextAllowedAction,
    verdict: evidence.verdict,
    checks: evidence.checks,
    evidence: 'evidence.json',
    draft: evidence.draft,
    ...(outcome.reviewPath ? { review: outcome.reviewPath } : {}),
  };
  if (outcome.allowed && outcome.draft) {
    atomicWrite(join(output, 'draft.md'), outcome.draft.markdown);
    atomicWrite(join(output, 'draft.json'), JSON.stringify(outcome.draft.json, null, 2) + '\n');
  } else {
    rmSync(join(output, 'draft.md'), { force: true });
    rmSync(join(output, 'draft.json'), { force: true });
  }
  atomicWrite(join(output, 'inbox.json'), JSON.stringify(inbox, null, 2) + '\n');
  atomicWrite(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  atomicWrite(join(output, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = outcome.allowed ? 0 : 1;
}

function main() {
  const options = parseCli(process.argv.slice(2));
  const targetPath = resolve(options.target);
  const output = resolve(options.output);
  let descriptor;
  try {
    descriptor = JSON.parse(readFileSync(targetPath, 'utf8'));
  } catch (error) {
    usage(`cannot read target JSON: ${error.message}`);
  }
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) usage('target must be a JSON object');
  if (!safeTaskId(descriptor.taskId)) usage('target.taskId must be a non-empty string');
  if (typeof descriptor.worktree !== 'string' || descriptor.worktree.length === 0) usage('target.worktree is required');
  const worktree = resolve(descriptor.worktree);
  if (output === worktree || output.startsWith(worktree + sep)) usage('--output must not be inside the target worktree');
  if (typeof descriptor.base !== 'string') usage('target.base must be a string');
  const requestedBase = descriptor.base;
  const requestedCommit = descriptor.commit;
  const reviewPolicyRaw = descriptor.review && typeof descriptor.review === 'object' ? descriptor.review : {};
  const required = Array.isArray(reviewPolicyRaw.requiredPaths) ? reviewPolicyRaw.requiredPaths : [];
  const forbidden = Array.isArray(reviewPolicyRaw.forbiddenPaths) ? reviewPolicyRaw.forbiddenPaths : [];
  if (!required.every(safeRelativePath)) usage('target.review.requiredPaths must be repo-relative paths');
  if (!forbidden.every(path => safeRelativePath(path.replace(/\/$/, '')) || (typeof path === 'string' && path.endsWith('/') && safeRelativePath(path.slice(0, -1))))) {
    usage('target.review.forbiddenPaths must be repo-relative paths');
  }
  const validateCommand = descriptor.validate === undefined ? [] : descriptor.validate;
  if (!Array.isArray(validateCommand) || !validateCommand.every(part => typeof part === 'string') ||
      (validateCommand.length > 0 && validateCommand[0].length === 0)) {
    usage('target.validate must be an array of command strings');
  }
  const cancelFile = options['cancel-file'] || descriptor.cancelFile;
  // The target file is the operator's live control channel, not a way to rebind a run.
  function controls(current) {
    const sameTarget = ['taskId', 'worktree', 'base', 'commit'].every(key => current?.[key] === descriptor[key]);
    return {
      accessGranted: sameTarget && accessGranted(current.access),
      executionLost: current?.execution === 'lost' || current?.executionLost === true,
      cancelled: [true, 'yes', 'true'].includes(current?.cancelled) ||
        (typeof cancelFile === 'string' && cancelFile.length > 0 && existsSync(cancelFile)),
    };
  }
  function refreshControls() {
    try { return controls(JSON.parse(readFileSync(targetPath, 'utf8'))); }
    catch { return controls(null); }
  }

  mkdirSync(output, { recursive: true, mode: 0o700 });
  for (const stale of ['draft.md', 'draft.json', 'evidence.json', 'inbox.json', 'result.json', 'review.json', 'validation.log']) {
    rmSync(join(output, stale), { force: true });
  }

  targetGitCommonEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };

  const evidenceStrings = {
    taskId: descriptor.taskId,
    base: isCommitSha(requestedBase) ? requestedBase : '',
    commit: isCommitSha(requestedCommit) ? requestedCommit : '',
  };

  const block = (gate, extra = {}) => {
    publish(output, {
      taskId: evidenceStrings.taskId,
      base: extra.base ?? evidenceStrings.base,
      commit: extra.commit ?? evidenceStrings.commit,
      verdict: gate.verdict,
      checks: formatChecks(gate),
      allowed: false,
      gate,
    });
    return;
  };

  const initial = evaluateControlGate(controls(descriptor));
  if (!initial.allowed) {
    block(initial);
    return;
  }

  const observed = observeTarget(worktree, requestedBase);
  const commit = requestedCommit === undefined ? observed.observedCommit || '' : evidenceStrings.commit;
  evidenceStrings.commit = commit;

  function snapshot(target) {
    const current = refreshControls();
    return {
      ...current,
      expectedBase: requestedBase,
      expectedCommit: commit,
      observedBase: target.observedBase || '',
      observedCommit: target.observedCommit || '',
      clean: target.clean === true && !target.executionLost,
      baseAncestor: target.baseAncestor === true,
      executionLost: current.executionLost || target.executionLost === true,
    };
  }
  const preGate = evaluateTargetGate(snapshot(observed));
  if (!preGate.allowed) {
    block(preGate, { commit, base: evidenceStrings.base });
    return;
  }

  let runRoot;
  try {
    runRoot = mkdtempSync(join(tmpdir(), 'manolo-e3-'));
    const objectFormat = detectObjectFormat(worktree);
    const validateRepo = join(runRoot, 'validate-repo');
    const reviewRepo = join(runRoot, 'review-repo');
    materialize(worktree, requestedBase, commit, validateRepo, objectFormat);

    const validation = runValidation(runRoot, validateRepo, validateCommand);
    if (validation.log) atomicWrite(join(output, 'validation.log'), validation.log);

    // Re-check cancellation/access/execution and target drift before dispatching review.
    const restartGate = evaluateValidationGate({
      ...snapshot(observeTarget(worktree, requestedBase)), validation,
    });
    if (!restartGate.allowed) {
      block(restartGate);
      return;
    }

    // Independent snapshot materialized afresh, mounted read-only in its own bwrap.
    materialize(worktree, requestedBase, commit, reviewRepo, objectFormat);
    const computedDiff = diffHash(reviewRepo, requestedBase, commit);
    const reviewRun = runReviewer(runRoot, reviewRepo, requestedBase, commit, { required, forbidden });
    const review = reviewRun.review;
    if (review && typeof review === 'object') {
      atomicWrite(join(output, 'review.json'), JSON.stringify({
        ...review,
        reviewerExit: reviewRun.status,
        reviewerError: reviewRun.error,
      }, null, 2) + '\n');
    }
    if (reviewRun.stderr) {
      atomicWrite(join(output, 'review.stderr'), reviewRun.stderr);
    }

    // Final drift / cancellation / execution observation after review.
    const finalGate = evaluateProgressionGate({
      ...snapshot(observeTarget(worktree, requestedBase)),
      validation,
      review: reviewRun.ok ? review : null,
      diffSha256: computedDiff,
    });

    const checks = formatChecks(finalGate);
    let draft;
    if (finalGate.allowed && review) {
      const files = Array.isArray(review.files) ? review.files.map(String) : [];
      const markdown = draftText({
        taskId: descriptor.taskId,
        base: requestedBase,
        commit,
        verdict: finalGate.verdict,
        checks,
        files,
        diffSha256: computedDiff,
        validationCommand: validation.command,
      });
      draft = {
        markdown,
        json: {
          taskId: descriptor.taskId,
          base: requestedBase,
          commit,
          verdict: finalGate.verdict,
          checks,
          files,
          diffSha256: computedDiff,
          validation: { status: validation.ok ? 'pass' : 'fail', command: validation.command },
          draft: 'draft.md',
          localOnly: true,
          mergeAuthority: false,
          deployAuthority: false,
        },
      };
    }

    publish(output, {
      taskId: descriptor.taskId,
      base: requestedBase,
      commit,
      verdict: finalGate.verdict,
      checks,
      allowed: finalGate.allowed,
      gate: finalGate,
      draft,
      reviewPath: review ? 'review.json' : undefined,
    });
  } catch (error) {
    const gate = {
      allowed: false,
      verdict: 'unstated',
      checks: [{ name: 'pipeline', ok: false, status: 'fail', code: 'execution_lost' }],
      failingChecks: [{ name: 'pipeline', code: 'execution_lost' }],
      nextAllowedAction: 'reconcile_execution',
      modelCalls: 0,
      authority: { merge: false, deploy: false },
      transition: 'target',
    };
    const message = error?.message || String(error);
    atomicWrite(join(output, 'error.log'), message + '\n');
    block(gate, { commit, base: evidenceStrings.base });
  } finally {
    if (runRoot) rmSync(runRoot, { recursive: true, force: true });
  }
}

main();
