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

function loadPrefs() {
  const base = { favourites: ['BTC', 'ETH', 'SOL'], range: '1D', hideBalances: false, sort: 'volume', welcomed: false };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_STORAGE) || 'null');
    if (saved && typeof saved === 'object') {
      return { ...base, ...saved, favourites: Array.isArray(saved.favourites) ? saved.favourites : base.favourites };
    }
  } catch {
    /* fall through to defaults */
  }
  return base;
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
  trades: { list: [], status: 'idle', hasMore: false, error: null },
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
  for (const k of ka) if (!Object.is(a[k], b[k])) return false;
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

export function toast(message, { tone = 'info', detail = '', ms = 3200 } = {}) {
  const id = toastId++;
  set((s) => ({ toasts: [...s.toasts.slice(-2), { id, message, detail, tone }] }));
  setTimeout(() => dismissToast(id), ms);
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
  if (head === 'm' && arg) return { name: 'market', params: { base: decodeURIComponent(arg).toUpperCase() } };
  if (TABS.includes(head)) return { name: head, params: {} };
  return { name: 'markets', params: {} };
}

let lastTab = 'markets';

export function currentTab() {
  return state.route.name === 'market' ? lastTab : state.route.name;
}

function syncRoute() {
  const route = parseHash();
  if (route.name !== 'market') lastTab = route.name;
  const patch = { route };
  // The browser Back button closes an open sheet rather than leaving the page.
  if (state.sheet && !(history.state && history.state.sheet)) patch.sheet = null;
  set(patch);
}

