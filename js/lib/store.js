// Application state, the polling loops that keep it fresh, and the actions
// screens call. Screens read state with `useStore(selector)`.

import { useEffect, useRef, useState } from '../vendor/preact-htm.js';
import * as api from './api.js';
import { DeribitError, describeError } from './api.js';
import { baseOf, categoryOf, instrumentNameOf } from './meta.js';
import { amountForNotional, roundPrice, roundToStep } from './format.js';
import { openTicker } from './stream.js';

const PREFS_STORAGE = 'punt.prefs.v1';
const CURRENCY = 'USDC';

// ---------------------------------------------------------------------- store

const SORT_IDS = ['volume', 'gainers', 'losers', 'name'];
const RANGE_IDS = ['1H', '1D', '1W', '1M', '1Y'];

// Whatever is in storage may be old, edited or corrupt: take only values of the right shape.
function loadPrefs() {
  const prefs = { favourites: ['BTC', 'ETH', 'SOL'], range: '1D', hideBalances: false, sort: 'volume' };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_STORAGE) || 'null');
    if (saved && typeof saved === 'object') {
      if (Array.isArray(saved.favourites)) {
        prefs.favourites = saved.favourites.filter((b) => typeof b === 'string' && /^[A-Z0-9]{1,24}$/.test(b)).slice(0, 300);
      }
      if (RANGE_IDS.includes(saved.range)) prefs.range = saved.range;
      if (SORT_IDS.includes(saved.sort)) prefs.sort = saved.sort;
      prefs.hideBalances = saved.hideBalances === true;
    }
  } catch {
    /* fall through to defaults */
  }
  return prefs;
}

let state = {
  route: { name: 'markets', params: {} },
  online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  live: false, // true while the streaming connection is delivering prices
  instruments: { status: 'loading', byName: {}, names: [], error: null },
  summaries: { byName: {}, ts: 0, error: null },
  tickers: {}, // instrument name -> latest ticker
  auth: { status: api.loadKeys() ? 'connecting' : 'none', clientId: (api.loadKeys() || {}).clientId || '', error: null },
  account: { summary: null, ts: 0, error: null },
  positions: { list: [], ts: 0 },
  orders: { list: [], ts: 0 },
  trades: { list: [], status: 'idle', hasMore: false, error: null, phase: 'recent', cursor: null },
  scopeError: null, // set when the API key lacks a permission the app needs
  sheet: null, // { type, ...props }
  toasts: [],
  prefs: loadPrefs(),
};

const subs = new Set();
let notifying = false;

export const get = () => state;

export function set(patch) {
  const next = typeof patch === 'function' ? patch(state) : patch;
  if (!next) return;
  state = { ...state, ...next };
  if (notifying) return;
  notifying = true;
  queueMicrotask(() => {
    notifying = false;
    for (const fn of [...subs]) fn();
  });
}

export function shallowEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !Object.is(a[k], b[k])) return false;
  return true;
}

/** Subscribe a component to a slice of state. Re-renders only when the slice changes. */
export function useStore(selector, isEqual = Object.is) {
  const [, force] = useState(0);
  const value = selector(state);
  const ref = useRef(null);
  ref.current = { selector, value, isEqual };
  useEffect(() => {
    const check = () => {
      const c = ref.current;
      if (!c.isEqual(c.selector(state), c.value)) force((n) => n + 1);
    };
    subs.add(check);
    check();
    return () => subs.delete(check);
  }, []);
  return value;
}

// ---------------------------------------------------------------------- prefs

export function setPrefs(patch) {
  const prefs = { ...state.prefs, ...patch };
  set({ prefs });
  try {
    localStorage.setItem(PREFS_STORAGE, JSON.stringify(prefs));
  } catch {
    /* preferences simply do not persist in this browser */
  }
}

export function toggleFavourite(base) {
  const favs = state.prefs.favourites;
  setPrefs({ favourites: favs.includes(base) ? favs.filter((b) => b !== base) : [...favs, base] });
  buzz(8);
}

/** A short vibration where the device supports one. */
export function buzz(pattern = 8) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {
    /* no haptics */
  }
}

// --------------------------------------------------------------------- toasts

let toastId = 1;

export function toast(message, { tone = 'info', detail = '', ms } = {}) {
  const id = toastId++;
  set((s) => ({ toasts: [...s.toasts.slice(-2), { id, message, detail, tone }] }));
  const reading = tone === 'bad' ? Math.max(7000, 60 * (String(message).length + String(detail).length)) : 3200;
  setTimeout(() => dismissToast(id), ms ?? reading);
  return id;
}

