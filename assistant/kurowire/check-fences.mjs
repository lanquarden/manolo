import { until, withAbortSignal } from '@earendil-works/pi-roam/v1';
import { ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Keep the original error (including its stack) even if closing a later
// resource also fails. With no primary failure, cleanup failures still fail CI.
export async function finish(failed, steps) {
  const errors = [];
  for (const [phase, close] of Array.isArray(steps) ? steps : Object.entries(steps)) {
    try {
      await close();
    } catch (error) {
      console.error(`fixture cleanup: ${phase}`);
      errors.push(error);
    }
  }
  if (!failed && errors.length) throw errors[0];
}

// The worker must actually observe go. An injected timeout is not evidence
// that an authorization check denied a read. Only used in disposable builds.
export function gate(dir, ticks = 400) {
  const prefix = JSON.stringify(join(dir, 'gate-'));
  return `{
    const flag = ${prefix} + grant;
    writeFileSync(flag+'.wait','');
    for(let i=0;!existsSync(flag+'.go');i++){
      if(i>${ticks}){writeFileSync(flag+'.timeout','');throw denied();}
      await pause(25);
    }
    writeFileSync(flag+'.released','');
  }`;
}

export async function atGate(dir, grant, run, add, remove) {
  const flag = join(dir, 'gate-' + grant);
  let done = false,
    changed = false,
    failed = false;
  // Attach before awaiting the marker. In particular client shutdown must
  // never race a detached poll of the worker's transcript.
  const settled = Promise.allSettled([run()]).then(([outcome]) => {
    done = true;
    return outcome;
  });
  const stage = (phase) => console.log(`audit gate: ${phase}`);
  try {
    stage('reach');
    for (let n = 0; !existsSync(flag + '.wait'); n++) {
      if (done) {
        const outcome = await settled;
        if (outcome.status === 'rejected') throw outcome.reason;
        assert.fail('Worker finished before reaching barrier');
      }
      assert.ok(n < 200, 'Worker did not reach barrier');
      await delay(60);
    }
    assert.ok(!done, 'Worker ended before mutation');
    stage('mutate');
    changed = true;
    await add();
    assert.ok(!existsSync(flag + '.timeout'), 'Worker barrier timed out');
    assert.ok(!done, 'Worker ended before go');
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await finish(failed, {
      unblock: () => writeFile(flag + '.go', ''),
      drain: async () => {
        const outcome = await settled;
        if (outcome.status === 'rejected') throw outcome.reason;
      },
      restore: () => changed && remove(),
    });
  }
  stage('verify');
  assert.ok(!existsSync(flag + '.timeout'), 'Worker barrier timed out');
  assert.ok(existsSync(flag + '.released'), 'Worker did not observe go');
  assert.equal((await settled).value.denied, true);
}

// setModel commits desired settings. Only the worker's conversation report
// confirms that its own pi.agent document now uses this exact faux provider.
export async function workerModel(reports, provider, ctx, timeout = 12000) {
  const deadline = AbortSignal.timeout(timeout);
  try {
    await until(
      reports,
      ({ rows }) =>
        rows.some(
          ({ conversation, model, run }) =>
            conversation === ROOT_MAIN &&
            run.kind === 'idle' &&
            model?.provider === provider &&
            model.model === 'faux-1' &&
            model.thinking === 'off',
        ),
      withAbortSignal(deadline, ctx),
    );
  } catch (error) {
    if (!deadline.aborted) throw error;
    console.error('audit gate: provider-timeout');
    assert.fail('Worker did not report the configured faux provider before submission');
  }
}
