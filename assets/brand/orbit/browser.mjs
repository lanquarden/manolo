import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
const html = execFileSync(process.execPath, ['assets/brand/orbit/demo.mjs'], { encoding: 'utf8' });
const browser = await chromium.launch({
  executablePath: execFileSync('which', [process.env.CHROMIUM_BIN || 'chrome-headless-shell'], {
    encoding: 'utf8',
  }).trim(),
});
try {
  for (const width of [360, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: 820 },
      isMobile: width === 360,
      deviceScaleFactor: width === 360 ? 3 : 1,
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.evaluate(() => {
      window.costs = [];
      // Follow the centers of the rotating solids and the raised wrist separately.
      window.visits = [];
      window.hands = [];
      const translate = CanvasRenderingContext2D.prototype.translate;
      CanvasRenderingContext2D.prototype.translate = function (x, y) {
        if (x !== 0 && Math.hypot(x, y) > 40) window.visits.push([x, y]);
        if (x === 45 && y === 3) window.hands.push([x, y]);
        return translate.call(this, x, y);
      };
      const raf = requestAnimationFrame;
      window.requestAnimationFrame = (fn) =>
        raf((t) => {
          const start = performance.now();
          fn(t);
          window.costs.push(performance.now() - start);
        });
    });
    await page.setContent(html);
    const click = (name) => page.getByRole('button', { name, exact: true }).click();
    const key = page.getByRole('group');
    const canvas = page.locator('canvas');
    const snapshot = () => canvas.evaluate((c) => c.toDataURL());
    const fits = async () =>
      assert.ok(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            document.querySelector('main').scrollWidth <= innerWidth,
        ),
      );
    await click('Dispatch two');
    assert.match(await key.innerText(), /A.*running.*Nova S.*B.*running.*Atlas 4/s);
    await click('Switch model');
    assert.match(await key.innerText(), /A.*Nova XL/s);
    await page.evaluate(() => {
      window.visits = [];
      window.hands = [];
    });
    await click('Two directions');
    await page.waitForTimeout(2280);
    const near = await page.evaluate(
      () => window.visits.filter(([x, y]) => Math.abs(x - 44) < 2 && Math.abs(y + 12) < 2).length,
    );
    assert.ok(near > 2, 'tasks visit the monocle');
    assert.ok(await page.evaluate(() => window.hands.length > 2), 'glove lifts the task');
    await fits();
    await click('Attention');
    assert.match(await key.innerText(), /waiting.*blocked/s);
    await click('Finish A');
    assert.match(await key.innerText(), /finished.*idle/s);
    await click('Refresh');
    await page.evaluate(() => {
      window.visits = [];
      window.hands = [];
    });
    await page.waitForTimeout(160);
    assert.equal(await page.evaluate(() => window.hands.length), 0);
    await click('Close A');
    assert.match(await key.innerText(), /B.*idle.*Atlas 4/s);
    await click('Finish B');
    assert.match(await key.innerText(), /B.*finished/s);
    await key.locator('button').first().click();
    assert.match(await page.locator('aside').innerText(), /Fare comparison.*1 report.*1 reply/s);
    await click('Crowded');
    assert.match(await key.innerText(), /unknown.*38 more/s);
    await fits();
    await click('Today size');
    await page.waitForTimeout(100);
    assert.equal(await canvas.evaluate((c) => c.width), width === 360 ? 320 : 160);
    await click('Enlarge');
    await page.waitForTimeout(100);
    await page.evaluate(() => (window.costs = []));
    await page.waitForTimeout(1050);
    const costs = await page.evaluate(() => window.costs.filter((n) => n > 0).sort((a, b) => a - b));
    console.log({ width, samples: costs.length, p95: costs[Math.floor(0.95 * costs.length)] });
    assert.ok(costs.length && costs[Math.floor(0.95 * costs.length)] < 40);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForTimeout(150);
    const themes = new Set();
    for (const value of ['Jade', 'Indigo', 'Copper', 'Minimal']) {
      await page.getByLabel('Orbit theme').selectOption(value);
      await page.waitForTimeout(100);
      themes.add(await snapshot());
    }
    assert.equal(themes.size, 4);
    const beforeTheme = await snapshot();
    await click('Light');
    await page.waitForTimeout(150);
    const light = await snapshot();
    assert.ok(beforeTheme !== light);
    await page.waitForTimeout(300);
    assert.ok(light === (await snapshot()));
    await fits();
    if (process.env.ORBIT_SHOT) await page.screenshot({ path: `${process.env.ORBIT_SHOT}-${width}.png` });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.waitForTimeout(200);
    await click('▶ Play tour');
    await page.locator('output').filter({ hasText: 'parallel start' }).waitFor();
    if (width === 360) {
      await page.locator('output').filter({ hasText: 'Result ← B' }).waitFor();
      assert.match(await key.innerText(), /B.*finished.*Atlas 4/s);
    }
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      window.costs = [];
    });
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => window.costs.length), 0);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