export function navigate(path, { replace = false } = {}) {
  const url = '#/' + path.replace(/^\/+/, '');
  if (replace) {
    history.replaceState(null, '', url);
    syncRoute();
  } else if (location.hash !== url) {
    location.hash = url;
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
  if (history.length > 1 && state.route.name === 'market') history.back();
  else navigate(lastTab === 'markets' ? '' : lastTab, { replace: true });
}

export function openSheet(sheet) {
  const already = !!state.sheet;
  set({ sheet });
  if (!already) history.pushState({ sheet: true }, '', location.href);
}

export function closeSheet() {
  if (!state.sheet) return;
  if (history.state && history.state.sheet) history.back();
  else set({ sheet: null });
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
    (i.instrument_type || i.future_type) === 'linear' &&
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

function applyTicker(t) {
  if (!t || !t.instrument_name) return;
  const prev = state.tickers[t.instrument_name];
  if (prev && prev.timestamp > t.timestamp) return;
  set((s) => ({ tickers: { ...s.tickers, [t.instrument_name]: t } }));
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

async function loadAccount() {
  if (state.auth.status === 'none') return;
  try {
    const [summary, positions, orders] = await Promise.all([
      api.priv('get_account_summary', { currency: CURRENCY, extended: true }),
      api.priv('get_positions', { currency: CURRENCY, kind: 'future' }),
      api.priv('get_open_orders_by_currency', { currency: CURRENCY, kind: 'future' }),
    ]);
    const now = Date.now();
    set((s) => ({
      auth: { ...s.auth, status: 'ok', error: null },
      account: { summary, ts: now, error: null },
      positions: { list: positions.filter((p) => p.size && p.direction !== 'zero' && p.instrument_name.endsWith('-PERPETUAL')), ts: now },
      orders: { list: orders.filter((o) => o.instrument_name.endsWith('-PERPETUAL')), ts: now },
    }));
  } catch (e) {
    if (e instanceof DeribitError && e.code === 'stale') throw e;
    if (e instanceof DeribitError && e.isAuth) {
      accountLoop.stop();
      set((s) => ({ auth: { ...s.auth, status: 'error', error: describeError(e) } }));
    } else {
      set((s) => ({ account: { ...s.account, error: describeError(e) } }));
    }
    throw e;
  }
}

const accountLoop = new Loop(loadAccount, 3500);

export function refreshAccount() {
  accountLoop.kick();
}

/** Verify a pair of API credentials and start using them. Throws a DeribitError on refusal. */
export async function connect(clientId, clientSecret) {
  const keys = { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
  if (!keys.clientId || !keys.clientSecret) throw new DeribitError('missing', { code: 'missing' });
  const result = await api.verifyKeys(keys);
  const scope = String(result.scope || '');
  const kept = api.adoptKeys(keys, result);
  set({
    auth: { status: 'connecting', clientId: keys.clientId, error: null },
    account: { summary: null, ts: 0, error: null },
    positions: { list: [], ts: 0 },
    orders: { list: [], ts: 0 },
    trades: { list: [], status: 'idle', hasMore: false, error: null },
  });
  accountLoop.stop();
  accountLoop.start();
  return { scope, kept, canTrade: /trade:read_write/.test(scope), canRead: /account:read/.test(scope) };
}

export function disconnect() {
  accountLoop.stop();
  api.clearKeys();
  set({
    auth: { status: 'none', clientId: '', error: null },
    account: { summary: null, ts: 0, error: null },
    positions: { list: [], ts: 0 },
    orders: { list: [], ts: 0 },
    trades: { list: [], status: 'idle', hasMore: false, error: null },
  });
}

export function retryAuth() {
  if (!api.loadKeys()) return;
  set((s) => ({ auth: { ...s.auth, status: 'connecting', error: null } }));
  accountLoop.stop();
  accountLoop.start();
}

// ------------------------------------------------------------------- trades

let tradesToken = 0;

export async function loadTrades({ more = false } = {}) {
  if (state.auth.status === 'none') return;
  if (more && (state.trades.status === 'loading' || !state.trades.hasMore)) return;
  const mine = ++tradesToken;
  set((s) => ({ trades: { ...s.trades, status: 'loading', error: null } }));
  try {
    const params = { currency: CURRENCY, kind: 'future', count: 50, sorting: 'desc' };
    const prior = more ? state.trades.list : [];
    if (more && prior.length) params.end_timestamp = prior[prior.length - 1].timestamp;
    const res = await api.priv('get_user_trades_by_currency_and_time', {
      ...params,
      start_timestamp: 0,
      end_timestamp: params.end_timestamp || Date.now() + 60000,
    });
    if (mine !== tradesToken) return;
    const seen = new Set(prior.map((t) => t.trade_id));
    const fresh = (res.trades || []).filter((t) => t.instrument_name.endsWith('-PERPETUAL') && !seen.has(t.trade_id));
    set({
      trades: {
        list: [...prior, ...fresh],
        status: 'ready',
        // a page that brought nothing new means the end, whatever the flag says
        hasMore: !!res.has_more && (res.trades || []).length > 0 && (!more || fresh.length > 0),
        error: null,
      },
    });
  } catch (e) {
    if (mine !== tradesToken) return;
    if (e instanceof DeribitError && e.code === 'stale') return;
    set((s) => ({ trades: { ...s.trades, status: 'error', error: describeError(e) } }));
  }
}

// ------------------------------------------------------------------- orders

function instrumentOf(name) {
  return state.instruments.byName[name] || null;
}

function afterTrade() {
  accountLoop.kick();
  // fills take a moment to reach the trade history
  setTimeout(() => {
    accountLoop.kick();
    if (state.trades.status !== 'idle') loadTrades();
  }, 900);
}

/**
 * Place an order.
 * @param {{instrumentName:string, side:'buy'|'sell', amount:number, type?:'market'|'limit', price?:number, reduceOnly?:boolean, label?:string}} o
 * @returns the exchange's `{ order, trades }`
 */
export async function placeOrder(o) {
  const instrument = instrumentOf(o.instrumentName);
  if (!instrument) throw new DeribitError('unknown_instrument', { code: 'local' });
  const step = instrument.contract_size || instrument.min_trade_amount;
  const amount = roundToStep(o.amount, step, 'floor');
  if (!(amount >= instrument.min_trade_amount)) throw new DeribitError('amount_too_small', { code: 10022 });
  const params = { instrument_name: o.instrumentName, amount, type: o.type || 'market', label: o.label || 'punt' };
  if (params.type === 'limit') {
    const price = roundPrice(o.price, instrument);
    if (!(price > 0)) throw new DeribitError('invalid_price', { code: 10011 });
    params.price = price;
  }
  if (o.reduceOnly) params.reduce_only = true;
  try {
    const result = await api.priv(o.side === 'sell' ? 'sell' : 'buy', params, { noRetry: true });
    return result;
  } finally {
    afterTrade();
  }
}

/** Order amount for a USD notional at the current price, or 0 when below the minimum. */
export function amountFor(instrumentName, notionalUsd, price) {
  return amountForNotional(notionalUsd, price, instrumentOf(instrumentName));
}

/** Close all of a position (fraction 1) or part of it, at market. */
export async function closePosition(position, fraction = 1) {
  const instrument = instrumentOf(position.instrument_name);
  if (!instrument) throw new DeribitError('unknown_instrument', { code: 'local' });
  try {
    if (fraction >= 0.999) {
      return await api.priv('close_position', { instrument_name: position.instrument_name, type: 'market' }, { noRetry: true });
    }
    const step = instrument.contract_size || instrument.min_trade_amount;
    const amount = roundToStep(Math.abs(position.size) * fraction, step, 'floor');
    if (!(amount >= instrument.min_trade_amount)) throw new DeribitError('amount_too_small', { code: 10022 });
    const side = position.direction === 'buy' ? 'sell' : 'buy';
    return await api.priv(
      side,
      { instrument_name: position.instrument_name, amount, type: 'market', reduce_only: true, label: 'punt-close' },
      { noRetry: true },
    );
  } finally {
    afterTrade();
  }
}

/**
 * Attach a take-profit or stop-loss to a position: a reduce-only market order
 * that fires when the mark price crosses `triggerPrice`.
 * @param {'tp'|'sl'} kind
 */
export async function placeTrigger(position, kind, triggerPrice) {
  const instrument = instrumentOf(position.instrument_name);
  if (!instrument) throw new DeribitError('unknown_instrument', { code: 'local' });
  const long = position.direction === 'buy';
  const price = roundPrice(triggerPrice, instrument);
  if (!(price > 0)) throw new DeribitError('invalid_price', { code: 10011 });
  try {
    return await api.priv(
      long ? 'sell' : 'buy',
      {
        instrument_name: position.instrument_name,
        amount: Math.abs(position.size),
        type: kind === 'tp' ? 'take_market' : 'stop_market',
        trigger: 'mark_price',
        trigger_price: price,
        reduce_only: true,
        label: kind === 'tp' ? 'punt-tp' : 'punt-sl',
      },
      { noRetry: true },
    );
  } finally {
    afterTrade();
  }
}

export async function cancelOrder(orderId) {
  try {
    return await api.priv('cancel', { order_id: orderId }, { noRetry: true });
  } finally {
    accountLoop.kick();
  }
}

/** Margin Deribit would ask for an order of this size, per side. */
export function estimateMargins(instrumentName, amount, price, opts) {
  return api.priv('get_margins', { instrument_name: instrumentName, amount, price }, opts);
}

// ------------------------------------------------------------- derived views

/** Positions enriched with the freshest mark price the app has. */
export function livePosition(s, p) {
  const mark = priceOf(s, p.instrument_name) ?? p.mark_price;
  const size = Math.abs(p.size);
  const dir = p.direction === 'sell' ? -1 : 1;
  // The exchange's figure is authoritative; shift it by any move since it was computed.
  const drift = mark != null && p.mark_price != null ? (mark - p.mark_price) * size * dir : 0;
  const pnl = (p.floating_profit_loss ?? 0) + drift;
  const notional = size * (mark ?? p.average_price ?? 0);
  const cost = size * (p.average_price ?? 0);
  const margin = p.initial_margin > 0 ? p.initial_margin : null;
  return {
    ...p,
    base: baseOf(p.instrument_name),
    long: dir > 0,
    absSize: size,
    mark,
    pnl,
    notional,
    // return on the margin the position ties up, falling back to price move
    pnlPct: margin ? (pnl / margin) * 100 : cost > 0 ? (pnl / cost) * 100 : null,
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