export function dismissToast(id) {
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

// --------------------------------------------------------------------- router

const TABS = ['markets', 'portfolio', 'activity', 'account'];

function parseHash() {
  const h = (typeof location === 'undefined' ? '' : location.hash).replace(/^#\/?/, '');
  const [head, arg] = h.split('/');
  if (head === 'm' && arg) {
    let base = '';
    try {
      base = decodeURIComponent(arg).toUpperCase();
    } catch {
      /* malformed escape */
    }
    // only something shaped like a ticker is ever shown or looked up
    return /^[A-Z0-9]{1,24}$/.test(base) ? { name: 'market', params: { base } } : { name: 'markets', params: {} };
  }
  if (TABS.includes(head)) return { name: head, params: {} };
  return { name: 'markets', params: {} };
}

let lastTab = 'markets';

export function currentTab() {
  return state.route.name === 'market' ? lastTab : state.route.name;
}

// A sheet owns one history entry, so the browser's Back closes it. The entry
// carries a token: an entry left over from a reload or a Forward press does
// not match the sheet on screen and is stepped off instead of trusted.
let sheetToken = null;
let sheetSeq = 0;
let traversing = false; // a history.back() of ours is on its way
let afterClose = null;

function syncRoute() {
  traversing = false;
  const route = parseHash();
  if (route.name !== 'market') lastTab = route.name;
  const patch = { route };
  const entry = (history.state && history.state.sheet) || null;
  const open = !!state.sheet && entry === sheetToken;
  if (state.sheet && !open) {
    patch.sheet = null;
    sheetToken = null;
  }
  set(patch);
  if (!open && entry) {
    traversing = true;
    history.back();
    return;
  }
  if (!state.sheet && afterClose) {
    const fn = afterClose;
    afterClose = null;
    fn();
  }
}

export function navigate(path, { replace = false } = {}) {
  const url = '#/' + path.replace(/^\/+/, '');
  if (replace) {
    history.replaceState(null, '', url);
    syncRoute();
  } else if (location.hash !== url) {
    // marked so the in-app Back arrow knows there is an app screen to return to
    history.pushState({ inApp: true }, '', url);
    syncRoute();
  }
}

export function openMarket(base) {
  navigate('m/' + encodeURIComponent(base));
}

export function switchTab(tab) {
  buzz(5);
  navigate(tab === 'markets' ? '' : tab, { replace: true });
}

export function goBack() {
  if (traversing) return;
  if (state.route.name === 'market' && history.state && history.state.inApp) {
    traversing = true;
    history.back();
  } else {
    // opened from a link or bookmark: there is no app screen behind this one
    navigate(lastTab === 'markets' ? '' : lastTab, { replace: true });
  }
}

export function openSheet(sheet) {
  const already = !!state.sheet;
  set({ sheet });
  if (!already) {
    sheetToken = Date.now().toString(36) + ':' + ++sheetSeq;
    history.pushState({ ...(history.state || {}), sheet: sheetToken }, '', location.href);
  }
}

/** Close the open sheet. `then` runs once it is closed (it is also used directly as a click handler). */
export function closeSheet(then) {
  const after = typeof then === 'function' ? then : null;
  if (!state.sheet) {
    if (after) after();
    return;
  }
  if (traversing) return;
  if (sheetToken && history.state && history.state.sheet === sheetToken) {
    traversing = true;
    afterClose = after;
    history.back();
  } else {
    sheetToken = null;
    set({ sheet: null });
    if (after) after();
  }
}

// ---------------------------------------------------------------------- loops

/** Repeats an async task, backing off on failure and pausing while the tab is hidden. */
class Loop {
  constructor(task, interval) {
    this.task = task;
    this.interval = interval;
    this.timer = null;
    this.running = false;
    this.active = false;
    this.failures = 0;
    this.again = false;
  }
  start() {
    if (this.active) return;
    this.active = true;
    this.kick();
  }
  stop() {
    this.active = false;
    clearTimeout(this.timer);
    this.timer = null;
  }
  setInterval(ms) {
    if (ms === this.interval) return;
    this.interval = ms;
    if (this.active && !this.running) this.kick();
  }
  /** Run now (or straight after the run in progress). */
  kick() {
    if (!this.active) return;
    if (this.running) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.run();
  }
  async run() {
    if (!this.active) return;
    if (typeof document !== 'undefined' && document.hidden) {
      this.timer = setTimeout(() => this.run(), 1000);
      return;
    }
    this.running = true;
    try {
      await this.task();
      this.failures = 0;
    } catch (e) {
      this.failures = e instanceof DeribitError && e.code === 'stale' ? 0 : this.failures + 1;
    }
    this.running = false;
    if (!this.active) return;
    if (this.again) {
      this.again = false;
      this.run();
      return;
    }
    const backoff = Math.min(30000, this.interval * 2 ** Math.min(this.failures, 4));
    this.timer = setTimeout(() => this.run(), this.failures ? backoff : this.interval);
  }
}

// --------------------------------------------------------------- market data

function isUsdcPerp(i) {
  return (
    i.kind === 'future' &&
    i.settlement_period === 'perpetual' &&
    i.instrument_type === 'linear' &&
    i.quote_currency === CURRENCY &&
    (i.settlement_currency || CURRENCY) === CURRENCY
  );
}

async function loadInstruments() {
  try {
    const list = await api.pub('get_instruments', { currency: CURRENCY, kind: 'future' });
    const byName = {};
    for (const i of list) {
      if (!isUsdcPerp(i) || i.is_active === false) continue;
      byName[i.instrument_name] = { ...i, base: i.base_currency, category: categoryOf(i) };
    }
    set({ instruments: { status: 'ready', byName, names: Object.keys(byName), error: null } });
  } catch (e) {
    // keep whatever was already loaded: a failed refresh should not blank the list
    set((s) => ({
      instruments: s.instruments.names.length
        ? s.instruments
        : { ...s.instruments, status: 'error', error: describeError(e) },
    }));
    throw e;
  }
}

async function loadSummaries() {
  try {
    const rows = await api.pub('get_book_summary_by_currency', { currency: CURRENCY, kind: 'future' });
    const byName = {};
    for (const r of rows) {
      if (r.instrument_name.endsWith('-PERPETUAL')) byName[r.instrument_name] = r;
    }
    set({ summaries: { byName, ts: Date.now(), error: null } });
  } catch (e) {
    set((s) => ({ summaries: { ...s.summaries, error: describeError(e) } }));
    throw e;
  }
}

const instrumentsLoop = new Loop(loadInstruments, 10 * 60 * 1000);
const summariesLoop = new Loop(loadSummaries, 5000);

export function retryMarkets() {
  set((s) => ({ instruments: { ...s.instruments, status: s.instruments.names.length ? 'ready' : 'loading', error: null } }));
  instrumentsLoop.kick();
  summariesLoop.kick();
}

// Live ticker for the market on screen: streamed when possible, polled otherwise.
const watchers = new Map(); // instrument name -> { count, close }

// Streamed tickers can arrive ten times a second; the screen needs a few.
const TICK_MS = 300;
const pendingTicks = new Map();
let tickTimer = null;

function flushTicks() {
  tickTimer = null;
  if (!pendingTicks.size) return;
  const next = { ...state.tickers };
  for (const [name, t] of pendingTicks) next[name] = t;
  pendingTicks.clear();
  set({ tickers: next });
}

function applyTicker(t) {
  if (!t || !t.instrument_name) return;
  const prev = pendingTicks.get(t.instrument_name) || state.tickers[t.instrument_name];
  if (prev && prev.timestamp > t.timestamp) return;
  pendingTicks.set(t.instrument_name, { ...t, at: Date.now() });
  if (!state.tickers[t.instrument_name]) flushTicks(); // show the first price at once
  else if (!tickTimer) tickTimer = setTimeout(flushTicks, TICK_MS);
}

export function watchTicker(name) {
  let w = watchers.get(name);
  if (!w) {
    w = { count: 0, close: openTicker(name, applyTicker, (live) => set({ live })) };
    watchers.set(name, w);
  }
  w.count++;
  return () => {
    w.count--;
    if (w.count <= 0) {
      w.close();
      watchers.delete(name);
      // an unwatched ticker goes stale at once: drop it so nothing prefers it
      pendingTicks.delete(name);
      set((s) => {
        if (!(name in s.tickers)) return null;
        const tickers = { ...s.tickers };
        delete tickers[name];
        return { tickers };
      });
    }
  };
}

/** Best current price for a market: streamed ticker first, list summary otherwise. */
export function priceOf(s, name) {
  const t = s.tickers[name];
  if (t && t.mark_price != null) return t.mark_price;
  const row = s.summaries.byName[name];
  return row ? row.mark_price : null;
}

// ------------------------------------------------------------------- charts

export const RANGES = [
  { id: '1H', label: '1H', resolution: '1', span: 60 * 60e3 },
  { id: '1D', label: '1D', resolution: '5', span: 24 * 60 * 60e3 },
  { id: '1W', label: '1W', resolution: '60', span: 7 * 24 * 60 * 60e3 },
  { id: '1M', label: '1M', resolution: '360', span: 30 * 24 * 60 * 60e3 },
  { id: '1Y', label: '1Y', resolution: '1D', span: 365 * 24 * 60 * 60e3 },
];

const chartCache = new Map();

export async function loadChart(name, rangeId, { signal } = {}) {
  const range = RANGES.find((r) => r.id === rangeId) || RANGES[1];
  const key = name + '|' + range.id;
  const hit = chartCache.get(key);
  if (hit && Date.now() - hit.ts < 20000) return hit.data;
  const end = Date.now();
  const res = await api.pub(
    'get_tradingview_chart_data',
    { instrument_name: name, resolution: range.resolution, start_timestamp: Math.floor(end - range.span), end_timestamp: end },
    { signal },
  );
  const points = [];
  const n = res && res.status === 'ok' && Array.isArray(res.ticks) ? res.ticks.length : 0;
  for (let i = 0; i < n; i++) {
    const c = res.close[i];
    if (c == null || !Number.isFinite(c)) continue;
    points.push({ t: res.ticks[i], c, o: res.open[i], h: res.high[i], l: res.low[i] });
  }
  const data = { points, range: range.id, from: end - range.span, to: end };
  chartCache.set(key, { ts: Date.now(), data });
  if (chartCache.size > 40) chartCache.delete(chartCache.keys().next().value);
  return data;
}

// ------------------------------------------------------------------ account

const TP_LABEL = 'punt-tp';
const SL_LABEL = 'punt-sl';

/** Position size in base-asset units, always positive. */
export function sizeOf(p) {
  const v = p.size_currency != null && p.size_currency !== 0 ? p.size_currency : p.size;
  return Math.abs(v || 0);
}

// Open orders arrive in two shapes: resting orders with a numeric price, and
// untriggered stop / take orders whose price is the string "market_price".
function normaliseOrder(o) {
  const type = String(o.order_type || '');
  const label = String(o.label || '');
  const isTrigger = o.order_state === 'untriggered' || /^(stop|take|trailing)/.test(type);
  const kind = !isTrigger
    ? null
    : type.startsWith('take') || label.startsWith(TP_LABEL)
      ? 'tp'
      : type.startsWith('stop') || label.startsWith(SL_LABEL)
        ? 'sl'
        : 'trigger';
  return {
    ...o,
    isTrigger,
    kind,
    limitPrice: typeof o.price === 'number' ? o.price : null,
    filled_amount: o.filled_amount || 0,
    remaining: Math.max(0, (o.amount || 0) - (o.filled_amount || 0)),
  };
}

// A take-profit or stop-loss this app placed is useless once its position is
// gone, and could later bite a new position. Cancel such leftovers once.
const swept = new Set();
const sweepTries = new Map();
let accountEpoch = 0; // bumped on connect and disconnect
function sweepOrphans(positions, orders) {
  const held = new Set(positions.map((p) => p.instrument_name));
  for (const o of orders) {
    const label = String(o.label || '');
    const ours = label.startsWith(TP_LABEL) || label.startsWith(SL_LABEL);
    if (!ours || !o.isTrigger || !o.reduce_only || held.has(o.instrument_name) || swept.has(o.order_id)) continue;
    cancelLeftover(o.order_id);
  }
}

function cancelLeftover(id) {
  swept.add(id);
  api.priv('cancel', { order_id: id }).then(
    () => accountLoop.kick(),
    (e) => {
      // network, timeout, rate limit, busy: try again later, a few times at most
      const n = (sweepTries.get(id) || 0) + 1;
      sweepTries.set(id, n);
      if (n < 4 && e instanceof DeribitError && e.isTransient) setTimeout(() => swept.delete(id), 4000 * n);
    },
  );
}

async function loadAccount() {
  if (state.auth.status === 'none') return;
  const epoch = accountEpoch;
  const settle = (p) => p.then((value) => ({ value }), (error) => ({ error }));
  const [summary, positions, orders] = await Promise.all([
    settle(api.priv('get_account_summary', { currency: CURRENCY, extended: true })),
    settle(api.priv('get_positions', { currency: CURRENCY, kind: 'future' })),
    settle(api.priv('get_open_orders_by_currency', { currency: CURRENCY, kind: 'future' })),
  ]);
  if (epoch !== accountEpoch) return; // disconnected or switched keys meanwhile
  const errors = [summary.error, positions.error, orders.error].filter(Boolean);
  if (errors.some((e) => e instanceof DeribitError && e.code === 'stale')) throw errors[0];

  // the stored key vanished (cleared in another tab, say): that is a sign-out, not an error
  if (errors.some((e) => e instanceof DeribitError && e.code === 'no_keys')) {
    accountLoop.stop();
    resetAccountState({ status: 'none', clientId: '', error: null });
    return;
  }

  const refused = errors.find((e) => e instanceof DeribitError && e.isAuth);
  if (refused) {
    accountLoop.stop();
    set((s) => ({ auth: { ...s.auth, status: 'error', error: describeError(refused) } }));
    throw refused;
  }

  const now = Date.now();
  const patch = {};
  if (!summary.error) patch.account = { summary: summary.value, ts: now, error: null };
  if (!positions.error) {
    const list = positions.value.filter((p) => sizeOf(p) > 0 && p.direction !== 'zero' && p.instrument_name.endsWith('-PERPETUAL'));
    patch.positions = { list, ts: now };
  }
  if (!orders.error) {
    patch.orders = { list: orders.value.filter((o) => o.instrument_name.endsWith('-PERPETUAL')).map(normaliseOrder), ts: now };
  }
  const first = errors[0];
  set((s) => ({
    ...patch,
    // one answer is enough to know the key works
    auth: errors.length < 3 ? { ...s.auth, status: 'ok', error: null } : s.auth,
    account: patch.account || { ...s.account, error: first ? describeError(first) : null },
    scopeError: errors.some((e) => e instanceof DeribitError && e.isScope) ? describeError(errors.find((e) => e.isScope)) : null,
  }));
  if (patch.positions && patch.orders) sweepOrphans(patch.positions.list, patch.orders.list);
  if (errors.length === 3) throw first;
}

const accountLoop = new Loop(loadAccount, 3500);

export function refreshAccount() {
  accountLoop.kick();
}

const EMPTY_TRADES = { list: [], status: 'idle', hasMore: false, error: null, phase: 'recent', cursor: null };

function resetAccountState(auth) {
  accountEpoch++;
  swept.clear();
  sweepTries.clear();
  set({
    auth,
    account: { summary: null, ts: 0, error: null },
    positions: { list: [], ts: 0 },
    orders: { list: [], ts: 0 },
    trades: EMPTY_TRADES,
    scopeError: null,
  });
}

/** Verify a pair of API credentials and start using them. Throws a DeribitError on refusal. */
export async function connect(clientId, clientSecret) {
  const keys = { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
  if (!keys.clientId || !keys.clientSecret) throw new DeribitError('missing', { code: 'missing' });
  const result = await api.verifyKeys(keys);
  const scopes = new Set(String(result.scope || '').split(/\s+/));
  const kept = api.adoptKeys(keys, result);
  accountLoop.stop();
  resetAccountState({ status: 'connecting', clientId: keys.clientId, error: null });
  accountLoop.start();
  const canTrade = scopes.has('trade:read_write');
  const canRead = (scopes.has('account:read') || scopes.has('account:read_write')) && (canTrade || scopes.has('trade:read'));
  return { kept, canTrade, canRead };
}

export function disconnect() {
  accountLoop.stop();
  api.clearKeys();
  resetAccountState({ status: 'none', clientId: '', error: null });
}

export function retryAuth() {
  if (!api.loadKeys()) return;
  set((s) => ({ auth: { ...s.auth, status: 'connecting', error: null } }));
  accountLoop.stop();
  accountLoop.start();
}

// ------------------------------------------------------------------- trades

// The exchange keeps the last 24 hours of fills in a "recent" store and older
// ones in a "historical" store, so a full feed pages through one, then the other.
const TRADES_PAGE = 50;
let tradesToken = 0;

export async function loadTrades({ more = false } = {}) {
  if (state.auth.status === 'none') return;
  if (more && (state.trades.status === 'loading' || !state.trades.hasMore)) return;
  const mine = ++tradesToken;
  const prior = more ? state.trades.list : [];
  let phase = more ? state.trades.phase : 'recent';
  let cursor = more ? state.trades.cursor : null;
  set((s) => ({ trades: { ...s.trades, status: 'loading', error: null } }));
  try {
    const seen = new Set(prior.map((t) => t.trade_id));
    const fresh = [];
    let hasMore = true;
    // keep going until the page shows something new or the feed really ends
    for (let guard = 0; guard < 6 && hasMore && !fresh.length; guard++) {
      const params = { currency: CURRENCY, kind: 'future', count: TRADES_PAGE, sorting: 'desc' };
      if (cursor) params.end_id = cursor; // inclusive: the boundary trade comes back and is dropped below
      if (phase === 'historical') params.historical = true;
      const res = await api.priv('get_user_trades_by_currency', params);
      if (mine !== tradesToken) return;
      const raw = res.trades || [];
      const added = raw.filter((t) => !seen.has(t.trade_id));
      for (const t of added) {
        seen.add(t.trade_id);
        if (t.instrument_name.endsWith('-PERPETUAL')) fresh.push(t);
      }
      if (raw.length) cursor = raw[raw.length - 1].trade_id;
      if (!res.has_more || !added.length) {
        if (phase === 'recent') phase = 'historical';
        else hasMore = false;
      }
    }
    set({ trades: { list: [...prior, ...fresh], status: 'ready', hasMore, error: null, phase, cursor } });
  } catch (e) {
    if (mine !== tradesToken) return;
    if (e instanceof DeribitError && e.code === 'stale') return;
    set((s) => ({ trades: { ...s.trades, status: 'error', error: describeError(e) } }));
  }
}

/** Bring the feed up to date without dropping the older pages already loaded. */
export async function refreshTrades() {
  const t = state.trades;
  if (state.auth.status === 'none' || t.status === 'loading') return;
  if (!t.list.length) {
    loadTrades();
    return;
  }
  const mine = tradesToken;
  try {
    const res = await api.priv('get_user_trades_by_currency', { currency: CURRENCY, kind: 'future', count: TRADES_PAGE, sorting: 'desc' });
    if (mine !== tradesToken) return; // a load started meanwhile: it has the newest fills anyway
    const raw = res.trades || [];
    const seen = new Set(state.trades.list.map((x) => x.trade_id));
    // a whole page of unseen fills: more may lie between them and the list, so start over
    if (raw.length >= TRADES_PAGE && raw.every((x) => !seen.has(x.trade_id))) loadTrades();
    else noteFills(raw);
  } catch {
    /* the list on screen stays as it is */
  }
}

// Fills returned by an order go straight into the feed, without waiting for a reload.
function noteFills(trades) {
  if (!Array.isArray(trades) || !trades.length || state.trades.status === 'idle') return;
  const seen = new Set(state.trades.list.map((t) => t.trade_id));
  const fresh = trades.filter((t) => t && t.trade_id && !seen.has(t.trade_id) && String(t.instrument_name).endsWith('-PERPETUAL'));
  if (!fresh.length) return;
  fresh.sort((a, b) => b.timestamp - a.timestamp);
  set((s) => ({ trades: { ...s.trades, list: [...fresh, ...s.trades.list] } }));
}

// ------------------------------------------------------------------- orders

function instrumentOf(name) {
  return state.instruments.byName[name] || null;
}

let labelSeq = 0;
/** A label unique to one order (64 characters at most), so it can be told apart later. */
function labelFor(prefix) {
  return `${prefix}-${Date.now().toString(36)}${(labelSeq++ % 1296).toString(36)}`;
}

/** What an order response amounts to: how much traded, at what price, and whether any rests. */
export function outcomeOf(result) {
  const order = (result && result.order) || {};
  const trades = (result && result.trades) || [];
  const traded = trades.reduce((sum, t) => sum + (t.amount || 0), 0);
  const filled = order.filled_amount != null ? order.filled_amount : traded;
  const cost = trades.reduce((sum, t) => sum + (t.amount || 0) * (t.price || 0), 0);
  const avg = order.average_price > 0 ? order.average_price : traded > 0 ? cost / traded : null;
  const amount = order.amount != null ? order.amount : filled;
  const state_ = order.order_state || (filled > 0 ? 'filled' : 'cancelled');
  return {
    order,
    trades,
    filled,
    amount,
    avg,
    resting: state_ === 'open' || state_ === 'untriggered',
    complete: filled > 0 && filled >= amount - 1e-12,
    limitPrice: typeof order.price === 'number' ? order.price : null,
    pnl: trades.reduce((sum, t) => sum + (t.profit_loss || 0), 0),
    fee: trades.reduce((sum, t) => sum + (t.fee || 0), 0),
  };
}

// Sends an order. A dropped connection leaves the outcome unknown, which the
// person must be told plainly rather than shown as a simple failure.
async function sendOrder(method, params) {
  try {
    const result = await api.priv(method, params);
    noteFills(result && result.trades);
    return result;
  } catch (e) {
    // a dropped connection, a timeout or a gateway error page all leave it open
    // whether the exchange acted: never present that as a plain failure
    const unsure = e instanceof DeribitError && (e.isNetwork || (e.code === 'http' && !(e.status >= 400 && e.status < 500)));
    if (unsure) throw new DeribitError('unknown_outcome', { code: 'unknown_outcome' });
    throw e;
  } finally {
    accountLoop.kick();
    setTimeout(() => accountLoop.kick(), 1200);
  }
}

/**
 * Place an order.
 * @param {{instrumentName:string, side:'buy'|'sell', amount:number, type?:'market'|'limit', price?:number, reduceOnly?:boolean}} o
 * @returns the exchange's `{ order, trades }`; read it with `outcomeOf`
 */
export async function placeOrder(o) {
  const instrument = instrumentOf(o.instrumentName);
  if (!instrument) throw new DeribitError('unknown_instrument', { code: 'unknown_instrument' });
  const amount = roundToStep(o.amount, instrument.min_trade_amount, 'floor');
  if (!(amount >= instrument.min_trade_amount)) throw new DeribitError('amount_too_small', { code: 'amount_too_small' });
  const params = { instrument_name: o.instrumentName, amount, type: o.type === 'limit' ? 'limit' : 'market', label: labelFor('punt') };
  if (params.type === 'limit') {
    // snap onto the tick in the person's favour: never pay more or sell for less than typed
    const price = roundPrice(o.price, instrument, o.side === 'sell' ? 'ceil' : 'floor');
    if (!(price > 0)) throw new DeribitError('invalid_price', { code: 'invalid_price' });
    params.price = price;
  }
  if (o.reduceOnly) params.reduce_only = true;
  return sendOrder(o.side === 'sell' ? 'sell' : 'buy', params);
}

/** Order amount for a USD notional at the current price, or 0 when below the minimum. */
export function amountFor(instrumentName, notionalUsd, price) {
  return amountForNotional(notionalUsd, price, instrumentOf(instrumentName));
}

/** Close all of a position (fraction 1) or part of it, at market. */
export async function closePosition(position, fraction = 1) {
  if (fraction >= 0.999) {
    // Its take-profit and stop-loss are cancelled by the leftover sweep once the
    // position is gone; other orders on the market are left alone.
    return sendOrder('close_position', { instrument_name: position.instrument_name, type: 'market' });
  }
  const instrument = instrumentOf(position.instrument_name);
  if (!instrument) throw new DeribitError('unknown_instrument', { code: 'unknown_instrument' });
  const amount = roundToStep(sizeOf(position) * fraction, instrument.min_trade_amount, 'floor');
  if (!(amount >= instrument.min_trade_amount)) throw new DeribitError('amount_too_small', { code: 'amount_too_small' });
  return sendOrder(position.direction === 'buy' ? 'sell' : 'buy', {
    instrument_name: position.instrument_name,
    amount,
    type: 'market',
    reduce_only: true,
    label: labelFor('punt-close'),
  });
}

/**
 * Attach a take-profit or stop-loss to a position: a reduce-only market order
 * that fires when the mark price crosses `triggerPrice`.
 * @param {'tp'|'sl'} kind
 */
export async function placeTrigger(position, kind, triggerPrice) {
  const instrument = instrumentOf(position.instrument_name);
  if (!instrument) throw new DeribitError('unknown_instrument', { code: 'unknown_instrument' });
  const long = position.direction === 'buy';
  const price = roundPrice(triggerPrice, instrument);
  if (!(price > 0)) throw new DeribitError('invalid_price', { code: 'invalid_price' });
  const mark = priceOf(state, position.instrument_name) ?? position.mark_price;
  const above = (kind === 'tp') === long; // which side of the mark the trigger belongs on
  if (mark > 0 && (above ? price <= mark : price >= mark)) throw new DeribitError('wrong_side', { code: 'wrong_side' });
  const amount = roundToStep(sizeOf(position), instrument.min_trade_amount, 'floor');
  if (!(amount >= instrument.min_trade_amount)) throw new DeribitError('amount_too_small', { code: 'amount_too_small' });
  return sendOrder(long ? 'sell' : 'buy', {
    instrument_name: position.instrument_name,
    amount,
    type: kind === 'tp' ? 'take_market' : 'stop_market',
    trigger: 'mark_price',
    trigger_price: price,
    reduce_only: true,
    label: labelFor(kind === 'tp' ? TP_LABEL : SL_LABEL),
  });
}

export async function cancelOrder(orderId) {
  try {
    return await api.priv('cancel', { order_id: orderId });
  } finally {
    accountLoop.kick();
  }
}

/** Margin Deribit would ask for an order of this size, per side. */
export function estimateMargins(instrumentName, amount, price, opts) {
  return api.priv('get_margins', { instrument_name: instrumentName, amount, price }, opts);
}

// ------------------------------------------------------------- derived views

/** Whole-account figures, whichever margin model the account uses. */
export function accountView(summary) {
  if (!summary) return null;
  const cross = !!summary.cross_collateral_enabled;
  const marginBalance = summary.margin_balance != null ? summary.margin_balance : summary.equity;
  return {
    // with cross collateral the USDC line is only one leg of the account
    value: cross && summary.total_equity_usd != null ? summary.total_equity_usd : summary.equity,
    cash: summary.balance,
    free: summary.available_funds,
    marginBalance,
    initialMargin: summary.initial_margin,
    maintenanceMargin: summary.maintenance_margin,
    used: marginBalance > 0 ? Math.min(1, Math.max(0, summary.initial_margin / marginBalance)) : 0,
    health: marginBalance > 0 ? summary.maintenance_margin / marginBalance : 0,
    cross,
    model: summary.margin_model || '',
    funded: summary.available_funds > 0 || marginBalance > 0,
  };
}

/** Positions enriched with the freshest mark price the app has. */
export function livePosition(s, p) {
  // A streamed mark counts only if it is newer than the position snapshot.
  const t = s.tickers[p.instrument_name];
  const streamed = t && t.mark_price != null && t.at > s.positions.ts ? t.mark_price : null;
  const mark = streamed ?? p.mark_price ?? priceOf(s, p.instrument_name);
  const size = sizeOf(p);
  const dir = p.direction === 'sell' ? -1 : 1;
  // Profit since entry as the exchange reports it (floating_profit_loss resets at
  // each daily settlement), shifted by any price move since it was computed.
  const reported = p.total_profit_loss != null ? p.total_profit_loss : (p.floating_profit_loss ?? 0);
  const drift = streamed != null && p.mark_price != null ? (streamed - p.mark_price) * size * dir : 0;
  const pnl = reported + drift;
  const notional = size * (mark ?? p.average_price ?? 0);
  const margin = p.initial_margin > 0 ? p.initial_margin : null;

  // Deribit no longer reports a liquidation price. This is a rough one: the mark
  // at which the account's margin balance would fall to its maintenance margin
  // if nothing else in the account moved. Both come from the same snapshot.
  let liq = null;
  const acct = accountView(s.account.summary);
  const ref = p.mark_price ?? mark;
  if (acct && size > 0 && ref != null && acct.marginBalance > 0) {
    const cushion = acct.marginBalance - acct.maintenanceMargin;
    const level = ref - (dir * cushion) / size;
    liq = cushion <= 0 ? ref : level > 0 ? level : 0; // 0: no price would do it
  }

  return {
    ...p,
    base: baseOf(p.instrument_name),
    long: dir > 0,
    absSize: size,
    mark,
    pnl,
    notional,
    liq,
    // return on the margin the position ties up
    pnlPct: margin ? (pnl / margin) * 100 : null,
    movePct: p.average_price > 0 && mark != null ? ((mark - p.average_price) / p.average_price) * 100 * dir : null,
  };
}

export function positionFor(s, instrumentName) {
  return s.positions.list.find((p) => p.instrument_name === instrumentName) || null;
}

export { CURRENCY, instrumentNameOf };

// ----------------------------------------------------------------------- boot

let booted = false;

export function boot() {
  if (booted) return;
  booted = true;
  syncRoute();
  addEventListener('hashchange', syncRoute);
  addEventListener('popstate', syncRoute);
  addEventListener('online', () => {
    set({ online: true });
    instrumentsLoop.kick();
    summariesLoop.kick();
    accountLoop.kick();
  });
  addEventListener('offline', () => set({ online: false }));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      summariesLoop.kick();
      accountLoop.kick();
    }
  });
  instrumentsLoop.start();
  summariesLoop.start();
  if (api.loadKeys()) accountLoop.start();
}
