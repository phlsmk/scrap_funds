'use strict';
// End-to-end tests: the real app in a phone-sized Chromium, talking to the
// in-memory mock exchange. Nothing here touches the network.
//
//   node --test tests/e2e.test.cjs
//   E2E_CONCURRENCY=1 node --test tests/e2e.test.cjs      (one test at a time)
//   node --test --test-name-pattern="Limit order" tests/e2e.test.cjs
//
// A test marked `todo` documents a bug in the app: it is expected to fail until
// the bug named in its comment is fixed.

const { describe, it, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { serve } = require('./serve.cjs');
const h = require('./helpers.cjs');
const {
  BTC,
  ETH,
  MockExchange,
  DEFAULT_KEY,
  KEYS_STORAGE,
  PREFS_STORAGE,
  screen,
  marketPage,
  sheet,
  switchTab,
  waitConnected,
  waitUntil,
  sleep,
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
  openMarket,
  openTicket,
  marketOrder,
  openCloseSheet,
  closeResult,
} = h;

const CONCURRENCY = Math.max(1, Number(process.env.E2E_CONCURRENCY || 3));
const ARTIFACTS = process.env.E2E_ARTIFACTS || path.join(os.tmpdir(), 'punt-e2e-failures');

// ----------------------------------------------------------------- fixtures

const INSTRUMENTS = require('./fixtures/instruments_usdc_future.json').result;
const SUMMARIES = new Map(require('./fixtures/book_summary_usdc_future.json').result.map((r) => [r.instrument_name, r]));
/** What the app should list: active USDC-margined linear perpetuals. */
const LISTED = INSTRUMENTS.filter(
  (i) => i.kind === 'future' && i.settlement_period === 'perpetual' && i.instrument_type === 'linear' && i.quote_currency === 'USDC' && i.is_active !== false,
).map((i) => {
  const row = SUMMARIES.get(i.instrument_name);
  return { base: i.base_currency, instrument: i, locked: i.state !== 'open', change: row ? row.price_change : null, volumeUsd: row ? row.volume_usd || 0 : 0 };
});
const BTC_SPEC = INSTRUMENTS.find((i) => i.instrument_name === BTC);

const byVolume = (a, b) => b.volumeUsd - a.volumeUsd || a.base.localeCompare(b.base);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Day heading the Activity tab should give a fill (the browser runs in UTC). */
function dayHeading(ts, now = Date.now()) {
  const day = (t) => {
    const d = new Date(t);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  };
  const diff = Math.round((day(now) - day(ts)) / 86400000);
  if (diff === 0) return 'TODAY';
  if (diff === 1) return 'YESTERDAY';
  const d = new Date(ts);
  const year = d.getUTCFullYear() !== new Date(now).getUTCFullYear() ? ' ' + d.getUTCFullYear() : '';
  return (d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + year).toUpperCase();
}

const onStepGrid = (amount, step) => Math.abs(amount / step - Math.round(amount / step)) < 1e-6;

// ------------------------------------------------------------------ harness

let server;
let browser;
const suiteErrors = []; // every console error / page error seen in any test
let finished = 0;

/** Bases of the rows currently listed on the Markets tab, in order. */
const listedBases = (page) =>
  screen(page)
    .locator('[role="listitem"] .row-title')
    .evaluateAll((els) => els.map((el) => el.firstChild.textContent.trim()));

const stored = (page, key) => page.evaluate((k) => localStorage.getItem(k), key);

/** A BTC market at a round price, so the arithmetic in assertions is readable. */
function roundBtc(mock, mark = 50000) {
  mock.setPrice(BTC, mark, { bid: mark - 0.5, ask: mark });
  return mock;
}

/**
 * Declare one browser test. `fn` gets the app handle from `openApp`; the page
 * must not have logged a single error by the time it returns.
 * Options: `btc` (a round BTC price to start at), `prepare(mock)` (set the
 * exchange up before the page loads), `todo`, plus anything `openApp` takes.
 */
function e2e(name, options, fn) {
  if (typeof options === 'function') {
    fn = options;
    options = {};
  }
  const { todo, skip, btc, prepare, ...appOptions } = options;
  it(name, { timeout: 90000, todo, skip }, async () => {
    // the exchange is put in its starting state before the page first loads
    const mock = new MockExchange();
    if (btc) roundBtc(mock, btc);
    if (prepare) prepare(mock);
    const app = await h.openApp(browser, server.url, { ...appOptions, mock });
    try {
      await fn(app);
      h.assertNoErrors(app);
    } catch (e) {
      // keep what the screen looked like for whoever reads the failure
      // (not for a known bug: that one is expected to fail)
      if (!todo) try {
        fs.mkdirSync(ARTIFACTS, { recursive: true });
        const file = path.join(ARTIFACTS, name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80) + '.png');
        await app.page.screenshot({ path: file });
        e.message += `\n(screenshot: ${file})`;
      } catch {
        /* the page is gone */
      }
      throw e;
    } finally {
      suiteErrors.push(...app.errors.map((x) => `[${name}] ${x}`));
      finished++;
      await app.close().catch(() => {});
    }
  });
}

