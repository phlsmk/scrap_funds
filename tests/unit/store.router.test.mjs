// js/lib/store.js: boot(), the hash router, sheets and the browser Back
// button, preferences and toasts. boot() starts the market-data loops, so this
// suite gives the store a scripted exchange and a small but faithful
// location / history pair, and keeps timers fake so nothing polls for real.

import { test, describe, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { SUITE, installBrowserStubs, fakeDeribit, flush, fixture } from './helpers/env.mjs';

const { storage } = installBrowserStubs();
mock.timers.enable({ apis: ['setTimeout'] });

// ---- a browser-like location + history, with the events the store listens to
const listeners = {};
globalThis.addEventListener = (type, fn) => void (listeners[type] ||= []).push(fn);
const documentListeners = {};
globalThis.document = { hidden: false, addEventListener: (type, fn) => void (documentListeners[type] ||= []).push(fn) };
const fire = (type) => (listeners[type] || []).forEach((fn) => fn({ type }));

const browser = {
  entries: [{ hash: '', state: null }],
  index: 0,
  /** With `deferred` on, back() and forward() only queue: `settle()` then performs them, as a real browser does a moment later. */
  deferred: false,
  queue: [],
  backs: 0,
  get entry() {
    return this.entries[this.index];
  },
  traverse(delta) {
    const to = this.index + delta;
    if (to < 0 || to >= this.entries.length) return;
    const from = this.entry.hash;
    this.index = to;
    fire('popstate');
    if (this.entry.hash !== from) fire('hashchange');
  },
  go(delta) {
    if (this.deferred) this.queue.push(delta);
    else this.traverse(delta);
  },
  settle() {
    while (this.queue.length) this.traverse(this.queue.shift());
  },
};
globalThis.location = {
  get hash() {
    return browser.entry.hash;
  },
  set hash(value) {
    // assigning location.hash adds a history entry and fires hashchange
    const hash = value.startsWith('#') ? value : '#' + value;
    if (hash === browser.entry.hash) return;
    browser.entries = browser.entries.slice(0, browser.index + 1);
    browser.entries.push({ hash, state: null });
    browser.index++;
    fire('hashchange');
  },
  get href() {
    return 'http://127.0.0.1/' + browser.entry.hash;
  },
};
globalThis.history = {
  get state() {
    return browser.entry.state;
  },
  get length() {
    return browser.entries.length;
  },
  pushState(state, _title, url) {
    browser.entries = browser.entries.slice(0, browser.index + 1);
    const hash = String(url).includes('#') ? String(url).slice(String(url).indexOf('#')) : '';
    browser.entries.push({ hash, state });
    browser.index++;
  },
  replaceState(state, _title, url) {
    const hash = String(url).includes('#') ? String(url).slice(String(url).indexOf('#')) : '';
    browser.entries[browser.index] = { hash, state };
  },
  back() {
    browser.backs++;
    browser.go(-1);
  },
  forward() {
    browser.go(1);
  },
};
function resetBrowser(hash = '') {
  browser.entries = [{ hash, state: null }];
  browser.index = 0;
  browser.deferred = false;
  browser.queue = [];
  browser.backs = 0;
}

/**
 * A test that boots a SECOND copy of the store must not leave its listeners behind:
 * every later hashchange / popstate would otherwise drive both copies.
 */
function dropListenersAfter(t) {
  const keep = (registry) => Object.fromEntries(Object.entries(registry).map(([type, fns]) => [type, fns.slice()]));
  const saved = [keep(listeners), keep(documentListeners)];
  t.after(() => {
    for (const [registry, was] of [[listeners, saved[0]], [documentListeners, saved[1]]]) {
      for (const type of Object.keys(registry)) registry[type] = was[type] || [];
    }
  });
}

let copies = 0;
/** A fresh copy of the store module, as after a page reload (state, router and preferences start over). */
const freshStore = () => import(`../../js/lib/store.js?copy=${++copies}`);

const server = fakeDeribit();
const instruments = fixture('instruments_usdc_future.json');
const summaries = fixture('book_summary_usdc_future.json');
server.on('public/get_instruments', () => instruments.result);
server.on('public/get_book_summary_by_currency', () => summaries.result);
globalThis.fetch = server.fetch;

storage.setItem('punt.prefs.v1', JSON.stringify({ favourites: ['DOGE'], hideBalances: true, somethingOld: 1 }));
resetBrowser('#/portfolio');
const store = await import('../../js/lib/store.js');

describe('boot', SUITE, () => {
  before(async () => {
    store.boot();
    await flush(6);
  });

  test('reads the starting route from the URL hash', () => {
    assert.deepEqual(store.get().route, { name: 'portfolio', params: {} });
    assert.equal(store.currentTab(), 'portfolio');
  });

  test('loads the instrument list once, with a plain GET', () => {
    const calls = server.of('public/get_instruments');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://test.deribit.com/api/v2/public/get_instruments?currency=USDC&kind=future');
    assert.equal(server.of('public/get_book_summary_by_currency')[0].url, 'https://test.deribit.com/api/v2/public/get_book_summary_by_currency?currency=USDC&kind=future');
  });

  test('keeps exactly the active USDC-settled linear perpetuals', () => {
    const { instruments: inst } = store.get();
    assert.equal(inst.status, 'ready');
    assert.equal(inst.error, null);
    const want = instruments.result
      .filter((i) => i.kind === 'future' && i.settlement_period === 'perpetual' && i.instrument_type === 'linear' && i.quote_currency === 'USDC' && i.settlement_currency === 'USDC' && i.is_active)
      .map((i) => i.instrument_name);
    assert.ok(want.length > 100 && want.length < instruments.result.length);
    assert.deepEqual([...inst.names].sort(), [...want].sort());
    assert.deepEqual(Object.keys(inst.byName).sort(), [...want].sort());
    for (const name of inst.names) {
      assert.match(name, /_USDC-PERPETUAL$/);
      const i = inst.byName[name];
      assert.equal(i.base, i.base_currency);
      assert.ok(['crypto', 'stocks', 'commodities', 'private'].includes(i.category), `${name}: ${i.category}`);
      assert.equal(name, store.instrumentNameOf(i.base));
    }
    assert.ok(!inst.names.some((n) => /-\d+[A-Z]{3}\d{2}$/.test(n)), 'no dated futures');
  });

  test('keeps the book-summary rows of perpetuals, ready for priceOf', () => {
    const { summaries: sum } = store.get();
    assert.equal(sum.error, null);
    assert.ok(sum.ts > 0);
    const names = Object.keys(sum.byName);
    assert.ok(names.length > 100);
    assert.ok(names.every((n) => n.endsWith('-PERPETUAL')));
    assert.equal(store.priceOf(store.get(), 'BTC_USDC-PERPETUAL'), summaries.result.find((r) => r.instrument_name === 'BTC_USDC-PERPETUAL').mark_price);
    assert.equal(store.priceOf(store.get(), 'NOPE_USDC-PERPETUAL'), null);
  });

  test('every listed market has a price to show', () => {
    const s = store.get();
    const missing = s.instruments.names.filter((n) => !(store.priceOf(s, n) > 0));
    assert.deepEqual(missing, []);
  });

  test('with no stored keys there is no account, and no private request is made', () => {
    assert.equal(store.get().auth.status, 'none');
    assert.equal(server.privates().length, 0);
    assert.equal(server.count('public/auth'), 0);
  });

  test('saved preferences are merged over the defaults, and only the keys the app knows are taken', () => {
    const { prefs } = store.get();
    // stored: { favourites: ['DOGE'], hideBalances: true, somethingOld: 1 }
    assert.deepEqual(prefs, { favourites: ['DOGE'], range: '1D', hideBalances: true, sort: 'volume' });
    assert.ok(!('somethingOld' in prefs), 'a key from an older version is not carried along');
  });

  test('a second boot() does nothing', async () => {
    const calls = server.calls.length;
    const registered = (listeners.hashchange || []).length;
    store.boot();
    await flush(3);
    assert.equal(server.calls.length, calls);
    assert.equal((listeners.hashchange || []).length, registered);
  });

  test('the online / offline events are reflected in state', () => {
    assert.equal(store.get().online, true);
    fire('offline');
    assert.equal(store.get().online, false);
    fire('online');
    assert.equal(store.get().online, true);
  });
});

describe('router', SUITE, () => {
  const go = (hash) => {
    location.hash = hash;
  };

  test('tabs and market pages are parsed from the hash', () => {
    resetBrowser('');
    const cases = [
      ['#/portfolio', { name: 'portfolio', params: {} }],
      ['#/activity', { name: 'activity', params: {} }],
      ['#/account', { name: 'account', params: {} }],
      ['#/markets', { name: 'markets', params: {} }],
      ['#/m/BTC', { name: 'market', params: { base: 'BTC' } }],
      ['#/m/btc', { name: 'market', params: { base: 'BTC' } }],
      ['#/m/1000PEPE', { name: 'market', params: { base: '1000PEPE' } }],
      ['#m/SOL', { name: 'market', params: { base: 'SOL' } }],
      ['#/m/', { name: 'markets', params: {} }],
      ['#/m', { name: 'markets', params: {} }],
      ['#/nonsense', { name: 'markets', params: {} }],
      ['#/', { name: 'markets', params: {} }],
      ['#', { name: 'markets', params: {} }],
    ];
    for (const [hash, want] of cases) {
      go(hash);
      assert.deepEqual(store.get().route, want, hash);
    }
  });

  test('a market hash is accepted only when it is shaped like a ticker: A-Z and 0-9, 1 to 24 characters', () => {
    resetBrowser('');
    const market = (base) => ({ name: 'market', params: { base } });
    const markets = { name: 'markets', params: {} };
    const cases = [
      // accepted
      ['#/m/S', market('S')],
      ['#/m/W', market('W')],
      ['#/m/1000BONK', market('1000BONK')],
      ['#/m/COIN50', market('COIN50')],
      ['#/m/' + 'A'.repeat(24), market('A'.repeat(24))],
      ['#/m/%42TC', market('BTC')], // an escaped letter is still that letter
      ['#/m/Doge', market('DOGE')],
      ['#/m/ETH/anything/after', market('ETH')], // only the first segment is the market
      // refused: the markets tab is shown instead
      ['#/m/' + 'A'.repeat(25), markets],
      ['#/m/BTC-USD', markets],
      ['#/m/BTC_USDC-PERPETUAL', markets],
      ['#/m/BTC%20', markets],
      ['#/m/%20BTC', markets],
      ['#/m/BTC.', markets],
      ['#/m/BTC?x=1', markets],
      ['#/m/B%2FC', markets],
      ['#/m/..', markets],
      ['#/m/%3Cscript%3E', markets],
      ['#/m/<img src=x onerror=alert(1)>', markets],
      ['#/m/BT\u00c7', markets],
      ['#/m/%C3%89TH', markets],
      ['#/m/\u0411\u0422\u0421', markets],
      ['#/m/__proto__', markets],
      ['#/m/%00', markets],
    ];
    for (const [hash, want] of cases) {
      go('#/portfolio'); // start each case from somewhere else
      go(hash);
      assert.deepEqual(store.get().route, want, hash);
    }
  });

  test('a malformed escape in the hash is the markets route, not an exception', () => {
    resetBrowser('');
    for (const hash of ['#/m/%', '#/m/%E0%A4%A', '#/m/BTC%', '#/m/%ZZ', '#/m/%C3', '#/%', '#/portfolio%']) {
      go('#/account');
      assert.doesNotThrow(() => go(hash), hash);
      assert.deepEqual(store.get().route, { name: 'markets', params: {} }, hash);
      assert.equal(store.currentTab(), 'markets', hash);
    }
  });

  test('openMarket navigates to the market page and keeps the tab underneath', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openMarket('ETH');
    assert.equal(location.hash, '#/m/ETH');
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'ETH' } });
    assert.equal(store.currentTab(), 'portfolio', 'the tab bar still shows where the market was opened from');
    assert.equal(history.length, 2, 'opening a market adds a history entry, so Back returns');
  });

  test('navigate() pushes an entry marked { inApp: true }; a replace leaves no mark', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    assert.equal(history.state, null);
    store.navigate('m/SOL');
    assert.deepEqual(history.state, { inApp: true });
    assert.deepEqual(browser.entries.map((e) => [e.hash, e.state]), [['#/portfolio', null], ['#/m/SOL', { inApp: true }]]);
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'SOL' } }, 'the route follows at once, without waiting for an event');

    store.navigate('account', { replace: true });
    assert.equal(history.length, 2);
    assert.equal(history.state, null);
    assert.equal(location.hash, '#/account');
    assert.deepEqual(store.get().route, { name: 'account', params: {} });

    store.navigate('/activity'); // a leading slash is tolerated
    assert.equal(location.hash, '#/activity');
    assert.deepEqual(history.state, { inApp: true });
    assert.equal(history.length, 3);
  });

  test('goBack from a market returns to the tab it was opened from', () => {
    resetBrowser('#/activity');
    fire('hashchange');
    store.openMarket('SOL');
    store.goBack();
    assert.deepEqual(store.get().route, { name: 'activity', params: {} });
    assert.equal(location.hash, '#/activity');
  });

  test('goBack from a market opened inside the app is the browser\'s own Back: one step, nothing rewritten', () => {
    resetBrowser('#/activity');
    fire('hashchange');
    store.openMarket('SOL');
    assert.deepEqual(history.state, { inApp: true });
    store.goBack();
    assert.equal(browser.backs, 1, 'history.back() was used');
    assert.equal(browser.index, 0);
    assert.deepEqual(browser.entries.map((e) => e.hash), ['#/activity', '#/m/SOL'], 'the market stays reachable with Forward');
    history.forward();
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'SOL' } });
  });

  test('goBack on a market opened directly (no history) lands on its tab instead of leaving the app', () => {
    resetBrowser('#/m/BTC');
    fire('hashchange');
    assert.equal(store.get().route.name, 'market');
    assert.equal(history.length, 1);
    store.goBack();
    assert.notEqual(store.get().route.name, 'market');
    assert.equal(history.length, 1, 'nothing was pushed');
  });

  test('goBack on a deep link never calls history.back(), whatever lies behind in the tab\'s history', () => {
    // the person arrives from another site: an entry sits behind this one, but it is not ours
    resetBrowser('');
    store.switchTab('markets');
    browser.entries = [{ hash: '#/somewhere-else', state: null }, { hash: '#/m/BTC', state: null }];
    browser.index = 1;
    fire('hashchange');
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'BTC' } });
    store.goBack();
    assert.equal(browser.backs, 0, 'history.back() would have left the app');
    assert.equal(browser.index, 1);
    assert.equal(history.length, 2);
    assert.equal(location.hash, '#/', 'the market entry was replaced by the markets tab');
    assert.equal(history.state, null);
    assert.deepEqual(store.get().route, { name: 'markets', params: {} });
  });

  test('goBack on a deep link returns to the tab the person was last on', () => {
    for (const tab of ['portfolio', 'activity', 'account']) {
      resetBrowser('');
      store.switchTab(tab);
      go('#/m/ETH'); // typed into the address bar: an entry without the in-app mark
      assert.equal(history.state, null);
      assert.equal(store.currentTab(), tab);
      store.goBack();
      assert.equal(browser.backs, 0, tab);
      assert.equal(location.hash, '#/' + tab);
      assert.deepEqual(store.get().route, { name: tab, params: {} });
      assert.equal(history.length, 2, 'replaced, not pushed');
    }
  });

  test('a deep link, then a market opened from it: the first Back is a real Back, the second leaves for the tab', () => {
    resetBrowser('');
    store.switchTab('markets');
    resetBrowser('#/m/BTC');
    fire('hashchange');
    store.openMarket('ETH');
    assert.deepEqual(browser.entries.map((e) => e.state), [null, { inApp: true }]);
    store.goBack();
    assert.equal(browser.backs, 1);
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'BTC' } });
    store.goBack();
    assert.equal(browser.backs, 1, 'no second history.back(): the deep link has nothing of ours behind it');
    assert.deepEqual(store.get().route, { name: 'markets', params: {} });
    assert.equal(location.hash, '#/');
  });

  test('goBack twice before the browser has moved goes back ONE step, not two', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openMarket('SOL');
    store.openMarket('ETH');
    browser.deferred = true; // a real history.back() takes effect a moment later
    store.goBack();
    store.goBack(); // an impatient double tap
    assert.equal(browser.backs, 1);
    browser.settle();
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'SOL' } });
    // once the first has landed, Back works again
    store.goBack();
    browser.settle();
    assert.deepEqual(store.get().route, { name: 'portfolio', params: {} });
    assert.equal(browser.backs, 2);
  });

  test('goBack on a tab (no market open) changes nothing', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.goBack();
    assert.equal(browser.backs, 0);
    assert.equal(history.length, 1);
    assert.equal(location.hash, '#/portfolio');
    assert.deepEqual(store.get().route, { name: 'portfolio', params: {} });
  });

  test('switchTab replaces the history entry instead of piling entries up', () => {
    resetBrowser('');
    fire('hashchange');
    for (const tab of ['portfolio', 'activity', 'account', 'markets', 'portfolio']) {
      store.switchTab(tab);
      assert.equal(store.get().route.name, tab);
      assert.equal(store.currentTab(), tab);
    }
    assert.equal(history.length, 1);
    assert.equal(location.hash, '#/portfolio');
    store.switchTab('markets');
    assert.equal(location.hash, '#/');
  });

  test('navigate() to the page already shown does not add a history entry', () => {
    resetBrowser('#/m/BTC');
    fire('hashchange');
    store.navigate('m/BTC');
    assert.equal(history.length, 1);
  });

  test('openMarket escapes what it is given, and the result still has to look like a ticker', () => {
    resetBrowser('');
    fire('hashchange');
    store.openMarket('1000PEPE');
    assert.equal(location.hash, '#/m/1000PEPE');
    assert.deepEqual(store.get().route, { name: 'market', params: { base: '1000PEPE' } });
    store.openMarket('A/B');
    assert.equal(location.hash, '#/m/A%2FB');
    assert.deepEqual(store.get().route, { name: 'markets', params: {} });
  });

  // decodeURIComponent throws URIError on a malformed escape, and boot() reads the route before
  // anything is rendered: opening the app at "#/m/%" used to leave a blank page.
  test('a malformed hash falls back to the markets tab instead of throwing', async (t) => {
    dropListenersAfter(t);
    resetBrowser('#/m/%');
    const fresh = await freshStore();
    assert.doesNotThrow(() => fresh.boot());
    assert.deepEqual(fresh.get().route, { name: 'markets', params: {} });
    assert.equal(fresh.currentTab(), 'markets');
    assert.equal(history.length, 1);
    assert.equal(location.hash, '#/m/%', 'the address is left as it is');
    await flush(4);
  });

  test('booting on a deep link to a market shows it; an unknown-looking one is the markets tab', async (t) => {
    dropListenersAfter(t);
    resetBrowser('#/m/sol');
    const a = await freshStore();
    a.boot();
    assert.deepEqual(a.get().route, { name: 'market', params: { base: 'SOL' } });
    assert.equal(a.currentTab(), 'markets', 'the tab underneath a deep link is the markets tab');
    resetBrowser('#/m/SOL_USDC-PERPETUAL');
    const b = await freshStore();
    b.boot();
    assert.deepEqual(b.get().route, { name: 'markets', params: {} });
    await flush(4);
  });
});

