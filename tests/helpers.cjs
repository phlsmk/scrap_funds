'use strict';
// Shared plumbing for the browser-driven tests and the screenshot script:
// a phone-sized Chromium context wired to the mock exchange, error capture,
// and the handful of gestures the app is built around.

const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { MockExchange, DEFAULT_KEY } = require('./mock-exchange.cjs');

const VIEWPORT = { width: 390, height: 844 };
const KEYS_STORAGE = 'punt.keys.v1';
const PREFS_STORAGE = 'punt.prefs.v1';

const BTC = 'BTC_USDC-PERPETUAL';
const ETH = 'ETH_USDC-PERPETUAL';
const SOL = 'SOL_USDC-PERPETUAL';

/**
 * Chromium with the network cut at the resolver: only 127.0.0.1 can be reached,
 * so nothing gets out even if a request slipped past the mock's routing.
 */
function launchBrowser(opts = {}) {
  return chromium.launch({
    ...opts,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server', ...(opts.args || [])],
  });
}

/**
 * Open the app in a fresh, isolated browser context served by a mock exchange.
 * @param {import('playwright').Browser} browser
 * @param {string} baseUrl
 * @param {object} [o]
 * @param {MockExchange} [o.mock] a prepared mock (default: a new one)
 * @param {boolean} [o.connected] start with the mock's API key already stored (default true)
 * @param {{clientId: string, clientSecret: string}} [o.keys] stored key, when not the mock's own
 * @param {'live'|'fail'} [o.ws] behaviour of the stubbed WebSocket
 * @param {string} [o.hash] route to open, e.g. "#/m/ETH"
 * @param {object} [o.prefs] stored preferences to start with
 * @param {{width: number, height: number}} [o.viewport] screen size (default 390 x 844)
 * @param {boolean} [o.goto] set false to navigate yourself
 */
async function openApp(browser, baseUrl, o = {}) {
  const mock = o.mock || new MockExchange();
  const context = await browser.newContext({
    viewport: o.viewport || VIEWPORT,
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: o.deviceScaleFactor || 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'dark',
    reducedMotion: o.reducedMotion || 'no-preference',
  });
  context.setDefaultTimeout(o.timeout || 10000);
  await mock.install(context, { ws: o.ws || 'live' });

  // Stored state is seeded once per context, so a reload keeps whatever the app wrote since.
  const seed = {};
  if (o.connected !== false) seed[KEYS_STORAGE] = JSON.stringify(o.keys || DEFAULT_KEY);
  if (o.prefs) seed[PREFS_STORAGE] = JSON.stringify(o.prefs);
  await context.addInitScript((entries) => {
    try {
      if (localStorage.getItem('__seeded')) return;
      localStorage.setItem('__seeded', '1');
      for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v);
    } catch {
      /* storage unavailable: the test will show it */
    }
  }, seed);

  const page = await context.newPage();
  const errors = [];
  const isLocalUrl = (u) => /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u || '');
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e && e.stack ? e.stack : String(e))));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const url = (msg.location() && msg.location().url) || '';
    // Chromium reports every non-2xx or aborted fetch as a console error. Answers
    // from the mock exchange (HTTP 400 is how Deribit reports errors) and blocked
    // third-party requests are expected; a failing local resource is not.
    if (/^Failed to load resource/.test(text) && !isLocalUrl(url)) return;
    errors.push(`console.error: ${text}${url ? ' @ ' + url : ''}`);
  });
  page.on('requestfailed', (req) => {
    if (isLocalUrl(req.url())) errors.push(`request failed: ${req.url()} ${req.failure() ? req.failure().errorText : ''}`);
  });
  page.on('response', (res) => {
    if (isLocalUrl(res.url()) && res.status() >= 400) errors.push(`HTTP ${res.status()} for ${res.url()}`);
  });

  const app = {
    browser,
    context,
    page,
    mock,
    errors,
    baseUrl,
    url: (hash = '') => baseUrl + '/index.html' + hash,
    async goto(hash = '') {
      await page.goto(app.url(hash));
      await page.locator('#app nav.tabbar').waitFor();
    },
    async close() {
      await context.close();
    },
  };
  if (o.goto !== false) await app.goto(o.hash || '');
  return app;
}

