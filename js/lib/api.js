// Deribit JSON-RPC client for the browser.
//
// The host is fixed to the Deribit TEST network on purpose: this app has no
// setting that can point it at the production exchange.

export const HOST = 'https://test.deribit.com';
export const BASE = HOST + '/api/v2/';
export const WS_URL = 'wss://test.deribit.com/ws/api/v2';

const KEYS_STORAGE = 'punt.keys.v1';
const TIMEOUT_MS = 12000;

export class DeribitError extends Error {
  constructor(message, { code = 0, data = null, method = '', status = 0 } = {}) {
    super(message);
    this.name = 'DeribitError';
    this.code = code;
    this.data = data;
    this.method = method;
    this.status = status;
  }
  /** True when the API key itself was refused (as opposed to a bad request). */
  get isAuth() {
    return AUTH_CODES.has(this.code);
  }
  get isNetwork() {
    return this.code === 'network' || this.code === 'timeout';
  }
  get isRateLimit() {
    return this.code === 10028 || this.status === 429;
  }
}

const AUTH_CODES = new Set([13004, 13009, 13010, 13021, 13068]);
const TOKEN_CODES = new Set([13009]);

// Plain-language versions of the errors a trader is likely to meet.
const FRIENDLY = {
  10000: 'Deribit refused that request.',
  10004: 'That order no longer exists.',
  10009: 'Not enough funds for this order.',
  10010: 'That position is already closed.',
  10011: 'That price is not allowed right now.',
  10012: 'That price is not allowed right now.',
  10020: 'That size is not valid for this market.',
  10021: 'That size is too large for this market.',
  10022: 'That size is too small for this market.',
  10023: 'That size is too large for this market.',
  10025: 'That price is not on a valid tick.',
  10028: 'Too many requests. Give it a second.',
  10041: 'This market is closed for settlement. Try again shortly.',
  10043: 'That price is too far from the market.',
  10047: 'This market is closed.',
  10049: 'The order would be reduce-only but there is nothing to reduce.',
  11008: 'That order is already filled.',
  11029: 'This market is not open for trading.',
  11030: 'This market is not open for trading.',
  11035: 'No orders could be placed. Check your balance.',
  11044: 'That order is no longer open.',
  11051: 'Deribit is busy right now. Try again.',
  11072: 'That trigger price would fire immediately.',
  11073: 'That trigger price would fire immediately.',
  13004: 'Deribit did not accept those API credentials.',
  13009: 'Your session expired. Reconnecting…',
  13010: 'Your API key was not found. Connect again.',
  13021: 'This API key is not allowed to do that. Create one with Trade: read_write and Account: read.',
  13068: 'This API key was disabled.',
  13778: 'Trading is restricted for this account.',
  13780: 'This market is locked right now.',
  13781: 'This market is locked right now.',
  13888: 'The request timed out at Deribit. Check whether it went through.',
};

export function describeError(err) {
  if (!err) return 'Something went wrong.';
  if (err instanceof DeribitError) {
    if (err.code === 'network') return 'No connection to Deribit. Check your network.';
    if (err.code === 'timeout') return 'Deribit took too long to answer.';
    if (FRIENDLY[err.code]) return FRIENDLY[err.code];
    const reason = err.data && (err.data.reason || err.data.param);
    const text = String(err.message || 'error').replace(/_/g, ' ');
    return capitalise(reason ? `${text} (${String(reason).replace(/_/g, ' ')})` : text) + '.';
  }
  return String(err.message || err);
}