describe('sheets and the Back button', SUITE, () => {
  const TICKET = { type: 'ticket', instrumentName: 'BTC_USDC-PERPETUAL' };
  const POSITION = { type: 'position', instrumentName: 'BTC_USDC-PERPETUAL' };

  test('opening a sheet adds one history entry; closing it goes back', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(TICKET);
    assert.deepEqual(store.get().sheet, TICKET);
    assert.equal(history.length, 2);
    assert.deepEqual(Object.keys(history.state), ['sheet']);
    assert.equal(typeof history.state.sheet, 'string', 'the entry carries a token, not just a flag');
    assert.ok(history.state.sheet.length > 0);
    assert.equal(location.hash, '#/portfolio', 'the page underneath does not change');
    store.closeSheet();
    assert.equal(store.get().sheet, null);
    assert.equal(browser.index, 0);
    assert.equal(browser.backs, 1);
    assert.equal(store.get().route.name, 'portfolio');
  });

  test('every sheet entry gets its own token', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    const tokens = [];
    for (let i = 0; i < 12; i++) {
      store.openSheet(i % 2 ? TICKET : POSITION);
      tokens.push(history.state.sheet);
      store.closeSheet();
    }
    assert.equal(new Set(tokens).size, tokens.length, `tokens repeat: ${tokens.join(' ')}`);
    for (const token of tokens) assert.match(token, /^\S+$/);
    assert.equal(history.length, 2, 'each new sheet reuses the slot after the page');
    assert.equal(browser.index, 0);
  });

  test('the sheet entry copies what the page entry already carried, such as the in-app mark', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openMarket('BTC');
    assert.deepEqual(history.state, { inApp: true });
    store.openSheet(TICKET);
    assert.deepEqual(Object.keys(history.state).sort(), ['inApp', 'sheet']);
    assert.equal(history.state.inApp, true);
    assert.equal(typeof history.state.sheet, 'string');
    assert.equal(location.hash, '#/m/BTC');
    assert.equal(history.length, 3);
    assert.deepEqual(browser.entries[1].state, { inApp: true }, 'the page entry itself is not modified');
    // closing the sheet returns to the market, from which the in-app Back still works as a real Back
    store.closeSheet();
    assert.deepEqual(history.state, { inApp: true });
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'BTC' } });
    store.goBack();
    assert.deepEqual(store.get().route, { name: 'portfolio', params: {} });
    assert.equal(browser.index, 0);
  });

  test('the browser Back button closes an open sheet and stays on the page', () => {
    resetBrowser('#/m/BTC');
    fire('hashchange');
    store.openSheet(POSITION);
    history.back(); // the person presses Back
    assert.equal(store.get().sheet, null);
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'BTC' } });
  });

  test('swapping one sheet for another keeps a single history entry', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(POSITION);
    const token = history.state.sheet;
    store.openSheet({ type: 'trigger', instrumentName: 'BTC_USDC-PERPETUAL', kind: 'tp' });
    store.openSheet(POSITION);
    assert.equal(history.length, 2);
    assert.equal(history.state.sheet, token, 'the entry of the first sheet serves them all');
    assert.equal(store.get().sheet.type, 'position');
    store.closeSheet();
    assert.equal(store.get().sheet, null);
    assert.equal(browser.index, 0, 'one Back closes it, however many sheets were swapped');
  });

  test('closeSheet with nothing open does nothing', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.closeSheet();
    assert.equal(browser.index, 0);
    assert.equal(history.length, 1);
    assert.equal(browser.backs, 0);
    assert.equal(store.get().sheet, null);
  });

  test('a sheet restored without its history entry still closes', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.set({ sheet: { type: 'connect' } }); // set directly: no history entry behind it
    store.closeSheet();
    assert.equal(store.get().sheet, null);
    assert.equal(browser.index, 0);
    assert.equal(browser.backs, 0, 'there was no entry of the sheet to go back over');
  });

  test('closeSheet(then): the callback runs once, after the sheet is closed and the history is back on the page', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(POSITION);
    browser.deferred = true;
    const seen = [];
    store.closeSheet(() => seen.push({ sheet: store.get().sheet, index: browser.index, state: history.state }));
    assert.deepEqual(seen, [], 'not before the browser has stepped back');
    assert.notEqual(store.get().sheet, null);
    browser.settle();
    assert.deepEqual(seen, [{ sheet: null, index: 0, state: null }]);
    // nothing is left armed: later navigation does not run it again
    browser.deferred = false;
    store.openMarket('ETH');
    store.goBack();
    store.openSheet(TICKET);
    store.closeSheet();
    assert.equal(seen.length, 1);
  });

  test('closeSheet(then) with nothing open runs the callback at once', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    let ran = 0;
    store.closeSheet(() => ran++);
    assert.equal(ran, 1);
    assert.equal(browser.backs, 0);
  });

  test('closeSheet(then) on a sheet without a history entry closes it and runs the callback', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.set({ sheet: { type: 'connect' } });
    const seen = [];
    store.closeSheet(() => seen.push(store.get().sheet));
    assert.deepEqual(seen, [null]);
    assert.equal(browser.backs, 0);
  });

  test('"View market": closing the sheet and then opening the market leaves a clean history', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(POSITION);
    browser.deferred = true;
    store.closeSheet(() => store.openMarket('BTC')); // what the position sheet's "View market" does
    browser.settle();
    browser.deferred = false;
    assert.equal(store.get().sheet, null);
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'BTC' } });
    assert.deepEqual(browser.entries.map((e) => [e.hash, e.state]), [['#/portfolio', null], ['#/m/BTC', { inApp: true }]], 'the market took the place of the sheet entry');
    assert.equal(store.currentTab(), 'portfolio');
    store.goBack();
    assert.deepEqual(store.get().route, { name: 'portfolio', params: {} });
    assert.equal(store.get().sheet, null, 'Back from the market does not bring the sheet back');
  });

  test('used directly as a click handler: an event (not a function) is ignored as an argument', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(TICKET);
    assert.doesNotThrow(() => store.closeSheet({ type: 'click', preventDefault() {} }));
    assert.equal(store.get().sheet, null);
    assert.equal(browser.index, 0);
    assert.doesNotThrow(() => store.closeSheet({ type: 'click' })); // and again with nothing open
    assert.doesNotThrow(() => store.closeSheet('not a function'));
  });

  test('closeSheet is a no-op while its own Back is in flight: a double tap goes back ONE entry', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openMarket('BTC');
    store.openSheet(TICKET);
    assert.equal(browser.index, 2);
    browser.deferred = true;
    const ran = [];
    store.closeSheet(() => ran.push('first'));
    store.closeSheet(() => ran.push('second'));
    store.closeSheet();
    assert.equal(browser.backs, 1, 'a second history.back() would have left the market page too');
    assert.deepEqual(ran, []);
    browser.settle();
    assert.equal(browser.index, 1);
    assert.equal(store.get().sheet, null);
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'BTC' } });
    assert.deepEqual(ran, ['first'], 'the callback of the ignored call is not run');
    // and afterwards sheets open and close as usual
    browser.deferred = false;
    store.openSheet(POSITION);
    store.closeSheet();
    assert.equal(browser.index, 1);
    assert.equal(store.get().sheet, null);
  });

  test('the in-app Back is ignored too while a sheet is closing', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openMarket('BTC');
    store.openSheet(TICKET);
    browser.deferred = true;
    store.closeSheet();
    store.goBack();
    assert.equal(browser.backs, 1);
    browser.settle();
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'BTC' } });
  });

  test('Forward onto the entry of a sheet that was closed: the leftover entry is stepped off, no sheet appears', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(POSITION);
    store.closeSheet();
    assert.equal(browser.index, 0);
    assert.equal(history.length, 2, 'the closed sheet left a forward entry');
    const before = browser.backs;
    history.forward(); // the person presses Forward
    assert.equal(store.get().sheet, null);
    assert.equal(browser.index, 0, 'the app stepped back off the leftover entry');
    assert.equal(browser.backs, before + 1);
    assert.deepEqual(store.get().route, { name: 'portfolio', params: {} });
    // nothing is stuck: a new sheet opens with a new token and closes with one Back
    store.openSheet(TICKET);
    assert.equal(browser.index, 1);
    store.closeSheet();
    assert.equal(browser.index, 0);
    assert.equal(store.get().sheet, null);
  });

  test('the same with a browser whose traversals land later', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(POSITION);
    store.closeSheet();
    browser.deferred = true;
    history.forward();
    browser.settle();
    assert.equal(browser.index, 0);
    assert.equal(store.get().sheet, null);
    assert.equal(browser.queue.length, 0);
  });

  test('Forward onto a leftover entry while ANOTHER sheet is open closes that sheet and steps off', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(POSITION);
    store.closeSheet(); // index 0, a leftover entry ahead
    store.set({ sheet: { type: 'connect' } }); // a sheet on screen that does not own that entry
    history.forward();
    assert.equal(store.get().sheet, null, 'an entry that does not match the sheet on screen is not trusted');
    assert.equal(browser.index, 0);
  });

  test('after a reload the entry of the old sheet is stepped off at boot, and no sheet is shown', async (t) => {
    dropListenersAfter(t);
    resetBrowser('#/m/BTC');
    browser.entries = [
      { hash: '#/portfolio', state: null },
      { hash: '#/m/BTC', state: { inApp: true } },
      { hash: '#/m/BTC', state: { inApp: true, sheet: 'abc123:7' } }, // the page was reloaded with a sheet open
    ];
    browser.index = 2;
    browser.deferred = true; // boot() asks for the step back before it listens for the answer, as a browser allows
    const fresh = await freshStore();
    fresh.boot();
    assert.equal(browser.backs, 1, 'boot asked the browser to step back');
    browser.settle();
    browser.deferred = false;
    assert.equal(fresh.get().sheet, null);
    assert.equal(browser.index, 1, 'one step back, onto the page the sheet was opened from');
    assert.deepEqual(fresh.get().route, { name: 'market', params: { base: 'BTC' } });
    assert.deepEqual(history.state, { inApp: true });
    // the reloaded app carries on from there: Back goes to the tab, a new sheet gets a new token
    fresh.openSheet(TICKET);
    assert.equal(browser.index, 2);
    assert.notEqual(history.state.sheet, 'abc123:7');
    fresh.closeSheet();
    assert.equal(browser.index, 1);
    fresh.goBack();
    assert.deepEqual(fresh.get().route, { name: 'portfolio', params: {} });
    await flush(4);
  });

  test('a legacy sheet entry ({ sheet: true }) left by an older version is stepped off as well', () => {
    resetBrowser('#/portfolio');
    browser.entries = [{ hash: '#/portfolio', state: null }, { hash: '#/portfolio', state: { sheet: true } }];
    browser.index = 1;
    fire('popstate');
    assert.equal(browser.index, 0);
    assert.equal(store.get().sheet, null);
  });

  test('navigating by the address bar while a sheet is open closes the sheet', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(POSITION);
    const backs = browser.backs;
    location.hash = '#/m/ETH';
    assert.equal(store.get().sheet, null);
    assert.deepEqual(store.get().route, { name: 'market', params: { base: 'ETH' } });
    assert.equal(browser.backs, backs, 'no history.back(): the new entry is a page, not a sheet');
    assert.equal(location.hash, '#/m/ETH');
  });

  test('a sheet survives events that do not concern it', () => {
    resetBrowser('#/portfolio');
    fire('hashchange');
    store.openSheet(POSITION);
    fire('popstate'); // e.g. a same-entry notification
    fire('hashchange');
    assert.deepEqual(store.get().sheet, POSITION);
    assert.equal(browser.index, 1);
    store.closeSheet();
    assert.equal(store.get().sheet, null);
  });
});