/** Poll a Node-side condition (usually on the mock) until it holds. */
async function waitUntil(fn, { timeout = 8000, interval = 40, message = 'condition' } = {}) {
  const start = Date.now();
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    if (Date.now() - start > timeout) {
      throw new assert.AssertionError({ message: `Timed out after ${timeout} ms waiting for ${typeof message === 'function' ? message() : message}${last instanceof Error ? ': ' + last.message : ''}` });
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ locators

/** The tab screen currently on show. */
const screen = (page) => page.locator('main.screen:not([hidden])');
/** The market page that slides over the tabs. */
const marketPage = (page) => page.locator('.page:not(.is-leaving)');
/** The open bottom sheet. */
const sheet = (page) => page.locator('.sheet-layer:not(.is-closing) [role="dialog"]');
const tabButton = (page, label) => page.locator('nav.tabbar').getByRole('button', { name: label });

async function switchTab(page, label) {
  await tabButton(page, label).tap();
  await page.locator('main.screen:not([hidden]) .screen-title, main.screen:not([hidden]) .brand').first().waitFor();
}

/** Wait until the stored key has been accepted and the account figures are on screen. */
async function waitConnected(app) {
  await waitUntil(() => app.mock.callsTo('private/get_account_summary').some((c) => c.status === 200), { message: 'the first account summary' });
  await app.page.locator('main.screen .wallet .wallet-value .money').first().waitFor({ state: 'attached' });
}

// A masked dollar figure carries the word "Hidden" for screen readers next to its dots.
const tidy = (text) => text.replace(/\s+/g, ' ').replace(/Hidden ?(?=••••)/g, '').trim();

/** Visible text of an element with whitespace collapsed. */
async function textOf(locator) {
  return tidy(await locator.innerText());
}

/**
 * The price in a "ticking" number. Its digits sit in separate cells that are
 * hidden from assistive technology; the readable value is one visually hidden
 * text node beside them (not an aria-label, which a plain span may not carry).
 */
async function priceText(locator) {
  const read = await locator.evaluate((el) => {
    const sr = el.querySelectorAll(':scope > .sr-only');
    const cells = [...el.querySelectorAll(':scope > .digit, :scope > .sep')];
    return {
      label: el.getAttribute('aria-label'),
      spoken: sr.length === 1 ? sr[0].textContent.trim() : null,
      srCount: sr.length,
      cells: cells.map((n) => n.textContent).join(''),
      exposedCells: cells.filter((n) => n.getAttribute('aria-hidden') !== 'true').length,
    };
  });
  assert.equal(read.label, null, 'a ticking number has no aria-label');
  assert.equal(read.srCount, 1, 'a ticking number carries exactly one screen-reader text');
  assert.equal(read.exposedCells, 0, 'the digit cells are hidden from assistive technology');
  assert.equal(read.spoken, read.cells, 'the spoken price is the price on screen');
  return read.spoken;
}

/**
 * Wait until an element's visible text contains a string or matches a pattern.
 * Fails with the text that was there instead, which is what you want to read.
 */
async function expectText(locator, expected, { timeout = 8000 } = {}) {
  let last = '(nothing)';
  const hit = (text) => (typeof expected === 'string' ? text.includes(expected) : expected.test(text));
  await waitUntil(
    async () => {
      try {
        last = tidy(await locator.innerText({ timeout: 400 }));
      } catch (e) {
        last = '(' + String(e.message).split('\n')[0] + ')';
        return false;
      }
      return hit(last);
    },
    { timeout, message: () => `text ${expected} — found: "${last.slice(0, 600)}"` },
  );
  return last;
}

/** Wait until nothing matches the locator any more. */
async function expectGone(locator, { timeout = 8000, message } = {}) {
  await waitUntil(async () => (await locator.count()) === 0, { timeout, message: message || `${locator} to disappear` });
}

// ------------------------------------------------------------------ gestures

/** Type on the app's own keypad: digits, "." and "<" for backspace. */
async function typeKeys(page, text) {
  const pad = sheet(page).locator('.keypad');
  for (const ch of String(text)) {
    const name = ch === '.' ? 'Decimal point' : ch === '<' ? 'Delete' : ch;
    await pad.getByRole('button', { name, exact: true }).tap();
  }
}

async function slideGeometry(page) {
  const thumb = sheet(page).locator('.slide-thumb');
  await thumb.waitFor();
  await page.waitForFunction(() => {
    const el = document.querySelector('.sheet-layer:not(.is-closing) .slide');
    return el && !el.classList.contains('is-disabled') && !el.classList.contains('is-busy');
  });
  // the sheet may still be easing into place: wait for it to stop moving
  let box = await thumb.boundingBox();
  for (let i = 0; i < 40; i++) {
    await sleep(50);
    const next = await thumb.boundingBox();
    if (next && box && Math.abs(next.y - box.y) < 0.5 && Math.abs(next.x - box.x) < 0.5) {
      box = next;
      break;
    }
    box = next;
  }
  const track = await sheet(page).locator('.slide').boundingBox();
  return {
    startX: box.x + box.width / 2,
    y: box.y + box.height / 2,
    endX: track.x + track.width + 20, // past the end: the thumb clamps
  };
}

/**
 * Put a finger on the slide thumb, drag it along the track and keep it there.
 * The gesture stays open until the returned `release()` (the finger lifts) or
 * `cancel()` (the system takes the gesture away: a pointercancel) is called.
 */
async function slideHold(page, { fraction = 1 } = {}) {
  const g = await slideGeometry(page);
  const cdp = await page.context().newCDPSession(page);
  const end = g.startX + (g.endX - g.startX) * fraction;
  const point = (x) => [{ x: Math.round(x), y: Math.round(g.y), id: 1, radiusX: 8, radiusY: 8, force: 1 }];
  let open = true;
  const finish = async (type) => {
    if (!open) return;
    open = false;
    try {
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => {});
    }
  };
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(g.startX) });
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(g.startX + ((end - g.startX) * i) / steps) });
      await sleep(12);
    }
    // Hold still before lifting. A finger that is still moving when it lifts makes
    // Chromium start a fling, and Chromium swallows the next tap while one is running
    // (seen here as a dead "Done" button in about a third of runs with no pause).
    await sleep(Number(process.env.SLIDE_PAUSE || 150));
  } catch (e) {
    await finish('touchCancel').catch(() => {});
    throw e;
  }
  return { release: () => finish('touchEnd'), cancel: () => finish('touchCancel') };
}

