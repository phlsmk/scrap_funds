// Shared plumbing for the unit suites: browser-global stubs, fixtures, a
// seeded random source and a programmable stand-in for the Deribit REST API.
//
// Nothing here talks to the network. `installBrowserStubs()` replaces
// `fetch` with a function that rejects, and leaves `WebSocket` undefined.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, '../../..');

/** A captured testnet response from tests/fixtures (the full JSON-RPC envelope). */
export function fixture(name) {
  return JSON.parse(readFileSync(resolve(ROOT, 'tests/fixtures', name), 'utf8'));
}

/** A fixture kept beside the unit suites (tests/unit/fixtures). */
export function unitFixture(name) {
  return JSON.parse(readFileSync(resolve(here, '../fixtures', name), 'utf8'));
}

/** Every instrument in the fixture, each paired with its book-summary row (or null). */
export function fixtureInstruments() {
  const instruments = fixture('instruments_usdc_future.json').result;
  const rows = fixture('book_summary_usdc_future.json').result;
  const byName = new Map(rows.map((r) => [r.instrument_name, r]));
  return instruments.map((instrument) => ({ instrument, summary: byName.get(instrument.instrument_name) || null }));
}

/** Decimal places of a number, counted from its fixed-point expansion (independent of the app). */
export function decimalsByExpansion(x) {
  const s = Math.abs(x).toFixed(14).replace(/0+$/, '');
  return s.endsWith('.') ? 0 : s.split('.')[1].length;
}

/** Deterministic pseudo-random numbers in [0, 1), so a failing loop can be replayed. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
  };
}

function define(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: true });
}

/**
 * The minimum of a browser that js/lib/store.js and js/lib/api.js touch.
 * Call this BEFORE importing those modules (use dynamic import()).
 */
export function installBrowserStubs() {
  const storage = memoryStorage();
  define('localStorage', storage);
  define('navigator', { onLine: true, vibrate: () => true });
  define('location', { hash: '', href: 'http://127.0.0.1/' });
  define('history', { state: null, length: 1, pushState() {}, replaceState() {}, back() {} });
  define('document', { hidden: false, addEventListener() {}, removeEventListener() {} });
  define('addEventListener', () => {});
  define('removeEventListener', () => {});
  define('WebSocket', undefined);
  define('fetch', offlineFetch);
  return { storage };
}

/** The default `fetch`: any request that is not explicitly mocked is a test bug. */
export function offlineFetch(input) {
  return Promise.reject(new TypeError('unit tests are offline: unexpected fetch of ' + String(input)));
}

/**
 * Options for the suites that drive asynchronous app code: a regression that never
 * settles then fails after a minute instead of hanging the run.
 */
export const SUITE = { timeout: 60_000 };

/**
 * (Re)start the fake clock of a test: `options` are those of `t.mock.timers.enable`.
 *
 * Use this instead of reset() + enable() wherever the code under test keeps timer handles across
 * the restart (the store's polling loops, a request still in flight that clears its timeout when it
 * finishes). Node's mock clock removes a timer by its position in the queue, so clearing a handle
 * that belongs to an EARLIER clock corrupts the new one and the next timer set is silently lost.
 * The wrappers below let such stale handles fall through harmlessly.
 */
export function fakeTimers(t, options = { apis: ['setTimeout'] }) {
  t.mock.timers.reset();
  t.mock.timers.enable(options);
  if (!options.apis || !options.apis.includes('setTimeout')) return;
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const mine = new WeakSet();
  globalThis.setTimeout = (...args) => {
    const handle = set(...args);
    mine.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle && mine.has(handle)) clear(handle);
  };
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets promise chains that are already resolved run to completion (real macrotask). */
export function flush(times = 3) {
  let p = Promise.resolve();
  for (let i = 0; i < times; i++) p = p.then(() => new Promise((r) => setImmediate(r)));
  return p;
}

/** Observe a promise without awaiting it. */
export function track(promise) {
  const t = { state: 'pending', value: undefined, reason: undefined };
  promise.then(
    (value) => {
      t.state = 'fulfilled';
      t.value = value;
    },
    (reason) => {
      t.state = 'rejected';
      t.reason = reason;
    },
  );
  return t;
}

// ------------------------------------------------------------ fake Deribit

export class RpcError {
  constructor(code, message, data) {
    this.code = code;
    this.message = message;
    this.data = data;
  }
}

/** A fetch() that honours AbortSignal the way the real one does. */
function abortable(work, signal) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    work.then(resolve, reject);
  });
}

/**
 * A programmable stand-in for https://test.deribit.com/api/v2, shaped by the
 * documented behaviour of the real API:
 *  - every answer is a JSON-RPC envelope with usIn/usOut/usDiff/testnet;
 *  - errors are HTTP 400 with { error: { code, message, data? } };
 *  - public/auth issues a NEW access/refresh pair on every grant and the
 *    previous pair stops working; a stale refresh token is -32602;
 *  - private methods need `Authorization: Bearer <current access token>`,
 *    otherwise 13009 unauthorized { reason: "invalid_token" }.
 *
 * `server.fetch` is the function to install as globalThis.fetch.
 * `server.on(method, ...handlers)` scripts answers: each handler is used once,
 * the last one repeats. A handler gets the recorded call and may return a
 * plain value (the JSON-RPC result), a Response, or throw an RpcError.
 */