function capitalise(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

// ---------------------------------------------------------------- credentials

export function loadKeys() {
  try {
    const raw = localStorage.getItem(KEYS_STORAGE);
    if (!raw) return null;
    const v = JSON.parse(raw);
    return v && v.clientId && v.clientSecret ? v : null;
  } catch {
    return null;
  }
}

/** Returns false when the browser would not keep them (private mode, storage full). */
export function saveKeys(keys) {
  try {
    localStorage.setItem(KEYS_STORAGE, JSON.stringify(keys));
    return true;
  } catch {
    return false;
  }
}

export function clearKeys() {
  token = null;
  generation++;
  try {
    localStorage.removeItem(KEYS_STORAGE);
  } catch {
    /* nothing to clear */
  }
}

// ---------------------------------------------------------------------- fetch

let nextId = 1;

async function send(method, params, { headers, post, signal } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), TIMEOUT_MS);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  }
  let res;
  try {
    if (post) {
      res = await fetch(BASE + method, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
        signal: ctrl.signal,
        cache: 'no-store',
      });
    } else {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params || {})) {
        if (v !== undefined && v !== null) qs.set(k, String(v));
      }
      const q = qs.toString();
      res = await fetch(BASE + method + (q ? '?' + q : ''), { headers, signal: ctrl.signal, cache: 'no-store' });
    }
  } catch (e) {
    if (signal && signal.aborted) throw e; // the caller cancelled: not an error to report
    const timedOut = ctrl.signal.aborted;
    throw new DeribitError(timedOut ? 'timeout' : 'network', { code: timedOut ? 'timeout' : 'network', method });
  } finally {
    clearTimeout(timer);
  }

  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON body: handled below */
  }
  if (body && body.error) {
    const e = body.error;
    throw new DeribitError(e.message || 'error', { code: e.code, data: e.data || null, method, status: res.status });
  }
  if (!res.ok || !body || !('result' in body)) {
    throw new DeribitError(res.status === 429 ? 'too_many_requests' : 'bad_response', {
      code: res.status === 429 ? 10028 : 'http',
      method,
      status: res.status,
    });
  }
  return body.result;
}

// ----------------------------------------------------------------------- auth

let token = null; // { access, refresh, expiresAt, scope }
let pendingToken = null;
let generation = 0; // bumped whenever credentials change, so stale answers are dropped

function storeToken(result) {
  token = {
    access: result.access_token,
    refresh: result.refresh_token,
    expiresAt: Date.now() + Math.max(30, Number(result.expires_in) || 0) * 1000,
    scope: result.scope || '',
  };
  return token;
}

async function grant(keys) {
  const result = await send(
    'public/auth',
    { grant_type: 'client_credentials', client_id: keys.clientId, client_secret: keys.clientSecret },
    { post: true },
  );
  return result;
}

/** Check a pair of credentials with Deribit, without storing anything. */
export async function verifyKeys(keys) {
  return grant(keys);
}

/** Start using credentials that `verifyKeys` accepted. */
export function adoptKeys(keys, authResult) {
  generation++;
  pendingToken = null;
  token = null;
  if (authResult) storeToken(authResult);
  return saveKeys(keys);
}

async function freshToken() {
  const keys = loadKeys();
  if (!keys) throw new DeribitError('not_connected', { code: 'no_keys' });
  const gen = generation;
  let result = null;
  if (token && token.refresh) {
    try {
      result = await send('public/auth', { grant_type: 'refresh_token', refresh_token: token.refresh }, { post: true });
    } catch (e) {
      if (e.isNetwork || e.isRateLimit) throw e;
      result = null; // refresh token no longer valid: fall back to the key
    }
  }
  if (!result) result = await grant(keys);
  if (gen !== generation) throw new DeribitError('credentials_changed', { code: 'stale' });
  return storeToken(result);
}

function ensureToken(force = false) {
  if (!force && token && token.expiresAt - Date.now() > 20000) return Promise.resolve(token);
  if (!pendingToken) {
    pendingToken = freshToken().finally(() => {
      pendingToken = null;
    });
  }
  return pendingToken;
}

export function tokenScope() {
  return token ? token.scope : '';
}

// ------------------------------------------------------------------- requests

/** Public market data: a plain GET, so the browser needs no CORS preflight. */
export function pub(method, params, opts) {
  return send('public/' + method, params, opts);
}

/** Private call with the stored API key. Re-authenticates once on an expired token. */
export async function priv(method, params, opts = {}) {
  const gen = generation;
  let t = await ensureToken();
  try {
    return await guard(gen, send('private/' + method, params, { ...opts, post: true, headers: bearer(t) }));
  } catch (e) {
    if (!(e instanceof DeribitError) || !TOKEN_CODES.has(e.code) || opts.noRetry) throw e;
    t = await ensureToken(true);
    return guard(gen, send('private/' + method, params, { ...opts, post: true, headers: bearer(t) }));
  }
}

function bearer(t) {
  return { Authorization: 'Bearer ' + t.access };
}

// An answer that arrives after the person disconnected or switched keys must not be used.
async function guard(gen, promise) {
  const result = await promise;
  if (gen !== generation) throw new DeribitError('credentials_changed', { code: 'stale' });
  return result;
}