/** Slide to confirm with a finger (touch pointer events, as on a phone). */
async function slideTouch(page, { fraction = 1 } = {}) {
  const finger = await slideHold(page, { fraction });
  await finger.release();
}

/** How far along its track the slide thumb sits, in CSS pixels (0 is the start). */
async function thumbOffset(page) {
  const style = (await sheet(page).locator('.slide-thumb').getAttribute('style')) || '';
  const m = /translateX\((-?[\d.]+)px\)/.exec(style);
  assert.ok(m, 'the slide thumb has a translateX position: ' + style);
  return Number(m[1]);
}

/** Slide to confirm with a mouse pointer. */
async function slideMouse(page, { fraction = 1 } = {}) {
  const g = await slideGeometry(page);
  const end = g.startX + (g.endX - g.startX) * fraction;
  await page.mouse.move(g.startX, g.y);
  await page.mouse.down();
  await page.mouse.move(end, g.y, { steps: 12 });
  await sleep(40);
  await page.mouse.up();
}

/** Confirm from the keyboard, the way someone who cannot drag would. */
async function slideKeyboard(page, key = 'Enter') {
  await slideGeometry(page);
  const thumb = sheet(page).locator('.slide-thumb');
  await thumb.focus();
  await page.keyboard.press(key);
}