describe('preferences read from storage', SUITE, () => {
  const DEFAULTS = { favourites: ['BTC', 'ETH', 'SOL'], range: '1D', hideBalances: false, sort: 'volume' };

  /** The preferences a freshly loaded app ends up with for a given stored text. */
  async function prefsFor(t, raw) {
    const was = storage.getItem('punt.prefs.v1');
    t.after(() => (was === null ? storage.removeItem('punt.prefs.v1') : storage.setItem('punt.prefs.v1', was)));
    if (raw === null) storage.removeItem('punt.prefs.v1');
    else storage.setItem('punt.prefs.v1', typeof raw === 'string' ? raw : JSON.stringify(raw));
    const fresh = await freshStore();
    return fresh.get().prefs;
  }

  test('nothing stored: the defaults', async (t) => {
    assert.deepEqual(await prefsFor(t, null), DEFAULTS);
  });

  test('well-typed values are all taken', async (t) => {
    const saved = { favourites: ['DOGE', '1000PEPE', 'S'], range: '1W', hideBalances: true, sort: 'gainers' };
    assert.deepEqual(await prefsFor(t, saved), saved);
  });

  test('every valid range and sort is accepted', async (t) => {
    for (const range of ['1H', '1D', '1W', '1M', '1Y']) assert.equal((await prefsFor(t, { range })).range, range);
    for (const sort of ['volume', 'gainers', 'losers', 'name']) assert.equal((await prefsFor(t, { sort })).sort, sort);
    assert.deepEqual(store.RANGES.map((r) => r.id), ['1H', '1D', '1W', '1M', '1Y'], 'the ranges the chart offers');
  });

  test('a range or sort the app does not offer falls back to the default', async (t) => {
    for (const range of ['2D', '1d', '', 'ALL', 5, null, true, ['1W'], { id: '1W' }, '1W ']) {
      assert.equal((await prefsFor(t, { range })).range, '1D', JSON.stringify(range));
    }
    for (const sort of ['change', 'price', 'Volume', '', 0, null, false, ['name'], { id: 'name' }, 'toString', '__proto__']) {
      assert.equal((await prefsFor(t, { sort })).sort, 'volume', JSON.stringify(sort));
    }
  });

  test('hideBalances is on only for a real true', async (t) => {
    assert.equal((await prefsFor(t, { hideBalances: true })).hideBalances, true);
    for (const v of [false, 'true', 'yes', 1, 0, null, {}, [], [true]]) {
      assert.strictEqual((await prefsFor(t, { hideBalances: v })).hideBalances, false, JSON.stringify(v));
    }
    assert.strictEqual((await prefsFor(t, { range: '1W' })).hideBalances, false, 'absent means off');
  });

  test('favourites: only ticker-shaped strings are kept, in their order', async (t) => {
    const prefs = await prefsFor(t, {
      favourites: ['BTC', 'btc', 'ETH ', '', 42, null, ['SOL'], { base: 'SOL' }, 'BTC-USD', 'SOL_USDC-PERPETUAL', '<img src=x>', 'A'.repeat(25), 'A'.repeat(24), '1000PEPE', 'É', true, 'W'],
    });
    assert.deepEqual(prefs.favourites, ['BTC', 'A'.repeat(24), '1000PEPE', 'W']);
  });

  test('favourites: an empty list stays empty (the person removed them all); a non-list is the default', async (t) => {
    assert.deepEqual((await prefsFor(t, { favourites: [] })).favourites, []);
    assert.deepEqual((await prefsFor(t, { favourites: ['???', 7] })).favourites, [], 'a list with nothing usable is still the person\'s list');
    for (const v of ['BTC', 'BTC,ETH', 7, null, true, { 0: 'BTC', length: 1 }, { BTC: true }]) {
      assert.deepEqual((await prefsFor(t, { favourites: v })).favourites, DEFAULTS.favourites, JSON.stringify(v));
    }
  });

  test('favourites: a runaway list is cut to 300', async (t) => {
    const many = Array.from({ length: 1000 }, (_, i) => 'M' + i);
    const prefs = await prefsFor(t, { favourites: many });
    assert.equal(prefs.favourites.length, 300);
    assert.deepEqual(prefs.favourites, many.slice(0, 300));
    const mixed = Array.from({ length: 700 }, (_, i) => (i % 2 ? 'M' + i : 'bad one'));
    assert.equal((await prefsFor(t, { favourites: mixed })).favourites.length, 300, 'the limit counts the entries that are kept');
  });

  test('one bad value does not spoil the others', async (t) => {
    assert.deepEqual(await prefsFor(t, { favourites: 'oops', range: '1M', hideBalances: true, sort: 'nope' }), { ...DEFAULTS, range: '1M', hideBalances: true });
    assert.deepEqual(await prefsFor(t, { favourites: ['XRP'], range: 99, hideBalances: 'x', sort: 'name' }), { ...DEFAULTS, favourites: ['XRP'], sort: 'name' });
  });

  test('everything else in storage is ignored: no extra keys reach the state', async (t) => {
    const prefs = await prefsFor(t, '{"range":"1W","welcomed":true,"theme":"dark","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"toString":"x"}');
    assert.deepEqual(Object.keys(prefs).sort(), ['favourites', 'hideBalances', 'range', 'sort']);
    assert.equal(prefs.range, '1W');
    assert.equal(typeof prefs.toString, 'function');
    assert.equal({}.polluted, undefined);
    assert.equal(prefs.polluted, undefined);
  });

  test('stored text that is not a preferences object is ignored altogether', async (t) => {
    for (const raw of ['', 'not json', '{"range":', 'null', '42', '"1W"', 'true', '[]', '["BTC"]', '{}']) {
      assert.deepEqual(await prefsFor(t, raw), DEFAULTS, JSON.stringify(raw));
    }
  });

  test('a storage that cannot be read gives the defaults', async (t) => {
    const original = globalThis.localStorage;
    t.after(() => (globalThis.localStorage = original));
    globalThis.localStorage = {
      getItem() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
      setItem() {},
      removeItem() {},
    };
    const fresh = await freshStore();
    assert.deepEqual(fresh.get().prefs, DEFAULTS);
  });

  test('each load gets its own copy of the defaults', async (t) => {
    const a = await prefsFor(t, null);
    const b = await prefsFor(t, null);
    assert.notEqual(a.favourites, b.favourites);
  });
});

