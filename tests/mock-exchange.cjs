'use strict';
// A stateful, in-memory stand-in for the Deribit TEST network REST API, built
// for driving Punt in a browser with no network at all.
//
//   const { MockExchange } = require('./mock-exchange.cjs');
//   const mock = new MockExchange({ balance: 10000 });
//   await mock.install(context);            // or a page
//   mock.setPrice('BTC_USDC-PERPETUAL', 50000);
//   mock.failNext('private/buy', { code: 10009, message: 'not_enough_funds' });
//   mock.respondNext('private/buy', { status: 504, contentType: 'text/html', body: '<h1>504</h1>' });
//   mock.callsTo('private/buy')            // -> [{ method, params, ... }]
//
// Market data comes from the JSON-RPC envelopes captured from the live testnet
// in tests/fixtures. Anything that is a guess rather than documented exchange
// behaviour is marked "GUESS" where it is implemented.

const fs = require('node:fs');
const path = require('node:path');

const FIXTURES = path.join(__dirname, 'fixtures');
const HOST = 'test.deribit.com';
const API_PREFIX = '/api/v2/';
const DAY = 24 * 60 * 60 * 1000;

const CORS_ALLOW_METHODS = 'GET, POST, OPTIONS';
const CORS_ALLOW_HEADERS = 'Authorization,User-Agent,Range,X-Requested-With,Content-Type,Partner';

const DEFAULT_KEY = { clientId: 'TESTkey1', clientSecret: 'test-secret-abcdef0123456789' };
const DEFAULT_SCOPE = 'account:read trade:read_write session:rest-mock1 mainaccount';

// Scope each private method needs (Deribit: "Scope: trade:read_write" etc. on each method page).
const SCOPES = {
  'private/get_account_summary': 'account:read',
  'private/get_positions': 'trade:read',
  'private/get_open_orders_by_currency': 'trade:read',
  'private/get_user_trades_by_currency': 'trade:read',
  'private/get_margins': 'trade:read',
  'private/buy': 'trade:read_write',
  'private/sell': 'trade:read_write',
  'private/close_position': 'trade:read_write',
  'private/cancel': 'trade:read_write',
  'private/cancel_all_by_instrument': 'trade:read_write',
};

const NUMERIC_PARAMS = new Set(['amount', 'price', 'trigger_price', 'count', 'start_timestamp', 'end_timestamp', 'max_show', 'contracts']);

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const invalidParams = (param, reason) => new RpcError(-32602, 'Invalid params', { reason, param });

function readFixture(file) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, file), 'utf8'));
}

function decimalsOf(step) {
  const s = String(step);
  const exp = s.match(/e-(\d+)$/i);
  if (exp) {
    const mantissa = s.split(/e/i)[0];
    return Number(exp[1]) + (mantissa.includes('.') ? mantissa.split('.')[1].length : 0);
  }
  return s.includes('.') ? s.split('.')[1].length : 0;
}

/** Snap to a step grid without float noise. */
function snap(value, step, mode = 'round') {
  if (!(step > 0)) return value;
  const units = value / step;
  const n = mode === 'floor' ? Math.floor(units + 1e-9) : mode === 'ceil' ? Math.ceil(units - 1e-9) : Math.round(units);
  return Number((n * step).toFixed(Math.min(decimalsOf(step), 12)));
}

