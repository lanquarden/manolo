import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { machines, login, dir } from './sandbox.mjs';
import { provision, observe, terminal, send } from './browser.mjs';
import { seed, inspect, repair, validate } from './git.mjs';
import { serve } from './provider.mjs';

const integration = process.env.INTEGRATION ? await import('./integration.mjs') : {};
const lab = await machines(integration.prepare);
const { target, home, witness } = lab;
const base = seed(target);
const goal = 'Fix double, run checks and commit.';
const steer = 'Add a negative input check.';
const answer = 'Repair complete. Both checks passed.';
const first = Promise.withResolvers(),
  steered = Promise.withResolvers(),
  paused = Promise.withResolvers();
const release = Promise.withResolvers(),
  done = Promise.withResolvers();
const provider = await serve(async ({ messages, tools }, n) => {
  const latest = messages.at(-1);
  if (n === 1) {
    assert.ok(tools.some((t) => t.function?.name === 'bash'));
    assert.ok(JSON.stringify(latest).includes(goal));
    first.resolve();
    await steered.promise;
    return { command: inspect };
  }
  if (n === 2) {
    const result = messages.at(-2);
    assert.equal(result.tool_call_id, 'call1');
    assert.ok(result.content.includes(witness));
    assert.match(result.content, /FAIL input=3/);
    assert.equal(latest.role, 'user');
    assert.ok(JSON.stringify(latest).includes(steer));
    paused.resolve();
    await release.promise;
    return { command: repair };
  }
  assert.equal(n, 3);
  assert.equal(latest.tool_call_id, 'call2');
  assert.match(latest.content, /PASS input=3\nPASS input=-2/);
  assert.ok(!browser.isConnected());
  done.resolve();
  return { text: answer };
}, integration.meter);
let { browser, page } = await login(lab.link, 'desktop');
try {
  const { url, ...ids } = await provision(page, lab.hostKey);
  const project = {
    name: 'Engineering',
    workspace: ids.workspace,
    session: ids.session,
    machine: ids.machine,
    folder: ids.folder,
    base,
  };
  const revision = createHash('sha256').update(JSON.stringify(project)).digest('hex');
  writeFileSync(`${dir}/project.json`, JSON.stringify(project));
  const entry = (device) => ({ page, ...project, revision, device, url, dir });
  async function open(device) {
    if (integration.open) await integration.open(entry(device));
    else await page.goto(url);
    await page.locator(`[data-coding-session="${ids.session}"]`).waitFor();
  }
  console.log({ ...project, revision, url });
  await open('desktop');
  const input = await terminal(page);
  await page
    .getByText(/-bash-.*\$/)
    .first()
    .waitFor();
  await input.focus();
  await page.keyboard.type('bash test.sh; cat ~/witness');
  await page.keyboard.press('Enter');
  await page.getByText('FAIL input=3', { exact: false }).first().waitFor();
  await page.getByText(witness, { exact: false }).first().waitFor();
  await page.getByRole('button', { name: 'Close Terminals' }).click();
  console.log('PASS desktop terminal: FAIL input=3, target witness', witness);
  await send(page, goal);
  await first.promise;
  await send(page, steer);
  await page.getByText('Queued (steer)').waitFor();
  steered.resolve();
  await paused.promise;
  await page.getByRole('button', { name: /Ran a command.*failed/ }).waitFor();
  const live = await observe(page, ids.session);
  // Durable's inputs include the queued steer. taskId identifies the step held at the provider.
  assert.equal(live.run.inputs.length, 2);
  assert.equal(live.run.first, live.entries[0][0]);
  assert.equal(live.run.turns, 1);
  console.log('LIVE', JSON.stringify(live));
  await browser.close();
  release.resolve();
  await done.promise;
  const git = (...args) => target.run('git', '-C', '/work', ...args).trim();
  const commit = git('rev-parse', 'HEAD');
  assert.equal(git('rev-parse', 'HEAD^'), base);
  assert.equal(git('status', '--porcelain'), '');
  const checks = target.run('bash', '-ec', 'cd /work && bash test.sh').trim();
  assert.equal(checks, 'PASS input=3\nPASS input=-2');
  console.log('PASS desktop closed, second SSH tool result:', commit, checks);
  const link = home
    .run('pi-roam', 'start')
    .match(/http:\/\/127\.0\.0\.1:8890\/_pi-roam\/sign-in\/owner\/\S+/)?.[0];
  assert.ok(link);
  ({ browser, page } = await login(link, 'phone'));
  await open('phone');
  await page.getByText(answer, { exact: true }).waitFor();
  for (const text of [goal, steer, answer]) assert.equal(await page.getByText(text, { exact: true }).count(), 1);
  const state = await observe(page, ids.session);
  assert.ok(!state.run);
  assert.deepEqual(state.entries.slice(0, live.entries.length), live.entries);
  assert.deepEqual(
    state.entries.slice(live.entries.length).map((e) => e[1]),
    ['pi.assistant', 'pi.tool-result', 'pi.assistant'],
  );
  assert.ok(Number.isInteger(live.run.taskId));
  assert.equal(state.entries[live.entries.length][2], live.run.taskId);
  assert.equal(state.entries.filter((e) => e[1] === 'pi.harness.input').length, 2);
  console.log('FINAL', JSON.stringify(state));
  assert.equal(state.main, live.main);
  await page
    .getByRole('button', { name: /Ran a command/ })
    .last()
    .click();
  await page.getByRole('button', { name: /Ran set/ }).click();
  await page.getByRole('button', { name: /Show all .* lines/ }).click();
  const diff = await page.getByRole('dialog', { name: 'Steps' }).innerText();
  assert.ok(diff.includes('diff --git a/double.sh b/double.sh') && diff.includes('+check -2 -4'));
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(provider.requests.length, 3);
  console.log(
    'PASS phone inspected transcript and committed diff. One implementation, one steer, three scripted requests.',
  );
  async function restart() {
    await browser.close();
    ({ browser, page } = await login(await lab.restart(), 'phone'));
    return page;
  }
  await integration.finish?.({
    ...entry('phone'),
    commit,
    checks,
    target,
    worktree: '/tmp/work',
    validate,
    restart,
  });
  // Drop cached connections as well as the listener: the same session must refuse a new terminal.
  lab.sshd.kill();
  await once(lab.sshd, 'exit');
  await browser.close();
  ({ browser, page } = await login(await lab.restart(), 'desktop'));
  await page.goto(url);
  await terminal(page);
  await page.getByRole('alert').filter({ hasText: "The machine can't be reached now." }).waitFor();
  home.run('bash', '-ec', 'test ! -e /work && test ! -e double.sh');
  assert.equal(provider.requests.length, 3);
  console.log('PASS SSH offline: new stock terminal refused, no home fallback or extra inference');
} catch (e) {
  if (!page.isClosed()) console.error((await page.locator('body').ariaSnapshot()).slice(-1200));
  throw e;
} finally {
  await browser.close();
  lab.close();
  provider.close();
  await integration.close?.();
}