describe('preferences and toasts', SUITE, () => {
  test('setPrefs merges, updates state and persists', () => {
    store.setPrefs({ range: '1W' });
    assert.equal(store.get().prefs.range, '1W');
    assert.equal(store.get().prefs.hideBalances, true, 'other preferences are untouched');
    const saved = JSON.parse(storage.getItem('punt.prefs.v1'));
    assert.equal(saved.range, '1W');
    assert.deepEqual(saved.favourites, ['DOGE']);
  });

  test('toggleFavourite adds and removes a market from the watchlist', () => {
    store.setPrefs({ favourites: ['BTC'] });
    store.toggleFavourite('ETH');
    assert.deepEqual(store.get().prefs.favourites, ['BTC', 'ETH']);
    store.toggleFavourite('BTC');
    assert.deepEqual(store.get().prefs.favourites, ['ETH']);
    store.toggleFavourite('ETH');
    assert.deepEqual(store.get().prefs.favourites, []);
    assert.deepEqual(JSON.parse(storage.getItem('punt.prefs.v1')).favourites, []);
  });

  test('a browser that refuses storage still applies the preference for this visit', (t) => {
    const original = globalThis.localStorage;
    t.after(() => (globalThis.localStorage = original));
    globalThis.localStorage = {
      getItem: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
    };
    assert.doesNotThrow(() => store.setPrefs({ sort: 'gainers' }));
    assert.equal(store.get().prefs.sort, 'gainers');
  });

  test('buzz never throws, with or without a vibration motor', (t) => {
    const original = globalThis.navigator;
    t.after(() => (globalThis.navigator = original));
    assert.doesNotThrow(() => store.buzz(8));
    globalThis.navigator = {};
    assert.doesNotThrow(() => store.buzz([10, 40, 18]));
    globalThis.navigator = {
      vibrate() {
        throw new Error('not allowed');
      },
    };
    assert.doesNotThrow(() => store.buzz());
  });

  test('toasts: at most three on screen, each dismissed after its time or by hand', () => {
    store.set({ toasts: [] });
    const a = store.toast('one');
    const b = store.toast('two', { tone: 'good', detail: 'more', ms: 1000 });
    store.toast('three', { tone: 'bad' });
    assert.deepEqual(store.get().toasts.map((x) => x.message), ['one', 'two', 'three']);
    assert.deepEqual(store.get().toasts[1], { id: b, message: 'two', detail: 'more', tone: 'good' });
    store.toast('four');
    assert.deepEqual(store.get().toasts.map((x) => x.message), ['two', 'three', 'four'], 'the oldest makes room');
    assert.notEqual(a, b);
    mock.timers.tick(1000);
    assert.deepEqual(store.get().toasts.map((x) => x.message), ['three', 'four'], '"two" asked for one second');
    store.dismissToast(store.get().toasts[0].id);
    assert.deepEqual(store.get().toasts.map((x) => x.message), ['four']);
    mock.timers.tick(3200);
    assert.deepEqual(store.get().toasts, []);
    assert.doesNotThrow(() => store.dismissToast(12345));
  });
});