// ------------------------------------------------------------------- flows

/** Open a market page by deep link and wait for its live price. */
async function openMarket(app, base) {
  await app.page.goto(app.url('#/m/' + base));
  await app.page.locator('#app nav.tabbar').waitFor();
  await marketPage(app.page).locator('.hero-price .ticking').waitFor();
}

/**
 * Let the page finish what it just rendered: a couple of frames, then a beat for
 * the effects the framework runs after paint (a sheet only starts listening for
 * Escape there). Nobody presses a key within a frame of a sheet appearing.
 */
async function settle(page) {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 120)))));
}

/** Press Escape, once the sheet on screen has had a frame to start listening for it. */
async function pressEscape(page) {
  await settle(page);
  await page.keyboard.press('Escape');
}

/** From a market page: open the ticket for one side. */
async function openTicket(page, side = 'Long') {
  await marketPage(page).locator('footer.cta').getByRole('button', { name: side, exact: true }).tap();
  await sheet(page).locator('.keypad').waitFor();
  await settle(page);
}

/**
 * Place a market order through the UI and wait for the result sheet.
 * @returns the text of the result sheet
 */
async function marketOrder(app, base, side, dollars, { slide = slideTouch, done = true } = {}) {
  const { page } = app;
  if (!(await marketPage(page).count())) await openMarket(app, base);
  await openTicket(page, side);
  await typeKeys(page, dollars);
  await slide(page);
  const result = sheet(page).locator('.result');
  await result.waitFor();
  const text = await textOf(result);
  if (done) await closeResult(page);
  return text;
}

/** From a position sheet: its "Close position" button opens the close sheet. */
async function openCloseSheet(page) {
  const pos = sheet(page);
  // the footer button says what it does; the X in the header is the one that is just "Close"
  assert.equal(await pos.locator('.sheet-head').getByRole('button', { name: 'Close', exact: true }).count(), 1);
  assert.equal(await pos.locator('.sheet-foot').getByRole('button', { name: 'Close', exact: true }).count(), 0, 'the footer button is not a second "Close"');
  await pos.locator('.sheet-foot').getByRole('button', { name: 'Close position', exact: true }).tap();
  await sheet(page).locator('.slide').waitFor();
}

/** Tap "Done" on a result sheet and wait for it to go. */
async function closeResult(page) {
  await sheet(page).getByRole('button', { name: 'Done', exact: true }).tap();
  await page.locator('.sheet-layer').waitFor({ state: 'detached' });
}

function assertNoErrors(app) {
  assert.deepEqual(app.errors, [], 'the page logged errors:\n' + app.errors.join('\n'));
  assert.deepEqual(app.mock.wsAttempts, [], 'a real WebSocket was attempted');
  // Everything the page needs is served from its own origin (the font included):
  // the only other host it may talk to is the Deribit test network.
  assert.deepEqual(app.mock.blocked, [], 'the page tried to reach a host other than its own origin and test.deribit.com');
}

module.exports = {
  VIEWPORT,
  KEYS_STORAGE,
  PREFS_STORAGE,
  BTC,
  ETH,
  SOL,
  MockExchange,
  DEFAULT_KEY,
  launchBrowser,
  openApp,
  waitUntil,
  sleep,
  screen,
  marketPage,
  sheet,
  tabButton,
  switchTab,
  waitConnected,
  textOf,
  priceText,
  expectText,
  expectGone,
  typeKeys,
  slideHold,
  slideTouch,
  thumbOffset,
  slideMouse,
  slideKeyboard,
  settle,
  pressEscape,
  openMarket,
  openTicket,
  marketOrder,
  openCloseSheet,
  closeResult,
  assertNoErrors,
};
