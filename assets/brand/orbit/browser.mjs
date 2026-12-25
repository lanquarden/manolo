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
      // Sample only the packet pass (a short radial translation before its arrowhead).
      window.packets = [];
      const translate = CanvasRenderingContext2D.prototype.translate;
      CanvasRenderingContext2D.prototype.translate = function (x, y) {
        if (x >= 38 && x <= 70 && [-5, 0, 7].includes(y)) window.packets.push({ x, y });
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
    await page.evaluate(() => (window.packets = []));
    await click('Two directions');
    await page.waitForTimeout(140);
    const first = await snapshot();
    await page.waitForTimeout(320);
    assert.ok(first !== (await snapshot()));
    const travel = await page.evaluate(() =>
      [-5, 7].map((lane) => {
        const samples = window.packets.filter((p) => p.y === lane);
        return samples.at(-1)?.x - samples[0]?.x;
      }),
    );
    assert.ok(travel[0] > 0 && travel[1] < 0, 'steer travels outward, reply inward');
    await fits();
    await click('Attention');
    assert.match(await key.innerText(), /waiting.*blocked/s);
    await click('Finish A');
    assert.match(await key.innerText(), /finished.*idle/s);
    await click('Refresh');
    await page.evaluate(() => (window.packets = []));
    await page.waitForTimeout(160);
    assert.equal(await page.evaluate(() => window.packets.length), 0);
    await click('Crowded');
    assert.match(await key.innerText(), /unknown.*38 more/s);
    await fits();
    assert.equal(await canvas.evaluate((c) => c.width), width === 360 ? 320 : 160);
    await page.evaluate(() => (window.costs = []));
    await page.waitForTimeout(1050);
    const costs = await page.evaluate(() => window.costs.filter((n) => n > 0).sort((a, b) => a - b));
    console.log({ width, samples: costs.length, p95: costs[Math.floor(0.95 * costs.length)] });
    assert.ok(costs.length && costs[Math.floor(0.95 * costs.length)] < 40);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForTimeout(150);
    const light = await snapshot();
    await click('Dark');
    await page.waitForTimeout(150);
    const dark = await snapshot();
    assert.ok(light !== dark);
    await page.waitForTimeout(300);
    assert.ok(dark === (await snapshot()));
    await fits();
    if (process.env.ORBIT_SHOT) await page.screenshot({ path: `${process.env.ORBIT_SHOT}-${width}.png` });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.waitForTimeout(200);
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