describe('Punt end to end', { concurrency: CONCURRENCY }, () => {
  before(async () => {
    server = await serve();
    browser = await h.launchBrowser();
  });
  after(async () => {
    if (browser) await browser.close();
    if (server) await server.close();
  });

  // ================================================================ markets

  e2e('Markets list: every active USDC perp, sorted by volume, with search, category chips, sort and paused tags', { connected: false }, async ({ page, mock }) => {
    const rows = screen(page).locator('[role="listitem"]');
    await rows.first().waitFor();

    // every active perp from the fixtures, most traded first
    assert.equal(LISTED.length, 143, 'the fixtures list 143 active USDC perps');
    const expected = [...LISTED].sort(byVolume).map((r) => r.base);
    assert.deepEqual(await listedBases(page), expected);
    assert.equal(await textOf(screen(page).locator('.section-head .count').last()), String(LISTED.length));
    assert.equal(await screen(page).locator('input[type="search"]').getAttribute('placeholder'), `Search ${LISTED.length} markets`);
    assert.match(await textOf(rows.first()), /BTC 50× Bitcoin \$44,229\.6 −1\.94%/);
    assert.match(await textOf(rows.nth(1)), /ETH 50× Ethereum \$1,422\.73 \+0\.71%/);
    assert.match(await textOf(screen(page).locator('.sort-btn')), /^volume$/i);

    // paused (state "locked") markets carry a tag instead of their leverage
    const locked = LISTED.filter((r) => r.locked).map((r) => r.base);
    assert.equal(locked.length, 25);
    const tagged = await rows.filter({ has: page.locator('.tag.warn', { hasText: 'Paused' }) }).locator('.row-title').evaluateAll((els) => els.map((el) => el.firstChild.textContent.trim()));
    assert.deepEqual([...tagged].sort(), [...locked].sort());
    const doge = rows.filter({ has: page.locator('.row-title', { hasText: /^DOGE\b/ }) });
    assert.match(await textOf(doge), /DOGE Paused Dogecoin/);
    assert.doesNotMatch(await textOf(doge), /25×/);

    // the list came over plain GETs (no preflight) and nothing private was asked for
    const methods = new Set(mock.calls.map((c) => c.method));
    assert.deepEqual([...methods].sort(), ['public/get_book_summary_by_currency', 'public/get_instruments']);
    assert.ok(mock.calls.every((c) => c.http === 'GET'));
    assert.deepEqual(mock.callsTo('public/get_instruments')[0].params, { currency: 'USDC', kind: 'future' });
    assert.deepEqual(mock.callsTo('public/get_book_summary_by_currency')[0].params, { currency: 'USDC', kind: 'future' });

    // ---- search matches symbol or name, and replaces the chips
    const search = screen(page).locator('input[type="search"]');
    await search.fill('bitc');
    await expectText(screen(page).locator('.list-head'), /^2 results/i);
    assert.deepEqual(await listedBases(page), ['BTC', 'BCH']); // "Bitcoin" and "Bitcoin Cash", by volume
    assert.equal(await screen(page).locator('.chips').count(), 0);
    await search.fill('SOL');
    await waitUntil(async () => (await listedBases(page)).includes('SOL') && !(await listedBases(page)).includes('BTC'), { message: 'the SOL search' });
    for (const base of await listedBases(page)) assert.match(base, /SOL/i, `${base} should not match "SOL"`);
    await search.fill('zzzz');
    await expectText(screen(page), 'No match');
    await expectText(screen(page), 'Nothing listed matches “zzzz”.');
    assert.equal(await rows.count(), 0);
    await screen(page).getByRole('button', { name: 'Clear search' }).tap();
    await waitUntil(async () => (await rows.count()) === LISTED.length, { message: 'the full list after clearing the search' });

    // a price far below one tick (SHIB trades near $0.000003 on a 0.01 tick) is still readable
    const shib = rows.filter({ has: page.locator('.row-title', { hasText: /^SHIB\b/ }) });
    assert.match(await textOf(shib.locator('.row-price')), /^\$0\.000003150$/);
    assert.doesNotMatch(await textOf(shib), /\$0\.00(?!\d)/);

    // ---- category chips: a labelled group of toggle buttons
    assert.equal(await screen(page).getByRole('group', { name: 'Market category' }).count(), 1);
    assert.deepEqual(await screen(page).getByRole('group', { name: 'Market category' }).getByRole('button').allInnerTexts(), ['All', 'Watchlist', 'Crypto', 'Stocks', 'Commodities', 'Pre-IPO']);
    assert.equal(await screen(page).locator('.chips [role="tab"], .chips[role="tablist"]').count(), 0);
    const chip = (name) => screen(page).locator('.chips').getByRole('button', { name, exact: true });
    assert.equal(await chip('All').getAttribute('aria-pressed'), 'true');
    for (const other of ['Watchlist', 'Crypto', 'Stocks', 'Commodities', 'Pre-IPO']) assert.equal(await chip(other).getAttribute('aria-pressed'), 'false', other);
    await chip('Commodities').tap();
    const commodities = LISTED.filter((r) => r.instrument.underlying_type === 'commodity').sort(byVolume).map((r) => r.base);
    await waitUntil(async () => (await rows.count()) === commodities.length, { message: 'the commodities filter' });
    assert.deepEqual(await listedBases(page), commodities);
    assert.equal(await chip('Commodities').getAttribute('aria-pressed'), 'true');
    assert.equal(await chip('All').getAttribute('aria-pressed'), 'false');
    // private companies are their own group, whatever the exchange files them under
    const PRIVATE = ['OPENAI', 'SPCX', 'ANT'];
    await chip('Pre-IPO').tap();
    await waitUntil(async () => (await rows.count()) === PRIVATE.length, { message: 'the pre-IPO filter' });
    assert.deepEqual([...(await listedBases(page))].sort(), [...PRIVATE].sort());
    await chip('Stocks').tap();
    const stocks = LISTED.filter((r) => /equity/.test(r.instrument.underlying_type) && !PRIVATE.includes(r.base)).map((r) => r.base);
    await waitUntil(async () => (await rows.count()) === stocks.length, { message: 'the stocks filter' });
    assert.deepEqual([...(await listedBases(page))].sort(), [...stocks].sort());
    await chip('Crypto').tap();
    // anything the exchange calls crypto, its indices included ("crypto_index": COIN50)
    const crypto = LISTED.filter((r) => /^crypto/.test(r.instrument.underlying_type)).map((r) => r.base);
    assert.ok(crypto.includes('COIN50') && crypto.includes('BTC'));
    await waitUntil(async () => (await rows.count()) === crypto.length, { message: 'the crypto filter' });
    assert.deepEqual([...(await listedBases(page))].sort(), [...crypto].sort());
    // every market is in exactly one group
    assert.equal(crypto.length + stocks.length + commodities.length + PRIVATE.length, LISTED.length);
    await chip('Watchlist').tap();
    await waitUntil(async () => (await rows.count()) === 3, { message: 'the default watchlist' });
    assert.deepEqual(await listedBases(page), ['BTC', 'ETH', 'SOL']);
    await chip('All').tap();
    await waitUntil(async () => (await rows.count()) === LISTED.length, { message: 'the full list' });

    // ---- the sort button cycles Volume -> Gainers -> Losers -> A–Z -> Volume
    const sortBtn = screen(page).locator('.sort-btn');
    const top = async (n) => (await listedBases(page)).slice(0, n);
    await sortBtn.tap();
    await expectText(sortBtn, /^gainers$/i);
    const gainers = [...LISTED].sort((a, b) => (b.change ?? -Infinity) - (a.change ?? -Infinity) || b.volumeUsd - a.volumeUsd).map((r) => r.base);
    assert.deepEqual(await top(4), gainers.slice(0, 4));
    assert.equal(gainers[0], 'WLD');
    await sortBtn.tap();
    await expectText(sortBtn, /^losers$/i);
    const losers = [...LISTED].sort((a, b) => (a.change ?? Infinity) - (b.change ?? Infinity) || b.volumeUsd - a.volumeUsd).map((r) => r.base);
    assert.deepEqual(await top(4), losers.slice(0, 4));
    assert.equal(losers[0], 'BNB');
    await sortBtn.tap();
    await expectText(sortBtn, /^a–z$/i);
    assert.deepEqual(await listedBases(page), [...LISTED].map((r) => r.base).sort((a, b) => a.localeCompare(b)));
    assert.equal(JSON.parse(await stored(page, PREFS_STORAGE)).sort, 'name', 'the sort order is remembered');
    await sortBtn.tap();
    await expectText(sortBtn, /^volume$/i);
    assert.deepEqual(await top(5), expected.slice(0, 5));
  });

  // underlying_type "crypto_index" contains "index", which must not be read as a stock index.
  e2e('Markets list: the COIN50 crypto index is listed under Crypto, not Stocks', { connected: false }, async ({ page }) => {
    const rows = screen(page).locator('[role="listitem"]');
    await rows.first().waitFor();
    await screen(page).locator('.chips').getByRole('button', { name: 'Stocks', exact: true }).tap();
    await waitUntil(async () => (await rows.count()) < LISTED.length, { message: 'the stocks filter' });
    assert.ok(!(await listedBases(page)).includes('COIN50'), 'COIN50 is shown under Stocks');
    await screen(page).locator('.chips').getByRole('button', { name: 'Crypto', exact: true }).tap();
    await waitUntil(async () => (await listedBases(page)).includes('BTC'), { message: 'the crypto filter' });
    assert.ok((await listedBases(page)).includes('COIN50'));
  });

  e2e('Markets list: a failed first load says why and "Try again" recovers', { connected: false, prepare: (m) => m.dropNext('public/get_instruments') }, async ({ page, mock }) => {
    await expectText(screen(page), 'Markets did not load');
    await expectText(screen(page), 'No connection to Deribit. Check your network.');
    assert.equal(await screen(page).locator('[role="listitem"]').count(), 0);
    mock.failNext('public/get_instruments', { code: 13028, message: 'temporarily_unavailable' });
    await screen(page).getByRole('button', { name: 'Try again' }).tap();
    await expectText(screen(page), 'Deribit is temporarily unavailable. Try again.');
    await screen(page).getByRole('button', { name: 'Try again' }).tap();
    await waitUntil(async () => (await screen(page).locator('[role="listitem"]').count()) === LISTED.length, { message: 'the list after retrying' });
    assert.equal(mock.callsTo('public/get_instruments').length, 3);
    assert.doesNotMatch(await textOf(screen(page)), /did not load/);
  });

  e2e('Market page: open by tap and by deep link, unknown market, Back to the list', { connected: false }, async (app) => {
    const { page, mock } = app;
    await screen(page).locator('[role="listitem"]').first().waitFor();

    // ---- by tap
    await screen(page).locator('[role="listitem"]').filter({ has: page.locator('.row-title', { hasText: /^ETH\b/ }) }).tap();
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#/m/ETH');
    await expectText(marketPage(page).locator('.nav-title'), 'ETH Ethereum');
    assert.equal(await priceText(marketPage(page).locator('.hero-price .ticking')), '$1,422.73');
    const stats = await expectText(marketPage(page).locator('.stats'), 'Index price $1,422.67');
    assert.match(stats, /Mark price \$1,422\.73/);
    assert.match(stats, /24h high \$1,506\.03/);
    assert.match(stats, /24h low \$1,310\.25/);
    assert.match(stats, /Max leverage 50×/);
    await expectText(marketPage(page).locator('.about'), 'Smallest order 0.0001 ETH (about $0.14). Fees 0.000% maker, 0.050% taker.');
    await marketPage(page).locator('svg path').first().waitFor({ state: 'attached' });
    // the chart asked for a day of 5-minute candles for this market
    const chart = await waitUntil(() => mock.callsTo('public/get_tradingview_chart_data')[0], { message: 'the chart request' });
    assert.equal(chart.params.instrument_name, ETH);
    assert.equal(chart.params.resolution, '5');
    assert.ok(Math.abs(chart.params.end_timestamp - chart.params.start_timestamp - 86400000) < 5, 'a 24 hour window');
    // the live price came over the (stubbed) socket subscription
    const ws = await waitUntil(() => page.evaluate(() => (window.__mockWS.sent.some((m) => m.method === 'public/subscribe') ? window.__mockWS : null)), { message: 'the ticker subscription' });
    assert.deepEqual(ws.urls, ['wss://test.deribit.com/ws/api/v2']);
    assert.deepEqual(ws.sent.find((m) => m.method === 'public/subscribe').params, { channels: [`ticker.${ETH}.100ms`] });
    // chart range buttons: a labelled group of toggle buttons, one of them pressed
    const ranges = marketPage(page).getByRole('group', { name: 'Chart range' });
    assert.deepEqual(await ranges.getByRole('button').allInnerTexts(), ['1H', '1D', '1W', '1M', '1Y']);
    assert.deepEqual(await ranges.getByRole('button').evaluateAll((els) => els.map((el) => el.getAttribute('aria-pressed'))), ['false', 'true', 'false', 'false', 'false']);
    // the star is a toggle and says so; the back arrow is not one
    assert.equal(await marketPage(page).getByRole('button', { name: 'Back', exact: true }).getAttribute('aria-pressed'), null);
    assert.equal(await marketPage(page).getByRole('button', { name: 'Watchlist', exact: true }).getAttribute('aria-pressed'), 'true'); // ETH is on the default watchlist
    await marketPage(page).locator('.ranges').getByRole('button', { name: '1W' }).tap();
    await waitUntil(async () => (await marketPage(page).locator('.ranges').getByRole('button', { name: '1W' }).getAttribute('aria-pressed')) === 'true', { message: 'the 1W range to be selected' });
    await expectText(marketPage(page).locator('.hero-sub'), 'past week');
    await waitUntil(() => mock.callsTo('public/get_tradingview_chart_data').some((c) => c.params.resolution === '60'), { message: 'hourly candles for the week range' });

    // ---- the browser Back button returns to the list
    await page.goBack();
    await expectGone(page.locator('.page'));
    assert.equal(await page.evaluate(() => location.hash), '');
    await screen(page).locator('[role="listitem"]').first().waitFor();
    await expectText(screen(page), 'Markets');

    // ---- the app's own back arrow does the same
    await screen(page).locator('[role="listitem"]').filter({ has: page.locator('.row-title', { hasText: /^SOL\b/ }) }).tap();
    await expectText(marketPage(page).locator('.nav-title'), 'SOL Solana');
    await marketPage(page).getByRole('button', { name: 'Back', exact: true }).tap();
    await expectGone(page.locator('.page'));
    assert.equal(await page.evaluate(() => location.hash), '');

    // ---- deep link (lower case works too)
    await page.goto(app.url('#/m/eth'));
    await expectText(marketPage(page).locator('.nav-title'), 'ETH Ethereum');
    assert.equal(await priceText(marketPage(page).locator('.hero-price .ticking')), '$1,422.73');
    await marketPage(page).locator('footer.cta').getByRole('button', { name: 'Long', exact: true }).waitFor();
    await page.goBack();
    await expectGone(page.locator('.page'));

    // ---- unknown market
    await page.goto(app.url('#/m/NOPE'));
    await expectText(marketPage(page), 'Market not found');
    await expectText(marketPage(page), 'NOPE is not listed as a USDC perpetual on the Deribit testnet right now.');
    assert.equal(await marketPage(page).locator('footer.cta').count(), 0, 'nothing to trade on an unknown market');
    assert.equal(mock.callsTo('public/ticker').filter((c) => /NOPE/.test(c.params.instrument_name)).length, 0, 'no price is requested for an unknown market');
    await marketPage(page).getByRole('button', { name: 'Back to markets' }).tap();
    await expectGone(page.locator('.page'));
    await screen(page).locator('[role="listitem"]').first().waitFor();
  });

  e2e('Routes: tab deep links work, and anything unrecognised lands on Markets', { connected: false }, async (app) => {
    const { page } = app;
    for (const [hash, title] of [['#/portfolio', 'Portfolio'], ['#/activity', 'Activity'], ['#/account', 'Account']]) {
      await page.goto(app.url(hash));
      await expectText(screen(page).locator('.screen-title'), title);
      assert.equal(await page.locator('nav.tabbar [aria-current="page"]').innerText().then((t) => t.trim()), title);
    }
    // Only something shaped like a ticker (A-Z, 0-9, up to 24 characters) opens a market
    // page. Anything else, a malformed escape and markup included, is the markets list.
    const dialogs = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      d.dismiss().catch(() => {});
    });
    const strange = [
      '#/nonsense',
      '#/m/',
      '#/m/%',
      '#/m/%E0%A4%A',
      '#/m/<script>',
      '#/m/<script>alert(1)</script>',
      '#/m/%3Cscript%3Ealert(1)%3C%2Fscript%3E',
      '#/m/<img src=x onerror=alert(1)>',
      '#/m/BTC-PERPETUAL',
      '#/m/BTC_USDC',
      '#/m/BTC%20',
      '#/m/' + 'A'.repeat(25),
      '#',
    ];
    for (const hash of strange) {
      await page.goto('about:blank'); // a fresh load each time, as when the link is opened from elsewhere
      await page.goto(app.url(hash));
      await screen(page).locator('.brand').waitFor();
      await screen(page).locator('[role="listitem"]').first().waitFor();
      assert.equal(await page.locator('.page').count(), 0, `${hash} should not open a market page`);
      assert.equal(await page.locator('nav.tabbar [aria-current="page"]').innerText().then((t) => t.trim()), 'Markets');
      assert.equal(await page.locator('script:not([src="js/app.js"]), img[src="x"]').count(), 0, `${hash} put markup into the page`);
      assert.doesNotMatch(await textOf(page.locator('#app')), /Market not found|<script|onerror/, `${hash} is echoed on screen`);
    }
    assert.deepEqual(dialogs, [], 'nothing from the address bar was run');
    // the same while the app is already open (a hashchange, not a load)
    for (const hash of ['#/m/%', '#/m/<script>']) {
      await page.goto(app.url('#/m/ETH'));
      await expectText(marketPage(page).locator('.nav-title'), 'ETH Ethereum');
      await page.evaluate((to) => (location.hash = to), hash);
      await expectGone(page.locator('.page'), { message: `the market page to close on ${hash}` });
      assert.equal(await page.locator('nav.tabbar [aria-current="page"]').innerText().then((t) => t.trim()), 'Markets');
    }
    // the longest ticker shape allowed is looked up like any other (and is simply not listed)
    await page.goto(app.url('#/m/' + 'a1'.repeat(12)));
    await expectText(marketPage(page), 'Market not found');
    await expectText(marketPage(page), 'A1'.repeat(12) + ' is not listed as a USDC perpetual');
    // a fresh load straight onto a tab
    await page.goto('about:blank');
    await page.goto(app.url('#/account'));
    await expectText(screen(page).locator('.screen-title'), 'Account');
    await expectText(screen(page), 'Connect to start trading');
  });

  e2e('Market page: a paused market can be watched but not traded', { connected: false, hash: '#/m/DOGE' }, async ({ page }) => {
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await expectText(marketPage(page), 'Trading in DOGE is paused on the Deribit testnet right now. You can still watch the price.');
    const paused = marketPage(page).locator('footer.cta').getByRole('button', { name: 'Trading paused' });
    await paused.waitFor();
    assert.equal(await paused.isDisabled(), true);
    assert.equal(await marketPage(page).locator('footer.cta').getByRole('button', { name: 'Long', exact: true }).count(), 0);
    assert.equal(await marketPage(page).locator('footer.cta').getByRole('button', { name: 'Short', exact: true }).count(), 0);
  });

  e2e('Market page: opened from a deep link, the back arrow shows the markets list', { connected: false, hash: '#/m/ETH' }, async ({ page }) => {
    // The tab already has a page behind it (as when a shared link is opened from
    // another site): the app's own back arrow should stay inside the app.
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await marketPage(page).getByRole('button', { name: 'Back', exact: true }).tap();
    await sleep(600);
    assert.match(await page.evaluate(() => location.href), /index\.html/, 'still inside the app');
    await screen(page).locator('[role="listitem"]').first().waitFor();
    assert.equal(await page.locator('.page').count(), 0);

    // the same from an unknown market's "Back to markets"
    await page.goto('about:blank');
    await page.goto(server.url + '/index.html#/m/NOPE');
    await expectText(marketPage(page), 'Market not found');
    await marketPage(page).getByRole('button', { name: 'Back to markets' }).tap();
    await sleep(600);
    assert.match(await page.evaluate(() => location.href), /index\.html/, 'still inside the app');
    await screen(page).locator('[role="listitem"]').first().waitFor();
    assert.equal(await page.locator('.page').count(), 0);
  });

  e2e('Watchlist: the star toggles and survives a reload', { connected: false, hash: '#/m/NVDA' }, async (app) => {
    const { page } = app;
    const star = marketPage(page).getByRole('button', { name: /watchlist/i });
    const starIs = (on) => waitUntil(async () => (await star.getAttribute('aria-pressed')) === String(on), { message: `the star to be ${on ? 'on' : 'off'}` });
    const favourites = async () => JSON.parse(await stored(page, PREFS_STORAGE)).favourites;
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await starIs(false);
    await star.tap();
    await starIs(true);
    assert.deepEqual(await favourites(), ['BTC', 'ETH', 'SOL', 'NVDA']);

    await page.reload();
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await starIs(true);

    // it is on the Watchlist chip of the list
    await page.goto(app.url(''));
    await expectGone(page.locator('.page'));
    await screen(page).locator('.chips').getByRole('button', { name: 'Watchlist' }).tap();
    await waitUntil(async () => (await screen(page).locator('[role="listitem"]').count()) === 4, { message: 'four watched markets' });
    assert.deepEqual([...(await listedBases(page))].sort(), ['BTC', 'ETH', 'NVDA', 'SOL']);

    // and comes off again
    await openMarket(app, 'NVDA');
    await starIs(true);
    await star.tap();
    await starIs(false);
    assert.deepEqual(await favourites(), ['BTC', 'ETH', 'SOL']);
    await page.reload();
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await starIs(false);

    // an emptied watchlist says so
    for (const base of ['BTC', 'ETH', 'SOL']) {
      await openMarket(app, base);
      await starIs(true);
      await star.tap();
      await starIs(false);
    }
    assert.deepEqual(await favourites(), []);
    await page.goto(app.url(''));
    await expectGone(page.locator('.page'));
    await screen(page).locator('.chips').getByRole('button', { name: 'Watchlist' }).tap();
    await expectText(screen(page), 'Your watchlist is empty');
  });

  e2e('Prices: when the socket cannot connect, the market page polls the REST ticker instead', { connected: false, ws: 'fail', hash: '#/m/BTC' }, async ({ page, mock }) => {
    const price = marketPage(page).locator('.hero-price .ticking');
    await price.waitFor();
    assert.equal(await priceText(price), '$44,229.6');
    mock.setPrice(BTC, 45000);
    await waitUntil(async () => (await priceText(price)) === '$45,000.0', { timeout: 12000, message: 'the polled price' });
    assert.ok(mock.callsTo('public/ticker').length >= 2, 'the ticker was polled over REST');
    assert.ok(mock.callsTo('public/ticker').every((c) => c.params.instrument_name === BTC && c.http === 'GET'));
    assert.equal(await marketPage(page).locator('.live-dot.is-live').count(), 0, 'not shown as streaming');
    const ws = await page.evaluate(() => window.__mockWS);
    assert.ok(ws.sockets >= 1 && ws.sent.length === 0, 'the socket was tried and never opened');
  });

  // ================================================================= ticket

  e2e('Ticket without an account: keypad, quick amounts, and connecting from the ticket', { connected: false, hash: '#/m/BTC' }, async ({ page, mock }) => {
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await openTicket(page, 'Long');
    const ticket = sheet(page);
    const amount = ticket.locator('.amount-value');
    await expectText(ticket.locator('.sheet-head'), 'Long BTC $44,228.5 · up to 50×'); // a buy trades at the best ask
    assert.equal(await textOf(amount), '$ 0');
    await expectText(ticket.locator('.amount-sub'), 'Position size in USDC');
    assert.equal(await ticket.locator('.slide').count(), 0, 'no slide control before an account is connected');
    // the two switches are labelled groups of toggle buttons
    const pressed = (group) => ticket.getByRole('group', { name: group }).getByRole('button').evaluateAll((els) => els.map((el) => [el.textContent.trim(), el.getAttribute('aria-pressed')]));
    assert.deepEqual(await pressed('Direction'), [['Long', 'true'], ['Short', 'false']]);
    assert.deepEqual(await pressed('Order type'), [['Market', 'true'], ['Limit', 'false']]);
    assert.equal(await ticket.getByRole('group', { name: 'Quick amounts' }).count(), 1);
    assert.equal(await ticket.locator('[role="radio"], [role="radiogroup"], [role="tab"], [role="tablist"]').count(), 0);

    // ---- keypad
    await typeKeys(page, '250');
    assert.equal(await textOf(amount), '$ 250');
    await expectText(ticket.locator('.amount-sub'), '≈ 0.0056 BTC'); // 250 / 44,228.5 floored to the 0.0001 lot
    await expectText(ticket.locator('.ticket-lines'), 'Margin needed Approximate $4.95'); // 0.0056 × 44,228.5 / 50
    await expectText(ticket.locator('.ticket-lines'), 'Est. fee $0.1238'); // 0.05% taker
    await typeKeys(page, '.557'); // two decimals at most
    assert.equal(await textOf(amount), '$ 250.55');
    await typeKeys(page, '.'); // a second dot is ignored
    assert.equal(await textOf(amount), '$ 250.55');
    await typeKeys(page, '<<<<<<');
    assert.equal(await textOf(amount), '$ 0');
    await expectText(ticket.locator('.amount-sub'), 'Position size in USDC');
    await typeKeys(page, '0007'); // a lone leading zero is replaced
    assert.equal(await textOf(amount), '$ 7');
    await typeKeys(page, '<.5');
    assert.equal(await textOf(amount), '$ 0.5');
    await typeKeys(page, '<<<1234567');
    assert.equal(await textOf(amount), '$ 1,234,567'); // grouped as typed

    // ---- a physical keyboard types into the keypad too
    await typeKeys(page, '<<<<<<<<<');
    assert.equal(await textOf(amount), '$ 0');
    await page.keyboard.type('12.5');
    assert.equal(await textOf(amount), '$ 12.5');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    assert.equal(await textOf(amount), '$ 12');

    // ---- quick amounts (dollar presets while there is no account)
    assert.deepEqual(await ticket.locator('.quick button').allInnerTexts(), ['$25', '$100', '$500', '$1K']);
    await ticket.locator('.quick').getByRole('button', { name: '$1K' }).tap();
    assert.equal(await textOf(amount), '$ 1,000');
    await expectText(ticket.locator('.amount-sub'), '≈ 0.0226 BTC');
    await ticket.locator('.quick').getByRole('button', { name: '$25', exact: true }).tap();
    assert.equal(await textOf(amount), '$ 25');
    await expectText(ticket.locator('.amount-sub'), '≈ 0.0005 BTC');

    // ---- switching side re-prices at the bid
    await ticket.locator('.ticket-top').getByRole('button', { name: 'Short', exact: true }).tap();
    await expectText(ticket.locator('.sheet-head'), 'Short BTC $44,228.4 · up to 50×');
    assert.deepEqual(await pressed('Direction'), [['Long', 'false'], ['Short', 'true']]);
    assert.equal(mock.calls.filter((c) => c.method.startsWith('private/')).length, 0, 'nothing private is called without a key');

    // ---- "Connect account to trade" opens the connect sheet
    await ticket.getByRole('button', { name: 'Connect account to trade' }).tap();
    const connect = sheet(page);
    await expectText(connect.locator('.sheet-head'), 'Connect Deribit testnet');
    const submit = connect.locator('.sheet-foot').getByRole('button', { name: 'Connect', exact: true });
    assert.equal(await submit.isDisabled(), true, 'needs both fields');
    await connect.locator('input[name="client-id"]').fill('nope');
    assert.equal(await submit.isDisabled(), true);
    await connect.locator('input[name="client-secret"]').fill('wrong-secret');
    assert.equal(await connect.locator('input[name="client-secret"]').getAttribute('type'), 'password');

    // ---- a refused key
    await submit.tap();
    await expectText(connect.locator('[role="alert"]'), 'Deribit did not accept those API credentials.');
    const refused = mock.callsTo('public/auth');
    assert.equal(refused.length, 1);
    assert.deepEqual(refused[0].params, { grant_type: 'client_credentials', client_id: 'nope', client_secret: 'wrong-secret' });
    assert.equal(refused[0].http, 'POST');
    assert.equal(refused[0].code, 13004);
    assert.equal(await stored(page, KEYS_STORAGE), null, 'a refused key is not stored');
    assert.equal(await submit.isDisabled(), false, 'the form can be used again');

    // ---- a good key connects and comes back to the ticket, on the side that was chosen
    await connect.locator('input[name="client-id"]').fill('  ' + DEFAULT_KEY.clientId + ' '); // pasted with spaces
    await connect.locator('input[name="client-secret"]').fill(DEFAULT_KEY.clientSecret);
    await submit.tap();
    await expectText(page.locator('.toasts'), 'Account connected');
    await expectText(sheet(page).locator('.sheet-head'), 'Short BTC');
    await sheet(page).locator('.slide').waitFor();
    await expectText(sheet(page).locator('.slide-label'), 'Enter an amount');
    assert.deepEqual(JSON.parse(await stored(page, KEYS_STORAGE)), DEFAULT_KEY);
    assert.deepEqual(mock.callsTo('public/auth')[1].params, { grant_type: 'client_credentials', client_id: DEFAULT_KEY.clientId, client_secret: DEFAULT_KEY.clientSecret });
    await expectText(sheet(page).locator('.ticket-lines'), 'Free margin $10,000.00');
    // with an account the quick amounts become shares of buying power:
    // 10,000 / (1/50 margin + 0.05% taker fee) = 487,804.87
    assert.deepEqual(await sheet(page).locator('.quick button').allInnerTexts(), ['10%', '25%', '50%', 'Max']);
    await sheet(page).locator('.quick').getByRole('button', { name: '10%' }).tap();
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 48,780.48');
    // private calls carry the bearer token and go by POST
    const summary = await waitUntil(() => mock.callsTo('private/get_account_summary').find((c) => c.status === 200), { message: 'an authorised account call' });
    assert.equal(summary.authorized, true);
    assert.equal(summary.http, 'POST');
    assert.deepEqual(summary.params, { currency: 'USDC', extended: true });
  });

  e2e('Connect: a read-only key connects with a warning and cannot place orders', { connected: false, btc: 50000 }, async (app) => {
    const { page, mock } = app;
    mock.addKey('READonly', 'ro-secret', { scope: 'account:read trade:read session:rest-ro mainaccount' });
    await screen(page).getByRole('button', { name: 'Connect account' }).tap();
    await sheet(page).locator('input[name="client-id"]').fill('READonly');
    await sheet(page).locator('input[name="client-secret"]').fill('ro-secret');
    await sheet(page).locator('input[name="client-secret"]').press('Enter'); // the form submits from the keyboard
    await expectText(page.locator('.toasts'), 'Connected, read-only');
    await expectGone(page.locator('.sheet-layer'));
    await expectText(screen(page).locator('.wallet'), '$10,000.00');

    await openMarket(app, 'BTC');
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    await slideTouch(page);
    await expectText(sheet(page).locator('.amount-sub'), 'This API key is not allowed to do that. It needs Account: read and Trade: read_write.');
    assert.equal(mock.callsTo('private/buy').length, 1);
    assert.equal(mock.callsTo('private/buy')[0].code, 13021);
    assert.equal(mock.position(BTC), null);
  });

  e2e('Connect: a stored key that may not read trades shows the account and says what is missing', {
    keys: { clientId: 'ACCTonly', clientSecret: 'acct-secret' },
    prepare: (m) => m.addKey('ACCTonly', 'acct-secret', { scope: 'account:read session:rest-ao mainaccount' }),
  }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00');
    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'This API key is not allowed to do that. It needs Account: read and Trade: read_write.');
    await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00');
    assert.ok(mock.callsTo('private/get_positions').every((c) => c.code === 13021));
    assert.doesNotMatch(await textOf(screen(page)), /Reconnect/, 'a missing permission is not a refused key');
    await switchTab(page, 'Account');
    await expectText(screen(page), 'Connected · key ACCT••••');
  });

  // ============================================================ market order

  e2e('Market long: slide by touch, exact order parameters, position on the market page, Portfolio and tab badge', { btc: 50000 }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00 $10,000.00 available to trade');
    assert.equal(await page.locator('nav.tabbar .tab-dot').count(), 0);

    await openMarket(app, 'BTC');
    await openTicket(page, 'Long');
    await expectText(sheet(page).locator('.slide-label'), 'Enter an amount');
    assert.equal(await sheet(page).locator('.slide-thumb').isDisabled(), true);
    await typeKeys(page, '1000');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.02 BTC');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');
    // the margin line switches from the local estimate to the exchange's own quote
    await expectText(sheet(page).locator('.ticket-lines'), 'Free margin $10,000.00 · needs $20.00');
    const margins = await waitUntil(() => mock.callsTo('private/get_margins').at(-1), { message: 'the margin quote' });
    assert.deepEqual(margins.params, { instrument_name: BTC, amount: 0.02, price: 50000 });
    await expectText(sheet(page).locator('.ticket-lines'), 'Est. fee $0.5000');

    // a drag that stops short does not send anything
    await slideTouch(page, { fraction: 0.5 });
    await sleep(300);
    assert.equal(mock.callsTo('private/buy').length, 0);
    assert.equal(await sheet(page).locator('.slide.is-busy').count(), 0);

    await slideTouch(page);
    const result = sheet(page).locator('.result');
    await expectText(result, 'Long 0.02 BTC');
    await expectText(result, 'Filled at $50,000.0. Worth $1,000.00.');

    // ---- exactly what was sent
    const buys = mock.callsTo('private/buy');
    assert.equal(buys.length, 1);
    const { params } = buys[0];
    assert.deepEqual(Object.keys(params).sort(), ['amount', 'instrument_name', 'label', 'type'], 'no price, no reduce_only, nothing else');
    assert.equal(params.instrument_name, BTC);
    assert.equal(params.amount, 0.02);
    assert.ok(onStepGrid(params.amount, BTC_SPEC.min_trade_amount), 'the amount is a multiple of min_trade_amount');
    assert.equal(params.type, 'market');
    assert.match(params.label, /^punt-[a-z0-9]+$/);
    assert.ok(params.label.length <= 64);
    assert.equal(buys[0].authorized, true);
    assert.equal(buys[0].http, 'POST');
    assert.equal(mock.callsTo('private/sell').length, 0);

    // ---- the position shows on the market page
    await closeResult(page);
    const card = marketPage(page).locator('.card-press');
    await expectText(card, 'LONG 0.02 BTC');
    await expectText(card, '$1,000.00 position');
    // nearly $10,000 behind a $1,000 position: no price could liquidate it
    await expectText(card, 'Entry $50,000.0 Mark $50,000.0 Est. liq. None');

    // ---- and follows the mark: +$1,000 on 0.02 BTC is +$20, on $20.40 of margin
    mock.setPrice(BTC, 51000);
    await expectText(card, '+$20.00');
    await expectText(card, '+98.04%');
    await expectText(card, 'Entry $50,000.0 Mark $51,000.0');
    await expectText(card, '$1,020.00 position');
    assert.equal(await card.locator('.pos-pnl .money').getAttribute('class').then((c) => /tone-up/.test(c)), true);

    // ---- Portfolio
    await page.goBack();
    await expectGone(page.locator('.page'));
    await expectText(screen(page).locator('.wallet'), '+$20.00 open P&L · 1 position');
    await switchTab(page, 'Portfolio');
    const row = screen(page).locator('.card-press');
    await expectText(row, 'BTC LONG 0.02 BTC · $1,020.00 +$20.00 +98.04% Entry $50,000.0 Mark $51,000.0');
    // account value = 10,000 − 0.50 fee + 20.00 open profit
    await expectText(screen(page).locator('.wallet'), 'Account value $10,019.50 +$20.00 open P&L');
    await expectText(screen(page).locator('.meter-legend'), '$9,999.10 free'); // less $20.40 of margin
    assert.equal(await textOf(screen(page).locator('.section-head .count').first()), '1');

    // ---- tab badge
    const dot = page.locator('nav.tabbar .tab-dot');
    assert.equal(await textOf(dot), '1');
    assert.equal(await dot.getAttribute('aria-label'), '1 open position');
  });

  e2e('Market long: confirm from the keyboard (Enter, then Space), with a mouse and by assistive activation; every order gets its own label', { btc: 50000 }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    assert.match(await marketOrder(app, 'BTC', 'Long', '1000', { slide: (p) => slideKeyboard(p, 'Enter') }), /Long 0\.02 BTC Filled at \$50,000\.0/);
    assert.match(await marketOrder(app, 'BTC', 'Long', '500', { slide: (p) => slideKeyboard(p, ' ') }), /Long 0\.01 BTC Filled at \$50,000\.0\. Worth \$500\.00\./);
    assert.match(await marketOrder(app, 'BTC', 'Long', '250', { slide: slideMouse }), /Long 0\.005 BTC/);
    // a screen reader or switch control activates the thumb: a click with no pointer behind it
    const assistive = async (p) => {
      await expectText(sheet(p).locator('.slide-label'), 'Slide to long BTC');
      assert.equal(await sheet(p).locator('.slide-thumb').getAttribute('aria-label'), 'Slide to long BTC');
      await sheet(p).locator('.slide-thumb').evaluate((el) => el.click());
    };
    assert.match(await marketOrder(app, 'BTC', 'Long', '100', { slide: assistive }), /Long 0\.002 BTC Filled at \$50,000\.0\. Worth \$100\.00\./);

    const buys = mock.callsTo('private/buy');
    assert.deepEqual(buys.map((c) => c.params.amount), [0.02, 0.01, 0.005, 0.002]);
    const labels = buys.map((c) => c.params.label);
    assert.equal(new Set(labels).size, 4, 'labels are unique: ' + labels.join(', '));
    for (const l of labels) assert.ok(/^punt-[a-z0-9]+$/.test(l) && l.length <= 64, l);
    assert.equal(mock.position(BTC).size, 0.037);
    await expectText(marketPage(page).locator('.card-press'), 'LONG 0.037 BTC');
  });

  e2e('Portfolio: a position keeps following the mark after its market page has been visited', { btc: 50000, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openMarket(app, 'BTC'); // streams the BTC ticker while the page is open
    await expectText(marketPage(page).locator('.card-press'), 'Entry $50,000.0 Mark $50,000.0');
    await page.goBack();
    await expectGone(page.locator('.page'));
    await switchTab(page, 'Portfolio');
    const row = screen(page).locator('.card-press');
    await expectText(row, 'Entry $50,000.0 Mark $50,000.0');
    mock.setPrice(BTC, 52000);
    // positions are polled every 3.5 s and the market list every 5 s
    await expectText(row, 'Mark $52,000.0', { timeout: 15000 });
    await expectText(row, '+$40.00');
    await expectText(screen(page).locator('.wallet'), '+$40.00 open P&L');
  });

  // ============================================================= limit order

  e2e('Limit order: edit the price on the keypad, place it, see it under Open orders, cancel it; a second one fills when the price gets there', { btc: 50000 }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openMarket(app, 'BTC');
    await openTicket(page, 'Long');
    const ticket = sheet(page);

    await ticket.locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
    const field = ticket.locator('.field');
    await expectText(field, 'Limit price $49,999.5'); // a buy starts at the bid, so it rests instead of crossing
    assert.match(await field.getAttribute('class'), /is-on/, 'the keypad now edits the price');
    await expectText(ticket.locator('.slide-label'), 'Enter an amount');
    await typeKeys(page, '<<<<<<<');
    await expectText(field, 'Limit price —');
    await typeKeys(page, '48000.55'); // BTC ticks in 0.1: one decimal only
    await expectText(field, 'Limit price $48,000.5');
    await typeKeys(page, '<<');
    await expectText(field, 'Limit price $48,000');

    await ticket.locator('button.amount').tap(); // back to the amount
    await typeKeys(page, '960');
    assert.equal(await textOf(ticket.locator('.amount-value')), '$ 960');
    await expectText(ticket.locator('.amount-sub'), '≈ 0.02 BTC'); // sized at the limit price, not the market
    await expectText(ticket.locator('.ticket-lines'), 'Est. fee $0.0000'); // maker fee is zero on BTC
    await expectText(ticket.locator('.slide-label'), 'Slide to long BTC');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Limit order placed');
    await expectText(sheet(page).locator('.result'), 'Buy 0.02 BTC at $48,000.0. It waits in Portfolio until the price gets there.');

    const buys = mock.callsTo('private/buy');
    assert.equal(buys.length, 1);
    assert.deepEqual(Object.keys(buys[0].params).sort(), ['amount', 'instrument_name', 'label', 'price', 'type']);
    assert.equal(buys[0].params.type, 'limit');
    assert.equal(buys[0].params.price, 48000);
    assert.equal(buys[0].params.amount, 0.02);
    assert.match(buys[0].params.label, /^punt-[a-z0-9]+$/);
    const orderId = mock.openOrders()[0].order_id;
    await closeResult(page);

    // ---- on the market page
    const onPage = marketPage(page).locator('.order-row');
    await expectText(onPage, 'Buy limit 0.02 BTC at $48,000.0');
    assert.equal(mock.position(BTC), null, 'nothing has traded');

    // ---- under Open orders in Portfolio; no position badge
    await page.goBack();
    await expectGone(page.locator('.page'));
    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'Open orders 1');
    const row = screen(page).locator('.order-row');
    await expectText(row, 'BTC · Buy limit 0.02 BTC at $48,000.0');
    await expectText(screen(page), 'No open positions');
    assert.equal(await page.locator('nav.tabbar .tab-dot').count(), 0);
    // margin is reserved for the resting order: 0.02 × 48,000 / 50
    await expectText(screen(page).locator('.meter-legend'), '$9,980.80 free');

    // ---- cancel it
    await row.getByRole('button', { name: 'Cancel Buy limit' }).tap();
    await expectText(page.locator('.toasts'), 'Buy limit cancelled');
    await expectGone(screen(page).locator('.order-row'));
    const cancels = mock.callsTo('private/cancel');
    assert.equal(cancels.length, 1);
    assert.deepEqual(cancels[0].params, { order_id: orderId });
    assert.deepEqual(mock.openOrders(), []);
    await expectText(screen(page).locator('.meter-legend'), '$10,000.00 free');

    // ---- a resting sell limit above the market becomes a short when the price reaches it
    await switchTab(page, 'Markets');
    await openMarket(app, 'BTC');
    await openTicket(page, 'Short');
    await sheet(page).locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
    await expectText(sheet(page).locator('.field'), 'Limit price $50,000.0'); // a sell starts at the ask
    await typeKeys(page, '<<<<<<<52000');
    await sheet(page).locator('button.amount').tap();
    await typeKeys(page, '1040');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.02 BTC');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Sell 0.02 BTC at $52,000.0.');
    assert.deepEqual(
      (({ label, ...rest }) => rest)(mock.callsTo('private/sell')[0].params),
      { instrument_name: BTC, amount: 0.02, type: 'limit', price: 52000 },
    );
    await closeResult(page);
    await expectText(marketPage(page).locator('.order-row'), 'Sell limit 0.02 BTC at $52,000.0');
    mock.setPrice(BTC, 52100);
    await expectText(marketPage(page).locator('.card-press'), 'SHORT 0.02 BTC');
    await expectText(marketPage(page).locator('.card-press'), 'Entry $52,000.0'); // filled at its own price
    await expectGone(marketPage(page).locator('.order-row'));
  });

  const SILVER = 'SILVER_USDC-PERPETUAL';
  e2e('Tick sizes: on a market that ticks in 0.005, typed limit prices and trigger prices are sent on the grid', { prepare: (m) => m.setPrice(SILVER, 42.6, { bid: 42.595, ask: 42.605 }) }, async (app) => {
    const { page, mock } = app; // the mock refuses off-tick prices (10043 / 10044), as the exchange does
    await waitConnected(app);
    await openMarket(app, 'SILVER');

    // ---- a buy limit typed between ticks is rounded down: never pay more than typed
    await openTicket(page, 'Long');
    await sheet(page).locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
    await expectText(sheet(page).locator('.field'), 'Limit price $42.595');
    await typeKeys(page, '<<<<<<41.1234'); // three decimals at most on this market
    await expectText(sheet(page).locator('.field'), 'Limit price $41.123');
    await sheet(page).locator('button.amount').tap();
    await typeKeys(page, '100');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 2.43 SILVER');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Buy 2.43 SILVER at $41.120.');
    const buy = mock.callsTo('private/buy')[0];
    assert.equal(buy.status, 200);
    assert.equal(buy.params.price, 41.12);
    assert.equal(buy.params.amount, 2.43);
    await closeResult(page);

    // ---- a sell limit is rounded up: never sell for less than typed
    await openTicket(page, 'Short');
    await sheet(page).locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
    await expectText(sheet(page).locator('.field'), 'Limit price $42.605');
    await typeKeys(page, '<<<<<<44.001');
    await sheet(page).locator('button.amount').tap();
    await typeKeys(page, '100');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 2.27 SILVER');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Sell 2.27 SILVER at $44.005.');
    const sell = mock.callsTo('private/sell')[0];
    assert.equal(sell.status, 200);
    assert.equal(sell.params.price, 44.005);
    await closeResult(page);
    await expectText(marketPage(page), 'Open orders 2');

    // ---- trigger prices: the −1% shortcut and a typed price both land on a tick
    mock.placeOrder('buy', { instrument_name: SILVER, amount: 1, type: 'market' });
    const card = marketPage(page).locator('.card-press');
    await expectText(card, 'LONG 1 SILVER', { timeout: 12000 });
    await card.tap();
    await sheet(page).getByRole('button', { name: 'Add Stop loss' }).tap();
    await sheet(page).locator('.quick').getByRole('button', { name: '−1%' }).tap();
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 42.170'); // 42.174 rounded away from the mark
    await sheet(page).locator('.sheet-foot button').tap();
    await expectText(sheet(page), 'Stop loss Closes at market when mark hits $42.170');
    await sheet(page).getByRole('button', { name: 'Add Take profit' }).tap();
    await typeKeys(page, '43.333');
    await sheet(page).locator('.sheet-foot button').tap();
    await expectText(sheet(page), 'Take profit Closes at market when mark hits $43.335');
    const triggers = mock.callsTo('private/sell').slice(1);
    assert.deepEqual(triggers.map((c) => [c.params.type, c.params.trigger_price, c.status]), [
      ['stop_market', 42.17, 200],
      ['take_market', 43.335, 200],
    ]);
  });

  e2e('Open orders: cancelling one that is already gone explains itself and the row clears', { btc: 50000, prepare: (m) => m.placeOrder('buy', { instrument_name: BTC, amount: 0.02, type: 'limit', price: 48000, label: 'punt-seed1' }) }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    const row = screen(page).locator('.order-row');
    await expectText(row, 'BTC · Buy limit 0.02 BTC at $48,000.0');
    // straight after a poll, the order is cancelled somewhere else
    const polls = mock.callsTo('private/get_open_orders_by_currency').length;
    await waitUntil(() => mock.callsTo('private/get_open_orders_by_currency').length > polls, { message: 'the next account poll' });
    await sleep(200);
    const [order] = mock.openOrders();
    mock.cancelOrder(order.order_id);
    const tappedAt = Date.now();
    await row.getByRole('button', { name: 'Cancel Buy limit' }).tap();
    await expectText(page.locator('.toasts'), 'Could not cancel');
    const shownAt = Date.now();
    await expectText(page.locator('.toasts'), 'That order is no longer open.');
    assert.match(await page.locator('.toasts .toast').getAttribute('class'), /tone-bad/);
    assert.deepEqual(mock.callsTo('private/cancel').map((c) => [c.params.order_id, c.code]), [[order.order_id, 11044]]);
    await expectGone(screen(page).locator('.order-row'));
    // bad news stays up long enough to be read (seven seconds at least), then goes by itself
    await sleep(Math.max(0, 6400 - (Date.now() - shownAt)));
    assert.equal(await page.locator('.toasts .toast').count(), 1, 'the error toast is still up after 6.4 s');
    await expectText(page.locator('.toasts'), 'That order is no longer open.');
    await expectGone(page.locator('.toasts .toast'), { timeout: 4000, message: 'the error toast to go away by itself' });
    assert.ok(Date.now() - tappedAt >= 7000, `the error toast was gone ${Date.now() - tappedAt} ms after the tap that caused it`);
  });

  // ==================================================== take profit / stop loss

  e2e('Take profit and stop loss: add both (wrong side refused locally), remove one, the take profit closes the position and the leftover stop is swept', { btc: 50000, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    await screen(page).locator('.card-press').tap();
    const pos = sheet(page);
    await expectText(pos, 'Take profit Lock in a gain automatically');
    await expectText(pos, 'Stop loss Cap the loss automatically');
    await expectText(pos.locator('.sheet-head'), 'BTC LONG 0.02 BTC · $1,000.00');
    await expectText(pos, 'Entry price $50,000.0');
    await expectText(pos, 'Margin held $20.00');

    // ---- take profit: a price below the mark is refused before anything is sent
    await pos.getByRole('button', { name: 'Add Take profit' }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Take profit · BTC Mark $50,000.0 · entry $50,000.0');
    const setBtn = sheet(page).locator('.sheet-foot button');
    await expectText(setBtn, 'Enter a trigger price');
    assert.equal(await setBtn.isDisabled(), true);
    await typeKeys(page, '49000');
    await expectText(sheet(page).locator('.amount-sub'), 'Must be above the mark price');
    await expectText(setBtn, 'Must be above the mark price');
    assert.equal(await setBtn.isDisabled(), true);
    await setBtn.tap({ force: true }).catch(() => {});
    await sleep(250);
    assert.equal(mock.callsTo('private/sell').length, 0, 'a wrong-side trigger never reaches the exchange');
    // the +2% shortcut
    await sheet(page).locator('.quick').getByRole('button', { name: '+2%' }).tap();
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 51,000.0');
    await expectText(sheet(page).locator('.amount-sub'), 'Closes the position for about +$20.00');
    await expectText(setBtn, 'Set take profit');
    await setBtn.tap();
    await expectText(page.locator('.toasts'), 'Take profit set');
    await expectText(page.locator('.toasts'), 'BTC closes when mark hits $51,000.0');
    await expectText(sheet(page), 'Take profit Closes at market when mark hits $51,000.0');
    const tp = mock.callsTo('private/sell')[0].params;
    assert.match(tp.label, /^punt-tp-[a-z0-9]+$/);
    assert.deepEqual({ ...tp, label: '' }, { instrument_name: BTC, amount: 0.02, type: 'take_market', trigger: 'mark_price', trigger_price: 51000, reduce_only: true, label: '' });

    // ---- stop loss: must be below the mark
    await sheet(page).getByRole('button', { name: 'Add Stop loss' }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Stop loss · BTC');
    await typeKeys(page, '50500');
    await expectText(sheet(page).locator('.amount-sub'), 'Must be below the mark price');
    assert.equal(await sheet(page).locator('.sheet-foot button').isDisabled(), true);
    await typeKeys(page, '<<<<<49000');
    await expectText(sheet(page).locator('.amount-sub'), 'Closes the position for about −$20.00');
    await sheet(page).locator('.sheet-foot button').tap();
    await expectText(sheet(page), 'Stop loss Closes at market when mark hits $49,000.0');
    assert.equal(mock.callsTo('private/sell').length, 2);
    const sl = mock.callsTo('private/sell')[1].params;
    assert.match(sl.label, /^punt-sl-[a-z0-9]+$/);
    assert.deepEqual({ ...sl, label: '' }, { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true, label: '' });
    await expectText(sheet(page), 'Take profit Closes at market when mark hits $51,000.0'); // both are listed
    const untriggered = mock.openOrders();
    assert.deepEqual(untriggered.map((o) => [o.order_type, o.order_state, o.price]), [
      ['take_market', 'untriggered', 'market_price'],
      ['stop_market', 'untriggered', 'market_price'],
    ]);

    // ---- remove the stop, then put a new one on
    await sheet(page).getByRole('button', { name: 'Remove Stop loss' }).tap();
    await expectText(page.locator('.toasts'), 'Stop loss removed');
    await expectText(sheet(page), 'Stop loss Cap the loss automatically');
    assert.deepEqual(mock.callsTo('private/cancel').map((c) => c.params), [{ order_id: untriggered[1].order_id }]);
    await sheet(page).getByRole('button', { name: 'Add Stop loss' }).tap();
    await sheet(page).locator('.quick').getByRole('button', { name: '−5%' }).tap();
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 47,500.0');
    await sheet(page).locator('.sheet-foot button').tap();
    await expectText(sheet(page), 'Stop loss Closes at market when mark hits $47,500.0');
    const stop = mock.openOrders().find((o) => o.order_type === 'stop_market');

    // ---- both show under Open orders
    await h.pressEscape(page);
    await expectGone(page.locator('.sheet-layer'));
    await expectText(screen(page), 'Open orders 2');
    const orders = await screen(page).locator('.order-row').allInnerTexts();
    assert.match(orders[0].replace(/\s+/g, ' '), /BTC · Take profit 0\.02 BTC when mark hits \$51,000\.0/);
    assert.match(orders[1].replace(/\s+/g, ' '), /BTC · Stop loss 0\.02 BTC when mark hits \$47,500\.0/);

    // ---- the mark runs through the take profit: the exchange closes the position...
    const cancelsBefore = mock.callsTo('private/cancel').length;
    mock.setPrice(BTC, 51200, { bid: 51200, ask: 51200.1 });
    assert.equal(mock.position(BTC), null);
    assert.deepEqual(mock.openOrders().map((o) => o.order_id), [stop.order_id], 'the stop is still resting on the exchange');
    // ...and the app, seeing a stop with no position left to protect, cancels it
    await waitUntil(() => mock.callsTo('private/cancel').length > cancelsBefore, { timeout: 12000, message: 'the orphaned stop loss to be cancelled' });
    assert.deepEqual(mock.callsTo('private/cancel').slice(cancelsBefore).map((c) => c.params), [{ order_id: stop.order_id }]);
    await expectText(screen(page), 'No open positions');
    await expectGone(screen(page).locator('.order-row'));
    await expectGone(page.locator('nav.tabbar .tab-dot'));
    assert.deepEqual(mock.openOrders(), []);
    await sleep(4000); // another poll goes by: the sweep is not repeated
    assert.equal(mock.callsTo('private/cancel').length, cancelsBefore + 1);

    // ---- the closing fill is in Activity with its realised profit: (51,200 − 50,000) × 0.02
    await switchTab(page, 'Activity');
    await expectText(screen(page).locator('[role="listitem"]').first(), 'Sold BTC 0.02 BTC at $51,200.0');
    await expectText(screen(page).locator('[role="listitem"]').first(), '+$24.00 realised');
  });

  const longWithStop = (m) => {
    m.seedPosition(BTC, 0.02, 50000);
    m.placeOrder('sell', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true, label: 'punt-sl-test1' });
  };

  e2e('Position sheet: says so when the position is closed underneath it', { btc: 50000, prepare: longWithStop }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openMarket(app, 'BTC');
    await marketPage(page).locator('.card-press').tap();
    await expectText(sheet(page), 'Stop loss Closes at market when mark hits $49,000.0');
    mock.setPrice(BTC, 48900, { bid: 48900, ask: 48900.1 }); // through the stop
    await expectText(sheet(page), 'Position closed This position is no longer open.', { timeout: 12000 });
    await closeResult(page);
    await expectGone(marketPage(page).locator('.card-press'));
  });

  e2e('Take profit: after adding to the position it is flagged as partial and can be brought up to size', {
    btc: 50000,
    prepare: (m) => {
      m.seedPosition(BTC, 0.02, 50000);
      m.placeOrder('sell', { instrument_name: BTC, amount: 0.02, type: 'take_market', trigger: 'mark_price', trigger_price: 52000, reduce_only: true, label: 'punt-tp-test1' });
      m.placeOrder('buy', { instrument_name: BTC, amount: 0.01, type: 'market' }); // the position grows to 0.03
    },
  }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    await expectText(screen(page).locator('.card-press'), 'BTC LONG 0.03 BTC');
    await screen(page).locator('.card-press').tap();
    await expectText(sheet(page), 'Take profit Partial Covers 0.02 of 0.03 BTC at $52,000.0');
    const old = mock.openOrders()[0];
    await sheet(page).getByRole('button', { name: 'Update Take profit to the full position' }).tap();
    await expectText(page.locator('.toasts'), 'Take profit updated');
    await expectText(sheet(page), 'Take profit Closes at market when mark hits $52,000.0');
    // the full-size order went in first, and only then was the old one cancelled
    const placed = mock.callsTo('private/sell');
    assert.equal(placed.length, 1);
    assert.deepEqual({ ...placed[0].params, label: '' }, { instrument_name: BTC, amount: 0.03, type: 'take_market', trigger: 'mark_price', trigger_price: 52000, reduce_only: true, label: '' });
    const cancel = mock.callsTo('private/cancel');
    assert.deepEqual(cancel.map((c) => c.params), [{ order_id: old.order_id }]);
    assert.ok(mock.calls.indexOf(placed[0]) < mock.calls.indexOf(cancel[0]), 'never unprotected in between');
    assert.deepEqual(mock.openOrders().map((o) => [o.order_type, o.amount, o.trigger_price]), [['take_market', 0.03, 52000]]);
  });

  // =================================================================== close

  const longWithBothTriggers = (m) => {
    m.setPrice(BTC, 50500, { bid: 50500, ask: 50500.1 });
    m.seedPosition(BTC, 0.02, 50000);
    m.placeOrder('sell', { instrument_name: BTC, amount: 0.02, type: 'take_market', trigger: 'mark_price', trigger_price: 52000, reduce_only: true, label: 'punt-tp-test1' });
    m.placeOrder('sell', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true, label: 'punt-sl-test1' });
  };

  e2e('Close: half, then all, by sliding; result sheets, position gone, take profit and stop loss cancelled', { prepare: longWithBothTriggers }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openMarket(app, 'BTC');
    const card = marketPage(page).locator('.card-press');
    await expectText(card, 'LONG 0.02 BTC');
    await expectText(card, '+$10.00');
    await expectText(marketPage(page), 'Open orders 2');

    // ---- 50%
    await card.tap();
    assert.deepEqual(await sheet(page).locator('.sheet-foot').getByRole('button').allInnerTexts(), ['View market', 'Close position']);
    await openCloseSheet(page);
    await expectText(sheet(page).locator('.sheet-head'), 'Close BTC Long 0.02 BTC');
    assert.equal(await sheet(page).getByRole('group', { name: 'How much to close' }).count(), 1);
    assert.deepEqual(await sheet(page).locator('.quick button').allInnerTexts(), ['25%', '50%', '75%', 'All']);
    const portion = (name) => sheet(page).locator('.quick').getByRole('button', { name, exact: true });
    assert.equal(await portion('All').getAttribute('aria-pressed'), 'true');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to close BTC');
    await expectText(sheet(page), 'Closing 0.02 BTC · $1,010.00');
    await portion('50%').tap();
    assert.equal(await portion('50%').getAttribute('aria-pressed'), 'true');
    assert.equal(await portion('All').getAttribute('aria-pressed'), 'false');
    await expectText(sheet(page), 'Closing 0.01 BTC · $505.00');
    await expectText(sheet(page), 'At about Market order $50,500.0');
    await expectText(sheet(page), 'Est. profit or loss +$5.00');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to close 50%');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Position reduced');
    await expectText(sheet(page).locator('.result'), 'Closed 0.01 BTC at $50,500.0. Realised +$5.00 before fees.');
    const sells = mock.callsTo('private/sell');
    assert.equal(sells.length, 1);
    assert.match(sells[0].params.label, /^punt-close-[a-z0-9]+$/);
    assert.ok(sells[0].params.label.length <= 64);
    assert.deepEqual({ ...sells[0].params, label: '' }, { instrument_name: BTC, amount: 0.01, type: 'market', reduce_only: true, label: '' });
    assert.equal(mock.callsTo('private/close_position').length, 0);
    const triggerIds = mock.openOrders().map((o) => o.order_id);
    assert.equal(triggerIds.length, 2);
    await closeResult(page);
    await expectText(card, 'LONG 0.01 BTC');
    await expectText(card, '+$5.00');
    await sleep(4000); // a poll goes by
    assert.equal(mock.openOrders().length, 2, 'the triggers stay while part of the position does');
    assert.equal(mock.callsTo('private/cancel').length + mock.callsTo('private/cancel_all_by_instrument').length, 0);
    assert.equal(await textOf(page.locator('nav.tabbar .tab-dot')), '1');

    // ---- all
    await card.tap();
    await sheet(page).locator('.sheet-foot').getByRole('button', { name: 'Close position', exact: true }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Close BTC Long 0.01 BTC');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to close BTC');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Position closed');
    await expectText(sheet(page).locator('.result'), 'Closed 0.01 BTC at $50,500.0. Realised +$5.00 before fees.');
    assert.deepEqual(mock.callsTo('private/close_position').map((c) => c.params), [{ instrument_name: BTC, type: 'market' }]);
    assert.equal(mock.callsTo('private/sell').length, 1, 'the whole position goes through close_position, not another sell');
    assert.equal(mock.position(BTC), null);
    // With the position gone, the take profit and stop loss this app placed are
    // cancelled one by one. Nothing else on the market is swept along with them:
    // cancel_all_by_instrument is never used.
    await waitUntil(() => mock.openOrders().length === 0, { timeout: 12000, message: 'the take profit and stop loss to be cancelled' });
    assert.deepEqual(mock.callsTo('private/cancel').map((c) => [c.params.order_id, c.status]).sort(), triggerIds.map((id) => [id, 200]).sort());
    assert.ok(mock.callsTo('private/cancel').every((c) => Object.keys(c.params).join() === 'order_id'));
    assert.equal(mock.callsTo('private/cancel_all_by_instrument').length, 0);
    assert.ok(mock.calls.indexOf(mock.callsTo('private/cancel')[0]) > mock.calls.indexOf(mock.callsTo('private/close_position')[0]), 'only once the position is gone');
    await closeResult(page);
    await sleep(4000); // another poll goes by: each leftover was cancelled exactly once
    assert.equal(mock.callsTo('private/cancel').length, 2);
    assert.equal(mock.callsTo('private/cancel_all_by_instrument').length, 0);

    // ---- nothing left anywhere
    await expectGone(marketPage(page).locator('.card-press'));
    await expectGone(marketPage(page).locator('.order-row'));
    await page.goBack();
    await expectGone(page.locator('.page'));
    await expectGone(page.locator('nav.tabbar .tab-dot'));
    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'No open positions');
    assert.equal(await screen(page).locator('.order-row').count(), 0);
    // 10,000 + 10.00 realised − 2 × 0.2525 in fees
    await expectText(screen(page).locator('.wallet'), 'Account value $10,009.50');
  });

  e2e('Position sheet: "View market" opens the market and Back returns to Portfolio', { btc: 50000, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page } = app;
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    await screen(page).locator('.card-press').tap();
    await sheet(page).getByRole('button', { name: 'View market' }).tap();
    await expectText(marketPage(page).locator('.nav-title'), 'BTC Bitcoin');
    await expectGone(page.locator('.sheet-layer'));
    assert.equal(await page.evaluate(() => location.hash), '#/m/BTC');
    // the sheet was closed first, so there is no sheet entry left in between:
    // one Back leaves the market and lands on Portfolio, with no sheet popping back up
    await page.goBack();
    await expectGone(page.locator('.page'));
    await expectText(screen(page).locator('.screen-title'), 'Portfolio');
    assert.equal(await page.evaluate(() => location.hash), '#/portfolio');
    await sleep(500);
    assert.equal(await page.locator('.sheet-layer').count(), 0);
    assert.equal(await page.evaluate(() => (history.state && history.state.sheet) || null), null);
    // and the app's own back arrow does the same from there
    await screen(page).locator('.card-press').tap();
    await sheet(page).getByRole('button', { name: 'View market' }).tap();
    await expectText(marketPage(page).locator('.nav-title'), 'BTC Bitcoin');
    await expectGone(page.locator('.sheet-layer'));
    await marketPage(page).getByRole('button', { name: 'Back', exact: true }).tap();
    await expectGone(page.locator('.page'));
    assert.equal(await page.evaluate(() => location.hash), '#/portfolio');
    assert.equal(await page.locator('.sheet-layer').count(), 0);
  });

  // =================================================================== short

  e2e('Short: sell at the bid, negative size from the exchange, profit when the price falls, loss when it rises, close by buying back', { prepare: (m) => m.setPrice(ETH, 2000, { bid: 2000, ask: 2000.2 }) }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openMarket(app, 'ETH');
    await openTicket(page, 'Short');
    await expectText(sheet(page).locator('.sheet-head'), 'Short ETH $2,000.00 · up to 50×');
    await typeKeys(page, '500');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.25 ETH');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to short ETH');
    assert.match(await sheet(page).locator('.slide').getAttribute('class'), /tone-down/);
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Short 0.25 ETH');
    // an order that opens a position is "Short ...", with nothing about reducing
    assert.equal(await textOf(sheet(page).locator('.result')), 'Short 0.25 ETH Filled at $2,000.00. Worth $500.00.');
    assert.equal(mock.callsTo('private/buy').length, 0);
    const sells = mock.callsTo('private/sell');
    assert.equal(sells.length, 1);
    assert.deepEqual(Object.keys(sells[0].params).sort(), ['amount', 'instrument_name', 'label', 'type']);
    assert.deepEqual({ ...sells[0].params, label: '' }, { instrument_name: ETH, amount: 0.25, type: 'market', label: '' });
    await closeResult(page);

    // the exchange reports a short as a negative size; the app shows it as a positive SHORT
    assert.equal(mock.position(ETH).size, -0.25);
    const card = marketPage(page).locator('.card-press');
    await expectText(card, 'SHORT 0.25 ETH');
    await expectText(card, '$500.00 position');
    assert.doesNotMatch(await textOf(card), /[-−]0\.25/);

    // ---- the price falls 5%: a short gains
    mock.setPrice(ETH, 1900, { bid: 1899.9, ask: 1900 });
    await expectText(card, '+$25.00');
    await expectText(card, 'Entry $2,000.00 Mark $1,900.00');
    assert.match(await card.locator('.pos-pnl .money').getAttribute('class'), /tone-up/);

    // ---- the price rises 5% above entry: a short loses
    mock.setPrice(ETH, 2100, { bid: 2099.9, ask: 2100 });
    await expectText(card, '−$25.00');
    assert.match(await card.locator('.pos-pnl .money').getAttribute('class'), /tone-down/);

    // ---- position sheet: for a short, a take profit belongs below the mark and a stop above
    await card.tap();
    await expectText(sheet(page).locator('.sheet-head'), 'ETH SHORT 0.25 ETH · $525.00');
    await expectText(sheet(page), '−$25.00');
    await expectText(sheet(page), '−5.00% price move');
    await sheet(page).getByRole('button', { name: 'Add Take profit' }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Take profit · ETH Mark $2,100.00 · entry $2,000.00');
    assert.deepEqual(await sheet(page).locator('.quick button').allInnerTexts(), ['−1%', '−2%', '−5%', '−10%']);
    await typeKeys(page, '2200');
    await expectText(sheet(page).locator('.amount-sub'), 'Must be below the mark price');
    await typeKeys(page, '<<<<1800');
    await expectText(sheet(page).locator('.amount-sub'), 'Closes the position for about +$50.00');
    await sheet(page).locator('.sheet-foot button').tap();
    await expectText(sheet(page), 'Take profit Closes at market when mark hits $1,800.00');
    const tp = mock.callsTo('private/buy')[0].params; // closing a short is a buy
    assert.deepEqual({ ...tp, label: '' }, { instrument_name: ETH, amount: 0.25, type: 'take_market', trigger: 'mark_price', trigger_price: 1800, reduce_only: true, label: '' });

    // ---- close it all: bought back at the ask
    await sheet(page).locator('.sheet-foot').getByRole('button', { name: 'Close position', exact: true }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Close ETH Short 0.25 ETH');
    await expectText(sheet(page), 'Est. profit or loss −$25.00');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Position closed');
    await expectText(sheet(page).locator('.result'), 'Closed 0.25 ETH at $2,100.00. Realised −$25.00 before fees.');
    assert.deepEqual(mock.callsTo('private/close_position').map((c) => c.params), [{ instrument_name: ETH, type: 'market' }]);
    assert.equal(mock.position(ETH), null);
    await closeResult(page);
    await expectGone(marketPage(page).locator('.card-press'));

    // ---- Activity: newest first, the buy-back carries the realised loss
    await page.goBack();
    await expectGone(page.locator('.page'));
    await switchTab(page, 'Activity');
    const rows = screen(page).locator('[role="listitem"]');
    await expectText(rows.first(), 'Bought ETH 0.25 ETH at $2,100.00');
    await expectText(rows.first(), '−$25.00 realised · fee $0.2625');
    await expectText(rows.nth(1), 'Sold ETH 0.25 ETH at $2,000.00');
    await expectText(rows.nth(1), '$500.00 size · fee $0.2500');
    assert.equal(await rows.count(), 2);
  });

  e2e('Netting: selling against a long reduces it, selling more than is held flips it to a short', { btc: 50000, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openMarket(app, 'BTC');
    const card = marketPage(page).locator('.card-press');
    await expectText(card, 'LONG 0.02 BTC');

    // ---- $500 short against a 0.02 long: a reduction, which needs no new margin
    await openTicket(page, 'Short');
    await typeKeys(page, '500');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.01 BTC · reduces your position');
    await expectText(sheet(page).locator('.ticket-lines'), 'needs $0.00');
    await slideTouch(page);
    await sheet(page).locator('.result').waitFor();
    // nothing was opened: it is a sale, not a short
    assert.equal(await textOf(sheet(page).locator('.result h2')), 'Sold 0.01 BTC');
    assert.equal(await textOf(sheet(page).locator('.result p')), 'Filled at $49,999.5. Worth $500.00. This reduced your position.');
    assert.equal(await sheet(page).getAttribute('aria-label'), 'Sold 0.01 BTC');
    await closeResult(page);
    await expectText(card, 'LONG 0.01 BTC');
    await expectText(card, 'Entry $50,000.0'); // reducing does not move the entry price
    assert.equal(mock.position(BTC).size, 0.01);

    // ---- $1,500 short against the remaining 0.01: through zero and out the other side
    await openTicket(page, 'Short');
    await typeKeys(page, '1500');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.03 BTC');
    assert.doesNotMatch(await textOf(sheet(page).locator('.amount-sub')), /reduces/);
    await slideTouch(page);
    await sheet(page).locator('.result').waitFor();
    // this one went through zero and opened a short
    assert.equal(await textOf(sheet(page).locator('.result h2')), 'Short 0.03 BTC');
    assert.equal(await textOf(sheet(page).locator('.result p')), 'Filled at $49,999.5. Worth $1,499.99.');
    await closeResult(page);
    await expectText(card, 'SHORT 0.02 BTC');
    await expectText(card, 'Entry $49,999.5'); // what is left was opened at the fill price
    assert.equal(mock.position(BTC).size, -0.02);
    const sells = mock.callsTo('private/sell').map((c) => c.params);
    assert.deepEqual(sells.map((p) => [p.amount, p.type, p.reduce_only]), [[0.01, 'market', undefined], [0.03, 'market', undefined]]);
    assert.equal(await textOf(page.locator('nav.tabbar .tab-dot')), '1');
  });

  // ================================================================== errors

  e2e('Errors: not enough funds shows a readable message, the slide resets and works again', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    mock.failNext('private/buy', { code: 10009, message: 'not_enough_funds' });
    await slideTouch(page);
    const sub = sheet(page).locator('.amount-sub');
    await expectText(sub, 'Not enough funds for this order.');
    assert.equal(await sub.getAttribute('role'), 'alert');
    assert.equal(await sheet(page).locator('.result').count(), 0);
    assert.equal(mock.callsTo('private/buy').length, 1);
    assert.equal(mock.position(BTC), null);

    // the control is back at the start and usable
    await waitUntil(async () => (await sheet(page).locator('.slide.is-busy').count()) === 0, { message: 'the slide to stop spinning' });
    assert.equal(await sheet(page).locator('.slide-thumb').isDisabled(), false);
    assert.match(await sheet(page).locator('.slide-thumb').getAttribute('style'), /translateX\(0px\)/);
    await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');

    // typing clears the message; the second attempt goes through
    await typeKeys(page, '<0');
    await expectText(sub, '≈ 0.02 BTC');
    assert.notEqual(await sub.getAttribute('role'), 'alert');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Long 0.02 BTC');
    assert.deepEqual(mock.callsTo('private/buy').map((c) => c.code || c.status), [10009, 200]);
    assert.equal(mock.position(BTC).size, 0.02);
  });

  e2e('Errors: an order the account cannot afford is blocked on the ticket, and refused by the exchange if sent anyway', { btc: 50000, hash: '#/m/BTC', prepare: (m) => m.setBalance(10) }, async (app) => {
    const { page, mock } = app; // $10 buys at most $500 of BTC at 50×
    await waitConnected(app);
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    await expectText(sheet(page).locator('.slide-label'), 'Not enough free margin');
    assert.equal(await sheet(page).locator('.slide-thumb').isDisabled(), true);
    await expectText(sheet(page).locator('.ticket-lines'), 'Free margin $10.00 · needs $20.00');
    await typeKeys(page, '<<<<400');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');
    // the balance drops while the ticket is open: the exchange has the last word
    mock.setBalance(1);
    await slideTouch(page);
    await expectText(sheet(page).locator('.amount-sub'), 'Not enough funds for this order.');
    assert.equal(mock.callsTo('private/buy')[0].code, 10009);
    assert.equal(mock.position(BTC), null);
  });

  e2e('Errors: a market order that finds no liquidity says "Nothing filled"; a partial fill says "Partly filled"', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);

    mock.setLiquidity(BTC, 'none');
    assert.match(await marketOrder(app, 'BTC', 'Long', '1000'), /^Nothing filled There was no one to trade with at this size on the testnet book\. Try a smaller amount or a limit order\.$/);
    assert.equal(mock.callsTo('private/buy').length, 1);
    assert.equal(mock.position(BTC), null);
    assert.equal(await marketPage(page).locator('.card-press').count(), 0);

    mock.setLiquidity(BTC, 0.5);
    assert.match(await marketOrder(app, 'BTC', 'Long', '1000'), /^Partly filled 0\.01 of 0\.02 BTC filled at \$50,000\.0\. The rest was cancelled because the book ran out\.$/);
    assert.equal(mock.callsTo('private/buy').length, 2);
    assert.equal(mock.position(BTC).size, 0.01);
    await expectText(marketPage(page).locator('.card-press'), 'LONG 0.01 BTC');
    assert.deepEqual(mock.openOrders(), [], 'the unfilled part of a market order does not rest');

    // closing into an empty book
    mock.setLiquidity(BTC, 'none');
    await marketPage(page).locator('.card-press').tap();
    await sheet(page).locator('.sheet-foot').getByRole('button', { name: 'Close position', exact: true }).tap();
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Nothing filled There was no one to trade with on the testnet book. Try again or close a smaller part.');
    await sleep(500);
    assert.equal(mock.callsTo('private/cancel_all_by_instrument').length + mock.callsTo('private/cancel').length, 0, 'nothing is cancelled while the position is still there');
    assert.equal(mock.position(BTC).size, 0.01);
  });

  e2e('Errors: the connection drops during private/buy: unknown-outcome message and no automatic re-send', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    const unknown = 'No answer from Deribit, so the order may or may not have gone through. Check Portfolio before trying again.';

    // ---- the request never arrives
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    mock.dropNext('private/buy');
    await slideTouch(page);
    await expectText(sheet(page).locator('.amount-sub'), unknown);
    await sleep(2500); // long enough for a retry to have happened, had there been one
    assert.equal(mock.callsTo('private/buy').length, 1, 'the order is not sent again on its own');
    assert.equal(mock.position(BTC), null);
    assert.equal(await sheet(page).locator('.result').count(), 0);
    assert.equal(await sheet(page).locator('.slide.is-busy').count(), 0);

    // ---- the order goes through but its answer is lost
    mock.dropNext('private/buy', { after: true });
    await typeKeys(page, '<<<<500');
    await slideTouch(page);
    await expectText(sheet(page).locator('.amount-sub'), unknown);
    await sleep(2500);
    assert.equal(mock.callsTo('private/buy').length, 2, 'still exactly one request per slide');
    assert.equal(mock.position(BTC).size, 0.01, 'the exchange did take the order');
    // the app refreshes the account straight away, so the truth is on screen
    await h.pressEscape(page);
    await expectGone(page.locator('.sheet-layer'));
    await expectText(marketPage(page).locator('.card-press'), 'LONG 0.01 BTC');
  });

  e2e('Errors: an access token that expires while polling is refreshed silently', {}, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    assert.equal(mock.callsTo('public/auth').length, 1);
    assert.equal(mock.callsTo('public/auth')[0].params.grant_type, 'client_credentials');

    const from = mock.calls.length;
    mock.expireToken();
    // two full polls succeed after the expiry
    await waitUntil(() => mock.calls.slice(from).filter((c) => c.method === 'private/get_positions' && c.status === 200).length >= 2, { timeout: 15000, message: 'polling to carry on' });
    const since = mock.calls.slice(from);
    assert.ok(since.some((c) => c.code === 13009), 'the expired token was refused');
    const auths = since.filter((c) => c.method === 'public/auth');
    assert.equal(auths.length, 1, 'exactly one extra public/auth call');
    assert.equal(auths[0].params.grant_type, 'refresh_token');
    assert.match(auths[0].params.refresh_token, /^mock-refresh-1-/);
    assert.equal(auths[0].status, 200);
    // after the refresh nothing is refused any more
    const afterRefresh = since.slice(since.indexOf(auths[0]) + 1);
    assert.equal(afterRefresh.filter((c) => c.code === 13009 && c.at > auths[0].at + 500).length, 0);

    // nothing about it on screen
    await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00');
    assert.doesNotMatch(await textOf(screen(page)), /Reconnect|session ended|Connect again/i);
    assert.equal(await page.locator('.toasts .toast').count(), 0);
    await switchTab(page, 'Account');
    await expectText(screen(page), 'Connected · key TEST••••');
  });

  e2e('Errors: a refresh token that is no longer valid falls back to the API key, still silently', {}, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    const from = mock.calls.length;
    mock.expireToken({ refresh: true });
    await waitUntil(() => mock.calls.slice(from).some((c) => c.method === 'private/get_positions' && c.status === 200), { timeout: 15000, message: 'polling to carry on' });
    const auths = mock.calls.slice(from).filter((c) => c.method === 'public/auth');
    assert.deepEqual(auths.map((c) => [c.params.grant_type, c.code || c.status]), [
      ['refresh_token', -32602],
      ['client_credentials', 200],
    ]);
    await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00');
    assert.doesNotMatch(await textOf(screen(page)), /Reconnect/);
  });

  e2e('Errors: an expired token on an order is refreshed and the order sent once more: one order, not two', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    await expectText(sheet(page).locator('.ticket-lines'), 'needs $20.00'); // the margin quote is in
    // expire the token right after a poll, so the order is the next private call
    const polls = mock.callsTo('private/get_open_orders_by_currency').length;
    await waitUntil(() => mock.callsTo('private/get_open_orders_by_currency').length > polls, { message: 'the next account poll' });
    await sleep(150);
    const from = mock.calls.length;
    mock.expireToken();
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Long 0.02 BTC');
    await expectText(sheet(page).locator('.result'), 'Filled at $50,000.0. Worth $1,000.00.');

    const buys = mock.callsTo('private/buy');
    assert.deepEqual(buys.map((c) => c.code || c.status), [13009, 200], 'refused once, then accepted');
    assert.deepEqual(buys[0].params, buys[1].params, 'the very same order, label included');
    assert.equal(mock.calls.slice(from).filter((c) => c.method === 'public/auth').length, 1);
    assert.equal(mock.trades.length, 1, 'exactly one order was created');
    assert.equal(mock.position(BTC).size, 0.02);
  });

  e2e('Errors: a stored key the exchange no longer accepts shows the reconnect state, and a new key recovers', { keys: { clientId: 'GONEkey9', clientSecret: 'whatever' } }, async (app) => {
    const { page, mock } = app;
    const wallet = screen(page).locator('.wallet');
    await expectText(wallet, 'Reconnect your account');
    await expectText(wallet, 'Deribit did not accept those API credentials.');
    await wallet.getByRole('button', { name: 'Update API key' }).waitFor();
    assert.equal(mock.callsTo('public/auth').length, 1, 'one sign-in attempt for the three parallel account calls');
    assert.equal(mock.callsTo('public/auth')[0].code, 13004);
    assert.equal(mock.calls.filter((c) => c.method.startsWith('private/')).length, 0, 'no private call goes out without a token');
    await sleep(4500);
    assert.equal(mock.callsTo('public/auth').length, 1, 'a refused key is not retried in a loop');

    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'Reconnect your account');
    await expectText(screen(page), 'Deribit did not accept those API credentials.');
    await switchTab(page, 'Activity');
    await expectText(screen(page), 'Your trades will show up here');
    await switchTab(page, 'Account');
    await expectText(screen(page), 'Not connected · key GONE••••');
    await expectText(screen(page), 'Deribit did not accept those API credentials.');

    // "Try again" asks once more
    await screen(page).getByRole('button', { name: 'Try again' }).tap();
    await waitUntil(() => mock.callsTo('public/auth').length === 2, { message: 'a second sign-in attempt' });
    await expectText(screen(page), 'Not connected');

    // "Update key" with a working one
    await screen(page).getByRole('button', { name: 'Update key' }).tap();
    assert.equal(await sheet(page).locator('input[name="client-id"]').getAttribute('placeholder'), 'Replace GONEkey9');
    await sheet(page).locator('input[name="client-id"]').fill(DEFAULT_KEY.clientId);
    await sheet(page).locator('input[name="client-secret"]').fill(DEFAULT_KEY.clientSecret);
    await sheet(page).locator('.sheet-foot').getByRole('button', { name: 'Connect', exact: true }).tap();
    await expectText(page.locator('.toasts'), 'Account connected');
    await expectGone(page.locator('.sheet-layer'));
    await expectText(screen(page), 'Connected · key TEST••••');
    await expectText(screen(page), 'Account value $10,000.00');
    assert.deepEqual(JSON.parse(await stored(page, KEYS_STORAGE)), DEFAULT_KEY);
  });

  // ================================================================ activity

  e2e('Activity: fills newest first, grouped by day, realised P&L on closing trades, older trades page in without duplicates', { btc: 50000 }, async (app) => {
    const { page, mock } = app;
    const MIN = 60000;
    const HOUR = 60 * MIN;
    // the last 24 hours: an ETH round trip and a BTC buy
    const recent = mock.addTrades([
      { instrument_name: BTC, direction: 'buy', amount: 0.02, price: 50000, ageMs: 5 * MIN },
      { instrument_name: ETH, direction: 'sell', amount: 0.5, price: 1450, ageMs: 3 * HOUR, profit_loss: 12.34, reduce_only: true },
      { instrument_name: ETH, direction: 'buy', amount: 0.5, price: 1425.32, ageMs: 9 * HOUR },
    ]);
    // 60 older ones, only in the historical store
    const older = mock.addHistoricalTrades(
      Array.from({ length: 60 }, (_, i) => ({
        instrument_name: i % 2 ? ETH : BTC,
        direction: i % 3 ? 'buy' : 'sell',
        amount: i % 2 ? 0.1 : 0.001,
        price: (i % 2 ? 1400 : 49000) + i,
        profit_loss: i % 3 ? 0 : -1.5,
        ageMs: 26 * HOUR + i * 47 * MIN,
      })),
    );
    const all = [...recent, ...older]; // newest first
    await waitConnected(app);
    await switchTab(page, 'Activity');
    const rows = screen(page).locator('[role="listitem"]');
    await rows.first().waitFor();
    const more = screen(page).getByRole('button', { name: 'Load older trades' });
    const now = Date.now();

    // ---- the recent store
    await waitUntil(async () => (await rows.count()) === 3, { message: 'the three recent fills' });
    const first = await textOf(rows.first());
    assert.match(first, /^Bought BTC 0\.02 BTC at \$50,000\.0 · \d\d:\d\d \$1,000\.00 size · fee \$0\.5000$/);
    const second = await textOf(rows.nth(1));
    assert.match(second, /^Sold ETH 0\.5 ETH at \$1,450\.00 · \d\d:\d\d \+\$12\.34 realised · fee \$0\.3625$/);
    assert.match(await rows.nth(1).locator('.row-price .money').getAttribute('class'), /tone-up/);
    assert.match(await textOf(rows.nth(2)), /^Bought ETH 0\.5 ETH at \$1,425\.32 · \d\d:\d\d \$712\.66 size/);
    const page1 = mock.callsTo('private/get_user_trades_by_currency');
    assert.deepEqual(page1[0].params, { currency: 'USDC', kind: 'future', count: 50, sorting: 'desc' });

    // ---- older trades, a page at a time
    await more.tap();
    await waitUntil(async () => (await rows.count()) === 53, { message: 'the first page of older fills' });
    await more.tap();
    await waitUntil(async () => (await rows.count()) === 63, { message: 'the rest of the older fills' });
    await expectGone(more);

    const calls = mock.callsTo('private/get_user_trades_by_currency').map((c) => c.params);
    const historical = calls.filter((p) => p.historical === true);
    assert.ok(historical.length >= 2);
    assert.ok(historical.every((p) => p.count === 50 && p.sorting === 'desc' && typeof p.end_id === 'string'), 'older pages are cursored by end_id');
    assert.ok(calls.filter((p) => !p.historical).every((p) => p.historical === undefined), 'the recent store is asked without the flag');

    // every fill exactly once, newest first
    const shown = await rows.evaluateAll((els) => els.map((el) => el.innerText.replace(/\s+/g, ' ').trim()));
    assert.equal(shown.length, all.length);
    const describe = (t) => `${t.direction === 'buy' ? 'Bought' : 'Sold'} ${t.instrument_name.split('_')[0]} ${t.amount} ${t.instrument_name.split('_')[0]} at`;
    all.forEach((t, i) => assert.ok(shown[i].startsWith(describe(t)), `row ${i}: "${shown[i]}" should start with "${describe(t)}"`));
    const realised = shown.filter((s) => /realised/.test(s)).length;
    assert.equal(realised, all.filter((t) => t.profit_loss !== 0).length, 'only closing trades show realised P&L');
    assert.match(shown[3], /^Sold BTC 0\.001 BTC at \$49,000\.0 · \d\d:\d\d −\$1\.50 realised/);

    // ---- grouped by day
    const groups = await screen(page)
      .locator('section')
      .evaluateAll((els) => els.filter((el) => el.querySelector('.activity-day')).map((el) => [el.querySelector('.activity-day').innerText.trim().toUpperCase(), el.querySelectorAll('[role="listitem"]').length]));
    const expected = [];
    for (const t of all) {
      const heading = dayHeading(t.timestamp, now);
      const last = expected[expected.length - 1];
      if (last && last[0] === heading) last[1]++;
      else expected.push([heading, 1]);
    }
    assert.deepEqual(groups, expected);
    assert.ok(groups.length >= 3, 'the fills span several days');
    assert.equal(new Set(groups.map((g) => g[0])).size, groups.length, 'each day has one heading');

    // ---- a new fill lands on top without a reload
    await switchTab(page, 'Markets');
    await marketOrder(app, 'BTC', 'Long', '500');
    await page.goBack();
    await expectGone(page.locator('.page'));
    await switchTab(page, 'Activity');
    await expectText(rows.first(), 'Bought BTC 0.01 BTC at $50,000.0');
  });

  e2e('Activity: an account with no fills says so', {}, async (app) => {
    const { page } = app;
    await waitConnected(app);
    await switchTab(page, 'Activity');
    await expectText(screen(page), 'No trades yet', { timeout: 12000 });
    await expectText(screen(page), 'Every fill on a USDC perp lands here with its price, fee and realised profit or loss.');
  });

  e2e('Activity: a failed load says why and "Try again" recovers', {}, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    mock.failNext('private/get_user_trades_by_currency', { code: 10028, message: 'too_many_requests' });
    await switchTab(page, 'Activity');
    await expectText(screen(page), 'Activity did not load');
    await expectText(screen(page), 'Too many requests. Give it a second.');
    await screen(page).getByRole('button', { name: 'Try again' }).tap();
    await expectText(screen(page), 'No trades yet');
  });

  // ================================================================= account

  e2e('Account: balances, hide balances across tabs (and after a reload), disconnect removes the key', { btc: 51000, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page, mock } = app; // long 0.02 BTC from 50,000, marked at 51,000: +$20.00 open, $20.40 margin
    await waitConnected(app);
    await switchTab(page, 'Account');
    const account = screen(page);
    await expectText(account, 'punt_tester Connected · key TEST••••');
    assert.doesNotMatch(await textOf(account), new RegExp(DEFAULT_KEY.clientSecret), 'the secret is never shown');
    await expectText(account, 'Account value $10,020.00');
    await expectText(account, 'Cash balance USDC $10,000.00');
    await expectText(account, 'Free margin $9,999.60');
    await expectText(account, 'Margin in use $20.40');
    await expectText(account, /Maintenance margin .* \$10\.20/);
    await expectText(account, 'Margin model Standard, per currency');

    // ---- hide balances
    const toggle = account.getByRole('switch', { name: /Hide balances/ });
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    await toggle.tap();
    await waitUntil(async () => (await toggle.getAttribute('aria-checked')) === 'true', { message: 'the switch to turn on' });
    await expectText(toggle, 'On');
    const dollars = /\$\d/;
    const cards = await textOf(account.locator('.card').nth(1));
    assert.doesNotMatch(cards, dollars, 'no dollar figure left on the Account tab: ' + cards);
    assert.equal(await account.locator('.card').nth(1).locator('.money.masked').count(), 5);
    // a masked figure is dots to the eye and the word "Hidden" to a screen reader
    assert.deepEqual(
      await account.locator('.card').nth(1).locator('.money.masked').first().evaluate((el) => [...el.children].map((c) => [c.className, c.getAttribute('aria-hidden'), c.textContent])),
      [['sr-only', null, 'Hidden'], ['', 'true', '••••']],
    );
    assert.equal(JSON.parse(await stored(page, PREFS_STORAGE)).hideBalances, true);

    await switchTab(page, 'Portfolio');
    await expectText(screen(page).locator('.wallet'), 'Account value •••• •••• open P&L');
    assert.doesNotMatch(await textOf(screen(page).locator('.wallet')), dollars);
    const pos = await textOf(screen(page).locator('.card-press'));
    assert.match(pos, /BTC LONG 0\.02 BTC · •••• ••••/);
    assert.match(pos, /Entry \$50,000\.0 Mark \$51,000\.0/, 'prices are not balances and stay readable');
    await screen(page).getByRole('button', { name: 'Show balances' }).waitFor();
    // its name says what it will do, so it is a plain button, not a pressed/unpressed toggle
    assert.equal(await screen(page).getByRole('button', { name: 'Show balances' }).getAttribute('aria-pressed'), null);

    await switchTab(page, 'Markets');
    assert.doesNotMatch(await textOf(screen(page).locator('.wallet')), dollars);
    await expectText(screen(page).locator('.wallet'), '•••• open P&L · 1 position');
    assert.match(await textOf(screen(page).locator('[role="listitem"]').first()), /\$51,000\.0/, 'market prices stay');

    // ---- still hidden after a reload
    await page.reload();
    await page.locator('#app nav.tabbar').waitFor();
    await waitUntil(async () => (await screen(page).locator('.wallet .money.masked').count()) >= 1, { message: 'masked figures after reload' });
    assert.doesNotMatch(await textOf(screen(page).locator('.wallet')), dollars);

    // ---- the eye on Portfolio turns them back on
    await switchTab(page, 'Portfolio');
    await screen(page).getByRole('button', { name: 'Show balances' }).tap();
    await screen(page).getByRole('button', { name: 'Hide balances' }).waitFor();
    await expectText(screen(page).locator('.wallet'), 'Account value $10,020.00 +$20.00 open P&L');
    assert.equal(JSON.parse(await stored(page, PREFS_STORAGE)).hideBalances, false);

    // ---- disconnect: asks first
    await switchTab(page, 'Account');
    await screen(page).getByRole('button', { name: 'Disconnect' }).tap();
    await screen(page).getByRole('button', { name: 'Keep connected' }).tap();
    await screen(page).getByRole('button', { name: 'Disconnect' }).waitFor();
    assert.notEqual(await stored(page, KEYS_STORAGE), null);
    await screen(page).getByRole('button', { name: 'Disconnect' }).tap();
    await screen(page).getByRole('button', { name: 'Remove key' }).tap();
    await expectText(page.locator('.toasts'), 'Disconnected');
    await expectText(page.locator('.toasts'), 'The API key was removed from this browser.');
    assert.equal(await stored(page, KEYS_STORAGE), null, 'the key is gone from localStorage');
    for (const k of await page.evaluate(() => Object.keys(localStorage))) {
      assert.doesNotMatch((await stored(page, k)) || '', new RegExp(DEFAULT_KEY.clientSecret), `${k} still holds the secret`);
    }

    // ---- logged-out state everywhere
    await expectText(screen(page), 'Connect to start trading');
    assert.equal(await screen(page).getByRole('button', { name: 'Disconnect' }).count(), 0);
    assert.doesNotMatch(await textOf(screen(page)), /punt_tester|\$10,0/);
    await expectGone(page.locator('nav.tabbar .tab-dot'));
    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'Connect to start trading');
    assert.equal(await screen(page).locator('.card-press').count(), 0);
    await switchTab(page, 'Activity');
    await expectText(screen(page), 'Your trades will show up here');
    await switchTab(page, 'Markets');
    await expectText(screen(page).locator('.wallet'), 'Trade perps with test money');

    // ---- and the account is no longer polled
    const privateCalls = () => mock.calls.filter((c) => c.method.startsWith('private/')).length;
    await sleep(600);
    const before = privateCalls();
    await sleep(4200);
    assert.equal(privateCalls(), before, 'no private call after disconnecting');

    // ---- still logged out after a reload
    await page.reload();
    await page.locator('#app nav.tabbar').waitFor();
    await expectText(screen(page).locator('.wallet'), 'Trade perps with test money');
    assert.equal(await stored(page, KEYS_STORAGE), null);
  });

  e2e('Hide balances: every dollar figure is masked inside the position, trigger and close sheets, on the ticket and on their results', { btc: 51000, prefs: { hideBalances: true }, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page, mock } = app; // long 0.02 BTC from 50,000, marked at 51,000: $1,020.00 of position, +$20.00, $20.40 margin
    const dollars = /\$\d/;
    /** Every dollar amount in the open sheet is masked; returns the "$" figures still readable (prices). */
    const masked = async (count) => {
      const figures = await sheet(page)
        .locator('.money')
        .evaluateAll((els) => els.map((el) => ({ masked: el.classList.contains('masked'), spoken: (el.querySelector('.sr-only') || {}).textContent, dots: (el.querySelector('[aria-hidden="true"]') || {}).textContent, text: el.textContent })));
      assert.equal(figures.length, count, 'dollar amounts in this sheet: ' + JSON.stringify(figures));
      for (const f of figures) assert.deepEqual(f, { masked: true, spoken: 'Hidden', dots: '••••', text: 'Hidden••••' });
      return (await textOf(sheet(page))).match(/\$[\d,]+(\.\d+)?/g) || [];
    };
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    await expectText(screen(page).locator('.card-press'), 'BTC LONG 0.02 BTC · •••• ••••'); // masked on the list

    // ---- position sheet: value, profit and margin are masked; the only "$" left are prices
    await screen(page).locator('.card-press').tap();
    await expectText(sheet(page), 'Entry price $50,000.0');
    await expectText(sheet(page).locator('.sheet-head'), '0.02 BTC · ••••');
    assert.doesNotMatch(await textOf(sheet(page).locator('.sheet-head')), dollars);
    await expectText(sheet(page), 'Margin held ••••');
    await expectText(sheet(page), '•••• +98.04% on margin · +2.00% price move');
    assert.deepEqual(await masked(3), ['$50,000.0', '$51,000.0'], 'entry and mark price only');

    // ---- trigger sheet: the projected profit is masked
    await sheet(page).getByRole('button', { name: 'Add Take profit' }).tap();
    await sheet(page).locator('.quick').getByRole('button', { name: '+2%' }).tap();
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 52,020.0');
    await expectText(sheet(page).locator('.amount-sub'), 'Closes the position for about ••••');
    assert.deepEqual(await masked(1), ['$51,000.0', '$50,000.0'], 'mark and entry price only'); // (52,020 − 50,000) × 0.02 = $40.40 stays hidden
    await sheet(page).locator('.sheet-foot button').tap();
    await expectText(page.locator('.toasts'), 'BTC closes when mark hits $52,020.0');
    assert.doesNotMatch(await textOf(page.locator('.toasts')), /40\.40/);
    await expectText(sheet(page), 'Take profit Closes at market when mark hits $52,020.0');
    assert.deepEqual(await masked(3), ['$50,000.0', '$51,000.0', '$52,020.0']);

    // ---- close sheet, and what it reports afterwards
    await openCloseSheet(page);
    await expectText(sheet(page), 'Closing 0.02 BTC · ••••');
    await expectText(sheet(page), 'Est. profit or loss ••••');
    assert.deepEqual(await masked(2), ['$51,000.0'], 'the price it would close at');
    await sheet(page).locator('.quick').getByRole('button', { name: '50%', exact: true }).tap();
    await expectText(sheet(page), 'Closing 0.01 BTC · ••••');
    assert.deepEqual(await masked(2), ['$51,000.0']);
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Position reduced');
    assert.equal(await textOf(sheet(page).locator('.result p')), 'Closed 0.01 BTC at $50,999.5. Realised •••• before fees.');
    assert.deepEqual(await masked(1), ['$50,999.5']);
    assert.equal(mock.position(BTC).size, 0.01);
    await closeResult(page);

    // ---- ticket: free margin, margin needed and fee; then the worth of the fill
    await switchTab(page, 'Markets');
    await openMarket(app, 'BTC');
    await expectText(marketPage(page).locator('.card-press'), 'LONG 0.01 BTC •••• position ••••');
    await openTicket(page, 'Long');
    await typeKeys(page, '1020');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.02 BTC');
    await expectText(sheet(page).locator('.ticket-lines'), 'Free margin •••• · needs ••••');
    await expectText(sheet(page).locator('.ticket-lines'), 'Est. fee ••••');
    assert.deepEqual(await masked(3), ['$51,000.0'], 'the price in the header'); // what was typed ("$ 1,020") is the person's own input
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Long 0.02 BTC');
    assert.equal(await textOf(sheet(page).locator('.result p')), 'Filled at $51,000.0. Worth ••••.');
    assert.deepEqual(await masked(1), ['$51,000.0']);
  });

  // ====================================================== sheets and history

  e2e('Sheets: browser Back closes a sheet without leaving the page; Escape, the X and the backdrop close it too', { connected: false }, async (app) => {
    const { page } = app;
    await screen(page).locator('[role="listitem"]').first().waitFor();
    await openMarket(app, 'BTC');
    const assertOnMarket = async (how) => {
      await expectGone(page.locator('.sheet-layer'), { message: `the sheet to close (${how})` });
      assert.equal(await page.evaluate(() => location.hash), '#/m/BTC');
      await marketPage(page).locator('footer.cta').getByRole('button', { name: 'Long', exact: true }).waitFor();
    };

    // ---- Back: an open sheet owns exactly one history entry, marked with a token of its own
    const hist = () => page.evaluate(() => ({ length: history.length, sheet: (history.state && history.state.sheet) || null }));
    const closed = await hist();
    assert.equal(closed.sheet, null);
    await openTicket(page, 'Long');
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('sheet-open')), true);
    const first = await hist();
    assert.equal(first.length, closed.length + 1);
    assert.equal(typeof first.sheet, 'string');
    assert.ok(first.sheet.length > 0);
    await page.goBack();
    await assertOnMarket('Back');
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('sheet-open')), false);
    assert.equal((await hist()).sheet, null);

    // ---- Forward lands on the closed sheet's entry: nothing reopens and the app steps off it
    await page.goForward();
    await sleep(600);
    assert.equal(await page.locator('.sheet-layer').count(), 0, 'Forward does not bring the sheet back');
    await assertOnMarket('Forward');
    assert.equal((await hist()).sheet, null, 'the leftover sheet entry was stepped off');

    // ---- the next sheet gets a new token
    await openTicket(page, 'Long');
    const second = await hist();
    assert.equal(typeof second.sheet, 'string');
    assert.notEqual(second.sheet, first.sheet);
    assert.equal(second.length, closed.length + 1);
    await page.goBack();
    await assertOnMarket('Back again');

    // ---- Escape
    await openTicket(page, 'Short');
    await h.pressEscape(page);
    await assertOnMarket('Escape');

    // ---- Escape twice in the same breath closes the sheet once and goes no further back
    await openTicket(page, 'Short');
    await h.settle(page);
    await page.evaluate(() => {
      for (let i = 0; i < 2; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await assertOnMarket('Escape twice');
    await sleep(500);
    assert.equal(await page.evaluate(() => location.hash), '#/m/BTC', 'the second Escape did not leave the market page');
    assert.equal(await marketPage(page).count(), 1);

    // ---- the X in the header
    await openTicket(page, 'Long');
    await sheet(page).locator('.sheet-head').getByRole('button', { name: 'Close', exact: true }).tap();
    await assertOnMarket('X');

    // ---- the backdrop
    await openTicket(page, 'Long');
    await page.touchscreen.tap(195, 30);
    await assertOnMarket('backdrop');

    // ---- Back through two stacked sheets (ticket -> connect) closes them, not the page
    await openTicket(page, 'Long');
    const stacked = await hist();
    await sheet(page).getByRole('button', { name: 'Connect account to trade' }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Connect Deribit testnet');
    assert.deepEqual(await hist(), stacked, 'a sheet that replaces another shares its history entry');
    await page.goBack();
    await assertOnMarket('Back through two sheets');

    // ---- Back once more now leaves the market page, as it should
    await page.goBack();
    await expectGone(page.locator('.page'));
    await screen(page).locator('[role="listitem"]').first().waitFor();

    // ---- a sheet opened from a tab: Back closes it and stays on the tab
    await screen(page).getByRole('button', { name: 'Connect account' }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Connect Deribit testnet');
    await page.goBack();
    await expectGone(page.locator('.sheet-layer'));
    assert.match(await page.evaluate(() => location.href), /index\.html$/);
    await expectText(screen(page).locator('.wallet'), 'Trade perps with test money');
  });

  e2e('Sheets: a sheet opened after reloading with one open still closes on the first try', { connected: false, hash: '#/m/BTC' }, async (app) => {
    const { page } = app;
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await openTicket(page, 'Long');
    await page.reload(); // e.g. pull-to-refresh, or the phone restoring a discarded tab
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    assert.equal(await page.locator('.sheet-layer').count(), 0, 'the sheet is not restored');
    await openTicket(page, 'Long');
    await sheet(page).locator('.sheet-head').getByRole('button', { name: 'Close', exact: true }).tap();
    await sleep(700);
    assert.equal(await page.locator('.sheet-layer').count(), 0, 'one tap on the X closes the sheet');
  });

  e2e('Slide: activating it twice sends one order', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);

    // ---- Enter pressed twice while the first request is still in flight
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    mock.delayNext('private/buy', 700);
    await slideKeyboard(page, 'Enter');
    await page.keyboard.press('Enter').catch(() => {});
    await page.keyboard.press(' ').catch(() => {});
    await waitUntil(async () => (await sheet(page).locator('.slide.is-busy').count()) === 1 || (await sheet(page).locator('.result').count()) === 1, { message: 'the busy slide' });
    await expectText(sheet(page).locator('.result'), 'Long 0.02 BTC');
    assert.equal(mock.callsTo('private/buy').length, 1);
    await closeResult(page);

    // ---- two activations in the very same tick, before the control can re-render
    await openTicket(page, 'Long');
    await typeKeys(page, '500');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');
    mock.delayNext('private/buy', 400);
    await sheet(page).locator('.slide-thumb').evaluate((el) => {
      for (let i = 0; i < 2; i++) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    await expectText(sheet(page).locator('.result'), 'Long 0.01 BTC');
    await sleep(600);
    assert.equal(mock.callsTo('private/buy').length, 2, 'one order per confirmation');
    await closeResult(page);

    // ---- a drag followed at once by the keyboard
    await openTicket(page, 'Long');
    await typeKeys(page, '250');
    mock.delayNext('private/buy', 500);
    await slideMouse(page);
    await page.keyboard.press('Enter').catch(() => {});
    await expectText(sheet(page).locator('.result'), 'Long 0.005 BTC');
    await sleep(400);
    assert.equal(mock.callsTo('private/buy').length, 3);
    assert.equal(mock.trades.length, 3);
    assert.equal(mock.position(BTC).size, 0.035);
  });

  // ===================================================== ticket: sizing and fees

  // An order against a position held the other way only reduces it. That needs no
  // new margin, so it must go through even with nothing free, and it is reported
  // as what it was: a sale or a purchase, not a new short or long.
  for (const c of [
    { held: 0.02, side: 'Short', other: 'Long', verb: 'short', word: 'Sold', method: 'private/sell', quotes: { bid: 50000, ask: 50000.5 }, tag: 'LONG' },
    { held: -0.02, side: 'Long', other: 'Short', verb: 'long', word: 'Bought', method: 'private/buy', quotes: { bid: 49999.5, ask: 50000 }, tag: 'SHORT' },
  ]) {
    e2e(`Netting: with no free margin at all, a ${c.side.toLowerCase()} that only reduces the position is allowed, and its result is titled "${c.word} …"`, {
      hash: '#/m/BTC',
      prepare: (m) => {
        m.setPrice(BTC, 50000, c.quotes);
        m.seedPosition(BTC, c.held, 50000);
        m.setBalance(20); // exactly the margin the position ties up: nothing is free
      },
    }, async (app) => {
      const { page, mock } = app;
      await waitConnected(app);
      const card = marketPage(page).locator('.card-press');
      await expectText(card, `${c.tag} 0.02 BTC`);

      // ---- adding to the position is out of reach
      await openTicket(page, c.other);
      const ticket = sheet(page);
      await expectText(ticket.locator('.ticket-lines'), 'Free margin $0.00');
      assert.deepEqual(await ticket.locator('.quick button').allInnerTexts(), ['$25', '$100', '$500', '$1K'], 'no buying power, so no percentages');
      await typeKeys(page, '500');
      await expectText(ticket.locator('.slide-label'), 'Not enough free margin');
      assert.equal(await ticket.locator('.slide-thumb').isDisabled(), true);
      assert.doesNotMatch(await textOf(ticket.locator('.amount-sub')), /reduces/);

      // ---- the same $500 the other way only reduces: no margin needed, nothing blocks it
      await ticket.locator('.ticket-top').getByRole('button', { name: c.side, exact: true }).tap();
      await expectText(ticket.locator('.amount-sub'), '≈ 0.01 BTC · reduces your position');
      await expectText(ticket.locator('.ticket-lines'), 'Free margin $0.00 · needs $0.00');
      await expectText(ticket.locator('.slide-label'), `Slide to ${c.verb} BTC`);
      assert.equal(await ticket.locator('.slide-thumb').isDisabled(), false);
      await sleep(900); // the exchange's own margin quote for the order arrives: still nothing needed
      await expectText(ticket.locator('.ticket-lines'), 'Free margin $0.00 · needs $0.00');
      assert.equal(await ticket.locator('.slide-thumb').isDisabled(), false);
      await slideTouch(page);
      const result = sheet(page).locator('.result');
      await result.waitFor();
      assert.equal(await textOf(result.locator('h2')), `${c.word} 0.01 BTC`);
      assert.equal(await textOf(result.locator('p')), 'Filled at $50,000.0. Worth $500.00. This reduced your position.');
      assert.equal(await sheet(page).getAttribute('aria-label'), `${c.word} 0.01 BTC`);
      const sent = mock.callsTo(c.method);
      assert.equal(sent.length, 1);
      assert.deepEqual({ ...sent[0].params, label: '' }, { instrument_name: BTC, amount: 0.01, type: 'market', label: '' });
      assert.equal(sent[0].status, 200);
      await closeResult(page);
      await expectText(card, `${c.tag} 0.01 BTC`);
      assert.equal(Math.abs(mock.position(BTC).size), 0.01);

      // ---- more than is held would open a position the other way: that part needs margin again
      await openTicket(page, c.side);
      await typeKeys(page, '5000');
      await expectText(sheet(page).locator('.amount-sub'), '≈ 0.1 BTC');
      assert.doesNotMatch(await textOf(sheet(page).locator('.amount-sub')), /reduces/);
      await expectText(sheet(page).locator('.slide-label'), 'Not enough free margin');
      assert.equal(await sheet(page).locator('.slide-thumb').isDisabled(), true);

      // ---- exactly what is left closes it out, and is still a plain sale / purchase
      await typeKeys(page, '<<<<500');
      await expectText(sheet(page).locator('.amount-sub'), '≈ 0.01 BTC · reduces your position');
      await expectText(sheet(page).locator('.slide-label'), `Slide to ${c.verb} BTC`);
      await slideTouch(page);
      await sheet(page).locator('.result').waitFor();
      assert.equal(await textOf(sheet(page).locator('.result')), `${c.word} 0.01 BTC Filled at $50,000.0. Worth $500.00. This reduced your position.`);
      assert.equal(mock.callsTo(c.method).length, 2);
      assert.equal(mock.callsTo(c.method === 'private/sell' ? 'private/buy' : 'private/sell').length, 0);
      assert.equal(mock.position(BTC), null);
      await closeResult(page);
      await expectGone(card);
    });
  }

  e2e('Market order: a stray best bid or ask outside the tradable band does not size the order (the mark does); one on the edge of the band still counts', {
    hash: '#/m/BTC',
    // the only quotes on the book are far away from a mark of 50,000 (band: 48,500 to 51,500)
    prepare: (m) => m.setPrice(BTC, 50000, { bid: 10, ask: 90000 }),
  }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    const ticker = mock.handle('public/ticker', { instrument_name: BTC }).body.result;
    assert.deepEqual([ticker.best_bid_price, ticker.min_price, ticker.max_price, ticker.best_ask_price], [10, 48500, 51500, 90000]);
    mock.clearCalls();

    // ---- long: sized at the mark, not at the 90,000 ask (which would give 0.0111 BTC)
    await openTicket(page, 'Long');
    const ticket = sheet(page);
    await expectText(ticket.locator('.sheet-head'), 'Long BTC $50,000.0 · up to 50×');
    await typeKeys(page, '1000');
    assert.equal(await expectText(ticket.locator('.amount-sub'), '≈ 0.02 BTC'), '≈ 0.02 BTC');
    await expectText(ticket.locator('.ticket-lines'), 'Free margin $10,000.00 · needs $20.00');
    await expectText(ticket.locator('.ticket-lines'), 'Est. fee $0.5000');
    const quote = await waitUntil(() => mock.callsTo('private/get_margins').at(-1), { message: 'the margin quote' });
    assert.deepEqual(quote.params, { instrument_name: BTC, amount: 0.02, price: 50000 });

    // ---- short: sized at the mark, not at the 10 bid (which would give 100 BTC and "not enough margin")
    await ticket.locator('.ticket-top').getByRole('button', { name: 'Short', exact: true }).tap();
    await expectText(ticket.locator('.sheet-head'), 'Short BTC $50,000.0 · up to 50×');
    assert.equal(await textOf(ticket.locator('.amount-sub')), '≈ 0.02 BTC');
    await expectText(ticket.locator('.slide-label'), 'Slide to short BTC');
    await slideTouch(page);
    // nothing sits inside the band, so the exchange has no one to match the order with
    await expectText(sheet(page).locator('.result'), 'Nothing filled');
    const sells = mock.callsTo('private/sell');
    assert.equal(sells.length, 1);
    assert.deepEqual({ ...sells[0].params, label: '' }, { instrument_name: BTC, amount: 0.02, type: 'market', label: '' });
    await closeResult(page);

    // ---- quotes exactly on the edges of the band are tradable, and are used again
    mock.setPrice(BTC, 50000, { bid: 48500, ask: 51500 });
    await openTicket(page, 'Long');
    await expectText(sheet(page).locator('.sheet-head'), 'Long BTC $51,500.0 · up to 50×');
    await typeKeys(page, '1030');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.02 BTC');
    await sheet(page).locator('.ticket-top').getByRole('button', { name: 'Short', exact: true }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Short BTC $48,500.0 · up to 50×');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.0212 BTC'); // 1,030 / 48,500

    // ---- one tick beyond either edge and the mark takes over again (the ticket is open, the price streams in)
    mock.setPrice(BTC, 50000, { bid: 48499.9, ask: 51500.1 });
    await expectText(sheet(page).locator('.sheet-head'), 'Short BTC $50,000.0 · up to 50×');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.0206 BTC'); // 1,030 / 50,000
    await sheet(page).locator('.ticket-top').getByRole('button', { name: 'Long', exact: true }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Long BTC $50,000.0 · up to 50×');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.0206 BTC');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Nothing filled');
    assert.deepEqual(mock.callsTo('private/buy').map((c) => [c.params.amount, c.params.type]), [[0.0206, 'market']]);
    assert.equal(mock.position(BTC), null);
  });

  const COIN50 = 'COIN50_USDC-PERPETUAL';
  e2e('Limit order: the price starts on the passive side of the book; a limit that crosses the book is quoted the taker fee, a resting one the maker fee', {
    hash: '#/m/BTC',
    prepare: (m) => {
      m.setPrice(BTC, 50000, { bid: 49990, ask: 50000 });
      m.setPrice(COIN50, 200, { bid: 199.99, ask: 200 }); // a market whose maker fee is not zero
    },
  }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    const field = () => sheet(page).locator('.field');
    const lines = () => sheet(page).locator('.ticket-lines');
    const limit = () => sheet(page).locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
    const setLimit = async (price) => {
      await field().tap();
      await typeKeys(page, '<<<<<<<<<' + price);
    };

    // ---- long: starts at the best bid, where it would wait as a maker
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    await expectText(lines(), 'Est. fee $0.5000'); // a market order always pays the taker's 0.05%
    await limit();
    await expectText(field(), 'Limit price $49,990.0'); // with the tick's one decimal
    assert.match(await field().getAttribute('class'), /is-on/);
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.02 BTC');
    await expectText(lines(), 'Est. fee $0.0000'); // BTC makers pay nothing
    // one tick under the ask still rests
    await setLimit('49999.9');
    await expectText(field(), 'Limit price $49,999.9');
    await expectText(lines(), 'Est. fee $0.0000');
    // at the ask it trades at once: taker fee on 0.02 × 50,000
    await setLimit('50000');
    await expectText(field(), 'Limit price $50,000');
    await expectText(lines(), 'Est. fee $0.5000');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');
    await slideTouch(page);
    // it did cross: filled in full straight away, and the exchange charged exactly the fee that was shown
    assert.equal(await textOf(sheet(page).locator('.result')), 'Long 0.02 BTC Filled at $50,000.0. Worth $1,000.00.');
    assert.deepEqual({ ...mock.callsTo('private/buy')[0].params, label: '' }, { instrument_name: BTC, amount: 0.02, type: 'limit', price: 50000, label: '' });
    assert.deepEqual(mock.trades.map((t) => [t.liquidity, t.fee]), [['T', 0.5]]);
    await closeResult(page);

    // ---- short: starts at the best ask; at or under the bid it crosses
    await openTicket(page, 'Short');
    await limit();
    await expectText(field(), 'Limit price $50,000.0');
    await sheet(page).locator('button.amount').tap();
    await typeKeys(page, '1000');
    await expectText(lines(), 'Est. fee $0.0000');
    await setLimit('49990.1'); // one tick over the bid still rests
    await expectText(field(), 'Limit price $49,990.1');
    await expectText(lines(), 'Est. fee $0.0000');
    await setLimit('49990');
    await expectText(lines(), 'Est. fee $0.4999'); // at the bid: 0.02 × 49,990 × 0.05%
    await setLimit('49000');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 0.0204 BTC');
    await expectText(lines(), 'Est. fee $0.4998'); // 0.0204 × 49,000 × 0.05%
    await h.pressEscape(page);
    await expectGone(page.locator('.sheet-layer'));

    // ---- a market with a maker fee: 0.015% resting, 0.035% crossing or at market
    await openMarket(app, 'COIN50');
    await expectText(marketPage(page).locator('.about'), 'Fees 0.015% maker, 0.035% taker.');
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    await expectText(sheet(page).locator('.amount-sub'), '≈ 5 COIN50');
    await expectText(lines(), 'Est. fee $0.3500'); // market: 5 × 200 × 0.035%
    await limit();
    await expectText(field(), 'Limit price $199.99'); // two decimals, as the 0.01 tick
    await expectText(lines(), 'Est. fee $0.1500'); // resting: 5 × 199.99 × 0.015%
    await setLimit('200');
    await expectText(lines(), 'Est. fee $0.3500'); // crossing
    await setLimit('199.99');
    await expectText(lines(), 'Est. fee $0.1500');
    assert.equal(mock.callsTo('private/buy').length, 1, 'nothing more was sent');
  });

  e2e('Ticket: "Max" is 97% of buying power and comes down by itself when the exchange asks for more margin than is free', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openTicket(page, 'Long');
    const ticket = sheet(page);
    const quick = (name) => ticket.locator('.quick').getByRole('button', { name, exact: true }).tap();
    // $10,000 free; each dollar of position costs 1/50 in margin plus 0.05% in fees
    const power = 10000 / (1 / 50 + 0.0005);
    const usd = (v) => '$ ' + (Math.floor(v * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    assert.deepEqual(await ticket.locator('.quick button').allInnerTexts(), ['10%', '25%', '50%', 'Max']);
    await quick('50%');
    assert.equal(await textOf(ticket.locator('.amount-value')), usd(power * 0.5));
    assert.equal(usd(power * 0.5), '$ 243,902.43');
    await quick('Max');
    assert.equal(await textOf(ticket.locator('.amount-value')), '$ 473,170.73'); // 97%: room for the price to move
    await expectText(ticket.locator('.amount-sub'), '≈ 9.4634 BTC');
    await expectText(ticket.locator('.ticket-lines'), 'Free margin $10,000.00 · needs $9,463.40');
    await expectText(ticket.locator('.slide-label'), 'Slide to long BTC');
    await sleep(1200); // the quote agrees with the estimate, so the amount stays where it is
    assert.equal(await textOf(ticket.locator('.amount-value')), '$ 473,170.73');

    // ---- the exchange now wants 25% more margin than 1/leverage at this size
    mock.setMarginQuote(BTC, 1.25);
    await quick('25%');
    await quick('Max');
    // 9.4634 BTC would need $11,829.25; the amount is scaled to what 97% of the free margin carries
    const reduced = Math.floor(473170.73 * ((10000 * 0.97) / 11829.25) * 100) / 100;
    await waitUntil(async () => (await textOf(ticket.locator('.amount-value'))) !== '$ 473,170.73', { message: 'Max to come down' });
    assert.equal(await textOf(ticket.locator('.amount-value')), usd(reduced));
    await expectText(ticket.locator('.amount-sub'), '≈ 7.76 BTC');
    await expectText(ticket.locator('.ticket-lines'), 'Free margin $10,000.00 · needs $9,700.00');
    await expectText(ticket.locator('.slide-label'), 'Slide to long BTC');
    assert.equal(await ticket.locator('.slide-thumb').isDisabled(), false);
    await sleep(1200); // and it settles there
    assert.equal(await textOf(ticket.locator('.amount-value')), usd(reduced));

    // ---- an amount typed by hand is never changed: it is refused instead
    await typeKeys(page, '<<<<<<<<<<<<450000');
    assert.equal(await textOf(ticket.locator('.amount-value')), '$ 450,000');
    await expectText(ticket.locator('.ticket-lines'), 'needs $11,250.00');
    await expectText(ticket.locator('.slide-label'), 'Not enough free margin');
    await sleep(800);
    assert.equal(await textOf(ticket.locator('.amount-value')), '$ 450,000');
    assert.equal(mock.callsTo('private/buy').length, 0);
  });

  e2e('Ticket: while an order is being sent, the keypad, a physical keyboard, the quick amounts and the side and type switches do nothing', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openTicket(page, 'Long');
    const ticket = sheet(page);
    await typeKeys(page, '1000');
    await expectText(ticket.locator('.slide-label'), 'Slide to long BTC');
    mock.delayNext('private/buy', 3500);
    await slideKeyboard(page, 'Enter');
    await ticket.locator('.slide.is-busy').waitFor();
    await waitUntil(() => mock.held('private/buy') === 1, { message: 'the order to be on its way' });

    // ---- everything is poked while the request is out
    await typeKeys(page, '5<.');
    await page.keyboard.type('77');
    await page.keyboard.press('Backspace');
    await ticket.locator('.quick').getByRole('button', { name: '10%', exact: true }).tap();
    await ticket.locator('.ticket-top').getByRole('button', { name: 'Short', exact: true }).tap();
    await ticket.locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
    await h.settle(page);
    assert.equal(mock.held('private/buy'), 1, 'the order was still on its way while all of that was tapped');
    assert.equal(await textOf(ticket.locator('.amount-value')), '$ 1,000');
    await expectText(ticket.locator('.sheet-head'), 'Long BTC');
    const pressed = (group) => ticket.getByRole('group', { name: group }).getByRole('button').evaluateAll((els) => els.map((el) => [el.textContent.trim(), el.getAttribute('aria-pressed')]));
    assert.deepEqual(await pressed('Direction'), [['Long', 'true'], ['Short', 'false']]);
    assert.deepEqual(await pressed('Order type'), [['Market', 'true'], ['Limit', 'false']]);
    assert.equal(await ticket.locator('.field').count(), 0, 'no limit price field appeared');
    assert.equal(await ticket.locator('.slide-thumb').isDisabled(), true);

    // ---- and the result is the order that was sent
    assert.equal(await expectText(sheet(page).locator('.result'), 'Long 0.02 BTC'), 'Long 0.02 BTC Filled at $50,000.0. Worth $1,000.00.');
    const buys = mock.callsTo('private/buy');
    assert.equal(buys.length, 1);
    assert.deepEqual({ ...buys[0].params, label: '' }, { instrument_name: BTC, amount: 0.02, type: 'market', label: '' });
    assert.equal(mock.callsTo('private/sell').length, 0);
    await closeResult(page);

    // ---- the ticket works normally again afterwards
    await openTicket(page, 'Long');
    await typeKeys(page, '5');
    await page.keyboard.type('00');
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 500');
    await sheet(page).locator('.ticket-top').getByRole('button', { name: 'Short', exact: true }).tap();
    await expectText(sheet(page).locator('.sheet-head'), 'Short BTC');
  });

  e2e('Ticket: dismissed while the order is on its way, the outcome arrives as a toast: a fill, then a refusal', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    const toasts = page.locator('.toasts');

    // ---- a fill, with the ticket closed by Escape meanwhile
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    mock.delayNext('private/buy', 2500);
    await slideTouch(page);
    await sheet(page).locator('.slide.is-busy').waitFor();
    await waitUntil(() => mock.held('private/buy') === 1, { message: 'the order to be on its way' });
    await h.pressEscape(page);
    await expectGone(page.locator('.sheet-layer'));
    assert.equal(mock.held('private/buy'), 1, 'the ticket was gone before the answer came');
    assert.equal(await toasts.locator('.toast').count(), 0);
    await expectText(toasts, 'Order filled');
    assert.equal(await textOf(toasts.locator('.toast')), 'Order filled BTC long');
    assert.match(await toasts.locator('.toast').getAttribute('class'), /tone-good/);
    assert.equal(await page.locator('.sheet-layer').count(), 0, 'no result sheet pops up over whatever the person moved on to');
    assert.equal(mock.callsTo('private/buy').length, 1);
    await expectText(marketPage(page).locator('.card-press'), 'LONG 0.02 BTC');
    await expectGone(toasts.locator('.toast'), { timeout: 6000 });

    // ---- a refusal, with the ticket closed by the browser's Back button meanwhile
    await openTicket(page, 'Long');
    await typeKeys(page, '500');
    mock.failNext('private/buy', { code: 10009, message: 'not_enough_funds' });
    mock.delayNext('private/buy', 2500);
    await slideTouch(page);
    await sheet(page).locator('.slide.is-busy').waitFor();
    await waitUntil(() => mock.held('private/buy') === 1, { message: 'the second order to be on its way' });
    await page.goBack();
    await expectGone(page.locator('.sheet-layer'));
    assert.equal(mock.held('private/buy'), 1);
    await expectText(toasts, 'Order not confirmed');
    const shownAt = Date.now();
    assert.equal(await textOf(toasts.locator('.toast')), 'Order not confirmed Not enough funds for this order.');
    assert.match(await toasts.locator('.toast').getAttribute('class'), /tone-bad/);
    assert.equal(await page.evaluate(() => location.hash), '#/m/BTC', 'Back closed the ticket, not the market page');
    assert.equal(await page.locator('.sheet-layer').count(), 0);
    assert.deepEqual(mock.callsTo('private/buy').map((c) => c.code || c.status), [200, 10009]);
    assert.equal(mock.position(BTC).size, 0.02, 'the refused order changed nothing');
    // bad news is not gone in a blink: still up well after an ordinary toast would have left
    await sleep(Math.max(0, 6500 - (Date.now() - shownAt)));
    assert.equal(await textOf(toasts.locator('.toast')), 'Order not confirmed Not enough funds for this order.');

    // ---- an order whose outcome is unknown says so in the toast too
    await toasts.locator('.toast').tap(); // a toast goes when tapped
    await expectGone(toasts.locator('.toast'));
    await openTicket(page, 'Short');
    await typeKeys(page, '500');
    mock.delayNext('private/sell', 2500);
    mock.dropNext('private/sell', { after: true });
    await slideTouch(page);
    await waitUntil(() => mock.held('private/sell') === 1, { message: 'the third order to be on its way' });
    await h.pressEscape(page);
    await expectGone(page.locator('.sheet-layer'));
    await expectText(toasts, 'Order not confirmed');
    await expectText(toasts, 'No answer from Deribit, so the order may or may not have gone through. Check Portfolio before trying again.');
    assert.equal(mock.callsTo('private/sell').length, 1, 'not sent again');
    await expectText(marketPage(page).locator('.card-press'), 'LONG 0.01 BTC'); // it did go through, and the page shows it
  });

  e2e('Errors: a gateway error page (HTTP 504, not JSON) or an answer cut off mid-body leaves the outcome unknown and is not re-sent; an HTTP 429 page is a plain refusal', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    const unknown = 'No answer from Deribit, so the order may or may not have gone through. Check Portfolio before trying again.';
    await openTicket(page, 'Long');
    const sub = sheet(page).locator('.amount-sub');

    // ---- 504 with an HTML page from a gateway: nobody knows whether the exchange saw the order
    await typeKeys(page, '1000');
    mock.respondNext('private/buy', { status: 504, contentType: 'text/html', body: '<html><head><title>504 Gateway Time-out</title></head><body><center><h1>504 Gateway Time-out</h1></center></body></html>' });
    await slideTouch(page);
    await expectText(sub, unknown);
    assert.equal(await sub.getAttribute('role'), 'alert');
    await sleep(2500); // long enough for a retry to have happened, had there been one
    assert.deepEqual(mock.callsTo('private/buy').map((c) => [c.status, c.raw]), [[504, true]], 'exactly one request, answered by the error page');
    assert.equal(await sheet(page).locator('.result').count(), 0);
    assert.equal(await sheet(page).locator('.slide.is-busy').count(), 0);
    assert.equal(await thumbOffset(page), 0);
    assert.equal(mock.position(BTC), null);

    // ---- HTTP 200, but the JSON stops half way: the order was taken, its answer cannot be read
    mock.respondNext('private/buy', { status: 200, body: '{"jsonrpc":"2.0","id":7,"result":{"order":{"order_id":"USDC-50' }, { after: true });
    await typeKeys(page, '<<<<500');
    assert.notEqual(await sub.getAttribute('role'), 'alert'); // typing cleared the message
    await slideTouch(page);
    await expectText(sub, unknown);
    await sleep(2500);
    assert.deepEqual(mock.callsTo('private/buy').map((c) => [c.status, c.raw]), [[504, true], [200, true]], 'still exactly one request per slide');
    assert.equal(mock.callsTo('private/buy')[1].processed, 200);
    assert.equal(mock.trades.length, 1);
    assert.equal(mock.position(BTC).size, 0.01, 'the exchange did take the order');
    assert.equal(await sheet(page).locator('.result').count(), 0, 'no result is made up from half an answer');

    // ---- a 429 page is an answer: the order was refused, and the message is not the unknown-outcome one
    mock.respondNext('private/buy', { status: 429, contentType: 'text/plain', body: 'Too Many Requests' });
    await typeKeys(page, '<<<250');
    await slideTouch(page);
    await expectText(sub, 'Too many connections to Deribit. Close other tabs and try again.');
    assert.doesNotMatch(await textOf(sub), /may or may not/);
    await sleep(1500);
    assert.equal(mock.callsTo('private/buy').length, 3, 'a refusal is not retried behind the person\'s back either');
    assert.equal(mock.position(BTC).size, 0.01);

    // the account is refreshed after each attempt, so the truth is on screen
    await h.pressEscape(page);
    await expectGone(page.locator('.sheet-layer'));
    await expectText(marketPage(page).locator('.card-press'), 'LONG 0.01 BTC');
  });

  // ============================================ take profit / stop loss, continued

  e2e('Stop loss: when the position grows beyond it, it is flagged as partial, and Update makes it cover the whole position', { btc: 50000, prepare: longWithStop }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openMarket(app, 'BTC');
    await marketPage(page).locator('.card-press').tap();
    const pos = sheet(page);
    await expectText(pos, 'Stop loss Closes at market when mark hits $49,000.0');
    assert.equal(await pos.locator('.tag.warn', { hasText: 'Partial' }).count(), 0);
    assert.equal(await pos.getByRole('button', { name: /^Update / }).count(), 0, 'nothing to update while it covers the position');
    const old = mock.openOrders()[0];
    assert.deepEqual([old.order_type, old.amount, old.trigger_price], ['stop_market', 0.02, 49000]);

    // ---- the position grows by half while the sheet is open
    mock.placeOrder('buy', { instrument_name: BTC, amount: 0.01, type: 'market' });
    await expectText(pos.locator('.sheet-head'), 'BTC LONG 0.03 BTC', { timeout: 12000 });
    await expectText(pos, 'Stop loss Partial Covers 0.02 of 0.03 BTC at $49,000.0');
    assert.equal(await pos.locator('.tag.warn', { hasText: 'Partial' }).count(), 1);
    await expectText(pos, 'Take profit Lock in a gain automatically'); // the other line is untouched
    await pos.getByRole('button', { name: 'Remove Stop loss' }).waitFor(); // it can still be removed instead

    // ---- Update: the full-size stop goes in first, and only then is the old one cancelled
    await pos.getByRole('button', { name: 'Update Stop loss to the full position' }).tap();
    await expectText(page.locator('.toasts'), 'Stop loss updated');
    await expectText(page.locator('.toasts'), 'It now covers the whole position.');
    await expectText(pos, 'Stop loss Closes at market when mark hits $49,000.0');
    await expectGone(pos.locator('.tag.warn', { hasText: 'Partial' }));
    assert.equal(await pos.getByRole('button', { name: /^Update / }).count(), 0);
    const placed = mock.callsTo('private/sell');
    assert.equal(placed.length, 1);
    assert.match(placed[0].params.label, /^punt-sl-[a-z0-9]+$/);
    assert.deepEqual({ ...placed[0].params, label: '' }, { instrument_name: BTC, amount: 0.03, type: 'stop_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true, label: '' });
    const cancel = mock.callsTo('private/cancel');
    assert.deepEqual(cancel.map((c) => c.params), [{ order_id: old.order_id }]);
    assert.ok(mock.calls.indexOf(placed[0]) < mock.calls.indexOf(cancel[0]), 'never unprotected in between');
    assert.deepEqual(mock.openOrders().map((o) => [o.order_type, o.amount, o.trigger_price, o.reduce_only]), [['stop_market', 0.03, 49000, true]]);

    // ---- and the stop now takes the whole position out
    mock.setPrice(BTC, 48900, { bid: 48900, ask: 48900.1 });
    assert.equal(mock.position(BTC), null);
    await expectText(sheet(page), 'Position closed This position is no longer open.', { timeout: 12000 });
  });

  e2e('Take profit and stop loss: a leftover from a position held the other way is not shown as protection, and stays cancellable under Open orders', {
    btc: 50000,
    prepare: (m) => {
      // a short with its stop above the market...
      m.seedPosition(BTC, -0.02, 50000);
      m.placeOrder('buy', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 51000, reduce_only: true, label: 'punt-sl-old1' });
      // ...bought through to a long: the stop is still there, and it is a buy
      m.placeOrder('buy', { instrument_name: BTC, amount: 0.04, type: 'market' });
    },
  }, async (app) => {
    const { page, mock } = app;
    assert.equal(mock.position(BTC).size, 0.02);
    const [leftover] = mock.openOrders();
    assert.deepEqual([leftover.direction, leftover.order_type, leftover.reduce_only], ['buy', 'stop_market', true]);
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    await expectText(screen(page).locator('.card-press'), 'BTC LONG 0.02 BTC');
    await expectText(screen(page), 'Open orders 1');
    await expectText(screen(page).locator('.order-row'), 'BTC · Stop loss 0.02 BTC when mark hits $51,000.0');

    // ---- the position sheet does not pass a buy order off as this long's stop loss
    await screen(page).locator('.card-press').tap();
    const pos = sheet(page);
    await expectText(pos, 'Take profit Lock in a gain automatically');
    await expectText(pos, 'Stop loss Cap the loss automatically');
    assert.doesNotMatch(await textOf(pos), /51,000/);
    assert.equal(await pos.getByRole('button', { name: 'Remove Stop loss' }).count(), 0);
    assert.equal(await pos.getByRole('button', { name: /^Update / }).count(), 0);

    // ---- a real stop can be added, and then that one is shown
    await pos.getByRole('button', { name: 'Add Stop loss' }).tap();
    await sheet(page).locator('.quick').getByRole('button', { name: '−2%' }).tap();
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 49,000.0');
    await sheet(page).locator('.sheet-foot button').tap();
    await expectText(sheet(page), 'Stop loss Closes at market when mark hits $49,000.0');
    assert.deepEqual(mock.callsTo('private/sell').map((c) => [c.params.type, c.params.trigger_price, c.params.amount]), [['stop_market', 49000, 0.02]]);

    // ---- the leftover was neither swept (a position is open) nor hidden: it can be cancelled by hand
    await h.pressEscape(page);
    await expectGone(page.locator('.sheet-layer'));
    await sleep(4000); // a poll goes by
    assert.equal(mock.callsTo('private/cancel').length, 0, 'not cancelled behind the person\'s back');
    await expectText(screen(page), 'Open orders 2');
    const row = screen(page).locator('.order-row').filter({ hasText: '$51,000.0' });
    await row.getByRole('button', { name: 'Cancel Stop loss' }).tap();
    await expectText(page.locator('.toasts'), 'Stop loss cancelled');
    assert.deepEqual(mock.callsTo('private/cancel').map((c) => c.params), [{ order_id: leftover.order_id }]);
    await expectText(screen(page), 'Open orders 1');
    await expectText(screen(page).locator('.order-row'), 'BTC · Stop loss 0.02 BTC when mark hits $49,000.0');
  });

  e2e('Close: with the market details missing, only "All" is offered, and it closes the position', {
    prepare: (m) => {
      m.setPrice(BTC, 50500, { bid: 50500, ask: 50500.1 });
      m.seedPosition(BTC, 0.02, 50000);
      m.dropNext('public/get_instruments', { times: 20 }); // the list of markets never arrives
    },
  }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await expectText(screen(page), 'Markets did not load');
    await switchTab(page, 'Portfolio');
    await expectText(screen(page).locator('.card-press'), 'BTC LONG 0.02 BTC · $1,010.00 +$10.00');
    await screen(page).locator('.card-press').tap();
    await expectText(sheet(page).locator('.sheet-head'), 'BTC LONG 0.02 BTC · $1,010.00');
    await openCloseSheet(page);
    await expectText(sheet(page).locator('.sheet-head'), 'Close BTC Long 0.02 BTC');
    const portions = await sheet(page).locator('.quick button').evaluateAll((els) => els.map((el) => [el.textContent.trim(), el.disabled, el.getAttribute('aria-pressed')]));
    assert.deepEqual(portions, [['25%', true, 'false'], ['50%', true, 'false'], ['75%', true, 'false'], ['All', false, 'true']], 'a part cannot be sized without the step size');
    await expectText(sheet(page), 'Closing 0.02 BTC · $1,010.00');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to close BTC');
    assert.ok(mock.callsTo('public/get_instruments').every((c) => c.dropped), 'the market list is still missing');
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Position closed');
    await expectText(sheet(page).locator('.result'), 'Closed 0.02 BTC at $50,500.0. Realised +$10.00 before fees.');
    assert.deepEqual(mock.callsTo('private/close_position').map((c) => [c.params, c.status]), [[{ instrument_name: BTC, type: 'market' }, 200]]);
    assert.equal(mock.callsTo('private/sell').length + mock.callsTo('private/buy').length, 0);
    assert.equal(mock.position(BTC), null);
    await closeResult(page);
    await expectText(screen(page), 'No open positions');
  });

  e2e('Position: the rough liquidation price comes from the account\'s own cushion: below the mark for a long, above it for a short, "None" when no price could liquidate', {
    btc: 50000,
    prepare: (m) => {
      m.setPrice(ETH, 2000, { bid: 1999.9, ask: 2000 });
      m.seedPosition(BTC, 0.02, 50000); // $20 margin, $10 maintenance
      m.seedPosition(ETH, -0.5, 2000); // $20 margin, $10 maintenance
      m.setBalance(60); // margin balance 60 − maintenance 20: a cushion of $40
    },
  }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    const row = (base) => screen(page).locator('.card-press').filter({ has: page.locator('.pos-name', { hasText: new RegExp('^' + base + '\\b') }) });
    // long 0.02 BTC: 50,000 − 40 / 0.02; short 0.5 ETH: 2,000 + 40 / 0.5
    await expectText(row('BTC'), 'Entry $50,000.0 Mark $50,000.0 Est. liq. $48,000.0');
    await expectText(row('ETH'), 'Entry $2,000.00 Mark $2,000.00 Est. liq. $2,080.00');
    await row('BTC').tap();
    await expectText(sheet(page), /Est\. liquidation ?Rough: assumes nothing else in the account moves \$48,000\.0/);
    await h.pressEscape(page);
    await expectGone(page.locator('.sheet-layer'));

    // ---- with $9,980 behind them: BTC would have to fall below zero (no such price),
    // while a short can always be squeezed: 2,000 + 9,980 / 0.5
    mock.setBalance(10000);
    await expectText(row('BTC'), 'Est. liq. None', { timeout: 12000 });
    await expectText(row('ETH'), 'Est. liq. $21,960.00');
    await openMarket(app, 'ETH');
    await expectText(marketPage(page).locator('.card-press'), 'Entry $2,000.00 Mark $2,000.00 Est. liq. $21,960.00');
    await page.goBack();
    await expectGone(page.locator('.page'));
    await row('BTC').tap();
    await expectText(sheet(page), /Est\. liquidation ?Rough: assumes nothing else in the account moves None/);
  });

  e2e('Position: without the account figures (a key that may not read them) there is no liquidation estimate, only a dash', {
    btc: 50000,
    keys: { clientId: 'TRADEonly', clientSecret: 'trade-secret' },
    prepare: (m) => {
      m.addKey('TRADEonly', 'trade-secret', { scope: 'trade:read_write session:rest-to mainaccount' });
      m.seedPosition(BTC, 0.02, 50000);
    },
  }, async (app) => {
    const { page, mock } = app;
    await waitUntil(() => mock.callsTo('private/get_positions').some((c) => c.status === 200), { message: 'the positions' });
    await switchTab(page, 'Portfolio');
    await expectText(screen(page).locator('.card-press'), 'BTC LONG 0.02 BTC · $1,000.00');
    await expectText(screen(page).locator('.card-press'), 'Entry $50,000.0 Mark $50,000.0 Est. liq. —');
    await expectText(screen(page), 'This API key is not allowed to do that. It needs Account: read and Trade: read_write.');
    assert.ok(mock.callsTo('private/get_account_summary').every((c) => c.code === 13021));
    assert.doesNotMatch(await textOf(screen(page)), /Reconnect/);
    // the account keeps being polled: a missing permission does not stop the loop
    const polls = mock.callsTo('private/get_positions').length;
    await waitUntil(() => mock.callsTo('private/get_positions').length >= polls + 2, { timeout: 12000, message: 'two more polls' });
  });

  e2e('Position sheet: funding is coloured by the figure that is printed, down to a fraction of a cent', {
    btc: 50000,
    prepare: (m) => {
      m.seedPosition(BTC, 0.02, 50000);
      m.setFunding(BTC, 0.004);
    },
  }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    await screen(page).locator('.card-press').tap();
    const funding = sheet(page).locator('.line').filter({ hasText: 'Funding so far' });
    // four tenths of a cent received: printed with four decimals, so it is a gain, not "flat"
    await expectText(funding, 'Funding so far +$0.0040');
    assert.match(await funding.locator('.money').getAttribute('class'), /tone-up/);
    assert.doesNotMatch(await funding.locator('.money').getAttribute('class'), /tone-flat|tone-down/);
    mock.setFunding(BTC, -0.0125);
    await expectText(funding, 'Funding so far −$0.0125', { timeout: 12000 });
    assert.match(await funding.locator('.money').getAttribute('class'), /tone-down/);
    // too small to print even at four decimals: no sign and no colour
    mock.setFunding(BTC, -0.00004);
    await expectText(funding, 'Funding so far $0.0000', { timeout: 12000 });
    assert.match(await funding.locator('.money').getAttribute('class'), /tone-flat/);
    assert.doesNotMatch(await textOf(funding), /[−+-]\$/);
    // none at all: the line is not shown
    mock.setFunding(BTC, 0);
    await expectGone(funding, { timeout: 12000 });
  });

  e2e('Leftover orders: once the position is gone, only the take profit / stop loss this app placed is cancelled, and a busy exchange is asked again', {
    btc: 50000,
    prepare: (m) => {
      m.seedPosition(BTC, 0.02, 50000);
      // the app's own stop, someone else's stop (another label), and a plain resting order of the app's
      m.placeOrder('sell', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true, label: 'punt-sl-test1' });
      m.placeOrder('sell', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 48000, reduce_only: true, label: 'desk-stop-7' });
      m.placeOrder('buy', { instrument_name: BTC, amount: 0.01, type: 'limit', price: 45000, label: 'punt-tp1x' });
    },
  }, async (app) => {
    const { page, mock } = app;
    const [ours, theirs, resting] = mock.openOrders();
    assert.deepEqual([ours.label, theirs.label, resting.label], ['punt-sl-test1', 'desk-stop-7', 'punt-tp1x']);
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'Open orders 3');
    await sleep(4000); // a poll goes by with the position open: nothing is swept
    assert.equal(mock.callsTo('private/cancel').length, 0);

    // ---- the position is closed somewhere else, and the exchange is busy at first
    mock.failNext('private/cancel', { code: 10028, message: 'too_many_requests' });
    mock.placeOrder('sell', { instrument_name: BTC, amount: 0.02, type: 'market', reduce_only: true });
    assert.equal(mock.position(BTC), null);
    await expectText(screen(page), 'No open positions', { timeout: 12000 });
    await waitUntil(() => mock.callsTo('private/cancel').length >= 1, { timeout: 12000, message: 'the first attempt to cancel the leftover stop' });
    assert.deepEqual(mock.callsTo('private/cancel').map((c) => [c.params.order_id, c.code || c.status]), [[ours.order_id, 10028]]);
    assert.equal(await page.locator('.toasts .toast').count(), 0, 'housekeeping does not raise an error on screen');

    // ---- it is asked again a little later, and this time it goes through
    await waitUntil(() => mock.callsTo('private/cancel').length >= 2, { timeout: 15000, message: 'the second attempt' });
    assert.deepEqual(mock.callsTo('private/cancel').map((c) => [c.params.order_id, c.code || c.status]), [[ours.order_id, 10028], [ours.order_id, 200]]);
    assert.ok(mock.callsTo('private/cancel')[1].at - mock.callsTo('private/cancel')[0].at >= 3500, 'not hammered: a few seconds apart');
    await expectText(screen(page), 'Open orders 2');

    // ---- the other two are none of its business
    await sleep(4500); // another poll or two
    assert.equal(mock.callsTo('private/cancel').length, 2);
    assert.equal(mock.callsTo('private/cancel_all_by_instrument').length, 0);
    assert.deepEqual(mock.openOrders().map((o) => o.order_id), [theirs.order_id, resting.order_id]);
    const rows = await screen(page).locator('.order-row').allInnerTexts();
    assert.equal(rows.length, 2);
    assert.match(rows[0].replace(/\s+/g, ' '), /BTC · Stop loss 0\.02 BTC when mark hits \$48,000\.0/);
    assert.match(rows[1].replace(/\s+/g, ' '), /BTC · Buy limit 0\.01 BTC at \$45,000\.0/);
  });

  e2e('Leftover orders: a refusal that will not go away is not retried for ever', { btc: 50000, prepare: longWithStop }, async (app) => {
    const { page, mock } = app;
    const [stop] = mock.openOrders();
    await waitConnected(app);
    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'Open orders 1');
    // the key may not cancel this order, say: the exchange answers the same every time
    mock.failNext('private/cancel', { code: 13021, message: 'forbidden' }, { times: 50 });
    mock.placeOrder('sell', { instrument_name: BTC, amount: 0.02, type: 'market', reduce_only: true });
    await expectText(screen(page), 'No open positions', { timeout: 12000 });
    await waitUntil(() => mock.callsTo('private/cancel').length >= 1, { timeout: 12000, message: 'the attempt to cancel the leftover stop' });
    await sleep(9000); // two more polls, and longer than the wait before a retry
    assert.deepEqual(mock.callsTo('private/cancel').map((c) => [c.params.order_id, c.code]), [[stop.order_id, 13021]], 'asked once, then left for the person to deal with');
    // it is still listed, and can be cancelled by hand once the exchange allows it
    await expectText(screen(page).locator('.order-row'), 'BTC · Stop loss 0.02 BTC when mark hits $49,000.0');
  });

  // ================================================================== the slide

  e2e('Slide: nothing is sent until the finger lifts at the end, and a gesture the system takes away there (pointercancel) sends nothing', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');
    await expectText(sheet(page).locator('.ticket-lines'), 'needs $20.00');
    const seen = await sheet(page).locator('.slide-thumb').evaluate((el) => {
      window.__pointer = [];
      for (const type of ['pointerdown', 'pointerup', 'pointercancel']) el.addEventListener(type, () => window.__pointer.push(type));
      return true;
    });
    assert.ok(seen);

    // ---- the thumb is dragged to the end of the track and held there
    let finger = await slideHold(page);
    const atEnd = await thumbOffset(page);
    const track = await sheet(page).locator('.slide').boundingBox();
    assert.ok(atEnd > track.width - 56 - 8 - 2, `the thumb is at the end of its track (${atEnd} of ${track.width})`);
    await sleep(400);
    assert.equal(mock.callsTo('private/buy').length, 0, 'reaching the end is not a confirmation');
    assert.equal(await sheet(page).locator('.slide.is-busy').count(), 0);

    // ---- the system takes the gesture (an edge swipe, an incoming call)
    await finger.cancel();
    await waitUntil(async () => (await thumbOffset(page)) === 0, { message: 'the thumb to spring back' });
    assert.deepEqual(await page.evaluate(() => window.__pointer), ['pointerdown', 'pointercancel'], 'the gesture ended in a pointercancel, not a release');
    await sleep(1200);
    assert.equal(mock.callsTo('private/buy').length, 0, 'a cancelled gesture sends no order');
    assert.equal(mock.callsTo('private/sell').length, 0);
    assert.equal(await sheet(page).locator('.slide.is-busy').count(), 0);
    assert.equal(await sheet(page).locator('.result').count(), 0);
    assert.equal(await sheet(page).locator('.slide-thumb').isDisabled(), false);
    await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');
    assert.equal(mock.position(BTC), null);

    // ---- a second cancelled gesture is no different, and a deliberate release then sends exactly one order
    finger = await slideHold(page);
    await finger.cancel();
    await waitUntil(async () => (await thumbOffset(page)) === 0, { message: 'the thumb to spring back again' });
    await sleep(300);
    assert.equal(mock.callsTo('private/buy').length, 0);
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Long 0.02 BTC');
    await sleep(500);
    assert.equal(mock.callsTo('private/buy').length, 1);
    assert.equal(mock.position(BTC).size, 0.02);
  });

  // BUG (js/ui/sheet.js:291, SlideToConfirm): the handler is given as
  // onLostPointerCapture=${onCancel}, but the vendored Preact (htm 3.1.1 standalone)
  // strips a trailing "Capture" from every event prop and takes it as the capture
  // flag, so what gets registered is a capture-phase listener for an event named
  // "LostPointer", which no browser fires. Losing the pointer capture therefore
  // resets nothing: the thumb stays at the end of the track with the drag still
  // armed. (js/ui/chart.js:154 has the same dead handler for chart scrubbing.)
  e2e('Slide: losing the pointer capture at the end of the track puts the thumb back and sends nothing', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openTicket(page, 'Long');
    await typeKeys(page, '1000');
    await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');
    const thumb = sheet(page).locator('.slide-thumb');
    const finger = await slideHold(page);
    try {
      assert.ok((await thumbOffset(page)) > 150, 'the thumb is at the end');
      // the browser takes the capture away from the thumb (it tells the element with this event)
      await thumb.evaluate((el) => el.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1, pointerType: 'touch' })));
      await waitUntil(async () => (await thumbOffset(page)) === 0, { timeout: 2500, message: 'the thumb to go back after losing the pointer' });
    } finally {
      await finger.release();
    }
    await sleep(600);
    assert.equal(mock.callsTo('private/buy').length, 0, 'a release after the pointer was lost sends no order');
    assert.equal(await sheet(page).locator('.slide.is-busy').count(), 0);
    assert.equal(await sheet(page).locator('.result').count(), 0);
    // a deliberate slide afterwards still works, once
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Long 0.02 BTC');
    assert.equal(mock.callsTo('private/buy').length, 1);
  });

  e2e('Slide: when the order stops being valid mid-drag the thumb lets go and goes back; lifting the finger, a plain tap and a mouse click then send nothing', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openTicket(page, 'Long');
    const ticket = sheet(page);
    const label = ticket.locator('.slide-label');
    const thumb = ticket.locator('.slide-thumb');
    await typeKeys(page, '1000');
    await expectText(label, 'Slide to long BTC');
    await expectText(ticket.locator('.ticket-lines'), 'needs $20.00');
    const sent = () => mock.callsTo('private/buy').length + mock.callsTo('private/sell').length;

    // ---- held at the end of the track, the amount is deleted from under it (a keyboard is attached)
    const finger = await slideHold(page);
    assert.ok((await thumbOffset(page)) > 150, 'the thumb is at the end');
    for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace');
    await expectText(label, 'Enter an amount');
    await waitUntil(async () => (await thumbOffset(page)) === 0, { message: 'the thumb to go back to the start' });
    assert.equal(await thumb.isDisabled(), true);
    assert.match(await ticket.locator('.slide').getAttribute('class'), /is-disabled/);
    assert.equal(sent(), 0);
    // the finger lifts where the end of the track was
    await finger.release();
    await sleep(500);
    assert.equal(sent(), 0, 'lifting the finger after the order became invalid sends nothing');
    assert.equal(await ticket.locator('.slide.is-busy').count(), 0);
    assert.equal(await thumbOffset(page), 0);

    // ---- the order is valid again: the old drag does not linger
    await page.keyboard.type('1000');
    await expectText(label, 'Slide to long BTC');
    assert.equal(await thumb.isDisabled(), false);
    assert.equal(await thumbOffset(page), 0);
    await thumb.tap(); // a plain tap, no drag
    await sleep(500);
    assert.equal(sent(), 0, 'a tap is not a slide');
    assert.equal(await ticket.locator('.slide.is-busy').count(), 0);
    assert.equal(await thumbOffset(page), 0);
    await thumb.click(); // a mouse click: pointer down and up in place
    await sleep(500);
    assert.equal(sent(), 0, 'a click with a pointer behind it is not a slide either');
    assert.equal(await ticket.locator('.result').count(), 0);

    // ---- the same when the account, not the person, makes it invalid: free margin drops while the thumb is held
    await thumb.evaluate((el) => {
      window.__pointer = [];
      for (const type of ['pointerdown', 'pointerup', 'pointercancel']) el.addEventListener(type, () => window.__pointer.push(type));
    });
    const second = await slideHold(page);
    assert.ok((await thumbOffset(page)) > 150);
    mock.setBalance(1);
    await expectText(label, 'Not enough free margin', { timeout: 12000 });
    await waitUntil(async () => (await thumbOffset(page)) === 0, { message: 'the thumb to go back to the start' });
    assert.deepEqual(await page.evaluate(() => window.__pointer), ['pointerdown'], 'the finger is still down: it was the order, not the gesture, that ended');
    await second.release();
    await sleep(500);
    assert.equal(sent(), 0, 'nothing is sent for an order the account can no longer carry');
    mock.setBalance(10000);
    await expectText(label, 'Slide to long BTC', { timeout: 12000 });
    assert.equal(await thumbOffset(page), 0);

    // ---- a real slide still works, once
    await slideTouch(page);
    await expectText(sheet(page).locator('.result'), 'Long 0.02 BTC');
    await sleep(400);
    assert.equal(sent(), 1);
  });

  // ============================================================ keyboard and focus

  e2e('Keypad: a physical keyboard types the amount and the limit price ("," is a decimal point); other keys and shortcuts are left alone', { btc: 50000, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await openTicket(page, 'Long');
    const ticket = sheet(page);
    const amount = ticket.locator('.amount-value');
    assert.equal(await page.evaluate(() => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)), false, 'no text field has the focus');

    // ---- digits
    await page.keyboard.type('1000');
    assert.equal(await textOf(amount), '$ 1,000');
    await expectText(ticket.locator('.amount-sub'), '≈ 0.02 BTC');
    await expectText(ticket.locator('.slide-label'), 'Slide to long BTC');
    // ---- Backspace, and both decimal marks
    await page.keyboard.press('Backspace');
    assert.equal(await textOf(amount), '$ 100');
    await page.keyboard.type('.5');
    assert.equal(await textOf(amount), '$ 100.5');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(',25');
    assert.equal(await textOf(amount), '$ 100.25');
    await page.keyboard.type('9,.'); // two decimals at most, one decimal point
    assert.equal(await textOf(amount), '$ 100.25');
    // ---- letters, signs and shortcuts are not for the keypad
    await page.keyboard.type('ex-+$%');
    await page.keyboard.press('Control+1');
    await page.keyboard.press('Alt+2');
    await page.keyboard.press('Meta+3');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Delete');
    assert.equal(await textOf(amount), '$ 100.25');
    // ---- keys pressed one at a time, as a person does
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Digit0');
    await page.keyboard.press('0');
    assert.equal(await textOf(amount), '$ 10,000');
    await page.keyboard.press('Backspace');
    assert.equal(await textOf(amount), '$ 1,000');

    // ---- the limit price field takes the keys while it is the one being edited
    await ticket.locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
    const field = ticket.locator('.field');
    await expectText(field, 'Limit price $49,999.5');
    for (let i = 0; i < 7; i++) await page.keyboard.press('Backspace');
    await expectText(field, 'Limit price —');
    await page.keyboard.type('48000,55'); // BTC ticks in 0.1: one decimal only
    await expectText(field, 'Limit price $48,000.5');
    assert.equal(await textOf(amount), '$ 1,000', 'the amount was not touched');
    await ticket.locator('button.amount').tap();
    await page.keyboard.type('8');
    assert.equal(await textOf(amount), '$ 10,008');
    await page.keyboard.press('Backspace');
    await expectText(ticket.locator('.amount-sub'), '≈ 0.0208 BTC'); // 1,000 / 48,000.5

    // ---- and the order that goes out is the one that was typed
    await slideKeyboard(page, 'Enter');
    await expectText(sheet(page).locator('.result'), 'Buy 0.0208 BTC at $48,000.5.');
    assert.deepEqual({ ...mock.callsTo('private/buy')[0].params, label: '' }, { instrument_name: BTC, amount: 0.0208, type: 'limit', price: 48000.5, label: '' });
    await closeResult(page);

    // ---- with the keypad gone, the same keys do nothing at all
    await page.keyboard.type('123');
    await sleep(200);
    assert.equal(await page.locator('.sheet-layer').count(), 0);
    assert.equal(mock.callsTo('private/buy').length, 1);
  });

  e2e('Keypad: keys typed into a text field stay in the text field', { connected: false, hash: '#/m/BTC' }, async (app) => {
    const { page } = app;
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await openTicket(page, 'Long');
    await page.keyboard.type('250');
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 250');
    // a text field is put into the ticket and focused, as a browser extension or a future field might
    await sheet(page).evaluate((el) => {
      const input = document.createElement('input');
      input.type = 'text';
      input.id = 'probe';
      el.appendChild(input);
      input.focus();
    });
    await page.keyboard.type('99.5');
    await page.keyboard.press('Backspace');
    assert.equal(await page.locator('#probe').inputValue(), '99.');
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 250', 'the keypad did not take keys meant for the field');
    await page.locator('#probe').evaluate((el) => el.remove());
    await sheet(page).evaluate((el) => el.focus());
    await page.keyboard.type('1');
    assert.equal(await textOf(sheet(page).locator('.amount-value')), '$ 2,501');
  });

  e2e('Focus: what a sheet or the market page covers cannot be reached with Tab, and focus goes back to the control that opened it', { connected: false }, async (app) => {
    const { page } = app;
    await screen(page).locator('[role="listitem"]').first().waitFor();
    /** Where the keyboard focus is. */
    const where = () =>
      page.evaluate(() => {
        const a = document.activeElement;
        const inside = (sel) => !!(a && a.closest(sel));
        return {
          name: !a || a === document.body ? '(body)' : (a.getAttribute('aria-label') || a.getAttribute('name') || a.textContent || a.tagName).replace(/\s+/g, ' ').trim().slice(0, 30),
          sheet: inside('.sheet-layer'),
          page: inside('.page'),
          tabbar: inside('nav.tabbar'),
          screen: inside('main.screen'),
          body: !a || a === document.body,
        };
      });
    /** Press Tab (or Shift+Tab) `n` times and report every stop. */
    const tabThrough = async (n, key = 'Tab') => {
      const stops = [];
      for (let i = 0; i < n; i++) {
        await page.keyboard.press(key);
        stops.push(await where());
      }
      return stops;
    };
    /** Is this part of the page out of reach (itself or an ancestor inert)? */
    const inert = (selector) => page.locator(selector).first().evaluate((el) => !!el.closest('[inert]'));
    const hasFocus = (locator) => locator.evaluate((el) => el === document.activeElement);
    const only = (stops, area, what) => {
      for (const s of stops) assert.ok(s[area] || s.body, `${what}: focus went to "${s.name}" (${JSON.stringify(s)})`);
      assert.ok(stops.filter((s) => s[area]).length >= stops.length - 4, `${what}: Tab moves around inside`);
      assert.ok(new Set(stops.filter((s) => s[area]).map((s) => s.name)).size >= 3, `${what}: several controls are reachable`);
    };

    // ---- nothing is inert to begin with: Tab reaches the list and the tab bar
    assert.equal(await inert('nav.tabbar'), false);
    assert.equal(await inert('main.screen:not([hidden])'), false);
    const free = await tabThrough(12);
    assert.ok(free.some((s) => s.screen), 'the markets screen can be tabbed into');

    // ---- a sheet opened from a tab
    const opener = screen(page).getByRole('button', { name: 'Connect account' });
    await opener.focus();
    await page.keyboard.press('Enter');
    await expectText(sheet(page).locator('.sheet-head'), 'Connect Deribit testnet');
    await h.settle(page);
    assert.equal((await where()).sheet, true, 'focus moved into the sheet');
    assert.equal(await inert('nav.tabbar'), true, 'the tab bar is inert under a sheet');
    assert.equal(await inert('main.screen:not([hidden])'), true, 'the screen is inert under a sheet');
    assert.equal(await inert('main.screen:not([hidden]) [role="listitem"] button'), true, 'so are the market rows');
    assert.equal(await inert('.sheet-layer [role="dialog"]'), false);
    only(await tabThrough(24), 'sheet', 'connect sheet, Tab');
    only(await tabThrough(12, 'Shift+Tab'), 'sheet', 'connect sheet, Shift+Tab');
    // a covered control refuses focus even when asked directly
    await page.locator('nav.tabbar button').first().evaluate((el) => el.focus());
    assert.equal((await where()).tabbar, false);
    await page.keyboard.press('Escape');
    await expectGone(page.locator('.sheet-layer'));
    await waitUntil(() => hasFocus(opener), { message: 'focus to return to the "Connect account" button' });
    assert.equal(await inert('nav.tabbar'), false);
    assert.equal(await inert('main.screen:not([hidden])'), false);

    // ---- the market page covers the tabs
    const row = screen(page).locator('[role="listitem"] button').filter({ has: page.locator('.row-title', { hasText: /^ETH\b/ }) });
    await row.focus();
    await page.keyboard.press('Enter');
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await h.settle(page);
    assert.equal((await where()).page, true, 'focus moved onto the market page');
    assert.equal(await inert('nav.tabbar'), true, 'the tab bar is inert under the market page');
    assert.equal(await inert('main.screen:not([hidden])'), true);
    assert.equal(await inert('.page'), false);
    const onPage = await tabThrough(16);
    only(onPage, 'page', 'market page');
    for (const name of ['Back', 'Watchlist', 'Short', 'Long']) assert.ok(onPage.some((s) => s.name === name), `"${name}" is reachable on the market page`);

    // ---- a sheet over the market page covers that too
    const long = marketPage(page).locator('footer.cta').getByRole('button', { name: 'Long', exact: true });
    await long.focus();
    await page.keyboard.press('Enter');
    await sheet(page).locator('.keypad').waitFor();
    await h.settle(page);
    assert.equal((await where()).sheet, true);
    assert.equal(await inert('.page'), true, 'the market page is inert under a sheet');
    assert.equal(await inert('nav.tabbar'), true);
    const inTicket = await tabThrough(30);
    only(inTicket, 'sheet', 'ticket');
    for (const name of ['Close', 'Short', 'Limit', 'Decimal point', 'Delete', 'Connect account to trade']) assert.ok(inTicket.some((s) => s.name === name), `"${name}" is reachable in the ticket`);
    await page.keyboard.press('Escape');
    await expectGone(page.locator('.sheet-layer'));
    await waitUntil(() => hasFocus(long), { message: 'focus to return to the Long button' });
    assert.equal(await inert('.page'), false);
    assert.equal(await inert('nav.tabbar'), true, 'the tabs stay covered by the market page');

    // ---- closing the market page hands focus back to the row it was opened from
    await marketPage(page).getByRole('button', { name: 'Back', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expectGone(page.locator('.page'));
    await waitUntil(() => hasFocus(row), { message: 'focus to return to the ETH row' });
    assert.equal(await inert('nav.tabbar'), false);
    assert.equal(await inert('main.screen:not([hidden])'), false);
  });

  // ===================================================== account, continued

  const ACCOUNT_CALLS = ['private/get_account_summary', 'private/get_positions', 'private/get_open_orders_by_currency'];

  /**
   * Hold back all three answers of the next account poll for `ms` (and, with
   * `error`, turn them into that refusal). Resolves once that poll is on its way.
   */
  async function holdNextPoll(mock, ms, error) {
    // start from the quiet stretch right after a poll, so the three land in the same one
    const polls = mock.callsTo('private/get_open_orders_by_currency').length;
    await waitUntil(() => mock.callsTo('private/get_open_orders_by_currency').length > polls && ACCOUNT_CALLS.every((m) => mock.pending(m) === 0), { message: 'an account poll to finish' });
    for (const m of ACCOUNT_CALLS) {
      mock.delayNext(m, ms);
      if (error) mock.failNext(m, error);
    }
    await waitUntil(() => ACCOUNT_CALLS.every((m) => mock.held(m) === 1), { timeout: 10000, message: 'the next account poll to be on its way' });
  }

  e2e('Account: disconnecting while an account request is still on its way does not bring the account back', { btc: 50000, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await switchTab(page, 'Account');
    await expectText(screen(page), 'punt_tester Connected · key TEST••••');
    await expectText(page.locator('nav.tabbar .tab-dot'), '1');

    // ---- the next poll goes out and its three answers are held back
    await holdNextPoll(mock, 4000);
    const answered = mock.calls.length;

    // ---- disconnect in the meantime
    await screen(page).getByRole('button', { name: 'Disconnect' }).tap();
    await screen(page).getByRole('button', { name: 'Remove key' }).tap();
    await expectText(page.locator('.toasts'), 'Disconnected');
    await expectText(screen(page), 'Connect to start trading');
    assert.ok(ACCOUNT_CALLS.every((m) => mock.held(m) === 1), 'the answers were still on their way when the key was removed');
    assert.equal(await stored(page, KEYS_STORAGE), null);

    // ---- the late answers arrive, and they are good ones: the exchange still honours the old token
    await waitUntil(() => ACCOUNT_CALLS.every((m) => mock.held(m) === 0 && mock.pending(m) === 0), { timeout: 10000, message: 'the late answers' });
    const late = mock.calls.slice(answered).filter((c) => c.method.startsWith('private/'));
    assert.deepEqual(late.map((c) => [c.method, c.status, c.authorized]).sort(), ACCOUNT_CALLS.map((m) => [m, 200, true]).sort());
    await sleep(1500);

    // ---- nothing came back
    await expectText(screen(page), 'Connect to start trading');
    assert.doesNotMatch(await textOf(screen(page)), /punt_tester|Connected ·|\$10,0/);
    assert.equal(await screen(page).getByRole('button', { name: 'Disconnect' }).count(), 0);
    assert.equal(await page.locator('nav.tabbar .tab-dot').count(), 0, 'no position badge');
    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'Connect to start trading');
    assert.equal(await screen(page).locator('.card-press').count(), 0);
    assert.equal(await screen(page).locator('.wallet').count(), 0);
    await switchTab(page, 'Markets');
    await expectText(screen(page).locator('.wallet'), 'Trade perps with test money');
    assert.doesNotMatch(await textOf(screen(page).locator('.wallet')), /\$\d/);
    assert.equal(await stored(page, KEYS_STORAGE), null);

    // ---- and the account is not polled any more
    const privateCalls = () => mock.calls.filter((c) => c.method.startsWith('private/')).length;
    const before = privateCalls();
    await sleep(4500);
    assert.equal(privateCalls(), before, 'no private call after disconnecting');
    assert.equal(mock.callsTo('public/auth').length, 1, 'and no new sign-in');
  });

  e2e('Account: a refusal that arrives late for a key that has since been replaced does not touch the new connection', { btc: 50000, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page, mock } = app;
    mock.addKey('OTHERkey', 'other-secret');
    await waitConnected(app);
    await switchTab(page, 'Account');
    await expectText(screen(page), 'Connected · key TEST••••');
    // The next poll's answers are held back, and when they come they say the key has expired.
    await holdNextPoll(mock, 6000, { code: 14071, message: 'api_key_expired' });

    // ---- meanwhile the key is replaced with a working one
    await screen(page).getByRole('button', { name: 'Disconnect' }).tap();
    await screen(page).getByRole('button', { name: 'Remove key' }).tap();
    await screen(page).getByRole('button', { name: 'Connect account' }).tap();
    await sheet(page).locator('input[name="client-id"]').fill('OTHERkey');
    await sheet(page).locator('input[name="client-secret"]').fill('other-secret');
    await sheet(page).locator('.sheet-foot').getByRole('button', { name: 'Connect', exact: true }).tap();
    await expectText(page.locator('.toasts'), 'Account connected');
    await expectGone(page.locator('.sheet-layer'));
    await expectText(screen(page), '· key OTHE••••');
    assert.ok(ACCOUNT_CALLS.every((m) => mock.held(m) === 1), 'the old key\'s answers were still out when the new key took over');

    // ---- the refusals land: they were about the old key
    await waitUntil(() => mock.calls.filter((c) => c.code === 14071).length === 3, { timeout: 12000, message: 'the late refusals' });
    assert.ok(mock.calls.filter((c) => c.code === 14071).every((c) => ACCOUNT_CALLS.includes(c.method)));
    await expectText(screen(page), 'punt_tester Connected · key OTHE••••');
    await sleep(1200);
    await expectText(screen(page), 'punt_tester Connected · key OTHE••••');
    assert.doesNotMatch(await textOf(screen(page)), /Not connected|expired|Try again|Update key/i, 'the new connection is not blamed for the old key');
    assert.equal(await page.locator('.toasts .toast.tone-bad').count(), 0);
    await expectText(page.locator('nav.tabbar .tab-dot'), '1');
    assert.deepEqual(JSON.parse(await stored(page, KEYS_STORAGE)), { clientId: 'OTHERkey', clientSecret: 'other-secret' });
    assert.deepEqual(mock.callsTo('public/auth').map((c) => [c.params.grant_type, c.params.client_id, c.status]), [
      ['client_credentials', DEFAULT_KEY.clientId, 200],
      ['client_credentials', 'OTHERkey', 200],
    ], 'no sign-in was repeated because of them');
    // and the new key goes on being polled
    const from = mock.calls.length;
    await waitUntil(() => mock.calls.slice(from).some((c) => c.method === 'private/get_positions' && c.status === 200), { timeout: 12000, message: 'polling to carry on with the new key' });
  });

  e2e('Account: a key the browser will not store works for the visit: the session is renewed from memory, and disconnecting forgets it', { connected: false, goto: false }, async (app) => {
    const { page, mock } = app;
    // this browser refuses to keep the key (private mode, storage full)
    await page.addInitScript((key) => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) {
        if (k === key) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return setItem.call(this, k, v);
      };
    }, KEYS_STORAGE);
    await app.goto('');
    await screen(page).getByRole('button', { name: 'Connect account' }).tap();
    await sheet(page).locator('input[name="client-id"]').fill(DEFAULT_KEY.clientId);
    await sheet(page).locator('input[name="client-secret"]').fill(DEFAULT_KEY.clientSecret);
    await sheet(page).locator('.sheet-foot').getByRole('button', { name: 'Connect', exact: true }).tap();
    await expectText(page.locator('.toasts'), 'Connected for this visit');
    await expectText(page.locator('.toasts'), 'This browser will not remember the key after you close the tab.');
    await expectGone(page.locator('.sheet-layer'));
    await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00');
    assert.equal(await stored(page, KEYS_STORAGE), null, 'nothing was stored');

    // ---- the session runs out, refresh token and all: the key in memory signs in again
    const from = mock.calls.length;
    mock.expireToken({ refresh: true });
    await waitUntil(() => mock.calls.slice(from).filter((c) => c.method === 'private/get_positions' && c.status === 200).length >= 2, { timeout: 15000, message: 'polling to carry on' });
    assert.deepEqual(mock.calls.slice(from).filter((c) => c.method === 'public/auth').map((c) => [c.params.grant_type, c.params.client_id, c.code || c.status]), [
      ['refresh_token', undefined, -32602],
      ['client_credentials', DEFAULT_KEY.clientId, 200],
    ]);
    await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00');
    assert.doesNotMatch(await textOf(screen(page)), /Reconnect|Connect account/);
    await switchTab(page, 'Account');
    await expectText(screen(page), 'punt_tester Connected · key TEST••••');

    // ---- disconnecting forgets the key held in memory as well
    await screen(page).getByRole('button', { name: 'Disconnect' }).tap();
    await screen(page).getByRole('button', { name: 'Remove key' }).tap();
    await expectText(screen(page), 'Connect to start trading');
    const privateCalls = () => mock.calls.filter((c) => c.method.startsWith('private/')).length;
    const auths = mock.callsTo('public/auth').length;
    await sleep(600);
    const before = privateCalls();
    await sleep(4200);
    assert.equal(privateCalls(), before, 'no private call after disconnecting');
    assert.equal(mock.callsTo('public/auth').length, auths, 'and no sign-in with a forgotten key');

    // ---- a key that was only in memory does not survive a reload
    await screen(page).getByRole('button', { name: 'Connect account' }).tap();
    await sheet(page).locator('input[name="client-id"]').fill(DEFAULT_KEY.clientId);
    await sheet(page).locator('input[name="client-secret"]').fill(DEFAULT_KEY.clientSecret);
    await sheet(page).locator('.sheet-foot').getByRole('button', { name: 'Connect', exact: true }).tap();
    await expectText(screen(page), 'punt_tester Connected · key TEST••••');
    await page.reload();
    await page.locator('#app nav.tabbar').waitFor();
    await expectText(screen(page), 'Connect to start trading');
    assert.equal(await stored(page, KEYS_STORAGE), null);
  });

  e2e('Account: when the stored key is gone (removed in another tab) the app signs out quietly once the session needs renewing', { btc: 50000, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await expectText(screen(page).locator('.wallet'), 'open P&L · 1 position');
    await expectText(page.locator('nav.tabbar .tab-dot'), '1');
    // another tab disconnects: the key leaves storage, this tab's session is still running
    await page.evaluate((k) => localStorage.removeItem(k), KEYS_STORAGE);
    const auths = mock.callsTo('public/auth').length;
    mock.expireToken(); // ...until its token runs out and there is no key to renew it with
    await expectText(screen(page).locator('.wallet'), 'Trade perps with test money', { timeout: 12000 });
    assert.doesNotMatch(await textOf(screen(page)), /Reconnect|did not accept|session ended/i, 'a sign-out, not an error');
    assert.equal(await page.locator('.toasts .toast.tone-bad').count(), 0);
    await expectGone(page.locator('nav.tabbar .tab-dot'));
    assert.equal(mock.callsTo('public/auth').length, auths, 'nothing to sign in with, so no sign-in was attempted');
    await switchTab(page, 'Portfolio');
    await expectText(screen(page), 'Connect to start trading');
    await switchTab(page, 'Account');
    await expectText(screen(page), 'Connect to start trading');
    assert.equal(await screen(page).getByRole('button', { name: 'Disconnect' }).count(), 0);
    const privateCalls = () => mock.calls.filter((c) => c.method.startsWith('private/')).length;
    const before = privateCalls();
    await sleep(4500);
    assert.equal(privateCalls(), before, 'the account is no longer polled');
  });

  e2e('Activity: coming back to the app reloads the fills', { btc: 50000 }, async (app) => {
    const { page, mock } = app;
    await waitConnected(app);
    await switchTab(page, 'Activity');
    await expectText(screen(page), 'No trades yet', { timeout: 12000 });
    const loads = () => mock.callsTo('private/get_user_trades_by_currency').length;
    await sleep(500);
    const before = loads();

    // ---- the phone goes to another app, and a fill happens on the exchange meanwhile
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    mock.addTrades([{ instrument_name: BTC, direction: 'sell', amount: 0.02, price: 49000, ageMs: 1000, profit_loss: -20, reduce_only: true }]);
    await sleep(1500);
    assert.equal(loads(), before, 'nothing is fetched while the app is in the background');
    assert.equal(await screen(page).locator('[role="listitem"]').count(), 0);

    // ---- back to the front: the list is fetched again, without a tap
    await page.evaluate(() => {
      delete document.hidden;
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.equal(await page.evaluate(() => document.hidden), false);
    await expectText(screen(page).locator('[role="listitem"]').first(), 'Sold BTC 0.02 BTC at $49,000.0');
    await expectText(screen(page).locator('[role="listitem"]').first(), '−$20.00 realised');
    assert.ok(loads() > before);

    // ---- on another tab of the app the same event loads nothing
    await switchTab(page, 'Portfolio');
    await sleep(300);
    const idle = loads();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await sleep(800);
    assert.equal(loads(), idle, 'Activity only reloads while it is the tab on show');
  });

  // ================================================== preferences and the network

  e2e('Preferences: stored values of the wrong shape are ignored one by one, the good ones kept', {
    btc: 50000,
    prefs: { favourites: ['NVDA', 42, '<img src=x onerror=alert(1)>', 'eth', null, 'BTC', 'A'.repeat(25), { base: 'SOL' }], range: '5Y', sort: 'evil', hideBalances: 'yes', extra: { nested: true } },
  }, async (app) => {
    const { page } = app;
    await waitConnected(app);
    const rows = screen(page).locator('[role="listitem"]');
    await rows.first().waitFor();
    // sort: not one of volume / gainers / losers / name -> volume
    await expectText(screen(page).locator('.sort-btn'), /^volume$/i);
    assert.deepEqual((await listedBases(page)).slice(0, 3), [...LISTED].sort(byVolume).map((r) => r.base).slice(0, 3));
    // hideBalances: only a real `true` hides anything
    await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00');
    assert.equal(await screen(page).locator('.money.masked').count(), 0);
    // favourites: only strings shaped like a ticker survive
    await screen(page).locator('.chips').getByRole('button', { name: 'Watchlist', exact: true }).tap();
    await waitUntil(async () => (await rows.count()) === 2, { message: 'the two valid favourites' });
    assert.deepEqual([...(await listedBases(page))].sort(), ['BTC', 'NVDA']);
    assert.equal(await page.locator('img[src="x"]').count(), 0);
    // range: not one of the five -> 1D
    await openMarket(app, 'NVDA');
    const ranges = marketPage(page).getByRole('group', { name: 'Chart range' }).getByRole('button');
    assert.deepEqual(await ranges.evaluateAll((els) => els.filter((el) => el.getAttribute('aria-pressed') === 'true').map((el) => el.textContent.trim())), ['1D']);
    assert.equal(await marketPage(page).getByRole('button', { name: 'Watchlist', exact: true }).getAttribute('aria-pressed'), 'true');

    // ---- well-formed values are honoured
    await page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ favourites: ['GOLD'], range: '1W', sort: 'name', hideBalances: true })), PREFS_STORAGE);
    await page.goto('about:blank');
    await page.goto(app.url(''));
    await rows.first().waitFor();
    await expectText(screen(page).locator('.sort-btn'), /^a–z$/i);
    await waitUntil(async () => (await screen(page).locator('.wallet .money.masked').count()) >= 1, { message: 'masked balances' });
    await screen(page).locator('.chips').getByRole('button', { name: 'Watchlist', exact: true }).tap();
    await waitUntil(async () => (await rows.count()) === 1, { message: 'the one favourite' });
    assert.deepEqual(await listedBases(page), ['GOLD']);
    await openMarket(app, 'GOLD');
    assert.deepEqual(await ranges.evaluateAll((els) => els.filter((el) => el.getAttribute('aria-pressed') === 'true').map((el) => el.textContent.trim())), ['1W']);

    // ---- something that is not an object at all, or not JSON: the defaults
    for (const junk of ['"favourites"', '[1,2,3]', 'null', '{"favourites":', '12']) {
      await page.evaluate(([k, v]) => localStorage.setItem(k, v), [PREFS_STORAGE, junk]);
      await page.goto('about:blank');
      await page.goto(app.url(''));
      await rows.first().waitFor();
      await expectText(screen(page).locator('.sort-btn'), /^volume$/i);
      await expectText(screen(page).locator('.wallet'), 'Account value $10,000.00');
      assert.equal(await screen(page).locator('.money.masked').count(), 0, junk);
      await screen(page).locator('.chips').getByRole('button', { name: 'Watchlist', exact: true }).tap();
      await waitUntil(async () => (await rows.count()) === 3, { message: 'the default watchlist for ' + junk });
      assert.deepEqual(await listedBases(page), ['BTC', 'ETH', 'SOL'], junk);
    }
  });

  e2e('Network: the font comes from the app itself, nothing is fetched from a third party, and the page\'s own policy refuses any host but the Deribit test network', { connected: false, hash: '#/m/BTC' }, async (app) => {
    const { page, mock } = app;
    await marketPage(page).locator('.hero-price .ticking').waitFor();
    await marketPage(page).locator('svg path').first().waitFor({ state: 'attached' });
    const origin = new URL(app.baseUrl).origin;

    // ---- the policy in the page
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    const policy = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
    assert.deepEqual(policy['connect-src'], ['https://test.deribit.com', 'wss://test.deribit.com']);
    assert.deepEqual(policy['default-src'], ["'self'"]);
    assert.deepEqual(policy['script-src'], ["'self'"], 'no inline or evaluated script');
    assert.deepEqual(policy['font-src'], ["'self'"]);
    assert.deepEqual(policy['object-src'], ["'none'"]);
    assert.deepEqual(policy['base-uri'], ["'none'"]);
    assert.deepEqual(policy['form-action'], ["'none'"]);
    for (const [name, values] of Object.entries(policy)) {
      for (const v of values) assert.doesNotMatch(v, /^\*$|^https?:$|unsafe-eval|googleapis|gstatic/, `${name} ${v}`);
    }

    // ---- the display font is one of the app's own files, and it loaded
    await page.evaluate(() => document.fonts.ready);
    const loaded = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name));
    assert.ok(loaded.includes(origin + '/fonts/bricolage-grotesque-latin.woff2'), 'the font file was fetched from the app: ' + loaded.filter((u) => /font/i.test(u)).join(', '));
    const faces = await page.evaluate(() => [...document.fonts].map((f) => ({ family: f.family.replace(/["']/g, ''), status: f.status })));
    assert.ok(faces.some((f) => /Bricolage/i.test(f.family) && f.status === 'loaded'), 'the display font is loaded: ' + JSON.stringify(faces));
    assert.match(await page.evaluate(() => getComputedStyle(document.querySelector('.hero-price')).fontFamily), /Bricolage/i);

    // ---- everything the page fetched or links to is its own origin or the test network
    const hosts = new Set(loaded.map((u) => new URL(u).host));
    assert.deepEqual([...hosts].sort(), [new URL(app.baseUrl).host, 'test.deribit.com'].sort());
    const referenced = await page.evaluate(() => [...document.querySelectorAll('link[href], script[src], img[src], source[src], iframe[src]')].map((el) => new URL(el.getAttribute('href') || el.getAttribute('src'), location.href).host));
    for (const host of referenced) assert.ok(host === new URL(app.baseUrl).host || host === 'test.deribit.com', 'the page references ' + host);
    assert.deepEqual(mock.blocked, []);

    // ---- and the browser itself refuses to connect anywhere else, even if code tried
    const violations = await page.evaluate(async () => {
      const seen = [];
      document.addEventListener('securitypolicyviolation', (e) => seen.push([e.effectiveDirective, e.blockedURI]));
      const outcomes = [];
      for (const url of ['https://example.com/collect?key=secret', 'https://www.deribit.com/api/v2/public/get_time', 'http://test.deribit.com/api/v2/public/get_time']) {
        outcomes.push(
          await fetch(url, { mode: 'no-cors' }).then(
            () => 'sent',
            () => 'refused',
          ),
        );
      }
      await new Promise((r) => setTimeout(r, 100));
      return { seen, outcomes };
    });
    assert.deepEqual(violations.outcomes, ['refused', 'refused', 'refused']);
    assert.deepEqual(violations.seen.map(([directive]) => directive), ['connect-src', 'connect-src', 'connect-src']);
    assert.deepEqual(mock.blocked, [], 'the policy stopped the requests before they left the page');
    // the refusals are on the console, as they should be; anything else there is a real error
    const expected = app.errors.filter((e) => /Content Security Policy/i.test(e));
    for (const host of ['https://example.com/', 'https://www.deribit.com/', 'http://test.deribit.com/']) {
      assert.ok(expected.some((e) => e.includes(host)), `the console names the refused request to ${host}: ` + app.errors.join('\n'));
    }
    for (const e of expected) app.errors.splice(app.errors.indexOf(e), 1);
  });

  // ==================================================== small screens, offline

  for (const viewport of [{ width: 320, height: 568 }, { width: 360, height: 640 }]) {
    e2e(`Small screens: at ${viewport.width} x ${viewport.height} the ticket's confirm control is fully on screen and usable, for Market and for Limit`, { btc: 50000, hash: '#/m/BTC', viewport }, async (app) => {
      const { page, mock } = app;
      assert.deepEqual(page.viewportSize(), viewport);
      await waitConnected(app);
      await openTicket(page, 'Long');
      await typeKeys(page, '1000');
      await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');

      /** The element's box once it has stopped moving (sheets ease into place). */
      const settledBox = async (locator) => {
        let box = await locator.boundingBox();
        for (let i = 0; i < 40; i++) {
          await sleep(50);
          const next = await locator.boundingBox();
          if (box && next && Math.abs(next.y - box.y) < 0.5 && Math.abs(next.x - box.x) < 0.5 && Math.abs(next.height - box.height) < 0.5) return next;
          box = next;
        }
        return box;
      };
      /** Fully inside the viewport, and really the thing under a finger at its centre and corners. */
      const onScreen = async (selector, what) => {
        const el = sheet(page).locator(selector);
        assert.equal(await el.count(), 1, what);
        const box = await settledBox(el);
        assert.ok(box && box.width > 0 && box.height > 0, `${what} has a size`);
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 0.5 && box.y + box.height <= viewport.height + 0.5, `${what} is fully inside ${viewport.width} x ${viewport.height}: ${JSON.stringify(box)}`);
        const hit = await el.evaluate((node) => {
          const r = node.getBoundingClientRect();
          // the centre and the middle of each edge (corners may be rounded off)
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const points = [[cx, cy], [r.left + 3, cy], [r.right - 3, cy], [cx, r.top + 3], [cx, r.bottom - 3]];
          return points.map(([x, y]) => {
            const top = document.elementFromPoint(x, y);
            return !!top && (top === node || node.contains(top));
          });
        });
        assert.deepEqual(hit, [true, true, true, true, true], `${what} is not covered or clipped`);
        return box;
      };
      const layout = async (mode) => {
        const slide = await onScreen('.slide', `${mode}: the slide control`);
        await onScreen('.slide-thumb', `${mode}: the slide thumb`);
        const pad = await onScreen('.keypad', `${mode}: the keypad`);
        await onScreen('.amount-value', `${mode}: the amount`);
        await onScreen('.ticket-lines', `${mode}: the margin and fee lines`);
        await onScreen('.sheet-head button[aria-label="Close"]', `${mode}: the close button`);
        assert.ok(pad.y + pad.height <= slide.y + 0.5, `${mode}: the keypad ends above the slide control`);
        assert.ok(slide.height >= 44 && slide.width >= viewport.width * 0.8, `${mode}: the slide control keeps its size: ${JSON.stringify(slide)}`);
        // every key is a real target
        const keys = await sheet(page).locator('.keypad button').evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => [Math.round(r.width), Math.round(r.height)]));
        assert.equal(keys.length, 12);
        for (const [w, hgt] of keys) assert.ok(w >= 44 && hgt >= 36, `${mode}: a key of ${w} x ${hgt}`);
      };

      // ---- Market
      await layout('Market');

      // ---- Limit: one more row (the price field) has to fit
      await sheet(page).locator('.ticket-top').getByRole('button', { name: 'Limit', exact: true }).tap();
      await expectText(sheet(page).locator('.field'), 'Limit price $49,999.5');
      await onScreen('.field', 'Limit: the price field');
      await layout('Limit');
      // nothing scrolls sideways at this width
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal overflow');

      // ---- and it works: the slide confirms from where it sits
      await expectText(sheet(page).locator('.slide-label'), 'Slide to long BTC');
      await slideTouch(page);
      await expectText(sheet(page).locator('.result'), 'Limit order placed');
      assert.deepEqual(mock.callsTo('private/buy').map((c) => [c.params.type, c.params.price, c.params.amount]), [['limit', 49999.5, 0.02]]);
      const done = sheet(page).getByRole('button', { name: 'Done', exact: true });
      const doneBox = await settledBox(done);
      assert.ok(doneBox.y >= 0 && doneBox.y + doneBox.height <= viewport.height + 0.5, 'the Done button is on screen');
      await closeResult(page);
    });
  }

  /** Every button in a two-button row is inside the viewport, with its whole label showing. */
  async function assertButtonRowOnScreen(row, names, viewport) {
    await row.waitFor();
    await sleep(500); // sheets ease into place
    const boxes = await row.locator('button').evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { name: el.textContent.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom, clipped: el.scrollWidth > el.clientWidth + 1 };
      }),
    );
    assert.deepEqual(boxes.map((b) => b.name), names);
    for (const b of boxes) {
      assert.ok(b.left >= 0 && b.right <= viewport.width + 0.5, `"${b.name}" spans x ${b.left.toFixed(1)} to ${b.right.toFixed(1)} on a screen ${viewport.width} wide`);
      assert.ok(b.top >= 0 && b.bottom <= viewport.height + 0.5, `"${b.name}" spans y ${b.top.toFixed(1)} to ${b.bottom.toFixed(1)} on a screen ${viewport.height} tall`);
      assert.equal(b.clipped, false, `the label of "${b.name}" is cut off`);
    }
    assert.ok(boxes[0].right <= boxes[1].left, 'the two buttons do not overlap');
  }

  // BUG (css/app.css, ".sheet-foot.row-2 .btn"): the two buttons of a row cannot get
  // narrower than their labels (white-space: nowrap plus 22px of padding each side).
  // "View market" + "Close position" need 346px, so on a 320px phone the primary
  // button runs 8px off the right edge. It fitted while that button was "Close".
  for (const [viewport, todo] of [
    [{ width: 320, height: 568 }, undefined],
    [{ width: 360, height: 640 }, undefined],
  ]) {
    e2e(`Small screens: at ${viewport.width} x ${viewport.height} both buttons at the foot of the position sheet are fully on screen`, { todo, btc: 50000, viewport, prepare: (m) => m.seedPosition(BTC, 0.02, 50000) }, async (app) => {
      const { page } = app;
      await waitConnected(app);
      await switchTab(page, 'Portfolio');
      await screen(page).locator('.card-press').tap();
      await expectText(sheet(page).locator('.sheet-head'), 'BTC LONG 0.02 BTC');
      await assertButtonRowOnScreen(sheet(page).locator('.sheet-foot'), ['View market', 'Close position'], viewport);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal overflow');
    });
  }

  // BUG (css/app.css, ".sheet-foot.row-2 .btn"): the same row, on the Account tab:
  // "Keep connected" + "Remove key" need 361px, so at 320px the button that removes
  // the key runs 21px off the right edge.
  for (const [viewport, todo] of [
    [{ width: 320, height: 568 }, undefined],
    [{ width: 360, height: 640 }, undefined],
  ]) {
    e2e(`Small screens: at ${viewport.width} x ${viewport.height} both buttons of the disconnect confirmation are fully on screen`, { todo, viewport }, async (app) => {
      const { page } = app;
      await waitConnected(app);
      await switchTab(page, 'Account');
      await screen(page).getByRole('button', { name: 'Disconnect' }).tap();
      const row = screen(page).locator('.sheet-foot.row-2').filter({ has: page.getByRole('button', { name: 'Remove key' }) });
      await row.scrollIntoViewIfNeeded();
      await assertButtonRowOnScreen(row, ['Keep connected', 'Remove key'], viewport);
    });
  }

  e2e('Offline: the "You are offline" pill shows above the tabs, above the market page and above an open sheet, and goes when the connection is back', { connected: false }, async (app) => {
    const { page, context } = app;
    await screen(page).locator('[role="listitem"]').first().waitFor();
    const pill = page.locator('.offline');
    assert.equal(await pill.count(), 0);
    /** Where the pill is, and whether it is the topmost thing there (it lets taps through, so hit-test it as if it did not). */
    const seen = async (where) => {
      await pill.waitFor();
      await h.settle(page);
      await sleep(350); // pages and sheets ease into place
      const s = await pill.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const before = el.style.pointerEvents;
        el.style.pointerEvents = 'auto';
        // its centre and both ends, along the middle (the corners are rounded off)
        const cy = r.top + r.height / 2;
        const points = [[r.left + r.width / 2, cy], [r.left + 4, cy], [r.right - 4, cy]];
        const top = points.map(([x, y]) => {
          const t = document.elementFromPoint(x, y);
          return !!t && (t === el || el.contains(t));
        });
        el.style.pointerEvents = before;
        const cs = getComputedStyle(el);
        return { text: el.textContent.trim(), role: el.getAttribute('role'), box: { x: r.left, y: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height }, top, visible: cs.visibility === 'visible' && cs.display !== 'none' && Number(cs.opacity) > 0.9, vw: innerWidth, vh: innerHeight };
      });
      assert.equal(s.text, 'You are offline', where);
      assert.equal(s.role, 'status', where);
      assert.ok(s.visible && s.box.w > 60 && s.box.h > 16, `${where}: the pill is rendered: ${JSON.stringify(s.box)}`);
      assert.ok(s.box.x >= 0 && s.box.y >= 0 && s.box.right <= s.vw && s.box.bottom <= s.vh, `${where}: the pill is inside the viewport: ${JSON.stringify(s.box)}`);
      assert.deepEqual(s.top, [true, true, true], `${where}: nothing is drawn over the pill`);
      return s.box;
    };

    // ---- on a tab
    await context.setOffline(true);
    const onTab = await seen('on the Markets tab');
    const tabbar = await page.locator('nav.tabbar').boundingBox();
    assert.ok(onTab.bottom <= tabbar.y, 'it sits above the tab bar, not over it');

    // ---- on the market page (opened while offline: the list was already loaded)
    await screen(page).locator('[role="listitem"]').filter({ has: page.locator('.row-title', { hasText: /^BTC\b/ }) }).tap();
    await marketPage(page).locator('footer.cta').getByRole('button', { name: 'Long', exact: true }).waitFor();
    await seen('on the market page');

    // ---- over a sheet, where it moves out of the way of the sheet's own controls
    await openTicket(page, 'Long');
    const overSheet = await seen('over the ticket');
    const dialog = await sheet(page).boundingBox();
    assert.ok(overSheet.bottom <= dialog.y + 1, `it sits above the sheet, clear of its controls: pill ${JSON.stringify(overSheet)}, sheet top ${dialog.y}`);
    // a tap where the pill is goes through it: here, to the backdrop, which closes the sheet
    await page.touchscreen.tap(Math.round(overSheet.x + overSheet.w / 2), Math.round(overSheet.y + overSheet.h / 2));
    await expectGone(page.locator('.sheet-layer'));
    await seen('on the market page again');

    // ---- back online
    await context.setOffline(false);
    await expectGone(pill);
    await page.goBack();
    await expectGone(page.locator('.page'));
    assert.equal(await pill.count(), 0);
  });
});

// Runs after everything above: nothing anywhere logged an error.
test('No console errors or unhandled page errors in any test', () => {
  assert.ok(finished > 0, 'the browser tests ran');
  assert.deepEqual(suiteErrors, []);
});
