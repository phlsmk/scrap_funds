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
  /** The API key lacks the scope for this one call (the key itself is fine). */
  get isScope() {
    return this.code === 13021;
  }
  get isRateLimit() {
    return this.code === 10028 || this.code === 10066 || this.code === 'http429';
  }
  /** Worth trying again shortly: the exchange was busy, not the request wrong. */
  get isTransient() {
    return this.isNetwork || this.code === 'http429' || TRANSIENT_CODES.has(this.code);
  }
}

// Codes from Deribit's complete RPC error reference.
const AUTH_CODES = new Set([10000, 13004, 13009, 14071]); // the key or token was refused
const TOKEN_CODES = new Set([13009]); // the access token is no longer valid
const TRANSIENT_CODES = new Set([10028, 10040, 10047, 10066, 11051, 13028, 13503]);

// Plain-language versions of the errors a trader is likely to meet.
const FRIENDLY = {
  10000: 'Deribit needs you to connect again.',
  10002: 'That size is too small for this market.',
  10003: 'That order would trade against one of your own.',
  10004: 'That order no longer exists.',
  10005: 'That price is too far below the market.',
  10006: 'That price is too far below the market.',
  10007: 'That price is too far above the market.',
  10009: 'Not enough funds for this order.',
  10010: 'That order is already closed.',
  10011: 'That price is not allowed right now.',
  10012: 'This market is closed right now.',
  10018: 'That would make the position larger than this market allows.',
  10019: 'Trading is locked on this account.',
  10020: 'This market is not available.',
  10021: 'That size is not valid for this market.',
  10023: 'That price is not valid.',
  10026: 'That price is not on a valid tick.',
  10027: 'That size is not valid for this market.',
  10028: 'Too many requests. Give it a second.',
  10034: 'That trigger price is on the wrong side of the current price.',
  10035: 'That trigger price is on the wrong side of the current price.',
  10039: 'Not enough USDC for this order.',
  10040: 'Deribit is busy. Try again.',
  10041: 'This market is settling. Try again in a moment.',
  10043: 'That price is not on a valid tick.',
  10044: 'That trigger price is not on a valid tick.',
  10047: 'Deribit is busy. Try again.',
  10066: 'Too many requests. Give it a second.',
  11008: 'That order is already filled.',
  11035: 'You have too many stop and take-profit orders open.',
  11036: 'That trigger price is on the wrong side of the current price.',
  11044: 'That order is no longer open.',
  11051: 'Deribit is under maintenance. Try again later.',
  11056: 'Deribit is limiting public requests right now. Try again shortly.',
  11094: 'Deribit had an internal error. Try again.',
  13004: 'Deribit did not accept those API credentials.',
  13009: 'Your session ended. Connect again.',
  13021: 'This API key is not allowed to do that. It needs Account: read and Trade: read_write.',
  13028: 'Deribit is temporarily unavailable. Try again.',
  13503: 'Deribit is temporarily unavailable. Try again.',
  13888: 'Deribit did not process that in time. Nothing was placed.',
  14071: 'This API key has expired. Create a new one.',
  // raised by this app before anything is sent
  no_keys: 'Connect your account first.',
  amount_too_small: 'That size is too small for this market.',
  invalid_price: 'Enter a valid price.',
  wrong_side: 'That trigger price is on the wrong side of the current price.',
  unknown_instrument: 'This market is not available.',
  unknown_outcome: 'No answer from Deribit, so the order may or may not have gone through. Check Portfolio before trying again.',
  http429: 'Too many connections to Deribit. Close other tabs and try again.',
};

export function describeError(err) {
  if (!err) return 'Something went wrong.';
  if (err instanceof DeribitError) {
    if (err.code === 'network') return 'No connection to Deribit. Check your network.';
    if (err.code === 'timeout') return 'Deribit took too long to answer.';
    if (err.code === 13009 && err.data && err.data.reason === 'bad_ip') {
      return 'This API key only works from other IP addresses. Remove its IP whitelist on Deribit.';
    }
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

let memoryKeys = null; // set only when the browser would not store the key

export function loadKeys() {
  // a key the browser would not store is the one in use, whatever older key storage still holds
  if (memoryKeys) return memoryKeys;
  try {
    const raw = localStorage.getItem(KEYS_STORAGE);
    if (raw) {
      const v = JSON.parse(raw);
      if (v && typeof v.clientId === 'string' && typeof v.clientSecret === 'string' && v.clientId && v.clientSecret) return v;
    }
  } catch {
    /* unreadable storage */
  }
  return null;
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
  memoryKeys = null;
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
  let body = null;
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
    // The timeout covers reading the body too: a stalled download must not hang the caller.
    try {
      body = await res.json();
    } catch (e) {
      // cut off or timed out mid-body: a connection failure, not an answer
      if (ctrl.signal.aborted || res.ok) throw e;
      /* an error page that is not JSON: handled below by status */
    }
  } catch (e) {
    if (signal && signal.aborted) throw e; // the caller cancelled: not an error to report
    const timedOut = ctrl.signal.aborted;
    throw new DeribitError(timedOut ? 'timeout' : 'network', { code: timedOut ? 'timeout' : 'network', method });
  } finally {
    clearTimeout(timer);
  }

  if (body && body.error) {
    const e = body.error;
    throw new DeribitError(e.message || 'error', { code: e.code, data: e.data || null, method, status: res.status });
  }
  if (!res.ok || !body || typeof body !== 'object' || !('result' in body)) {
    throw new DeribitError(res.status === 429 ? 'too_many_connections' : 'bad_response', {
      code: res.status === 429 ? 'http429' : 'http',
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
  const kept = saveKeys(keys);
  memoryKeys = kept ? null : keys;
  if (!kept) {
    // do not leave an older key behind for the next visit to pick up
    try {
      localStorage.removeItem(KEYS_STORAGE);
    } catch {
      /* nothing to clear */
    }
  }
  return kept;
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
      if (e.isTransient) throw e;
      result = null; // refresh token no longer valid: fall back to the key
    }
  }
  // the keys were removed or replaced while the refresh was out: do not sign in with them again
  if (gen !== generation) throw new DeribitError('credentials_changed', { code: 'stale' });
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

/**
 * Private call with the stored API key. An expired token (13009) is refused
 * before the request does anything, so it is safe to sign in again and resend
 * once, orders included.
 */
export async function priv(method, params, opts = {}) {
  const gen = generation;
  const call = (t) => guard(gen, send('private/' + method, params, { ...opts, post: true, headers: bearer(t) }));
  try {
    let t = await ensureToken();
    try {
      return await call(t);
    } catch (e) {
      if (gen !== generation || !(e instanceof DeribitError) || !TOKEN_CODES.has(e.code)) throw e;
      // Each refresh invalidates the previous token pair. If a parallel call has
      // already replaced the token this request failed with, just use the new one.
      t = await ensureToken(token === t || !token);
      return await call(t);
    }
  } catch (e) {
    // an answer (even a refusal) for credentials that are no longer in use says nothing about the current ones
    if (gen !== generation && !(opts.signal && opts.signal.aborted)) throw new DeribitError('credentials_changed', { code: 'stale' });
    throw e;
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
