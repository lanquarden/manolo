import assert from 'node:assert/strict';
import { origin } from './sandbox.mjs';

const setup = `${origin}/?app=manolo.fixture.setup`;
export async function provision(page, hostKey) {
  await page.goto(setup);
  await page.getByLabel('Host key').fill(hostKey);
  await page.getByRole('button', { name: 'Project', exact: true }).click();
  const session = page.getByRole('button', { name: 'Session', exact: true });
  const output = page.locator('#result');
  await session.or(output.filter({ hasText: 'error' })).waitFor();
  if ((await output.innerText()) === 'null') await session.click();
  await page.waitForFunction(() => document.querySelector('#result').textContent !== 'null');
  const data = JSON.parse(await output.innerText());
  assert.ok(!data.error, data.error);
  return { ...data, url: new URL(data.url, origin).href };
}

export async function observe(page, session) {
  const observer = await page.context().newPage();
  observer.on('pageerror', (e) => console.error(e.message));
  await observer.addInitScript((id) => sessionStorage.setItem('fixture', id), session);
  await observer.goto(setup);
  const state = JSON.parse(await observer.locator('#observation').innerText({ timeout: 8000 }));
  await observer.close();
  assert.equal(state.local, 0, 'This device must be disabled');
  return state;
}

export async function terminal(page) {
  await page.getByRole('button', { name: 'Add a view' }).first().click();
  await page.getByText('Terminals', { exact: true }).first().click();
  await page.getByRole('button', { name: 'New terminal: Disposable SSH · /work' }).click();
  return page.getByRole('textbox', { name: 'Terminal input' });
}

export async function send(page, text) {
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill(text);
  await message.press('Enter');
}