export function fakeDeribit({
  clientId = 'unit-client-id',
  clientSecret = 'unit-client-secret',
  scope = 'account:read trade:read_write session:rest-abc mainaccount',
  expiresIn = 900,
} = {}) {
  const calls = [];
  const scripts = new Map();
  let tokenSeq = 0;
  let us = 1797588857523006;
  const tokens = { access: null, refresh: null };
  let holdFn = null;

  const envelope = (payload) => {
    us += 1000;
    return { jsonrpc: '2.0', ...payload, usIn: us, usOut: us + 61, usDiff: 61, testnet: true };
  };
  const json = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const server = {
    calls,
    tokens,
    keys: { clientId, clientSecret },
    fetch: (input, init) => fetchImpl(input, init),
    /** Issue a fresh token pair, as public/auth does; the previous pair dies. */
    issue() {
      tokenSeq++;
      tokens.access = 'access-' + tokenSeq;
      tokens.refresh = 'refresh-' + tokenSeq;
      return { access_token: tokens.access, refresh_token: tokens.refresh, expires_in: expiresIn, scope, token_type: 'bearer' };
    },
    /** The access token stops working (expiry) while the refresh token stays good. */
    expireAccess() {
      tokens.access = null;
    },
    /** Both halves stop working (for example the session was revoked elsewhere). */
    revokeAll() {
      tokens.access = null;
      tokens.refresh = null;
    },
    on(method, ...handlers) {
      scripts.set(method, handlers.slice());
      return server;
    },
    /**
     * Delay the DELIVERY of answers: `fn(call)` may return a promise to wait for.
     * The answer itself (for example a 13009 for a dead token) is still decided on arrival.
     */
    hold(fn) {
      holdFn = fn;
      return server;
    },
    ok: (result, id) => json(200, envelope(id === undefined ? { result } : { id, result })),
    fail: (code, message, data, id) =>
      json(400, envelope({ ...(id === undefined ? {} : { id }), error: data === undefined ? { code, message } : { code, message, data } })),
    of: (method) => calls.filter((c) => c.method === method),
    count: (method) => calls.filter((c) => c.method === method).length,
    auths: (grantType) => calls.filter((c) => c.method === 'public/auth' && (!grantType || c.params.grant_type === grantType)),
    privates: () => calls.filter((c) => c.method.startsWith('private/')),
  };

  function defaultAuth(call) {
    const p = call.params || {};
    if (p.grant_type === 'client_credentials') {
      if (p.client_id !== clientId || p.client_secret !== clientSecret) throw new RpcError(13004, 'invalid_credentials');
      return server.issue();
    }
    if (p.grant_type === 'refresh_token') {
      if (!tokens.refresh || p.refresh_token !== tokens.refresh) {
        throw new RpcError(-32602, 'Invalid params', { reason: 'invalid token', param: 'refresh_token' });
      }
      return server.issue();
    }
    throw new RpcError(-32602, 'Invalid params', { reason: 'value required', param: 'grant_type' });
  }

  function nextHandler(method) {
    const list = scripts.get(method);
    if (!list || !list.length) return null;
    return list.length > 1 ? list.shift() : list[0];
  }

  async function answer(call) {
    const id = call.body ? call.body.id : undefined;
    try {
      // The bearer token is judged when the request arrives, before any scripted delay.
      if (call.method.startsWith('private/') && (!tokens.access || call.bearer !== tokens.access)) {
        throw new RpcError(13009, 'unauthorized', { reason: 'invalid_token' });
      }
      const handler = nextHandler(call.method);
      let out;
      if (handler) out = await handler(call, server);
      else if (call.method === 'public/auth') out = defaultAuth(call);
      else throw new RpcError(-32601, 'Method not found');
      if (out instanceof Response) return out;
      if (out && typeof out === 'object' && typeof out.json === 'function' && 'status' in out) return out; // hand-made response
      return server.ok(out, id);
    } catch (e) {
      if (e instanceof RpcError) return server.fail(e.code, e.message, e.data, id);
      throw e;
    }
  }

  function fetchImpl(input, init = {}) {
    const url = new URL(String(input));
    if (url.origin !== 'https://test.deribit.com') {
      return Promise.reject(new TypeError('unit tests are offline: unexpected fetch of ' + url.href));
    }
    const http = String(init.method || 'GET').toUpperCase();
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = v;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const auth = headers.authorization || '';
    const call = {
      n: calls.length,
      url: url.href,
      path: url.pathname,
      query: url.search,
      http,
      method: url.pathname.replace(/^\/api\/v2\//, ''),
      params: body ? body.params : Object.fromEntries(url.searchParams),
      body,
      headers,
      init,
      bearer: auth.startsWith('Bearer ') ? auth.slice(7) : null,
    };
    calls.push(call);
    if (init.signal && init.signal.aborted) return Promise.reject(init.signal.reason); // never leaves the browser
    // The answer is decided when the request arrives; `hold` can delay its delivery.
    // Delivery always takes a turn of the event loop, as a real network does, so code that
    // keeps re-requesting (a polling loop gone wrong) cannot starve the test of its own turn.
    const work = answer(call).then(async (res) => {
      await new Promise((r) => setImmediate(r));
      const wait = holdFn ? holdFn(call) : null;
      if (wait) await wait;
      return res;
    });
    return abortable(work, init.signal);
  }

  return server;
}