function onGrid(value, step) {
  if (!(step > 0)) return true;
  const units = value / step;
  return Math.abs(units - Math.round(units)) < 1e-6;
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const round = (v, d = 8) => Number(Number(v).toFixed(d));

class MockExchange {
  /**
   * @param {object} [opts]
   * @param {number} [opts.balance] starting USDC cash balance (default 10,000)
   * @param {number} [opts.latency] milliseconds added to every answer served through `install`
   * @param {number} [opts.expiresIn] `expires_in` (seconds) reported by public/auth
   * @param {() => number} [opts.now] clock, for deterministic timestamps
   */
  constructor(opts = {}) {
    this.now = opts.now || (() => Date.now());
    this.latency = opts.latency || 0;
    this.expiresIn = opts.expiresIn || 900;

    // ---- market data, from the captured fixtures
    this.instruments = new Map();
    for (const i of readFixture('instruments_usdc_future.json').result) this.instruments.set(i.instrument_name, i);
    this.summaries = new Map();
    for (const r of readFixture('book_summary_usdc_future.json').result) this.summaries.set(r.instrument_name, r);
    this.tickers = new Map();
    for (const f of fs.readdirSync(FIXTURES)) {
      if (!/^ticker_.*\.json$/.test(f)) continue;
      const t = readFixture(f).result;
      this.tickers.set(t.instrument_name, t);
    }
    this.chart = readFixture('chart_BTC_USDC-PERPETUAL_5.json').result;

    /** Current prices per instrument: { mark, bid, ask, index, last }. */
    this.prices = new Map();
    for (const name of this.instruments.keys()) {
      const t = this.tickers.get(name);
      const s = this.summaries.get(name);
      if (t) this.prices.set(name, { mark: t.mark_price, bid: t.best_bid_price || 0, ask: t.best_ask_price || 0, index: t.index_price, last: t.last_price });
      else if (s) this.prices.set(name, { mark: s.mark_price, bid: s.bid_price || 0, ask: s.ask_price || 0, index: s.estimated_delivery_price, last: s.last });
    }

    // ---- API keys and tokens
    this.keys = new Map(); // client id -> { secret, scope }
    this.accessTokens = new Map(); // token -> { clientId, expired }
    this.refreshTokens = new Map(); // token -> { clientId, access }
    this.tokenSeq = 0;
    this.addKey(DEFAULT_KEY.clientId, DEFAULT_KEY.clientSecret);

    // ---- one account
    this.account = {
      balance: opts.balance != null ? opts.balance : 10000,
      sessionRpl: 0, // realised P&L less fees since the last settlement
      username: 'punt_tester',
      email: 'tester@example.invalid',
      id: 71234,
    };
    this.positions = new Map(); // instrument -> { size (signed), avg, realized, funding, sessionBase }
    this.orders = new Map(); // order id -> internal order (open or untriggered only)
    this.closedOrders = new Map(); // order id -> final order object
    this.trades = []; // every fill, any age
    this.orderSeq = 5000;
    this.triggerSeq = 40;
    this.tradeSeq = 900000;
    this.seededTradeSeq = 1000;
    this.tradeSeqByInstrument = new Map();

    // ---- test knobs
    this.calls = []; // { method, params, at, authorized, status, code, dropped }
    this.blocked = []; // URLs of requests this mock refused to let out
    this.preflights = 0; // CORS preflights answered (Chromium under Playwright may answer them itself)
    this.wsAttempts = []; // URLs of real WebSocket connections the page opened (must stay empty)
    this._fails = new Map(); // method -> [{ error, times }]
    this._drops = new Map(); // method -> [{ times, after }]
    this._delays = new Map(); // method -> [{ ms, times }]
    this._raws = new Map(); // method -> [{ response, times, after }]
    this._liquidity = new Map(); // instrument -> 'none' | fraction (0..1)
    this._marginQuote = new Map(); // instrument -> factor applied to private/get_margins
    this._inFlight = new Map(); // method -> requests received through `install` and not answered yet
    this._held = new Map(); // method -> of those, the ones `delayNext` is holding back right now
  }

  static get DEFAULT_KEY() {
    return { ...DEFAULT_KEY };
  }

  // =================================================================== knobs

  addKey(clientId, clientSecret, { scope = DEFAULT_SCOPE } = {}) {
    this.keys.set(clientId, { secret: clientSecret, scope });
    return { clientId, clientSecret };
  }

  /** Delete an API key on the "exchange": every token it issued dies and it can no longer sign in. */
  revokeKey(clientId = DEFAULT_KEY.clientId) {
    this.keys.delete(clientId);
    for (const [t, v] of this.accessTokens) if (v.clientId === clientId) this.accessTokens.delete(t);
    for (const [t, v] of this.refreshTokens) if (v.clientId === clientId) this.refreshTokens.delete(t);
  }

  /**
   * Expire every access token issued so far (the next private call gets 13009).
   * Refresh tokens stay valid unless `refresh: true`, in which case the client
   * has to sign in with its key again.
   */
  expireToken({ refresh = false } = {}) {
    for (const v of this.accessTokens.values()) v.expired = true;
    if (refresh) this.refreshTokens.clear();
  }

  setBalance(balance) {
    this.account.balance = balance;
  }

  /**
   * Move a market. Positions are re-marked, resting limit orders the mark has
   * crossed fill, and take-profit / stop orders it has reached fire.
   * @param {number} mark
   * @param {{bid?: number, ask?: number, index?: number, spread?: number}} [o] `spread` is the
   *        distance of bid and ask from the mark (default one tick)
   */
  setPrice(name, mark, o = {}) {
    const inst = this._instrument(name);
    const tick = inst.tick_size;
    const half = o.spread != null ? o.spread : tick;
    const next = {
      mark,
      bid: o.bid != null ? o.bid : snap(mark - half, tick),
      ask: o.ask != null ? o.ask : snap(mark + half, tick),
      index: o.index != null ? o.index : mark,
      last: mark,
    };
    this.prices.set(name, next);
    this._match(name);
    return next;
  }

  priceOf(name) {
    return this.prices.get(name) || null;
  }

  /** The next `times` calls to `method` answer with this JSON-RPC error (HTTP 400). */
  failNext(method, error, { times = 1 } = {}) {
    this._queue(this._fails, method, { error, times });
  }

  /**
   * Drop the connection for the next `times` calls to `method`.
   * With `after: true` the exchange processes the request first and only the
   * answer is lost, which is what makes an order's outcome unknown.
   */
  dropNext(method, { times = 1, after = false } = {}) {
    this._queue(this._drops, method, { times, after });
  }

  /** Hold the next `times` answers to `method` back for `ms` (only through `install`). */
  delayNext(method, ms, { times = 1 } = {}) {
    this._queue(this._delays, method, { ms, times });
  }

  /**
   * Answer the next `times` calls to `method` with a raw HTTP response instead of
   * a JSON-RPC envelope: a gateway's error page (`{ status: 504, contentType:
   * 'text/html', body: '<h1>…</h1>' }`), or a body cut short (`{ status: 200,
   * body: '{"jsonrpc":"2.0","res' }`). As with `dropNext`, `after: true` lets the
   * exchange process the request first, so only its answer is unreadable.
   */
  respondNext(method, response = {}, { times = 1, after = false } = {}) {
    const raw = {
      status: response.status != null ? response.status : 502,
      contentType: response.contentType || 'application/json',
      body: response.body != null ? String(response.body) : '',
    };
    this._queue(this._raws, method, { response: raw, times, after });
  }

  /** How many calls to `method` have arrived through `install` and are still waiting for their answer. */
  pending(method) {
    return this._inFlight.get(method) || 0;
  }

  /** How many calls to `method` are being held back by `delayNext` at this moment. */
  held(method) {
    return this._held.get(method) || 0;
  }

  /**
   * Make private/get_margins quote `factor` times the plain notional / leverage
   * for one market, as the exchange does when it asks for more margin at size.
   * (Only the quote changes: orders are still checked at notional / leverage.)
   */
  setMarginQuote(name, factor = 1) {
    this._instrument(name);
    if (factor === 1 || factor == null) this._marginQuote.delete(name);
    else this._marginQuote.set(name, factor);
  }

  /**
   * How much of a market order the book can take.
   * 'none': nothing fills (the order comes back cancelled with no trades).
   * a number between 0 and 1: that fraction fills, the rest is cancelled.
   * 'full' (default): everything fills.
   */
  setLiquidity(name, value) {
    if (value === 'full' || value == null || value === 1) this._liquidity.delete(name);
    else this._liquidity.set(name, value);
  }

  /**
   * Add past fills to the account's trade history (no position change).
   * Each needs instrument_name, direction, amount, price; `timestamp` or `ageMs`
   * places it in time. Anything older than 24 hours is only returned for
   * `historical: true`, as on the exchange.
   */
  addTrades(list) {
    const out = [];
    for (const t of list) {
      const inst = this._instrument(t.instrument_name);
      const timestamp = t.timestamp != null ? t.timestamp : this.now() - (t.ageMs || 0);
      const fee = t.fee != null ? t.fee : round(inst.taker_commission * t.amount * t.price);
      const trade = this._tradeObject(inst, {
        trade_id: t.trade_id || 'USDC-' + ++this.seededTradeSeq,
        direction: t.direction,
        amount: t.amount,
        price: t.price,
        fee,
        profit_loss: t.profit_loss || 0,
        timestamp,
        order_id: t.order_id || 'USDC-' + ++this.orderSeq,
        order_type: t.order_type || 'market',
        liquidity: t.liquidity || 'T',
        reduce_only: !!t.reduce_only,
        label: t.label || '',
      });
      this.trades.push(trade);
      out.push(trade);
    }
    return out;
  }

  /** Alias kept for readability in tests that only care about the old store. */
  addHistoricalTrades(list) {
    return this.addTrades(list.map((t) => (t.timestamp == null && t.ageMs == null ? { ...t, ageMs: 2 * DAY } : t)));
  }

  /**
   * Daily settlement: session P&L moves into the cash balance and each
   * position's floating_profit_loss starts again from the current mark.
   */
  settle() {
    this.account.balance = round(this.account.balance + this.account.sessionRpl + this._sessionUpl());
    this.account.sessionRpl = 0;
    for (const [name, p] of this.positions) p.sessionBase = this.prices.get(name).mark;
  }

  /** Open a position directly, without going through an order (test set-up). */
  seedPosition(name, size, averagePrice) {
    this._instrument(name);
    const price = this.prices.get(name);
    this.positions.set(name, { size, avg: averagePrice != null ? averagePrice : price.mark, realized: 0, funding: 0, sessionBase: null });
  }

  /** Set the funding a position has paid or received so far (its `realized_funding`). */
  setFunding(name, amount) {
    const p = this.positions.get(name);
    if (!p || p.size === 0) throw new Error('no open position in ' + name);
    p.funding = amount;
  }

  /**
   * Place an order as the account holder, straight on the exchange (test set-up:
   * not authenticated and not recorded in the call log).
   * @param {'buy'|'sell'} direction
   * @param {object} params the same parameters private/buy takes
   */
  placeOrder(direction, params) {
    return this._placeOrder(direction, params);
  }

  /** Cancel a resting or untriggered order from the exchange side (as if it was cancelled elsewhere). */
  cancelOrder(orderId) {
    return this._cancel({ order_id: orderId });
  }

  callsTo(method) {
    return this.calls.filter((c) => c.method === method);
  }

  clearCalls() {
    this.calls.length = 0;
  }

  position(name) {
    const p = this.positions.get(name);
    return p && p.size !== 0 ? { ...p } : null;
  }

  openOrders() {
    return [...this.orders.values()].map((o) => this._orderObject(o));
  }

  // =============================================================== transport

  /**
   * Answer one API call.
   * @param {string} method e.g. "private/buy"
   * @param {object} params
   * @param {object} [headers] request headers (any case); `authorization` is read
   * @param {string} [http] HTTP verb, recorded in the call log
   * @returns {{status: number, body: object} | {drop: true} | {status: number, raw: {contentType: string, body: string}}}
   */
  handle(method, params = {}, headers = {}, http = null) {
    const usIn = this.now() * 1000;
    const entry = { method, params: clone(params) || {}, at: this.now(), authorized: false };
    if (http) entry.http = http; // 'GET' or 'POST' when the call came from a browser
    this.calls.push(entry);

    const drop = this._take(this._drops, method);
    if (drop && !drop.after) {
      entry.dropped = true;
      return { drop: true };
    }
    // a raw answer (an error page, a truncated body) in place of the envelope
    const forcedRaw = drop ? null : this._take(this._raws, method);
    const raw = forcedRaw ? { status: forcedRaw.response.status, raw: { contentType: forcedRaw.response.contentType, body: forcedRaw.response.body } } : null;
    if (raw && !forcedRaw.after) {
      entry.status = raw.status;
      entry.raw = true;
      return raw;
    }

    let result;
    let error = null;
    try {
      const forced = this._take(this._fails, method);
      if (forced) throw new RpcError(forced.error.code, forced.error.message || 'error', forced.error.data);
      result = this._dispatch(method, params || {}, headers || {}, entry);
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      error = { code: e.code, message: e.message };
      if (e.data !== undefined) error.data = e.data;
    }

    const usOut = usIn + 180;
    const body = error
      ? { jsonrpc: '2.0', error, usIn, usOut, usDiff: 180, testnet: true }
      : { jsonrpc: '2.0', result, usIn, usOut, usDiff: 180, testnet: true };
    entry.status = error ? 400 : 200;
    if (error) entry.code = error.code;
    if (drop) {
      entry.dropped = true; // processed, but the answer never arrives
      return { drop: true };
    }
    if (raw) {
      entry.processed = entry.status; // what the exchange did with it; the caller never sees that
      entry.status = raw.status;
      entry.raw = true;
      return raw;
    }
    return { status: entry.status, body };
  }

  /**
   * Serve every request to test.deribit.com from this fake, refuse anything
   * else that is not local, and replace `WebSocket` in the page.
   * @param {import('playwright').BrowserContext | import('playwright').Page} target
   * @param {{ws?: 'live'|'fail'}} [opts] 'live': the stub socket streams this mock's tickers;
   *        'fail': every socket errors at once, so the app falls back to REST polling
   */
  async install(target, { ws = 'live' } = {}) {
    await target.addInitScript(webSocketStub, { mode: ws, tickerUrl: `https://${HOST}/__mock/ticker` });
    // The stub means no socket should ever be opened for real; if one is, the tests hear about it.
    const watch = (page) => page.on('websocket', (socket) => this.wsAttempts.push(socket.url()));
    if (typeof target.pages === 'function') {
      target.pages().forEach(watch);
      target.on('page', watch);
    } else watch(target);
    await target.route(`https://${HOST}/**`, (route) => this._route(route));
    await target.route(
      (url) => /^https?:$/.test(url.protocol) && url.hostname !== HOST && !isLocal(url),
      (route) => {
        this.blocked.push(route.request().url());
        return route.abort('blockedbyclient');
      },
    );
    return this;
  }

  async _route(route) {
    const req = route.request();
    const url = new URL(req.url());
    const headers = req.headers();
    const cors = {
      'access-control-allow-origin': headers.origin || '*',
      'access-control-allow-methods': CORS_ALLOW_METHODS,
      'access-control-allow-headers': CORS_ALLOW_HEADERS,
    };
    try {
      if (req.method() === 'OPTIONS') {
        this.preflights++;
        return await route.fulfill({ status: 204, headers: { ...cors, 'access-control-max-age': '600' }, body: '' });
      }
      // Private feed for the WebSocket stub: not part of the exchange API and not logged.
      if (url.pathname === '/__mock/ticker') {
        let body;
        try {
          body = this._ticker(url.searchParams.get('instrument_name'));
        } catch {
          body = null;
        }
        return await route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(body) });
      }
      if (!url.pathname.startsWith(API_PREFIX)) {
        this.blocked.push(req.url());
        return await route.abort('blockedbyclient');
      }

      const method = url.pathname.slice(API_PREFIX.length);
      let params = {};
      let id;
      let mismatch = false;
      if (req.method() === 'POST') {
        let body = null;
        try {
          body = JSON.parse(req.postData() || 'null');
        } catch {
          body = null;
        }
        if (body && typeof body === 'object') {
          id = body.id;
          params = body.params || {};
          // the live testnet answers 11050 when the body names another method than the path
          if (body.method && method && body.method !== method) mismatch = true;
        }
      } else {
        for (const [k, v] of url.searchParams) params[k] = coerce(k, v);
      }

      const delay = this._take(this._delays, method);
      const wait = (delay ? delay.ms : 0) + this.latency;
      this._inFlight.set(method, this.pending(method) + 1);
      if (delay) this._held.set(method, this.held(method) + 1);
      let res;
      try {
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        if (delay) this._held.set(method, this.held(method) - 1);
        if (mismatch) {
          this.calls.push({ method, params: clone(params), at: this.now(), authorized: false, status: 400, code: 11050 });
          res = { status: 400, body: { jsonrpc: '2.0', error: { code: 11050, message: 'bad_request' }, testnet: true } };
        } else {
          res = this.handle(method, params, headers, req.method());
        }
      } finally {
        this._inFlight.set(method, this.pending(method) - 1);
      }
      if (res.drop) return await route.abort('connectionreset');
      if (res.raw) {
        return await route.fulfill({ status: res.status, headers: { ...cors, 'cache-control': 'no-store' }, contentType: res.raw.contentType, body: res.raw.body });
      }
      if (id !== undefined) res.body = { jsonrpc: res.body.jsonrpc, id, ...res.body };
      return await route.fulfill({
        status: res.status,
        headers: { ...cors, 'cache-control': 'no-store' },
        contentType: 'application/json',
        body: JSON.stringify(res.body),
      });
    } catch (e) {
      // a page that closed mid-request is not this mock's problem
      if (/closed|Target|Route is already handled/i.test(String(e && e.message))) return undefined;
      throw e;
    }
  }

  // ================================================================ dispatch

  _dispatch(method, params, headers, entry) {
    if (method.startsWith('private/')) {
      const session = this._authorize(headers);
      entry.authorized = true;
      const need = SCOPES[method];
      if (need && !hasScope(session.scope, need)) throw new RpcError(13021, 'forbidden', { reason: 'scope' }); // GUESS: shape of `data`
    }
    switch (method) {
      case 'public/get_time':
        return this.now();
      case 'public/test':
        return { version: '1.2.26' };
      case 'public/auth':
        return this._auth(params);
      case 'public/get_instruments':
        return this._getInstruments(params);
      case 'public/get_book_summary_by_currency':
        return this._getBookSummary(params);
      case 'public/ticker':
        return this._ticker(required(params, 'instrument_name'));
      case 'public/get_tradingview_chart_data':
        return this._chartData(params);
      case 'private/get_account_summary':
        return this._accountSummary(params);
      case 'private/get_positions':
        return this._getPositions(params);
      case 'private/get_open_orders_by_currency':
        return this._getOpenOrders(params);
      case 'private/get_user_trades_by_currency':
        return this._getUserTrades(params);
      case 'private/get_margins':
        return this._getMargins(params);
      case 'private/buy':
        return this._placeOrder('buy', params);
      case 'private/sell':
        return this._placeOrder('sell', params);
      case 'private/close_position':
        return this._closePosition(params);
      case 'private/cancel':
        return this._cancel(params);
      case 'private/cancel_all_by_instrument':
        return this._cancelAllByInstrument(params);
      default:
        throw new RpcError(-32601, 'Method not found');
    }
  }

  // ==================================================================== auth

  _issue(clientId) {
    const n = ++this.tokenSeq;
    const access = `mock-access-${n}-${clientId}`;
    const refresh = `mock-refresh-${n}-${clientId}`;
    this.accessTokens.set(access, { clientId, expired: false });
    this.refreshTokens.set(refresh, { clientId, access });
    return {
      access_token: access,
      refresh_token: refresh,
      expires_in: this.expiresIn,
      scope: this.keys.get(clientId).scope,
      token_type: 'bearer',
      enabled_features: [],
    };
  }

  _auth(params) {
    const grant = required(params, 'grant_type');
    if (grant === 'client_credentials') {
      const key = this.keys.get(String(required(params, 'client_id')));
      if (!key || key.secret !== String(required(params, 'client_secret'))) throw new RpcError(13004, 'invalid_credentials');
      return this._issue(String(params.client_id));
    }
    if (grant === 'refresh_token') {
      const token = String(required(params, 'refresh_token'));
      const known = this.refreshTokens.get(token);
      if (!known || !this.keys.has(known.clientId)) throw invalidParams('refresh_token', 'invalid token');
      // each refresh issues a new pair and invalidates the old one
      this.refreshTokens.delete(token);
      this.accessTokens.delete(known.access);
      return this._issue(known.clientId);
    }
    throw invalidParams('grant_type', 'wrong format');
  }

  _authorize(headers) {
    let value = '';
    for (const k of Object.keys(headers)) if (k.toLowerCase() === 'authorization') value = String(headers[k]);
    const m = /^Bearer\s+(.+)$/i.exec(value);
    const session = m ? this.accessTokens.get(m[1].trim()) : null;
    if (!session || session.expired || !this.keys.has(session.clientId)) throw new RpcError(13009, 'unauthorized', { reason: 'invalid_token' });
    return { clientId: session.clientId, scope: this.keys.get(session.clientId).scope };
  }

  // ============================================================= market data

  _instrument(name) {
    const inst = typeof name === 'string' ? this.instruments.get(name) : null;
    // the live testnet answers a well-formed but unknown name exactly like this
    if (!inst) throw invalidParams('instrument_name', 'wrong format');
    return inst;
  }

  _getInstruments(params) {
    const currency = String(required(params, 'currency')).toUpperCase();
    if (currency !== 'USDC' && currency !== 'ANY') return [];
    const kind = params.kind;
    return [...this.instruments.values()].filter((i) => !kind || kind === 'any' || i.kind === kind).map(clone);
  }

  _getBookSummary(params) {
    const currency = String(required(params, 'currency')).toUpperCase();
    if (currency !== 'USDC') return [];
    const out = [];
    for (const row of this.summaries.values()) {
      const p = this.prices.get(row.instrument_name);
      const r = clone(row);
      if (p) {
        r.mark_price = p.mark;
        r.bid_price = p.bid || null;
        r.ask_price = p.ask || null;
        r.mid_price = p.bid && p.ask ? round((p.bid + p.ask) / 2) : null;
        r.estimated_delivery_price = p.index;
      }
      out.push(r);
    }
    return out;
  }

  _ticker(name) {
    const inst = this._instrument(name);
    const p = this.prices.get(name);
    if (!p) throw invalidParams('instrument_name', 'wrong format');
    const base = this.tickers.get(name);
    const row = this.summaries.get(name);
    const stats = base
      ? clone(base.stats)
      : {
          high: row ? row.high : null,
          low: row ? row.low : null,
          volume: row ? row.volume : 0,
          price_change: row ? row.price_change : null,
          volume_usd: row ? row.volume_usd : 0,
          volume_notional: row ? row.volume_notional : 0,
        };
    const band = this._band(name);
    return {
      timestamp: this.now(),
      state: inst.state,
      stats,
      index_price: p.index,
      instrument_name: name,
      last_price: p.last != null ? p.last : null,
      settlement_price: base && base.settlement_price != null ? base.settlement_price : p.mark,
      min_price: band.min,
      max_price: band.max,
      open_interest: base ? base.open_interest : row ? row.open_interest : 0,
      mark_price: p.mark,
      interest_value: base ? base.interest_value : 0,
      best_ask_price: p.ask || 0,
      best_bid_price: p.bid || 0,
      current_funding: base ? base.current_funding : row ? row.current_funding : 0,
      estimated_delivery_price: p.index,
      funding_8h: base ? base.funding_8h : row ? row.funding_8h : 0,
      best_ask_amount: p.ask ? (base && base.best_ask_amount) || 10 : 0,
      best_bid_amount: p.bid ? (base && base.best_bid_amount) || 10 : 0,
    };
  }

  // Candles: the captured BTC 5-minute series, rescaled so it ends at the
  // instrument's current mark and re-timed to the window that was asked for.
  _chartData(params) {
    const name = required(params, 'instrument_name');
    this._instrument(name);
    const resolution = String(required(params, 'resolution'));
    const start = Number(required(params, 'start_timestamp'));
    const end = Number(required(params, 'end_timestamp'));
    const minutes = resolution === '1D' ? 1440 : Number(resolution);
    if (!(minutes > 0)) throw invalidParams('resolution', 'wrong format');
    const stepMs = minutes * 60000;
    const src = this.chart;
    const want = Math.max(0, Math.min(src.ticks.length, Math.floor((end - start) / stepMs) + 1));
    const from = src.ticks.length - want;
    const p = this.prices.get(name);
    const scale = p ? p.mark / src.close[src.close.length - 1] : 1;
    const lastTick = Math.floor(end / stepMs) * stepMs;
    const out = { volume: [], ticks: [], status: want ? 'ok' : 'no_data', open: [], low: [], high: [], cost: [], close: [] };
    for (let i = from; i < src.ticks.length; i++) {
      out.ticks.push(lastTick - (src.ticks.length - 1 - i) * stepMs);
      for (const k of ['open', 'high', 'low', 'close']) out[k].push(round(src[k][i] * scale, 8));
      out.volume.push(src.volume[i]);
      out.cost.push(round(src.cost[i] * scale, 4));
    }
    return out;
  }

  // ================================================================= account

  _upl(name, p) {
    const price = this.prices.get(name);
    return (price.mark - p.avg) * p.size;
  }

  _floating(name, p) {
    const price = this.prices.get(name);
    return (price.mark - (p.sessionBase != null ? p.sessionBase : p.avg)) * p.size;
  }

  _sessionUpl() {
    let sum = 0;
    for (const [name, p] of this.positions) if (p.size !== 0) sum += this._floating(name, p);
    return sum;
  }

  _positionMargin(name, size) {
    const inst = this.instruments.get(name);
    const price = this.prices.get(name);
    return (Math.abs(size) * price.mark) / inst.max_leverage;
  }

  _margins() {
    let position = 0;
    let orders = 0;
    for (const [name, p] of this.positions) if (p.size !== 0) position += this._positionMargin(name, p.size);
    for (const o of this.orders.values()) {
      if (o.trigger || o.reduce_only) continue; // these cannot add exposure
      const inst = this.instruments.get(o.instrument_name);
      orders += ((o.amount - o.filled_amount) * o.price) / inst.max_leverage;
    }
    return { position, orders, initial: position + orders, maintenance: position / 2 };
  }

  _figures() {
    const a = this.account;
    const sessionUpl = this._sessionUpl();
    const equity = a.balance + a.sessionRpl + sessionUpl;
    const m = this._margins();
    let totalPl = 0;
    for (const [name, p] of this.positions) if (p.size !== 0) totalPl += this._upl(name, p);
    return { equity, sessionUpl, totalPl, ...m, available: equity - m.initial };
  }

  _accountSummary(params) {
    const currency = String(required(params, 'currency')).toUpperCase();
    const a = this.account;
    if (currency !== 'USDC') {
      return { currency, equity: 0, balance: 0, available_funds: 0, available_withdrawal_funds: 0, initial_margin: 0, maintenance_margin: 0, margin_balance: 0 };
    }
    const f = this._figures();
    const out = {
      currency: 'USDC',
      equity: round(f.equity, 6),
      balance: round(a.balance, 6),
      margin_balance: round(f.equity, 6),
      available_funds: round(f.available, 6),
      available_withdrawal_funds: round(Math.max(0, Math.min(a.balance, f.available)), 6),
      initial_margin: round(f.initial, 6),
      maintenance_margin: round(f.maintenance, 6),
      projected_initial_margin: round(f.initial, 6),
      projected_maintenance_margin: round(f.maintenance, 6),
      total_pl: round(f.totalPl, 6),
      session_upl: round(f.sessionUpl, 6),
      session_rpl: round(a.sessionRpl, 6),
      futures_pl: round(f.totalPl, 6),
      futures_session_upl: round(f.sessionUpl, 6),
      futures_session_rpl: round(a.sessionRpl, 6),
      options_pl: 0,
      options_session_upl: 0,
      options_session_rpl: 0,
      options_value: 0,
      fee_balance: 0,
      spot_reserve: 0,
      delta_total: 0,
      margin_model: 'segregated_sm',
      cross_collateral_enabled: false,
      portfolio_margining_enabled: false,
    };
    if (params.extended) {
      Object.assign(out, {
        id: a.id,
        username: a.username,
        email: a.email,
        type: 'main',
        system_name: a.username,
        creation_timestamp: 1700000000000,
        referrer_id: null,
        security_keys_enabled: false,
        interuser_transfers_enabled: false,
        self_trading_reject_mode: 'cancel_maker',
        self_trading_extended_to_subaccounts: false,
        limits: {
          limits_per_currency: false,
          non_matching_engine: { burst: 1500, rate: 1000 },
          matching_engine: { trading: { total: { burst: 250, rate: 200 } }, spot: { burst: 250, rate: 200 }, quotes: { burst: 500, rate: 500 }, cancel_all: { burst: 250, rate: 200 } },
        },
      });
    }
    return out;
  }

  _getPositions(params) {
    const currency = String(required(params, 'currency')).toUpperCase();
    if (currency !== 'USDC' && currency !== 'ANY') return [];
    if (params.kind && params.kind !== 'future' && params.kind !== 'any') return [];
    const out = [];
    for (const [name, p] of this.positions) {
      // a position that was closed still shows up, flat, until the session ends
      const inst = this.instruments.get(name);
      const price = this.prices.get(name);
      const im = p.size !== 0 ? this._positionMargin(name, p.size) : 0;
      out.push({
        instrument_name: name,
        kind: 'future',
        direction: p.size > 0 ? 'buy' : p.size < 0 ? 'sell' : 'zero',
        size: p.size,
        size_currency: p.size,
        average_price: p.size !== 0 ? round(p.avg, 8) : 0,
        mark_price: price.mark,
        index_price: price.index,
        settlement_price: p.sessionBase != null ? p.sessionBase : price.mark,
        floating_profit_loss: p.size !== 0 ? round(this._floating(name, p), 6) : 0,
        total_profit_loss: p.size !== 0 ? round(this._upl(name, p), 6) : 0,
        realized_profit_loss: round(p.realized, 6),
        realized_funding: round(p.funding, 6),
        initial_margin: round(im, 6),
        maintenance_margin: round(im / 2, 6),
        open_orders_margin: 0,
        leverage: inst.max_leverage,
        interest_value: 0,
        delta: p.size,
        estimated_liquidation_price: null,
      });
    }
    return out;
  }

  _getOpenOrders(params) {
    const currency = String(required(params, 'currency')).toUpperCase();
    if (currency !== 'USDC' && currency !== 'ANY') return [];
    if (params.kind && params.kind !== 'future' && params.kind !== 'any') return [];
    const type = params.type || 'all';
    return [...this.orders.values()]
      .filter((o) => type === 'all' || (type === 'limit' && !o.trigger) || (type === 'trigger_all' && o.trigger))
      .map((o) => this._orderObject(o));
  }

  _getMargins(params) {
    const name = required(params, 'instrument_name');
    const inst = this._instrument(name);
    const amount = Number(required(params, 'amount'));
    const price = Number(required(params, 'price'));
    if (!(amount > 0)) throw invalidParams('amount', 'wrong format');
    if (!(price > 0)) throw invalidParams('price', 'wrong format');
    const band = this._band(name);
    // GUESS: the exchange also nets the order against an existing position; this is the plain order margin
    const margin = round(((amount * price) / inst.max_leverage) * (this._marginQuote.get(name) || 1), 6);
    return { buy: margin, sell: margin, min_price: band.min, max_price: band.max };
  }

  _getUserTrades(params) {
    const currency = String(required(params, 'currency')).toUpperCase();
    if (currency !== 'USDC' && currency !== 'ANY') return { trades: [], has_more: false };
    const count = params.count != null ? Number(params.count) : 10;
    if (!(count >= 1 && count <= 1000)) throw invalidParams('count', 'wrong format');
    const sorting = params.sorting === 'asc' ? 'asc' : 'desc';
    const historical = params.historical === true;
    const cutoff = this.now() - DAY;

    // newest first; ids follow time
    const all = [...this.trades].sort((a, b) => b.timestamp - a.timestamp || seqOf(b.trade_id) - seqOf(a.trade_id));
    const indexOf = (id) => all.findIndex((t) => t.trade_id === id);
    let lo = 0; // newest index allowed
    let hi = all.length - 1; // oldest index allowed
    if (params.end_id != null) {
      const i = indexOf(String(params.end_id));
      if (i < 0) throw invalidParams('end_id', 'wrong format'); // GUESS
      lo = i; // inclusive
    }
    if (params.start_id != null) {
      const i = indexOf(String(params.start_id));
      if (i < 0) throw invalidParams('start_id', 'wrong format'); // GUESS
      hi = i; // inclusive
    }
    let pool = all.slice(lo, hi + 1).filter((t) => (historical ? t.timestamp < cutoff : t.timestamp >= cutoff));
    if (params.kind && params.kind !== 'any') pool = pool.filter((t) => this.instruments.get(t.instrument_name).kind === params.kind);
    if (sorting === 'asc') pool.reverse();
    return { trades: pool.slice(0, count).map(clone), has_more: pool.length > count };
  }

  // ================================================================== orders

  _orderObject(o) {
    const base = {
      order_id: o.order_id,
      order_state: o.order_state,
      order_type: o.order_type,
      direction: o.direction,
      amount: o.amount,
      contracts: round(o.amount / this.instruments.get(o.instrument_name).contract_size, 4),
      instrument_name: o.instrument_name,
      label: o.label,
      reduce_only: o.reduce_only,
      time_in_force: 'good_til_cancelled',
      post_only: false,
      replaced: false,
      mmp: false,
      is_liquidation: false,
      risk_reducing: false,
      api: true,
      web: false,
      max_show: o.amount,
      creation_timestamp: o.creation_timestamp,
      last_update_timestamp: o.last_update_timestamp,
    };
    if (o.trigger) {
      // untriggered stop / take orders carry no fill fields and a string price
      Object.assign(base, { price: 'market_price', trigger: o.trigger, trigger_price: o.trigger_price, triggered: false });
      if (o.cancel_reason) base.cancel_reason = o.cancel_reason;
      return base;
    }
    Object.assign(base, { price: o.price, filled_amount: o.filled_amount, average_price: o.average_price });
    if (o.cancel_reason) base.cancel_reason = o.cancel_reason;
    return base;
  }

  _tradeObject(inst, t) {
    const name = inst.instrument_name;
    const seq = (this.tradeSeqByInstrument.get(name) || 0) + 1;
    this.tradeSeqByInstrument.set(name, seq);
    const price = this.prices.get(name) || { mark: t.price, index: t.price };
    return {
      trade_id: t.trade_id,
      trade_seq: seq,
      instrument_name: name,
      direction: t.direction,
      amount: t.amount,
      contracts: round(t.amount / inst.contract_size, 4),
      price: t.price,
      fee: t.fee,
      fee_currency: 'USDC',
      profit_loss: t.profit_loss,
      timestamp: t.timestamp,
      order_id: t.order_id,
      order_type: t.order_type,
      state: t.state || 'filled',
      liquidity: t.liquidity,
      mark_price: price.mark,
      index_price: price.index,
      tick_direction: 0,
      matching_id: null,
      reduce_only: t.reduce_only,
      post_only: false,
      mmp: false,
      risk_reducing: false,
      api: true,
      self_trade: false,
      user_id: this.account.id,
      label: t.label,
    };
  }

  /** Apply one fill to the position and the account; returns the trade. */
  _fill(order, amount, price, liquidity) {
    const name = order.instrument_name;
    const inst = this.instruments.get(name);
    const sign = order.direction === 'buy' ? 1 : -1;
    const pos = this.positions.get(name) || { size: 0, avg: 0, realized: 0, funding: 0, sessionBase: null };
    let pnl = 0;
    const before = pos.size;
    if (before !== 0 && Math.sign(before) !== sign) {
      const closing = Math.min(Math.abs(before), amount);
      pnl = (price - pos.avg) * closing * Math.sign(before);
      const after = snap(before + sign * amount, inst.min_trade_amount);
      if (after === 0) {
        pos.size = 0;
        pos.avg = 0;
        pos.sessionBase = null;
      } else if (Math.sign(after) === Math.sign(before)) {
        pos.size = after; // reduced: entry price is unchanged
      } else {
        pos.size = after; // flipped: what is left was opened at this price
        pos.avg = price;
        pos.sessionBase = null;
      }
    } else {
      const total = Math.abs(before) + amount;
      pos.avg = (pos.avg * Math.abs(before) + price * amount) / total;
      if (pos.sessionBase != null) pos.sessionBase = (pos.sessionBase * Math.abs(before) + price * amount) / total;
      pos.size = snap(before + sign * amount, inst.min_trade_amount);
    }
    pos.realized += pnl;
    this.positions.set(name, pos);
    const rate = liquidity === 'M' ? inst.maker_commission : inst.taker_commission;
    const fee = round(rate * amount * price, 8);
    this.account.sessionRpl += pnl - fee;

    const trade = this._tradeObject(inst, {
      trade_id: 'USDC-' + ++this.tradeSeq,
      direction: order.direction,
      amount,
      price,
      fee,
      profit_loss: round(pnl, 8),
      timestamp: this.now(),
      order_id: order.order_id,
      order_type: order.order_type,
      state: 'filled',
      liquidity,
      reduce_only: order.reduce_only,
      label: order.label,
    });
    this.trades.push(trade);
    return trade;
  }

  /** Amount a reduce-only order may still trade: never more than the opposing position. */
  _reducible(name, direction) {
    const pos = this.positions.get(name);
    if (!pos || pos.size === 0) return 0;
    const sign = direction === 'buy' ? 1 : -1;
    return Math.sign(pos.size) === sign ? 0 : Math.abs(pos.size);
  }

  _checkFunds(name, direction, amount, price) {
    const inst = this.instruments.get(name);
    const pos = this.positions.get(name);
    const size = pos ? pos.size : 0;
    const sign = direction === 'buy' ? 1 : -1;
    const after = size + sign * amount;
    const extra = ((Math.abs(after) - Math.abs(size)) * price) / inst.max_leverage;
    if (extra <= 0) return; // an order that only reduces exposure always fits
    const fee = inst.taker_commission * amount * price;
    if (extra + fee > this._figures().available + 1e-9) throw new RpcError(10009, 'not_enough_funds');
  }

  /** The price band orders may trade in right now (the ticker's min_price / max_price). */
  _band(name) {
    const inst = this.instruments.get(name);
    const p = this.prices.get(name);
    const band = Math.max(p.mark * 0.03, inst.tick_size);
    return { min: snap(p.mark - band, inst.tick_size), max: snap(p.mark + band, inst.tick_size) };
  }

  /**
   * The quote a market order of this direction would trade against: the near
   * side of the book, the mark when that side is empty, or null when the only
   * quote there lies outside the price band (a market order cannot reach it).
   */
  _marketQuote(name, direction) {
    const p = this.prices.get(name);
    const touch = direction === 'buy' ? p.ask : p.bid;
    if (!(touch > 0)) return p.mark;
    const { min, max } = this._band(name);
    return (direction === 'buy' ? touch <= max : touch >= min) ? touch : null;
  }

  /** Execute up to `amount` at market for `order`, honouring the liquidity knob. */
  _executeMarket(order, amount) {
    const name = order.instrument_name;
    const inst = this.instruments.get(name);
    const price = this._marketQuote(name, order.direction);
    const liq = this._liquidity.get(name);
    let fillable = amount;
    // GUESS: a stray quote beyond the band is out of a market order's reach, so nothing trades
    if (price == null) fillable = 0;
    else if (liq === 'none') fillable = 0;
    else if (typeof liq === 'number') fillable = snap(amount * liq, inst.min_trade_amount, 'floor');
    if (!(fillable > 0)) return [];
    return [this._fill(order, fillable, price, 'T')];
  }

  _placeOrder(direction, params) {
    const name = required(params, 'instrument_name');
    const inst = this._instrument(name);
    const type = params.type || 'limit';
    if (!['market', 'limit', 'stop_market', 'take_market'].includes(type)) throw invalidParams('type', 'wrong format');
    if (params.label != null && String(params.label).length > 64) throw invalidParams('label', 'wrong format'); // GUESS: reason text
    if (inst.is_active === false) throw new RpcError(10020, 'invalid_or_unsupported_instrument');
    if (inst.state !== 'open') throw new RpcError(10012, 'book_closed'); // GUESS: code for a locked book

    if (params.amount == null && params.contracts == null) throw invalidParams('amount', 'value required');
    const amount = params.amount != null ? Number(params.amount) : Number(params.contracts) * inst.contract_size;
    if (!Number.isFinite(amount) || amount <= 0) throw invalidParams('amount', 'wrong format');
    if (amount < inst.min_trade_amount - 1e-12) throw new RpcError(10002, 'qty_too_low');
    if (!onGrid(amount, inst.min_trade_amount)) throw new RpcError(10021, 'invalid_amount');

    const reduceOnly = params.reduce_only === true;
    const now = this.now();
    const p = this.prices.get(name);
    const label = params.label != null ? String(params.label) : '';

    // ---- stop / take-profit: rests untriggered
    if (type === 'stop_market' || type === 'take_market') {
      const trigger = params.trigger || 'last_price';
      if (!['mark_price', 'index_price', 'last_price'].includes(trigger)) throw invalidParams('trigger', 'wrong format');
      if (params.trigger_price == null) throw invalidParams('trigger_price', 'value required');
      const triggerPrice = Number(params.trigger_price);
      if (!(triggerPrice > 0)) throw invalidParams('trigger_price', 'wrong format');
      if (!onGrid(triggerPrice, inst.tick_size)) throw new RpcError(10044, 'trigger_price_wrong_tick');
      const ref = trigger === 'index_price' ? p.index : trigger === 'last_price' && p.last != null ? p.last : p.mark;
      // a stop sits behind the price, a take-profit ahead of it
      const mustBeAbove = (type === 'stop_market') === (direction === 'buy');
      if (mustBeAbove ? triggerPrice <= ref : triggerPrice >= ref) throw new RpcError(11036, 'invalid_trigger_price');
      if (reduceOnly && !(this._reducible(name, direction) > 0)) throw new RpcError(11030, 'other_reject reduce_only'); // GUESS
      const order = {
        order_id: 'USDC-SLTS-' + ++this.triggerSeq,
        order_state: 'untriggered',
        order_type: type,
        direction,
        amount,
        instrument_name: name,
        label,
        reduce_only: reduceOnly,
        trigger,
        trigger_price: triggerPrice,
        creation_timestamp: now,
        last_update_timestamp: now,
      };
      this.orders.set(order.order_id, order);
      return { order: this._orderObject(order), trades: [] };
    }

    // ---- market and limit
    let want = amount;
    if (reduceOnly) {
      const room = this._reducible(name, direction);
      if (!(room > 0)) throw new RpcError(11030, 'other_reject reduce_only'); // GUESS: code when there is nothing to reduce
      want = Math.min(want, room); // GUESS: the exchange trims a reduce-only order to the position
    }

    const order = {
      order_id: 'USDC-' + ++this.orderSeq,
      order_state: 'open',
      order_type: type,
      direction,
      amount: want,
      filled_amount: 0,
      average_price: 0,
      price: 0,
      instrument_name: name,
      label,
      reduce_only: reduceOnly,
      creation_timestamp: now,
      last_update_timestamp: now,
    };

    if (type === 'market') {
      const quote = this._marketQuote(name, direction);
      if (!reduceOnly) this._checkFunds(name, direction, want, quote != null ? quote : p.mark);
      const edge = this._band(name);
      // a market order reports the edge of the allowed price band as its price
      order.price = direction === 'buy' ? edge.max : edge.min;
      const trades = this._executeMarket(order, want);
      this._settleOrder(order, trades);
      // whatever the book could not take is cancelled, never left resting
      if (order.order_state !== 'filled') order.order_state = 'cancelled';
      this.closedOrders.set(order.order_id, this._orderObject(order));
      return { order: this._orderObject(order), trades: trades.map(clone) };
    }

    if (params.price == null) throw invalidParams('price', 'value required');
    const price = Number(params.price);
    if (!(price > 0)) throw invalidParams('price', 'wrong format');
    if (!onGrid(price, inst.tick_size)) throw new RpcError(10043, 'price_wrong_tick');
    order.price = price;
    if (!reduceOnly) this._checkFunds(name, direction, want, price);
    const touch = direction === 'buy' ? p.ask : p.bid;
    const crosses = touch > 0 && (direction === 'buy' ? price >= touch : price <= touch);
    let trades = [];
    if (crosses) {
      trades = this._executeMarket(order, want);
      this._settleOrder(order, trades);
    }
    if (order.order_state === 'filled') this.closedOrders.set(order.order_id, this._orderObject(order));
    else this.orders.set(order.order_id, order); // the remainder rests
    return { order: this._orderObject(order), trades: trades.map(clone) };
  }

  _settleOrder(order, trades) {
    let filled = order.filled_amount;
    let cost = order.average_price * order.filled_amount;
    for (const t of trades) {
      filled += t.amount;
      cost += t.amount * t.price;
    }
    const inst = this.instruments.get(order.instrument_name);
    order.filled_amount = snap(filled, inst.min_trade_amount);
    order.average_price = filled > 0 ? round(cost / filled, 8) : 0;
    order.last_update_timestamp = this.now();
    if (order.filled_amount > 0 && order.filled_amount >= order.amount - 1e-12) order.order_state = 'filled';
  }

  _closePosition(params) {
    const name = required(params, 'instrument_name');
    const inst = this._instrument(name);
    const type = required(params, 'type');
    if (type !== 'market' && type !== 'limit') throw invalidParams('type', 'wrong format');
    const pos = this.positions.get(name);
    if (!pos || pos.size === 0) throw new RpcError(10010, 'already_closed'); // GUESS: code when there is no position
    if (inst.state !== 'open') throw new RpcError(10012, 'book_closed'); // GUESS
    const direction = pos.size > 0 ? 'sell' : 'buy';
    const req = { instrument_name: name, amount: Math.abs(pos.size), type, reduce_only: true };
    if (type === 'limit') req.price = required(params, 'price');
    return this._placeOrder(direction, req);
  }

  _finish(order, state, reason) {
    order.order_state = state;
    order.last_update_timestamp = this.now();
    if (reason) order.cancel_reason = reason;
    this.orders.delete(order.order_id);
    const obj = this._orderObject(order);
    this.closedOrders.set(order.order_id, obj);
    return obj;
  }

  _cancel(params) {
    const id = String(required(params, 'order_id'));
    const order = this.orders.get(id);
    if (!order) throw new RpcError(11044, 'not_open_order');
    return this._finish(order, 'cancelled', 'user_request');
  }

  _cancelAllByInstrument(params) {
    const name = required(params, 'instrument_name');
    this._instrument(name);
    const type = params.type || 'all';
    let n = 0;
    for (const o of [...this.orders.values()]) {
      if (o.instrument_name !== name) continue;
      const hit =
        type === 'all' ||
        (type === 'limit' && !o.trigger) ||
        (type === 'trigger_all' && !!o.trigger) ||
        (type === 'stop' && o.order_type === 'stop_market') ||
        (type === 'take' && o.order_type === 'take_market');
      if (!hit) continue;
      this._finish(o, 'cancelled', 'user_request');
      n++;
    }
    return n;
  }

  /** Let resting and trigger orders react to the current price of one market. */
  _match(name) {
    const inst = this.instruments.get(name);
    const p = this.prices.get(name);
    for (const o of [...this.orders.values()]) {
      if (o.instrument_name !== name || !this.orders.has(o.order_id)) continue;
      if (o.trigger) {
        const ref = o.trigger === 'index_price' ? p.index : p.mark;
        const upward = (o.order_type === 'stop_market') === (o.direction === 'buy'); // fires when the price rises to it
        if (upward ? ref < o.trigger_price : ref > o.trigger_price) continue;
        this.orders.delete(o.order_id);
        const child = {
          order_id: 'USDC-' + ++this.orderSeq,
          order_state: 'open',
          order_type: 'market',
          direction: o.direction,
          amount: o.amount,
          filled_amount: 0,
          average_price: 0,
          price: 0,
          instrument_name: name,
          label: o.label,
          reduce_only: o.reduce_only,
          creation_timestamp: o.creation_timestamp,
          last_update_timestamp: this.now(),
        };
        // a reduce-only trigger whose position is already gone fires into nothing
        const want = o.reduce_only ? Math.min(o.amount, this._reducible(name, o.direction)) : o.amount;
        if (want > 0) child.amount = snap(want, inst.min_trade_amount);
        const trades = want > 0 ? this._executeMarket(child, child.amount) : [];
        this._settleOrder(child, trades);
        if (child.order_state !== 'filled') child.order_state = 'cancelled';
        this.closedOrders.set(o.order_id, { ...this._orderObject({ ...o, order_state: 'triggered' }), triggered: true });
        this.closedOrders.set(child.order_id, this._orderObject(child));
        continue;
      }
      // a resting limit order fills, as maker and at its own price, once the mark trades through it
      const crossed = o.direction === 'buy' ? p.mark <= o.price : p.mark >= o.price;
      if (!crossed) continue;
      let want = o.amount - o.filled_amount;
      if (o.reduce_only) want = Math.min(want, this._reducible(name, o.direction));
      if (!(want > 0)) {
        this._finish(o, 'cancelled', 'position_closed'); // GUESS: reason text
        continue;
      }
      const trade = this._fill(o, snap(want, inst.min_trade_amount), o.price, 'M');
      this._settleOrder(o, [trade]);
      o.order_state = 'filled';
      this._finish(o, 'filled');
    }
  }

  // ================================================================= helpers

  _queue(map, method, item) {
    if (!map.has(method)) map.set(method, []);
    map.get(method).push(item);
  }

  _take(map, method) {
    const q = map.get(method);
    if (!q || !q.length) return null;
    const head = q[0];
    head.times--;
    if (head.times <= 0) q.shift();
    return head;
  }
}

