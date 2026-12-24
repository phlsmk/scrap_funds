// js/lib/api.js: the error type, the plain-language error text, the fixed
// testnet host, and the stored credentials.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs, unitFixture } from './helpers/env.mjs';

const { storage } = installBrowserStubs();
const api = await import('../../js/lib/api.js');
const { DeribitError, describeError } = api;

const err = (code, message = 'some_error', data = null) => new DeribitError(message, { code, data });

/** A sentence fit to show a person: capitalised, ends with a full stop, no raw identifiers. */
function assertReadable(text, ctx) {
  assert.equal(typeof text, 'string', ctx);
  assert.match(text, /^[A-Z]/, `${ctx}: ${JSON.stringify(text)} should start with a capital`);
  assert.match(text, /[.!?]$/, `${ctx}: ${JSON.stringify(text)} should end a sentence`);
  // "read_write" is the real name of a Deribit permission, so it may be quoted as it is
  assert.doesNotMatch(text.replace(/\bread_write\b/g, ''), /_/, `${ctx}: ${JSON.stringify(text)} leaks an identifier`);
  assert.doesNotMatch(text, /undefined|null|NaN|\[object/, `${ctx}: ${JSON.stringify(text)}`);
  assert.ok(text.length >= 8, `${ctx}: ${JSON.stringify(text)} is too short to mean anything`);
}

describe('the host is the Deribit TEST network and nothing else', () => {
  test('REST and WebSocket endpoints', () => {
    assert.equal(api.HOST, 'https://test.deribit.com');
    assert.equal(api.BASE, 'https://test.deribit.com/api/v2/');
    assert.equal(api.WS_URL, 'wss://test.deribit.com/ws/api/v2');
    for (const url of [api.HOST, api.BASE, api.WS_URL]) {
      assert.equal(new URL(url).hostname, 'test.deribit.com');
      assert.doesNotMatch(url, /www\.deribit\.com/);
    }
  });
});

describe('DeribitError', () => {
  test('is an Error carrying code, data, method and HTTP status', () => {
    const e = new DeribitError('not_enough_funds', { code: 10009, data: { reason: 'x' }, method: 'private/buy', status: 400 });
    assert.ok(e instanceof Error);
    assert.ok(e instanceof DeribitError);
    assert.equal(e.name, 'DeribitError');
    assert.equal(e.message, 'not_enough_funds');
    assert.equal(e.code, 10009);
    assert.deepEqual(e.data, { reason: 'x' });
    assert.equal(e.method, 'private/buy');
    assert.equal(e.status, 400);
    assert.ok(typeof e.stack === 'string');
  });

  test('defaults', () => {
    const e = new DeribitError('plain');
    assert.equal(e.code, 0);
    assert.equal(e.data, null);
    assert.equal(e.method, '');
    assert.equal(e.status, 0);
    for (const flag of ['isAuth', 'isScope', 'isRateLimit', 'isTransient', 'isNetwork']) assert.equal(e[flag], false, flag);
  });

  // code -> [isAuth, isScope, isRateLimit, isTransient, isNetwork]
  const FLAGS = [
    [13004, 'invalid_credentials', [true, false, false, false, false]],
    [13009, 'unauthorized (expired or bad token)', [true, false, false, false, false]],
    [10000, 'authorization_required', [true, false, false, false, false]],
    [14071, 'api key expired', [true, false, false, false, false]],
    [13021, 'forbidden (scope)', [false, true, false, false, false]],
    [10028, 'too_many_requests', [false, false, true, true, false]],
    [10066, 'too_many_concurrent_requests', [false, false, true, true, false]],
    ['http429', 'HTTP 429 with no JSON body', [false, false, true, true, false]],
    [10040, 'retry', [false, false, false, true, false]],
    [10047, 'matching_engine_queue_full', [false, false, false, true, false]],
    [11051, 'system_maintenance', [false, false, false, true, false]],
    [13028, 'temporarily_unavailable', [false, false, false, true, false]],
    [13503, 'unavailable', [false, false, false, true, false]],
    ['network', 'fetch failed', [false, false, false, true, true]],
    ['timeout', 'no answer in time', [false, false, false, true, true]],
    [10009, 'not_enough_funds', [false, false, false, false, false]],
    [10002, 'qty_too_low', [false, false, false, false, false]],
    [10021, 'invalid_amount', [false, false, false, false, false]],
    [11036, 'invalid_trigger_price', [false, false, false, false, false]],
    [11044, 'not_open_order', [false, false, false, false, false]],
    [-32602, 'Invalid params', [false, false, false, false, false]],
    [-32601, 'Method not found', [false, false, false, false, false]],
    ['http', 'bad_response', [false, false, false, false, false]],
    ['stale', 'credentials_changed', [false, false, false, false, false]],
    ['no_keys', 'not_connected', [false, false, false, false, false]],
    ['unknown_outcome', 'unknown_outcome', [false, false, false, false, false]],
    [0, 'no code', [false, false, false, false, false]],
  ];
  for (const [code, what, [isAuth, isScope, isRateLimit, isTransient, isNetwork]] of FLAGS) {
    test(`flags of ${JSON.stringify(code)} (${what})`, () => {
      const e = err(code);
      assert.deepEqual(
        { isAuth: e.isAuth, isScope: e.isScope, isRateLimit: e.isRateLimit, isTransient: e.isTransient, isNetwork: e.isNetwork },
        { isAuth, isScope, isRateLimit, isTransient, isNetwork },
      );
    });
  }

  test('exactly these numeric codes carry a flag: no other Deribit code is auth, scope, rate limit or transient', () => {
    const want = { isAuth: [10000, 13004, 13009, 14071], isScope: [13021], isRateLimit: [10028, 10066], isTransient: [10028, 10040, 10047, 10066, 11051, 13028, 13503], isNetwork: [] };
    const got = { isAuth: [], isScope: [], isRateLimit: [], isTransient: [], isNetwork: [] };
    for (let code = -32800; code <= 15000; code++) {
      if (code === -32000) code = 9000; // skip the gap between the JSON-RPC and the Deribit ranges
      const e = err(code);
      for (const flag of Object.keys(got)) if (e[flag]) got[flag].push(code);
    }
    assert.deepEqual(got, want);
  });

  test('exactly these local (text) codes carry a flag', () => {
    const local = ['network', 'timeout', 'http', 'http429', 'stale', 'no_keys', 'unknown_outcome', 'amount_too_small', 'invalid_price', 'wrong_side', 'unknown_instrument', 'missing', ''];
    const flagged = Object.fromEntries(local.map((code) => [code, ['isAuth', 'isScope', 'isRateLimit', 'isTransient', 'isNetwork'].filter((f) => err(code)[f])]).filter(([, flags]) => flags.length));
    assert.deepEqual(flagged, { network: ['isTransient', 'isNetwork'], timeout: ['isTransient', 'isNetwork'], http429: ['isRateLimit', 'isTransient'] });
  });

  test('a scope problem is not an authentication failure, and the other way round', () => {
    assert.equal(err(13021).isAuth, false, 'the key works, it merely lacks a permission');
    for (const code of [10000, 13004, 13009, 14071]) assert.equal(err(code).isScope, false, String(code));
  });

  test('13009 is an auth failure whatever its reason', () => {
    for (const reason of ['invalid_token', 'bad_ip', 'token_expired', undefined]) {
      assert.equal(err(13009, 'unauthorized', reason ? { reason } : null).isAuth, true, String(reason));
    }
  });

  test('numeric codes are matched as numbers: a code that arrives as text is not confused with one', () => {
    // Deribit always sends numbers; this pins the comparison so a refactor cannot loosen it silently
    assert.equal(err('13009').isAuth, false);
    assert.equal(err('10028').isRateLimit, false);
  });

  test('every network error is transient, and every rate limit is transient', () => {
    for (const [code] of FLAGS) {
      const e = err(code);
      if (e.isNetwork) assert.equal(e.isTransient, true, String(code));
      if (e.isRateLimit) assert.equal(e.isTransient, true, String(code));
      if (e.isAuth || e.isScope) assert.equal(e.isTransient, false, String(code));
    }
  });
});

describe('describeError', () => {
  test('no error at all', () => {
    assert.equal(describeError(null), 'Something went wrong.');
    assert.equal(describeError(undefined), 'Something went wrong.');
    assert.equal(describeError(0), 'Something went wrong.');
    assert.equal(describeError(''), 'Something went wrong.');
  });

  test('errors that are not from Deribit pass their message through', () => {
    assert.equal(describeError(new Error('boom')), 'boom');
    assert.equal(describeError(new TypeError('x is not a function')), 'x is not a function');
    assert.equal(describeError('plain text'), 'plain text');
    assert.equal(describeError({ message: 'object with message' }), 'object with message');
  });

  // The codes named in the API facts for this project, with the word a trader needs to see.
  const DOCUMENTED = [
    [13004, 'invalid_credentials', /credential/i],
    [13009, 'unauthorized', /connect again/i],
    [13021, 'forbidden', /not allowed|permission/i],
    [10002, 'qty_too_low', /too small/i],
    [10021, 'invalid_amount', /size/i],
    [10009, 'not_enough_funds', /not enough funds/i],
    [11036, 'invalid_trigger_price', /trigger price/i],
    [11044, 'not_open_order', /no longer open/i],
    [10028, 'too_many_requests', /too many requests/i],
    [14071, 'api_key_expired', /expired/i],
    [10000, 'authorization_required', /connect again/i],
    [11051, 'system_maintenance', /maintenance/i],
    [13028, 'temporarily_unavailable', /unavailable/i],
    [10012, 'book_closed', /closed/i],
    [10041, 'settlement_in_progress', /settling/i],
    [10043, 'price_wrong_tick', /tick/i],
    [10004, 'order_not_found', /no longer exists/i],
    [11008, 'already_filled', /already filled/i],
    [10010, 'already_closed', /already closed/i],
  ];
  for (const [code, message, keyword] of DOCUMENTED) {
    test(`${code} ${message} is explained in plain language`, () => {
      const text = describeError(err(code, message));
      assertReadable(text, String(code));
      assert.match(text, keyword);
      assert.ok(!text.includes(message), `the raw message leaked into ${JSON.stringify(text)}`);
      assert.ok(!text.includes(String(code)), `the numeric code leaked into ${JSON.stringify(text)}`);
    });
  }

  test('the scope error says which permissions the key needs', () => {
    const text = describeError(err(13021, 'forbidden'));
    assert.match(text, /account/i);
    assert.match(text, /trade/i);
    assert.match(text, /read_write|read and write|read-write/i);
  });

  test('errors the app raises itself, before anything is sent', () => {
    const LOCAL = {
      no_keys: /connect/i,
      amount_too_small: /too small/i,
      invalid_price: /price/i,
      wrong_side: /wrong side/i,
      unknown_instrument: /not available/i,
      unknown_outcome: /may or may not/i,
      http429: /too many/i,
    };
    for (const [code, keyword] of Object.entries(LOCAL)) {
      const text = describeError(err(code, code));
      assert.match(text, keyword, code);
      assert.match(text, /^[A-Z].*\.$/, code);
      assert.notEqual(text.toLowerCase().replace(/[ .]/g, ''), code.replace(/_/g, ''), `${code} was only prettified, not explained`);
    }
  });

  test('an unknown outcome tells the person to check before retrying', () => {
    const text = describeError(err('unknown_outcome', 'unknown_outcome'));
    assert.match(text, /portfolio/i);
    assert.match(text, /before trying again|check/i);
  });

  test('network trouble', () => {
    assert.match(describeError(err('network', 'network')), /no connection/i);
    assert.match(describeError(err('timeout', 'timeout')), /too long/i);
    assertReadable(describeError(err('network', 'network')), 'network');
    assertReadable(describeError(err('timeout', 'timeout')), 'timeout');
  });

  test('13009 with reason bad_ip explains the IP whitelist instead of "session ended"', () => {
    const text = describeError(err(13009, 'unauthorized', { reason: 'bad_ip' }));
    assert.match(text, /IP/);
    assert.match(text, /whitelist/i);
    assert.doesNotMatch(text, /session ended/i);
    assertReadable(text, 'bad_ip');
    // any other reason, or none, is the ordinary "connect again"
    for (const data of [{ reason: 'invalid_token' }, { reason: 'token_expired' }, {}, null]) {
      assert.match(describeError(err(13009, 'unauthorized', data)), /connect again/i, JSON.stringify(data));
    }
  });

  test('an unknown code falls back to a readable sentence built from the message', () => {
    assert.equal(describeError(err(99999, 'some_new_failure')), 'Some new failure.');
    assert.equal(describeError(err(12345, 'Method not found')), 'Method not found.');
    assert.equal(describeError(err(11050, 'bad_request')), 'Bad request.');
    assert.equal(describeError(err(0, 'credentials_changed')), 'Credentials changed.');
    for (const [code, message] of [[99999, 'some_new_failure'], [-1, 'x'], [42, 'a_b_c_d'], ['weird', 'weird_local_code'], [77, '']]) {
      const text = describeError(err(code, message));
      assert.match(text, /^[A-Z]/, text);
      assert.match(text, /\.$/, text);
      assert.doesNotMatch(text, /_|undefined|null/, text);
    }
  });

  test('...and includes the reason (or the offending parameter) when the exchange gives one', () => {
    assert.equal(describeError(err(-32602, 'Invalid params', { reason: 'wrong format', param: 'instrument_name' })), 'Invalid params (wrong format).');
    assert.equal(describeError(err(-32602, 'Invalid params', { reason: 'invalid token', param: 'refresh_token' })), 'Invalid params (invalid token).');
    assert.equal(describeError(err(-32602, 'Invalid params', { param: 'trigger_price' })), 'Invalid params (trigger price).');
    assert.equal(describeError(err(99999, 'odd_thing', { reason: 'too_fast' })), 'Odd thing (too fast).');
  });

  test('a friendly message is not decorated with the raw reason', () => {
    assert.doesNotMatch(describeError(err(10009, 'not_enough_funds', { reason: 'margin' })), /\(/);
  });

  test('every error body captured from the live testnet reads as a sentence', () => {
    const captured = unitFixture('errors.json');
    let seen = 0;
    for (const [name, sample] of Object.entries(captured)) {
      const e = sample.body && sample.body.error;
      if (!e) continue;
      const text = describeError(new DeribitError(e.message, { code: e.code, data: e.data || null, status: sample.http_status }));
      assertReadable(text, name);
      seen++;
    }
    assert.ok(seen >= 10, `only ${seen} captured errors`);
  });

  test('every code the app knows about, numeric or local, yields a sentence', () => {
    const codes = [
      10000, 10002, 10003, 10004, 10005, 10006, 10007, 10009, 10010, 10011, 10012, 10018, 10019, 10020, 10021, 10023, 10026, 10027, 10028,
      10034, 10035, 10039, 10040, 10041, 10043, 10044, 10047, 10066, 11008, 11035, 11036, 11044, 11051, 11056, 11094, 13004, 13009, 13021,
      13028, 13503, 13888, 14071, 'no_keys', 'amount_too_small', 'invalid_price', 'wrong_side', 'unknown_instrument', 'unknown_outcome',
      'http429', 'network', 'timeout', 'http', 'stale',
    ];
    // the messages api.js and store.js really attach to their own string codes
    const message = { no_keys: 'not_connected', http: 'bad_response', http429: 'too_many_connections', stale: 'credentials_changed' };
    for (const code of codes) assertReadable(describeError(err(code, message[code] || (typeof code === 'string' ? code : 'raw_message'))), String(code));
  });
});

describe('stored credentials', () => {
  beforeEach(() => storage.clear());
  const keys = { clientId: 'abc123', clientSecret: 's3cret' };

  test('nothing stored, nothing loaded', () => {
    assert.equal(api.loadKeys(), null);
  });

  test('saved keys load back', () => {
    assert.equal(api.saveKeys(keys), true);
    assert.deepEqual(api.loadKeys(), keys);
    assert.equal(storage.map.size, 1, 'exactly one storage entry');
  });

  test('they are stored as JSON under a single punt.* key', () => {
    api.saveKeys(keys);
    const [[name, raw]] = [...storage.map.entries()];
    assert.match(name, /^punt\./);
    assert.deepEqual(JSON.parse(raw), keys);
  });

  test('clearKeys removes them', () => {
    api.saveKeys(keys);
    api.clearKeys();
    assert.equal(api.loadKeys(), null);
    assert.equal(storage.map.size, 0);
  });

  test('clearKeys with nothing stored is harmless', () => {
    api.clearKeys();
    api.clearKeys();
    assert.equal(api.loadKeys(), null);
  });

  test('half a pair, or junk, is not a pair', () => {
    const name = (() => {
      api.saveKeys(keys);
      const n = [...storage.map.keys()][0];
      storage.clear();
      return n;
    })();
    for (const raw of ['{"clientId":"abc"}', '{"clientSecret":"x"}', '{"clientId":"","clientSecret":"x"}', '{"clientId":"a","clientSecret":""}', '{}', 'null', '[]', '"text"', '42', 'not json', '{"clientId":', '']) {
      storage.setItem(name, raw);
      assert.equal(api.loadKeys(), null, raw);
    }
  });

  test('a browser that refuses storage: load is null, save reports false, clear does not throw', (t) => {
    const original = globalThis.localStorage;
    t.after(() => (globalThis.localStorage = original));
    const refuse = () => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    };
    globalThis.localStorage = { getItem: refuse, setItem: refuse, removeItem: refuse };
    assert.equal(api.loadKeys(), null);
    assert.equal(api.saveKeys(keys), false);
    assert.doesNotThrow(() => api.clearKeys());
  });

  test('a full storage (QuotaExceededError) makes saveKeys report false', (t) => {
    const original = globalThis.localStorage;
    t.after(() => (globalThis.localStorage = original));
    globalThis.localStorage = {
      getItem: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
    };
    assert.equal(api.saveKeys(keys), false);
  });

  test('tokenScope is empty when no token is held', () => {
    api.clearKeys();
    assert.equal(api.tokenScope(), '');
  });
});
