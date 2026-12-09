import assert from 'node:assert/strict';
import test from 'node:test';
import { RTK_REWRITE_EXTENSION, REWRITE_TIMEOUT_MS, installRtkRewrite, rtkRewriter, rewriteCommand } from '../src/rtk-rewrite.mjs';

// The shell rewrite (src/rtk-rewrite.mjs) is the one place a model's command can change before it runs, so this pins the
// contract rather than the wiring: which RTK answers count as a rewrite, what happens to a call this worker cannot prove
// anything about, and that a rewrite keeps the arguments the model chose.
const call = (name, args) => ({ type: 'toolCall', id: 'call-1', name, arguments: args });
const api = { conversationId: 'conversation', taskId: 'task' };
const context = {};

const answer = (exitCode, stdout = '') => {
  const asked = [];
  const run = async args => {
    asked.push(args);
    return { exitCode, stdout };
  };
  run.asked = asked;
  return run;
};

test('the rewrite contract: only 0 and 3 with printed text are a rewrite', async () => {
  assert.equal(await rewriteCommand('git status', { run: answer(0, 'rtk git status\n') }), 'rtk git status');
  assert.equal(await rewriteCommand('git status', { run: answer(3, 'rtk git status\n') }), 'rtk git status');
  // 1 is "no equivalent, or a construct RTK does not rewrite"; 2 is a deny. Manolo has no approval prompt and its own
  // authority, so both leave the command exactly as the model wrote it.
  assert.equal(await rewriteCommand('git status', { run: answer(1, '') }), undefined);
  assert.equal(await rewriteCommand('git status', { run: answer(2, 'rtk deny: no pushing to main') }), undefined);
  // A missing binary or a timeout is `null`, not an exit code.
  assert.equal(await rewriteCommand('git status', { run: answer(null, 'rtk git status') }), undefined);
  // An already-rewritten command comes back as itself, and there is nothing to replace.
  assert.equal(await rewriteCommand('rtk git status', { run: answer(3, 'rtk git status') }), undefined);
  // Nothing to run, and nothing worth an exec of its own.
  const run = answer(3, 'rtk x');
  assert.equal(await rewriteCommand('   ', { run }), undefined);
  assert.equal(await rewriteCommand('x'.repeat(32_001), { run }), undefined);
  assert.equal(await rewriteCommand(undefined, { run }), undefined);
  assert.deepEqual(run.asked, []);
});

test('the rewrite asks rtk rewrite with the command as one argument', async () => {
  const run = answer(3, 'rtk rg TODO src\n');
  assert.equal(await rewriteCommand('rg TODO src', { run }), 'rtk rg TODO src');
  assert.deepEqual(run.asked, [['rewrite', 'rg TODO src']]);
});

test('a bash call is rewritten only where the machine that runs it has RTK', async () => {
  const without = rtkRewriter({ podHasRtk: async () => false, rewrite: async () => 'rtk git status' });
  assert.equal(await without(call('bash', { command: 'git status' }), api, context), undefined);

  const local = rtkRewriter({ podHasRtk: async () => true, rewrite: async () => 'rtk git status' });
  assert.deepEqual(await local(call('bash', { command: 'git status', timeout: 30 }), api, context), {
    arguments: { command: 'rtk git status', timeout: 30 },
  });

  // The conversation works on a configured machine: the pod computes the rewrite, but only that machine's own answer may
  // allow it.
  const elsewhere = rtkRewriter({
    podHasRtk: async () => true, chosenTarget: async () => 'desktop',
    targetHasRtk: async () => false, rewrite: async () => 'rtk git status',
  });
  assert.equal(await elsewhere(call('bash', { command: 'git status' }), api, context), undefined);

  const onTarget = rtkRewriter({
    podHasRtk: async () => true, chosenTarget: async () => 'desktop',
    targetHasRtk: async () => true, rewrite: async () => 'rtk git status',
  });
  assert.deepEqual(await onTarget(call('bash', { command: 'git status' }), api, context), {
    arguments: { command: 'rtk git status' },
  });
});

test('a paired runtime is rewritten only when its companion reported RTK', async () => {
  const silent = rtkRewriter({ podHasRtk: async () => true, deviceRtk: () => undefined, rewrite: async () => 'rtk git status' });
  assert.equal(await silent(call('runtime_exec', { target: 'desktop', command: 'git status', timeoutSeconds: 5 }), api, context), undefined);

  const reported = rtkRewriter({ podHasRtk: async () => true, deviceRtk: () => '1.2.1', rewrite: async () => 'rtk git status' });
  assert.deepEqual(await reported(call('runtime_exec', { target: 'desktop', command: 'git status', timeoutSeconds: 5 }), api, context), {
    arguments: { target: 'desktop', command: 'rtk git status', timeoutSeconds: 5 },
  });
});

test('nothing else is touched, and nothing here can block or fail a call', async () => {
  const rewrite = async () => 'rtk git status';
  const rewriter = rtkRewriter({ podHasRtk: async () => true, rewrite });
  assert.equal(await rewriter(call('read', { command: 'git status' }), api, context), undefined);
  assert.equal(await rewriter(call('bash', {}), api, context), undefined);
  assert.equal(await rewriter(call('bash', { command: 42 }), api, context), undefined);

  // A probe or a rewrite that throws is a skipped rewrite: a hook that throws blocks the call.
  const broken = rtkRewriter({ podHasRtk: async () => { throw new Error('probe failed'); }, rewrite });
  assert.equal(await broken(call('bash', { command: 'git status' }), api, context), undefined);
  const failing = rtkRewriter({ podHasRtk: async () => true, rewrite: async () => { throw new Error('rtk failed'); } });
  assert.equal(await failing(call('bash', { command: 'git status' }), api, context), undefined);
});

test('installs one hook under the expected name, probing the pod once', async () => {
  const installed = [];
  const asked = [];
  const run = async args => {
    asked.push(args);
    return args[0] === '--version' ? { exitCode: 0, stdout: 'rtk 1.2.1\n' } : { exitCode: 3, stdout: 'rtk git status\n' };
  };
  const extension = installRtkRewrite({ install: value => installed.push(value) }, { run });
  assert.equal(extension.name, RTK_REWRITE_EXTENSION);
  assert.deepEqual(installed, [extension]);
  const [hook] = extension.hooks;
  assert.equal(hook.task, 'pi.tool');
  const handler = hook.handlers.beforeTool;

  // Two calls, one probe: a pod's tooling does not change under it.
  assert.deepEqual(await handler(call('bash', { command: 'git status' }), api, context), {
    arguments: { command: 'rtk git status' },
  });
  assert.deepEqual(await handler(call('bash', { command: 'git status' }), api, context), {
    arguments: { command: 'rtk git status' },
  });
  assert.deepEqual(asked, [['--version'], ['rewrite', 'git status'], ['rewrite', 'git status']]);
  assert.ok(REWRITE_TIMEOUT_MS > 0);
});

test('a pod without RTK is asked once and then left alone', async () => {
  const asked = [];
  const run = async args => {
    asked.push(args);
    return { exitCode: null, stdout: '' };
  };
  const extension = installRtkRewrite({ install() {} }, { run });
  const handler = extension.hooks[0].handlers.beforeTool;
  assert.equal(await handler(call('bash', { command: 'git status' }), api, context), undefined);
  assert.equal(await handler(call('bash', { command: 'git diff' }), api, context), undefined);
  assert.deepEqual(asked, [['--version']]);
});
