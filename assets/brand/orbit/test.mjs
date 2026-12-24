import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
const html = execFileSync(process.execPath, ['assets/brand/orbit/build.mjs'], { encoding: 'utf8' });
const browser = await chromium.launch({
  executablePath:
    process.env.ORBIT_BIN || execFileSync('which', ['chrome-headless-shell'], { encoding: 'utf8' }).trim(),
  args: ['--disable-gpu'],
});
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: 820 },
      deviceScaleFactor: width === 390 ? 3 : 1,
      isMobile: width === 390,
      colorScheme: 'light',
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // Count and time the prototype alone, not Pulse's CSS animations.
    await page.evaluate(() => {
      window.costs = [];
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = (cb) =>
        raf((now) => {
          const start = performance.now();
          window.drew = false;
          cb(now);
          if (window.drew) window.costs.push(performance.now() - start);
        });
      const proto = CanvasRenderingContext2D.prototype,
        clear = proto.clearRect;
      proto.clearRect = function (...args) {
        window.drew = true;
        return clear.apply(this, args);
      };
    });
    await page.setContent(html);
    const snapshot = () => page.locator('canvas').evaluate((c) => c.toDataURL());
    const still = async () => {
      const before = await snapshot();
      await page.waitForTimeout(250);
      assert.equal(before === (await snapshot()), true);
    };
    await page.waitForTimeout(250);
    const before = await snapshot();
    await page.evaluate(() => (window.costs = []));
    await page.waitForTimeout(2000);
    const times = await page.evaluate(() => window.costs);
    assert.notEqual(before === (await snapshot()), true);
    assert(times.length > 5 && times.length <= 52);
    console.log(
      width,
      'draws / 2s',
      times.length,
      'p95 JS ms',
      times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)],
    );
    await page.click('#pause');
    await still();
    await page.click('#pause');
    for (const name of ['Idle', 'Waiting', 'Blocked', 'Mixed', 'Working']) {
      await page.getByRole('button', { name, exact: true }).click();
      assert.equal(await page.locator('#current svg').count(), 1);
      if (['Waiting', 'Blocked'].includes(name)) await still();
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    await still();
    assert(await page.isDisabled('#pause'));
    for (const dark of [false, true]) {
      if (dark) await page.click('#theme');
      const ratios = await page.evaluate(() => {
        const style = getComputedStyle(document.documentElement);
        function luminance(key) {
          const rgb = style
            .getPropertyValue('--' + key)
            .trim()
            .slice(1)
            .match(/../g)
            .map((x) => parseInt(x, 16) / 255);
          return rgb.reduce(
            (sum, c, i) =>
              sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4),
            0.05,
          );
        }
        return ['ink', 'accent', 'amber', 'red'].map((k) => {
          const r = luminance(k) / luminance('paper');
          return Math.max(r, 1 / r);
        });
      });
      assert(ratios.every((r) => r >= 4.5));
      console.log(
        dark ? 'dark' : 'light',
        ratios.map((r) => r.toFixed(1)),
      );
      await page.click('#size');
      await page.waitForTimeout(100);
      assert(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <= innerWidth &&
            document.querySelector('canvas').width <= 640,
        ),
      );
      await still();
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