describe('how long a toast stays', SUITE, () => {
  const shown = () => store.get().toasts.map((x) => x.message);
  const clear = () => {
    mock.timers.tick(10 * 60_000); // let every earlier toast run out
    store.set({ toasts: [] });
  };

  test('an ordinary or a good toast: 3.2 seconds', () => {
    for (const tone of [undefined, 'info', 'good']) {
      clear();
      store.toast('Order placed', tone ? { tone } : undefined);
      mock.timers.tick(3199);
      assert.deepEqual(shown(), ['Order placed'], String(tone));
      mock.timers.tick(1);
      assert.deepEqual(shown(), [], String(tone));
    }
  });

  test('a short error stays at least 7 seconds', () => {
    clear();
    store.toast('Failed', { tone: 'bad' });
    mock.timers.tick(3200);
    assert.deepEqual(shown(), ['Failed'], 'an error is not gone when an ordinary toast would be');
    mock.timers.tick(3799);
    assert.deepEqual(shown(), ['Failed'], 'still there at 6.999 s');
    mock.timers.tick(1);
    assert.deepEqual(shown(), []);
  });

  test('a long error stays longer: 60 ms for every character of the message and its detail', () => {
    clear();
    const message = 'No answer from Deribit, so the order may or may not have gone through. Check Portfolio before trying again.';
    const detail = 'BTC long, 0.0226 BTC at market, sent at 14:02 from this device';
    const reading = 60 * (message.length + detail.length);
    assert.ok(reading > 9000, 'this one needs more than the 7 second minimum');
    store.toast(message, { tone: 'bad', detail });
    mock.timers.tick(reading - 1);
    assert.deepEqual(shown(), [message]);
    mock.timers.tick(1);
    assert.deepEqual(shown(), []);
    // the detail counts by itself as well
    clear();
    store.toast('x', { tone: 'bad', detail: 'd'.repeat(199) });
    mock.timers.tick(11_999);
    assert.deepEqual(shown(), ['x']);
    mock.timers.tick(1);
    assert.deepEqual(shown(), []);
  });

  test('a message that is exactly at the hand-over (7000 ms of reading) is not cut short', () => {
    clear();
    store.toast('e'.repeat(117), { tone: 'bad' }); // 117 * 60 = 7020 ms
    mock.timers.tick(7019);
    assert.equal(shown().length, 1);
    mock.timers.tick(1);
    assert.equal(shown().length, 0);
    clear();
    store.toast('e'.repeat(116), { tone: 'bad' }); // 6960 ms of reading: the 7 s minimum applies
    mock.timers.tick(6999);
    assert.equal(shown().length, 1);
    mock.timers.tick(1);
    assert.equal(shown().length, 0);
  });

  test('an explicit ms wins for any tone, errors included', () => {
    clear();
    store.toast('quick error', { tone: 'bad', ms: 500 });
    store.toast('slow note', { ms: 20_000 });
    mock.timers.tick(499);
    assert.deepEqual(shown(), ['quick error', 'slow note']);
    mock.timers.tick(1);
    assert.deepEqual(shown(), ['slow note']);
    mock.timers.tick(19_499);
    assert.deepEqual(shown(), ['slow note']);
    mock.timers.tick(1);
    assert.deepEqual(shown(), []);
  });

  test('ms: 0 is an explicit choice too, not "use the default"', () => {
    clear();
    store.toast('blink', { tone: 'bad', ms: 0 });
    assert.deepEqual(shown(), ['blink']);
    mock.timers.tick(0);
    assert.deepEqual(shown(), []);
  });

  test('a long ordinary toast is not given extra time: only errors are', () => {
    clear();
    store.toast('n'.repeat(400), { tone: 'good', detail: 'd'.repeat(400) });
    mock.timers.tick(3200);
    assert.deepEqual(shown(), []);
  });

  test('a toast records its message, detail and tone, and non-text content does not break the timing', () => {
    clear();
    const id = store.toast('Saved');
    assert.deepEqual(store.get().toasts, [{ id, message: 'Saved', detail: '', tone: 'info' }]);
    clear();
    assert.doesNotThrow(() => store.toast(undefined, { tone: 'bad', detail: undefined }));
    mock.timers.tick(6999);
    assert.equal(store.get().toasts.length, 1);
    mock.timers.tick(1);
    assert.equal(store.get().toasts.length, 0);
  });
});

describe('set and subscribers', SUITE, () => {
  test('set merges a patch, or the result of a function of the current state', () => {
    store.set({ live: true });
    assert.equal(store.get().live, true);
    store.set((s) => ({ live: !s.live }));
    assert.equal(store.get().live, false);
    const before = store.get();
    store.set(null);
    store.set(() => null);
    assert.equal(store.get(), before, 'an empty patch leaves the state object untouched');
  });

  test('state objects are replaced, never mutated', () => {
    const before = store.get();
    const prefs = before.prefs;
    store.setPrefs({ range: '1M' });
    assert.notEqual(store.get(), before);
    assert.notEqual(store.get().prefs, prefs);
    assert.notEqual(prefs.range, '1M');
  });
});