function required(params, name) {
  if (params[name] === undefined || params[name] === null || params[name] === '') throw invalidParams(name, 'value required');
  return params[name];
}

function hasScope(scope, need) {
  const have = new Set(String(scope).split(/\s+/));
  if (have.has(need)) return true;
  const [area, level] = need.split(':');
  return level === 'read' && have.has(area + ':read_write');
}

function seqOf(id) {
  const m = /(\d+)$/.exec(String(id));
  return m ? Number(m[1]) : 0;
}

function coerce(key, value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (NUMERIC_PARAMS.has(key) && value !== '' && Number.isFinite(Number(value))) return Number(value);
  return value;
}

function isLocal(url) {
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
}

// Runs in the page before any app code. No real socket is ever opened.
/* eslint-disable no-undef */
function webSocketStub({ mode, tickerUrl }) {
  const state = { mode, urls: [], sent: [], sockets: 0 };
  class FakeWebSocket {
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      this.protocol = '';
      this.extensions = '';
      this.bufferedAmount = 0;
      this.binaryType = 'blob';
      this._channels = new Set();
      this._timer = null;
      this._listeners = {};
      state.urls.push(this.url);
      state.sockets++;
      setTimeout(() => {
        if (this.readyState !== 0) return;
        if (state.mode !== 'live') {
          this.readyState = 3;
          this._emit('error', new Event('error'));
          this._emit('close', new CloseEvent('close', { code: 1006, reason: '', wasClean: false }));
          return;
        }
        this.readyState = 1;
        this._emit('open', new Event('open'));
        this._timer = setInterval(() => this._pump(), 250);
      }, 15);
    }
    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    }
    removeEventListener(type, fn) {
      this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
    }
    _emit(type, event) {
      const handler = this['on' + type];
      if (typeof handler === 'function') handler.call(this, event);
      for (const fn of this._listeners[type] || []) fn.call(this, event);
    }
    _deliver(obj) {
      if (this.readyState !== 1) return;
      this._emit('message', new MessageEvent('message', { data: JSON.stringify(obj) }));
    }
    async _pump() {
      for (const channel of [...this._channels]) {
        const name = channel.split('.')[1];
        try {
          const res = await fetch(tickerUrl + '?instrument_name=' + encodeURIComponent(name), { cache: 'no-store' });
          const data = await res.json();
          if (data && this._channels.has(channel)) this._deliver({ jsonrpc: '2.0', method: 'subscription', params: { channel, data } });
        } catch {
          /* the page is going away */
        }
      }
    }
    send(text) {
      if (this.readyState !== 1) throw new DOMException('Still in CONNECTING state.', 'InvalidStateError');
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      state.sent.push(msg);
      const reply = (result) => setTimeout(() => this._deliver({ jsonrpc: '2.0', id: msg.id, result, testnet: true }), 5);
      const channels = (msg.params && msg.params.channels) || [];
      if (msg.method === 'public/subscribe') {
        for (const c of channels) this._channels.add(c);
        reply(channels);
        setTimeout(() => this._pump(), 10);
      } else if (msg.method === 'public/unsubscribe') {
        for (const c of channels) this._channels.delete(c);
        reply(channels);
      } else if (msg.method === 'public/set_heartbeat') reply('ok');
      else if (msg.method === 'public/test') reply({ version: '1.2.26' });
      else reply(null);
    }
    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      clearInterval(this._timer);
      this._channels.clear();
      setTimeout(() => this._emit('close', new CloseEvent('close', { code, reason, wasClean: true })), 0);
    }
  }
  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.OPEN = 1;
  FakeWebSocket.CLOSING = 2;
  FakeWebSocket.CLOSED = 3;
  FakeWebSocket.prototype.CONNECTING = 0;
  FakeWebSocket.prototype.OPEN = 1;
  FakeWebSocket.prototype.CLOSING = 2;
  FakeWebSocket.prototype.CLOSED = 3;
  window.WebSocket = FakeWebSocket;
  window.__mockWS = state;
}
/* eslint-enable no-undef */

module.exports = { MockExchange, RpcError, DEFAULT_KEY: { ...DEFAULT_KEY }, DEFAULT_SCOPE, CORS_ALLOW_METHODS, CORS_ALLOW_HEADERS };
