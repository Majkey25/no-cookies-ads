import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

test('narrow popups keep the full hostname and site switch in view', async t => {
  const browser = await chromium.launch({ channel: 'chromium' });
  t.after(() => browser.close());
  // Render the shipped markup without the extension worker refreshing the fixture.
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.goto(new URL('../../popup.html', import.meta.url).href);
  await page.evaluate(() => {
    const hostname = 'w'.repeat(63) + '.example.test';
    document.querySelector('#currentSiteLabel').textContent = hostname;
    document.querySelector('#adguardStatus').textContent = hostname + ' allowlisted';
    document.querySelector('#rulesCount').textContent = '123456';
  });

  for (const width of [390, 320, 240, 800]) {
    await page.setViewportSize({ width, height: 600 });
    const layout = await page.evaluate(() => {
      const root = document.documentElement;
      const label = document.querySelector('#currentSiteLabel');
      const control = document.querySelector('#currentSiteProtection').parentElement;
      const count = document.createRange();
      count.selectNodeContents(document.querySelector('#rulesCount'));
      return {
        viewport: root.clientWidth,
        panel: document.body.offsetWidth,
        overflow: root.scrollWidth - root.clientWidth,
        countLines: count.getClientRects().length,
        gap: control.getBoundingClientRect().left - label.getBoundingClientRect().right
      };
    });
    assert.equal(layout.panel, Math.min(layout.viewport, 480), `panel width at ${width}px`);
    assert.equal(layout.overflow, 0, `horizontal scrolling at ${width}px`);
    assert.equal(layout.countLines, 1, `split rule count at ${width}px`);
    assert.ok(layout.gap > 0, `hostname overlaps the site switch at ${width}px`);
  }
});

test('popup keyboard navigation', async t => {
  const browser = await chromium.launch({ channel: 'chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 600 }, reducedMotion: 'reduce' });
  // Run the real popup scripts with a local catalog and in-memory settings.
  await page.addInitScript(() => {
    let settings;
    const filters = Array.from({ length: 12 }, (_, i) => ({ id: i + 2, name: `Filter ${i + 2}` }));
    chrome.storage = {
      local: {
        async get() {
          settings ??= ProtectionSettings.sanitizeSettings();
          return { settings: structuredClone(settings) };
        }
      },
      onChanged: { addListener() {} }
    };
    chrome.runtime = {
      getURL: () => 'data:application/json,' + encodeURIComponent(JSON.stringify({ filters })),
      async sendMessage({ type, adguard, theme }) {
        if (type === 'APPLY_ADGUARD_SETTINGS') {
          if (adguard.filter) {
            settings.adguard.filterIds = ProtectionSettings.updateFilterIds(settings.adguard.filterIds, adguard.filter);
          } else {
            Object.assign(settings.adguard, adguard);
          }
        }
        if (type === 'SET_THEME') settings.theme = theme;
        return { ok: true, settings: structuredClone(settings) };
      }
    };
  });
  await page.goto(new URL('../../popup.html', import.meta.url).href);
  const filters = page.locator('#filterList input');
  await filters.first().waitFor();

  for (const forcedColors of ['none', 'active']) {
    await t.test(`selection and keyboard focus remain distinct (forced colors: ${forcedColors})`, async () => {
      await page.emulateMedia({ forcedColors, colorScheme: 'dark' });
      await page.locator('[data-theme-value="dark"]').click();
      assert.equal(await page.locator('.theme-button:focus-visible').count(), 0);
      for (const theme of ['light', 'dark', 'system']) {
        await page.keyboard.press(theme === 'light' ? 'Shift+Tab' : 'Tab');
        await page.keyboard.press('Space');
        const selected = page.locator('.theme-button[aria-pressed="true"]:focus-visible');
        assert.equal(await selected.getAttribute('data-theme-value'), theme);
        const [width, ring, fill, otherFill] = await selected.evaluate(button => {
          const style = getComputedStyle(button);
          const other = document.querySelector('.theme-button[aria-pressed="false"]');
          return [style.outlineWidth, style.outlineColor, style.backgroundColor, getComputedStyle(other).backgroundColor];
        });
        assert.notEqual(width, '0px');
        assert.notEqual(ring, fill, `${theme} focus blends into selection`);
        assert.notEqual(fill, otherFill, `${theme} selection is invisible`);
      }
      await page.keyboard.press('Tab');
      const [thumb, track] = await page.locator('.switch input:focus-visible + span').evaluate(span =>
        [getComputedStyle(span, '::after').backgroundColor, getComputedStyle(span).backgroundColor]);
      assert.notEqual(thumb, track, 'switch position is invisible');
    });
  }

  await t.test('reverse tabbing keeps the focused filter below the sticky heading', async () => {
    await filters.last().focus();
    for (let i = await filters.count() - 2; i >= 0; i--) {
      await page.keyboard.press('Shift+Tab');
      const visible = await filters.nth(i).evaluate(input => {
        const rect = input.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return input.matches(':focus-visible') && hit === input;
      });
      assert.ok(visible, `filter ${i} is obscured`);
    }
  });

  await t.test('saving a filter keeps the keyboard on that checkbox', async () => {
    await page.locator('#filterSearch').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');
    await page.locator('#adguardStatus[data-type="success"]').waitFor();
    assert.equal(await filters.first().isChecked(), false);
    assert.equal(await filters.first().evaluate(input => input.matches(':focus-visible')), true);
    await page.keyboard.press('Tab');
    assert.equal(await filters.nth(1).evaluate(input => input.matches(':focus-visible')), true);
  });
});
