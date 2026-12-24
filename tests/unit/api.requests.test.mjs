// js/lib/api.js: the request layer, against a scripted stand-in for the
// Deribit REST API (see helpers/env.mjs). Covers URL and body building,
// error surfacing, timeouts, cancellation, token handling and stale answers.
//
// api.js keeps its token in module state, so every test imports a fresh copy.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SUITE, installBrowserStubs, offlineFetch, fakeDeribit, RpcError, deferred, flush, track, fixture, unitFixture } from './helpers/env.mjs';

const { storage } = installBrowserStubs();

let instance = 0;
const freshApi = () => import(`../../js/lib/api.js?instance=${++instance}`);

/** A fresh api module wired to a fresh fake exchange. Nothing is connected yet. */
async function setup(t, serverOptions) {
  storage.clear();
  const server = fakeDeribit(serverOptions);
  globalThis.fetch = server.fetch;
  t.after(() => {
    globalThis.fetch = offlineFetch;
    storage.clear();
  });
  const api = await freshApi();
  return { server, api };
}

/** As `setup`, already connected: keys stored and a valid token pair (access-1 / refresh-1) in hand. */
async function connected(t, serverOptions) {
  const ctx = await setup(t, serverOptions);
  assert.equal(ctx.api.adoptKeys(ctx.server.keys, ctx.server.issue()), true);
  return ctx;
}

async function rejection(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail('expected the promise to reject');
  return null;
}

const htmlResponse = (status, text = '<html><body><h1>502 Bad Gateway</h1></body></html>') =>
  new Response(text, { status, headers: { 'content-type': 'text/html' } });

// ----------------------------------------------------------------------- pub

describe('pub(): public GET requests', SUITE, () => {
  test('builds the GET URL from the method and params, and omits null and undefined params', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/get_instruments', () => []);
    await api.pub('get_instruments', { currency: 'USDC', kind: 'future', expired: false, skipped: null, missing: undefined });
    assert.equal(server.calls.length, 1);
    const call = server.calls[0];
    assert.equal(call.url, 'https://test.deribit.com/api/v2/public/get_instruments?currency=USDC&kind=future&expired=false');
    assert.equal(call.http, 'GET');
    assert.equal(call.init.body, undefined, 'a GET has no body');
    assert.deepEqual(call.params, { currency: 'USDC', kind: 'future', expired: 'false' });
  });

  test('is a "simple" request: no Authorization or Content-Type header, so the browser sends no CORS preflight', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/ticker', () => ({}));
    await api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' });
    const call = server.calls[0];
    assert.deepEqual(call.headers, {});
    assert.equal(call.init.cache, 'no-store');
    assert.ok(call.init.signal instanceof AbortSignal, 'a signal is attached so the request can time out');
  });

  test('no params means no query string at all', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/get_time', () => 1797588764043);
    await api.pub('get_time');
    await api.pub('get_time', {});
    await api.pub('get_time', null);
    await api.pub('get_time', { a: null, b: undefined });
    for (const call of server.calls) assert.equal(call.url, 'https://test.deribit.com/api/v2/public/get_time');
  });

  test('only null and undefined are dropped: 0, false and the empty string are real values', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/x', () => null);
    await api.pub('x', { count: 0, flag: false, text: '', n: null });
    assert.equal(server.calls[0].query, '?count=0&flag=false&text=');
  });

  test('values are URL-encoded and read back unchanged', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/x', () => null);
    const params = { instrument_name: 'BTC_USDC-PERPETUAL', q: 'a b&c=d/é?#+%', resolution: '1D' };
    await api.pub('x', params);
    assert.deepEqual(server.calls[0].params, params);
    assert.doesNotMatch(server.calls[0].query, / /);
    assert.equal(server.calls[0].query.split('&').length, 3, 'the & inside a value must not split it');
  });

  test('millisecond timestamps go out as plain digits', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/get_tradingview_chart_data', () => fixture('chart_BTC_USDC-PERPETUAL_5.json').result);
    const res = await api.pub('get_tradingview_chart_data', {
      instrument_name: 'BTC_USDC-PERPETUAL',
      resolution: '5',
      start_timestamp: 1797502364043,
      end_timestamp: 1797588764043,
    });
    assert.equal(
      server.calls[0].url,
      'https://test.deribit.com/api/v2/public/get_tradingview_chart_data?instrument_name=BTC_USDC-PERPETUAL&resolution=5&start_timestamp=1797502364043&end_timestamp=1797588764043',
    );
    assert.equal(res.status, 'ok');
    assert.ok(Array.isArray(res.ticks) && res.ticks.length === res.close.length);
  });

  test('resolves to the "result" of the envelope, nothing more', async (t) => {
    const { server, api } = await setup(t);
    const instruments = fixture('instruments_usdc_future.json');
    const ticker = fixture('ticker_BTC_USDC-PERPETUAL.json');
    // the captured envelopes are served exactly as the testnet sent them
    server.on('public/get_instruments', () => new Response(JSON.stringify(instruments), { status: 200 }));
    server.on('public/ticker', () => new Response(JSON.stringify(ticker), { status: 200 }));
    assert.deepEqual(await api.pub('get_instruments', { currency: 'USDC', kind: 'future' }), instruments.result);
    const got = await api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' });
    assert.deepEqual(got, ticker.result);
    assert.ok(!('usIn' in got) && !('jsonrpc' in got) && !('testnet' in got));
  });

  test('a falsy result is still a result', async (t) => {
    const { server, api } = await setup(t);
    for (const value of [0, false, null, '', []]) {
      server.on('public/x', () => value);
      assert.deepEqual(await api.pub('x'), value, JSON.stringify(value));
    }
  });

  test('never sends credentials, even when connected', async (t) => {
    const { server, api } = await connected(t);
    server.on('public/ticker', () => ({}));
    await api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' });
    assert.equal(server.calls.length, 1);
    assert.equal(server.calls[0].bearer, null);
    assert.equal(server.calls[0].headers.authorization, undefined);
    assert.doesNotMatch(server.calls[0].url, /unit-client|access-1|refresh-1/);
  });

  test('extra headers passed by the caller are forwarded', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/x', () => 1);
    await api.pub('x', { a: 1 }, { headers: { 'X-Test': 'yes' } });
    assert.equal(server.calls[0].headers['x-test'], 'yes');
  });
});

// -------------------------------------------------------------------- errors

describe('errors from the exchange and from the network', SUITE, () => {
  test('an HTTP 400 JSON error surfaces error.code, message, data, the method and the status', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/ticker', () => {
      throw new RpcError(-32602, 'Invalid params', { reason: 'wrong format', param: 'instrument_name' });
    });
    const e = await rejection(api.pub('ticker', { instrument_name: 'NOPE_USDC-PERPETUAL' }));
    assert.ok(e instanceof api.DeribitError);
    assert.equal(e.code, -32602);
    assert.equal(e.message, 'Invalid params');
    assert.deepEqual(e.data, { reason: 'wrong format', param: 'instrument_name' });
    assert.equal(e.method, 'public/ticker');
    assert.equal(e.status, 400);
    assert.equal(api.describeError(e), 'Invalid params (wrong format).');
  });

  test('every error body captured from the live testnet surfaces its own code', async (t) => {
    const { server, api } = await setup(t);
    const captured = unitFixture('errors.json');
    let seen = 0;
    for (const [name, sample] of Object.entries(captured)) {
      if (!sample.body || !sample.body.error) continue;
      server.on('public/x', () => new Response(JSON.stringify(sample.body), { status: sample.http_status }));
      const e = await rejection(api.pub('x'));
      assert.ok(e instanceof api.DeribitError, name);
      assert.equal(e.code, sample.body.error.code, name);
      assert.equal(e.message, sample.body.error.message, name);
      assert.deepEqual(e.data, sample.body.error.data || null, name);
      assert.equal(e.status, sample.http_status, name);
      seen++;
    }
    assert.ok(seen >= 10);
  });

  test('an error without data has data null, not undefined', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/x', () => {
      throw new RpcError(13004, 'invalid_credentials');
    });
    const e = await rejection(api.pub('x'));
    assert.equal(e.code, 13004);
    assert.equal(e.data, null);
    assert.equal(e.isAuth, true);
  });

  test('an error envelope is an error even under HTTP 200', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/x', () => new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: 10028, message: 'too_many_requests' }, testnet: true }), { status: 200 }));
    const e = await rejection(api.pub('x'));
    assert.equal(e.code, 10028);
    assert.equal(e.status, 200);
    assert.equal(e.isRateLimit, true);
  });

  test('a non-JSON 502 surfaces a bad_response error', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/ticker', () => htmlResponse(502));
    const e = await rejection(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    assert.ok(e instanceof api.DeribitError);
    assert.equal(e.message, 'bad_response');
    assert.equal(e.code, 'http');
    assert.equal(e.status, 502);
    assert.equal(e.method, 'public/ticker');
    assert.equal(e.isAuth, false);
    assert.equal(e.isNetwork, false);
    assert.equal(api.describeError(e), 'Bad response.');
  });

  test('other broken answers are bad_response too: error pages under any non-2xx status, and 2xx JSON without a result', async (t) => {
    const { server, api } = await setup(t);
    const broken = [
      // an error page that is not JSON: the status says what happened
      htmlResponse(500),
      htmlResponse(503, 'Service Unavailable'),
      htmlResponse(504, 'Gateway Timeout'),
      htmlResponse(400, 'Bad Request'),
      htmlResponse(403, 'Forbidden'),
      htmlResponse(404, 'Not Found'),
      htmlResponse(302, ''),
      new Response('', { status: 500 }),
      new Response('{"result":', { status: 502 }),
      // readable JSON that is not an answer
      new Response('{"jsonrpc":"2.0","testnet":true}', { status: 200 }),
      new Response('{}', { status: 200 }),
      new Response('[]', { status: 200 }),
      new Response('null', { status: 200 }),
      new Response('{}', { status: 201 }),
      // a result under an error status is not trusted either
      new Response('{"jsonrpc":"2.0","result":[]}', { status: 500 }),
      new Response('{"jsonrpc":"2.0","result":[]}', { status: 404 }),
    ];
    for (const [i, res] of broken.entries()) {
      server.on('public/x', () => res);
      const e = await rejection(api.pub('x'));
      assert.ok(e instanceof api.DeribitError, `case ${i}`);
      assert.equal(e.code, 'http', `case ${i}`);
      assert.equal(e.message, 'bad_response', `case ${i}`);
      assert.equal(e.status, res.status, `case ${i}`);
      assert.equal(e.method, 'public/x', `case ${i}`);
      assert.equal(e.isNetwork, false, `case ${i}`);
      assert.equal(e.isTransient, false, `case ${i}`);
    }
  });

  test('a body that cannot be read as JSON under a 2xx status is a connection failure, not an answer', async (t) => {
    const { server, api } = await setup(t);
    const unreadable = [
      htmlResponse(200, '<html>Sign in to the hotel wifi</html>'), // a captive portal
      new Response('', { status: 200 }), // cut off before the first byte
      new Response('{"result":', { status: 200 }), // cut off mid-body
      new Response('{"jsonrpc":"2.0","result":{"order":{"order_id":"USDC-1"', { status: 200 }),
      new Response(null, { status: 204 }), // "No Content" where an answer was due
      htmlResponse(201, 'Created'),
    ];
    for (const [i, res] of unreadable.entries()) {
      server.on('public/x', () => res);
      const e = await rejection(api.pub('x'));
      assert.ok(e instanceof api.DeribitError, `case ${i}`);
      assert.equal(e.code, 'network', `case ${i}`);
      assert.equal(e.message, 'network', `case ${i}`);
      assert.equal(e.method, 'public/x', `case ${i}`);
      assert.equal(e.status, 0, `case ${i}: nothing the server said is kept`);
      assert.equal(e.isNetwork, true, `case ${i}`);
      assert.equal(e.isTransient, true, `case ${i}`);
      assert.match(api.describeError(e), /no connection/i, `case ${i}`);
    }
  });

  test('a body that breaks off while it is being read: a connection failure under 200, a bad_response under 502', async (t) => {
    const { server, api } = await setup(t);
    const broken = (status) => ({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.reject(new TypeError('terminated')),
    });
    server.on('public/x', () => broken(200));
    const cut = await rejection(api.pub('x'));
    assert.ok(cut instanceof api.DeribitError);
    assert.equal(cut.code, 'network');
    server.on('public/x', () => broken(502));
    const page = await rejection(api.pub('x'));
    assert.equal(page.code, 'http');
    assert.equal(page.status, 502);
    server.on('public/x', () => broken(429));
    assert.equal((await rejection(api.pub('x'))).code, 'http429');
  });

  test('a 200 answer whose JSON is a bare string, number or boolean is a bad_response', async (t) => {
    const { server, api } = await setup(t);
    for (const text of ['"Bad Gateway"', '502', 'true', 'false', '0', '""', '1e3', '"result"']) {
      server.on('public/x', () => new Response(text, { status: 200 }));
      const e = await rejection(api.pub('x'));
      assert.ok(e instanceof api.DeribitError, `${text}: got ${e && e.name}: ${e && e.message}`);
      assert.equal(e.code, 'http', text);
      assert.equal(e.message, 'bad_response', text);
      assert.equal(e.status, 200, text);
      assert.equal(e.isNetwork, false, text);
    }
    // the same under an error status, and through a private call
    server.on('public/x', () => new Response('"Bad Gateway"', { status: 502 }));
    const e = await rejection(api.pub('x'));
    assert.equal(e.code, 'http');
    assert.equal(e.status, 502);
  });

  test('HTTP 429 without a JSON body is a rate-limit error of its own', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/ticker', () => htmlResponse(429, 'Too Many Requests'));
    const e = await rejection(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    assert.equal(e.code, 'http429');
    assert.equal(e.message, 'too_many_connections');
    assert.equal(e.status, 429);
    assert.equal(e.isRateLimit, true);
    assert.equal(e.isTransient, true);
    assert.match(api.describeError(e), /too many/i);
  });

  test('HTTP 429 with a JSON error keeps the exchange code', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/x', () => new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: 10028, message: 'too_many_requests' } }), { status: 429 }));
    const e = await rejection(api.pub('x'));
    assert.equal(e.code, 10028);
    assert.equal(e.status, 429);
    assert.equal(e.isRateLimit, true);
  });

  test('a failed fetch (offline, DNS, CORS) is a network error', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/ticker', () => {
      throw new TypeError('Failed to fetch');
    });
    const e = await rejection(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    assert.ok(e instanceof api.DeribitError);
    assert.equal(e.code, 'network');
    assert.equal(e.method, 'public/ticker');
    assert.equal(e.isNetwork, true);
    assert.equal(e.isTransient, true);
    assert.match(api.describeError(e), /no connection/i);
  });

  test('a fetch that throws synchronously is a network error too', async (t) => {
    const { api } = await setup(t);
    globalThis.fetch = () => {
      throw new TypeError('fetch is not available');
    };
    const e = await rejection(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    assert.equal(e.code, 'network');
  });
});

// ------------------------------------------------------------------ timeouts

describe('timeouts', SUITE, () => {
  const TIMEOUT_MS = 12000;

  test('a request that gets no answer rejects with code "timeout" after 12 seconds, not before', async (t) => {
    const { server, api } = await setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const never = deferred();
    server.on('public/ticker', () => never.promise);
    const p = track(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    await flush();
    assert.equal(p.state, 'pending');
    t.mock.timers.tick(TIMEOUT_MS - 1);
    await flush();
    assert.equal(p.state, 'pending', 'still waiting one millisecond before the limit');
    t.mock.timers.tick(1);
    await flush();
    assert.equal(p.state, 'rejected');
    assert.ok(p.reason instanceof api.DeribitError);
    assert.equal(p.reason.code, 'timeout');
    assert.equal(p.reason.message, 'timeout');
    assert.equal(p.reason.method, 'public/ticker');
    assert.equal(p.reason.isNetwork, true);
    assert.equal(p.reason.isTransient, true);
    assert.match(api.describeError(p.reason), /too long/i);
  });

  test('the timed-out request is really aborted, with a TimeoutError reason', async (t) => {
    const { server, api } = await setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    server.on('public/ticker', () => new Promise(() => {}));
    const p = track(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    await flush();
    const { signal } = server.calls[0].init;
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(TIMEOUT_MS);
    await flush();
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason && signal.reason.name, 'TimeoutError');
    assert.equal(p.state, 'rejected');
  });

  test('a private call that times out is reported as a timeout and is NOT sent again', async (t) => {
    const { server, api } = await connected(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    server.on('private/buy', () => new Promise(() => {}));
    const p = track(api.priv('buy', { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.0001, type: 'market' }));
    await flush();
    t.mock.timers.tick(TIMEOUT_MS);
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'timeout');
    t.mock.timers.tick(TIMEOUT_MS * 3);
    await flush();
    assert.equal(server.count('private/buy'), 1, 'an order whose outcome is unknown must never be resent');
  });

  test('an answer in time is not affected, and its timer is cleaned up', async (t) => {
    const { server, api } = await setup(t);
    const live = new Set();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => {
      const id = realSet(fn, ms, ...rest);
      if (ms >= 1000) live.add(id);
      return id;
    };
    globalThis.clearTimeout = (id) => {
      live.delete(id);
      return realClear(id);
    };
    t.after(() => {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
      for (const id of live) realClear(id);
    });
    server.on('public/ok', () => 1);
    server.on('public/bad', () => {
      throw new RpcError(10028, 'too_many_requests');
    });
    server.on('public/down', () => {
      throw new TypeError('Failed to fetch');
    });
    assert.equal(await api.pub('ok'), 1);
    assert.equal(live.size, 0, 'the timeout timer of a successful request is cleared');
    await rejection(api.pub('bad'));
    assert.equal(live.size, 0, 'the timeout timer of a refused request is cleared');
    await rejection(api.pub('down'));
    assert.equal(live.size, 0, 'the timeout timer of a failed request is cleared');
  });

  test('a slow answer just inside the limit is delivered', async (t) => {
    const { server, api } = await setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const slow = deferred();
    server.on('public/ticker', () => slow.promise);
    const p = track(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    await flush();
    t.mock.timers.tick(TIMEOUT_MS - 1);
    slow.resolve({ mark_price: 44239.2 });
    await flush();
    assert.equal(p.state, 'fulfilled');
    assert.deepEqual(p.value, { mark_price: 44239.2 });
    t.mock.timers.tick(TIMEOUT_MS);
    await flush();
    assert.equal(p.state, 'fulfilled');
  });

  /**
   * Response headers have arrived but the body never completes. As with the real fetch(), reading
   * it rejects with the signal's reason once the request is aborted.
   */
  const stalledBody = (call, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: () =>
      new Promise((_, reject) => {
        const { signal } = call.init;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });

  test('a response whose body never finishes arriving also times out', async (t) => {
    const { server, api } = await setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    server.on('public/ticker', (call) => stalledBody(call));
    const p = track(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    await flush();
    assert.equal(p.state, 'pending');
    t.mock.timers.tick(TIMEOUT_MS - 1);
    await flush();
    assert.equal(p.state, 'pending', 'still reading one millisecond before the limit');
    assert.equal(server.calls[0].init.signal.aborted, false);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(p.state, 'rejected', 'the call is still pending after the timeout');
    assert.ok(p.reason instanceof api.DeribitError);
    assert.equal(p.reason.code, 'timeout');
    assert.equal(p.reason.message, 'timeout');
    assert.equal(p.reason.method, 'public/ticker');
    assert.equal(p.reason.isTransient, true);
    assert.equal(server.calls[0].init.signal.reason.name, 'TimeoutError', 'the stalled download was aborted');
  });

  test('the 12 seconds cover headers and body together, not 12 seconds each', async (t) => {
    const { server, api } = await setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const headers = deferred();
    server.on('public/ticker', async (call) => {
      await headers.promise;
      return stalledBody(call);
    });
    const p = track(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    await flush();
    t.mock.timers.tick(8000);
    headers.resolve(); // the headers took 8 s; the body then stalls
    await flush();
    assert.equal(p.state, 'pending');
    t.mock.timers.tick(3999);
    await flush();
    assert.equal(p.state, 'pending');
    t.mock.timers.tick(1);
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'timeout');
  });

  test('a stalled body under an error status is a timeout too, not a bad_response', async (t) => {
    const { server, api } = await setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    server.on('public/ticker', (call) => stalledBody(call, 502));
    const p = track(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    await flush();
    t.mock.timers.tick(TIMEOUT_MS);
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'timeout');
  });

  test('a private call whose body stalls times out and is NOT sent again', async (t) => {
    const { server, api } = await connected(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    server.on('private/buy', (call) => stalledBody(call));
    const p = track(api.priv('buy', { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.0001, type: 'market' }));
    await flush();
    t.mock.timers.tick(TIMEOUT_MS);
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'timeout');
    t.mock.timers.tick(TIMEOUT_MS * 3);
    await flush();
    assert.equal(server.count('private/buy'), 1);
    assert.equal(server.count('public/auth'), 0);
  });

  test('a body that arrives just inside the limit is delivered, and its timer is cleaned up', async (t) => {
    const { server, api } = await setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const body = deferred();
    server.on('public/ticker', () => ({ ok: true, status: 200, json: () => body.promise }));
    const p = track(api.pub('ticker', { instrument_name: 'BTC_USDC-PERPETUAL' }));
    await flush();
    t.mock.timers.tick(TIMEOUT_MS - 1);
    body.resolve({ jsonrpc: '2.0', result: { mark_price: 44239.2 } });
    await flush();
    assert.equal(p.state, 'fulfilled');
    assert.deepEqual(p.value, { mark_price: 44239.2 });
    t.mock.timers.tick(TIMEOUT_MS);
    await flush();
    assert.equal(server.calls[0].init.signal.aborted, false, 'the timeout was disarmed once the body was read');
  });

  test('cancelling while the body is still arriving rejects with the abort itself', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/x', (call) => stalledBody(call));
    const ctrl = new AbortController();
    const p = track(api.pub('x', {}, { signal: ctrl.signal }));
    await flush();
    assert.equal(p.state, 'pending');
    ctrl.abort();
    await flush();
    assert.equal(p.state, 'rejected');
    assert.ok(!(p.reason instanceof api.DeribitError), 'a cancelled request must not be dressed up as a Deribit error');
    assert.equal(p.reason.name, 'AbortError');
  });
});

// -------------------------------------------------------------- cancellation

describe('a request cancelled by its caller', SUITE, () => {
  test('rejects with the abort itself, not with a network error', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/get_tradingview_chart_data', () => new Promise(() => {}));
    const ctrl = new AbortController();
    const p = track(api.pub('get_tradingview_chart_data', { instrument_name: 'BTC_USDC-PERPETUAL' }, { signal: ctrl.signal }));
    await flush();
    assert.equal(p.state, 'pending');
    ctrl.abort();
    await flush();
    assert.equal(p.state, 'rejected');
    assert.ok(!(p.reason instanceof api.DeribitError), 'a cancelled request must not be dressed up as a Deribit error');
    assert.equal(p.reason.name, 'AbortError');
    assert.notEqual(p.reason.code, 'network');
    assert.notEqual(p.reason.code, 'timeout');
    assert.ok(!p.reason.isNetwork);
    assert.equal(server.calls[0].init.signal.aborted, true, 'the underlying fetch was aborted');
  });

  test('keeps the reason the caller gave', async (t) => {
    const { server, api } = await setup(t);
    server.on('public/x', () => new Promise(() => {}));
    const ctrl = new AbortController();
    const why = new Error('the chart was closed');
    const p = track(api.pub('x', {}, { signal: ctrl.signal }));
    await flush();
    ctrl.abort(why);
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason, why);
  });

  test('a signal that is already aborted rejects at once and no answer is used', async (t) => {
    const { server, api } = await setup(t);
    let answered = 0;
    server.on('public/x', () => {
      answered++;
      return 1;
    });
    const e = await rejection(api.pub('x', {}, { signal: AbortSignal.abort() }));
    assert.ok(!(e instanceof api.DeribitError));
    assert.equal(e.name, 'AbortError');
    assert.equal(answered, 0);
  });

  test('is not sent again, and leaves no timer behind', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_margins', () => new Promise(() => {}));
    const ctrl = new AbortController();
    const p = track(api.priv('get_margins', { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.01, price: 44239.2 }, { signal: ctrl.signal }));
    await flush();
    assert.equal(server.count('private/get_margins'), 1);
    assert.equal(server.calls[0].bearer, 'access-1');
    ctrl.abort();
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.name, 'AbortError');
    assert.ok(!(p.reason instanceof api.DeribitError));
    assert.equal(server.count('private/get_margins'), 1);
    assert.equal(server.count('public/auth'), 0);
  });

  test('an un-aborted signal changes nothing: answers and timeouts work as usual', async (t) => {
    const { server, api } = await setup(t);
    const ctrl = new AbortController();
    server.on('public/x', () => 42);
    assert.equal(await api.pub('x', {}, { signal: ctrl.signal }), 42);

    t.mock.timers.enable({ apis: ['setTimeout'] });
    server.on('public/y', () => new Promise(() => {}));
    const p = track(api.pub('y', {}, { signal: ctrl.signal }));
    await flush();
    t.mock.timers.tick(12000);
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'timeout', 'a timeout with a caller signal attached is still a timeout');
  });

  test('aborting after the answer has arrived does nothing', async (t) => {
    const { server, api } = await setup(t);
    const ctrl = new AbortController();
    server.on('public/x', () => 7);
    assert.equal(await api.pub('x', {}, { signal: ctrl.signal }), 7);
    assert.doesNotThrow(() => ctrl.abort());
  });
});

// ---------------------------------------------------------------------- priv

describe('priv(): authenticated JSON-RPC', SUITE, () => {
  const KEYS = { clientId: 'unit-client-id', clientSecret: 'unit-client-secret' };

  test('without stored keys it fails with no_keys and sends nothing', async (t) => {
    const { server, api } = await setup(t);
    const e = await rejection(api.priv('get_positions', { currency: 'USDC', kind: 'future' }));
    assert.ok(e instanceof api.DeribitError);
    assert.equal(e.code, 'no_keys');
    assert.equal(server.calls.length, 0);
    assert.match(api.describeError(e), /connect/i);
  });

  test('first signs in with public/auth (client_credentials), then POSTs JSON-RPC with a Bearer header', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys(KEYS);
    server.on('private/get_positions', () => []);
    const result = await api.priv('get_positions', { currency: 'USDC', kind: 'future' });
    assert.deepEqual(result, []);
    assert.deepEqual(server.calls.map((c) => c.method), ['public/auth', 'private/get_positions']);

    const [auth, call] = server.calls;
    assert.equal(auth.http, 'POST');
    assert.equal(auth.url, 'https://test.deribit.com/api/v2/public/auth');
    assert.equal(auth.headers['content-type'], 'application/json');
    assert.equal(auth.headers.authorization, undefined);
    assert.equal(auth.body.jsonrpc, '2.0');
    assert.equal(auth.body.method, 'public/auth');
    assert.deepEqual(auth.body.params, { grant_type: 'client_credentials', client_id: 'unit-client-id', client_secret: 'unit-client-secret' });
    assert.doesNotMatch(auth.url, /unit-client/, 'credentials travel in the body, never in the URL');

    assert.equal(call.http, 'POST');
    assert.equal(call.url, 'https://test.deribit.com/api/v2/private/get_positions');
    assert.equal(call.query, '', 'params go in the body, not the query string');
    assert.equal(call.headers.authorization, 'Bearer access-1');
    assert.equal(call.headers['content-type'], 'application/json');
    assert.equal(call.init.cache, 'no-store');
    assert.deepEqual(Object.keys(call.body).sort(), ['id', 'jsonrpc', 'method', 'params']);
    assert.equal(call.body.jsonrpc, '2.0');
    assert.equal(call.body.method, 'private/get_positions');
    assert.deepEqual(call.body.params, { currency: 'USDC', kind: 'future' });
    assert.ok(Number.isInteger(call.body.id));
  });

  test('params keep their JSON types: numbers stay numbers, booleans stay booleans', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/sell', () => ({ order: {}, trades: [] }));
    const params = { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.0001, type: 'stop_market', trigger: 'mark_price', trigger_price: 58000.5, reduce_only: true, label: 'punt-sl-abc' };
    await api.priv('sell', params);
    assert.deepEqual(server.of('private/sell')[0].body.params, params);
    assert.strictEqual(server.of('private/sell')[0].body.params.amount, 0.0001);
    assert.strictEqual(server.of('private/sell')[0].body.params.reduce_only, true);
  });

  test('every request carries its own JSON-RPC id', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys(KEYS);
    server.on('private/a', () => 1).on('private/b', () => 2);
    await Promise.all([api.priv('a', {}), api.priv('b', {}), api.priv('a', {}), api.priv('b', {})]);
    const ids = server.calls.filter((c) => c.http === 'POST').map((c) => c.body.id);
    assert.equal(ids.length, 5);
    assert.equal(new Set(ids).size, ids.length, `ids repeat: ${ids}`);
  });

  test('the token is reused: one sign-in serves many calls', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys(KEYS);
    server.on('private/get_positions', () => []);
    for (let i = 0; i < 5; i++) await api.priv('get_positions', { currency: 'USDC', kind: 'future' });
    assert.equal(server.count('public/auth'), 1);
    assert.equal(server.count('private/get_positions'), 5);
    for (const c of server.of('private/get_positions')) assert.equal(c.bearer, 'access-1');
  });

  test('three parallel calls from a cold start share ONE sign-in', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys(KEYS);
    server.on('private/get_account_summary', () => ({ equity: 1 })).on('private/get_positions', () => []).on('private/get_open_orders_by_currency', () => []);
    const results = await Promise.all([
      api.priv('get_account_summary', { currency: 'USDC', extended: true }),
      api.priv('get_positions', { currency: 'USDC', kind: 'future' }),
      api.priv('get_open_orders_by_currency', { currency: 'USDC', kind: 'future' }),
    ]);
    assert.deepEqual(results, [{ equity: 1 }, [], []]);
    assert.equal(server.count('public/auth'), 1);
    assert.equal(server.privates().length, 3);
  });

  test('a falsy result (cancel_all_by_instrument answering 0) is returned, not treated as a failure', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/cancel_all_by_instrument', () => 0);
    assert.strictEqual(await api.priv('cancel_all_by_instrument', { instrument_name: 'BTC_USDC-PERPETUAL', type: 'trigger_all' }), 0);
  });

  test('wrong credentials: the sign-in error (13004) is surfaced and no private request is made', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys({ clientId: 'unit-client-id', clientSecret: 'wrong' });
    server.on('private/get_positions', () => []);
    const e = await rejection(api.priv('get_positions', { currency: 'USDC', kind: 'future' }));
    assert.equal(e.code, 13004);
    assert.equal(e.isAuth, true);
    assert.equal(e.method, 'public/auth');
    assert.equal(server.privates().length, 0);
    assert.match(api.describeError(e), /credential/i);
  });

  test('a failed sign-in is not remembered: the next call tries again', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys(KEYS);
    server.on('private/get_positions', () => []);
    server.on('public/auth', () => {
      throw new RpcError(13028, 'temporarily_unavailable');
    });
    assert.equal((await rejection(api.priv('get_positions', {}))).code, 13028);
    server.on('public/auth'); // back to normal
    assert.deepEqual(await api.priv('get_positions', {}), []);
    assert.equal(server.count('public/auth'), 2);
  });

  test('errors other than an expired token are passed on untouched and the request is NOT repeated', async (t) => {
    const cases = [
      [10009, 'not_enough_funds', undefined],
      [10002, 'qty_too_low', undefined],
      [10021, 'invalid_amount', undefined],
      [11036, 'invalid_trigger_price', undefined],
      [13021, 'forbidden', { reason: 'scope' }],
      [13004, 'invalid_credentials', undefined],
      [10028, 'too_many_requests', undefined],
      [13028, 'temporarily_unavailable', undefined],
    ];
    for (const [code, message, data] of cases) {
      const { server, api } = await connected(t);
      server.on('private/buy', () => {
        throw new RpcError(code, message, data);
      });
      const e = await rejection(api.priv('buy', { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.0001, type: 'market' }));
      assert.equal(e.code, code);
      assert.equal(e.message, message);
      assert.equal(e.method, 'private/buy');
      assert.equal(server.count('private/buy'), 1, `${code} must not be retried`);
      assert.equal(server.count('public/auth'), 0, `${code} must not trigger a new sign-in`);
    }
  });

  test('a dropped connection on an order is reported once and the order is NOT sent again', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/buy', () => {
      throw new TypeError('Failed to fetch');
    });
    const e = await rejection(api.priv('buy', { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.0001, type: 'market' }));
    assert.equal(e.code, 'network');
    assert.equal(server.count('private/buy'), 1);
  });

  test('a broken (non-JSON) answer to a private call is a bad_response and is not retried', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/buy', () => htmlResponse(502));
    const e = await rejection(api.priv('buy', { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.0001, type: 'market' }));
    assert.equal(e.code, 'http');
    assert.equal(e.status, 502);
    assert.equal(server.count('private/buy'), 1);
  });
});

// --------------------------------------------------------------- token expiry

describe('an expired access token (13009)', SUITE, () => {
  test('triggers exactly one re-auth (with the refresh token) and exactly one retry', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => [{ instrument_name: 'BTC_USDC-PERPETUAL' }]);
    server.expireAccess();
    const result = await api.priv('get_positions', { currency: 'USDC', kind: 'future' });
    assert.deepEqual(result, [{ instrument_name: 'BTC_USDC-PERPETUAL' }]);
    assert.deepEqual(server.calls.map((c) => c.method), ['private/get_positions', 'public/auth', 'private/get_positions']);
    const [first, auth, second] = server.calls;
    assert.equal(first.bearer, 'access-1');
    assert.deepEqual(auth.body.params, { grant_type: 'refresh_token', refresh_token: 'refresh-1' });
    assert.equal(auth.http, 'POST');
    assert.equal(second.bearer, 'access-2');
    assert.deepEqual(second.body.params, first.body.params, 'the retry repeats the same request');
    assert.notEqual(second.body.id, first.body.id);
  });

  test('the new token is kept: later calls use it without signing in again', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => []);
    server.expireAccess();
    await api.priv('get_positions', {});
    await api.priv('get_positions', {});
    await api.priv('get_positions', {});
    assert.equal(server.count('public/auth'), 1);
    assert.deepEqual(server.of('private/get_positions').map((c) => c.bearer), ['access-1', 'access-2', 'access-2', 'access-2']);
  });

  test('each refresh uses the latest refresh token (the pair rotates)', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => []);
    for (let round = 1; round <= 3; round++) {
      server.expireAccess();
      await api.priv('get_positions', {});
    }
    assert.deepEqual(server.auths().map((c) => c.params), [
      { grant_type: 'refresh_token', refresh_token: 'refresh-1' },
      { grant_type: 'refresh_token', refresh_token: 'refresh-2' },
      { grant_type: 'refresh_token', refresh_token: 'refresh-3' },
    ]);
    assert.equal(server.auths('client_credentials').length, 0);
  });

  test('if the retry is refused as well, the 13009 is surfaced: one retry, no loop', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => {
      throw new RpcError(13009, 'unauthorized', { reason: 'invalid_token' });
    });
    const e = await rejection(api.priv('get_positions', {}));
    assert.equal(e.code, 13009);
    assert.equal(e.isAuth, true);
    assert.equal(server.count('private/get_positions'), 2);
    assert.equal(server.count('public/auth'), 1);
  });

  test('an order refused for an expired token is sent again exactly once after signing in', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/buy', () => ({ order: { order_state: 'filled' }, trades: [] }));
    server.expireAccess();
    const res = await api.priv('buy', { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.0001, type: 'market', label: 'punt-1' });
    assert.equal(res.order.order_state, 'filled');
    const buys = server.of('private/buy');
    assert.equal(buys.length, 2);
    assert.deepEqual(buys.map((c) => c.bearer), ['access-1', 'access-2']);
    assert.equal(buys[0].body.params.label, buys[1].body.params.label);
  });

  test('three parallel calls that all get 13009 cause exactly ONE refresh, and all succeed on retry', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_account_summary', () => ({ equity: 1000 })).on('private/get_positions', () => ['p']).on('private/get_open_orders_by_currency', () => ['o']);
    server.expireAccess();
    const results = await Promise.all([
      api.priv('get_account_summary', { currency: 'USDC', extended: true }),
      api.priv('get_positions', { currency: 'USDC', kind: 'future' }),
      api.priv('get_open_orders_by_currency', { currency: 'USDC', kind: 'future' }),
    ]);
    assert.deepEqual(results, [{ equity: 1000 }, ['p'], ['o']]);
    assert.equal(server.count('public/auth'), 1, 'exactly one refresh');
    assert.deepEqual(server.auths()[0].params, { grant_type: 'refresh_token', refresh_token: 'refresh-1' });
    assert.equal(server.auths('client_credentials').length, 0);
    for (const method of ['private/get_account_summary', 'private/get_positions', 'private/get_open_orders_by_currency']) {
      assert.deepEqual(server.of(method).map((c) => c.bearer), ['access-1', 'access-2'], `${method}: one refused attempt, one retry`);
    }
    assert.equal(server.privates().length, 6);
  });

  test('ten parallel calls behave the same', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', (call) => call.body.params.n);
    server.expireAccess();
    const results = await Promise.all(Array.from({ length: 10 }, (_, n) => api.priv('get_positions', { n })));
    assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(server.count('public/auth'), 1);
    assert.equal(server.count('private/get_positions'), 20);
  });

  test('a 13009 that arrives after another call already refreshed just reuses the new token', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_account_summary', () => 'summary').on('private/get_positions', () => 'positions');
    server.expireAccess();
    // both requests go out with the dead token; the answer to the second is held back
    const late = deferred();
    server.hold((call) => (call.method === 'private/get_positions' && call.bearer === 'access-1' ? late.promise : null));
    const a = track(api.priv('get_account_summary', {}));
    const b = track(api.priv('get_positions', {}));
    await flush(6);
    assert.equal(a.state, 'fulfilled', 'the first call refreshed and finished');
    assert.equal(a.value, 'summary');
    assert.equal(b.state, 'pending');
    assert.equal(server.count('public/auth'), 1);
    // now its 13009 (for the OLD token) finally arrives
    late.resolve();
    await flush(6);
    assert.equal(b.state, 'fulfilled');
    assert.equal(b.value, 'positions');
    assert.equal(server.count('public/auth'), 1, 'the old refresh token is gone: refreshing again would have failed');
    assert.deepEqual(server.of('private/get_positions').map((c) => c.bearer), ['access-1', 'access-2']);
  });

  test('a 13009 that arrives while the refresh is still in flight waits for that same refresh', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/a', () => 'a').on('private/b', () => 'b');
    server.expireAccess();
    const refreshing = deferred();
    server.hold((call) => (call.method === 'public/auth' ? refreshing.promise : null));
    const a = track(api.priv('a', {}));
    await flush(4);
    assert.equal(server.count('public/auth'), 1, 'the first call has started a refresh');
    const b = track(api.priv('b', {})); // goes out with the dead token while the refresh is pending
    await flush(4);
    assert.equal(a.state, 'pending');
    assert.equal(b.state, 'pending');
    refreshing.resolve();
    await flush(6);
    assert.equal(a.value, 'a');
    assert.equal(b.value, 'b');
    assert.equal(server.count('public/auth'), 1);
    assert.equal(server.of('private/b').at(-1).bearer, 'access-2');
  });
});

describe('when the refresh itself fails', SUITE, () => {
  const transient = [
    ['13028 temporarily_unavailable', () => { throw new RpcError(13028, 'temporarily_unavailable'); }, 13028],
    ['10028 too_many_requests', () => { throw new RpcError(10028, 'too_many_requests'); }, 10028],
    ['11051 system_maintenance', () => { throw new RpcError(11051, 'system_maintenance'); }, 11051],
    ['10040 retry', () => { throw new RpcError(10040, 'retry'); }, 10040],
    ['HTTP 429', () => new Response('Too Many Requests', { status: 429 }), 'http429'],
    ['a dropped connection', () => { throw new TypeError('Failed to fetch'); }, 'network'],
  ];
  for (const [what, handler, code] of transient) {
    test(`a transient error on refresh (${what}) is rethrown without falling back to a new client_credentials grant`, async (t) => {
      const { server, api } = await connected(t);
      server.on('private/get_positions', () => []);
      server.expireAccess();
      server.on('public/auth', handler);
      const e = await rejection(api.priv('get_positions', {}));
      assert.ok(e instanceof api.DeribitError);
      assert.equal(e.code, code);
      assert.equal(e.isTransient, true);
      assert.equal(server.count('public/auth'), 1, 'only the refresh was attempted');
      assert.equal(server.auths()[0].params.grant_type, 'refresh_token');
      assert.equal(server.auths('client_credentials').length, 0);
      assert.equal(server.count('private/get_positions'), 1, 'no retry without a token');

      // once the exchange is back, the SAME refresh token is still used: it was not thrown away
      server.on('public/auth');
      assert.deepEqual(await api.priv('get_positions', {}), []);
      assert.deepEqual(server.auths().at(-1).params, { grant_type: 'refresh_token', refresh_token: 'refresh-1' });
      assert.equal(server.auths('client_credentials').length, 0);
    });
  }

  test('a refresh that times out is rethrown as a timeout, again without a client_credentials grant', async (t) => {
    const { server, api } = await connected(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    server.on('private/get_positions', () => []);
    server.expireAccess();
    server.on('public/auth', () => new Promise(() => {}));
    const p = track(api.priv('get_positions', {}));
    await flush(4);
    assert.equal(server.count('public/auth'), 1);
    t.mock.timers.tick(12000);
    await flush(4);
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'timeout');
    assert.equal(server.count('public/auth'), 1);
    assert.equal(server.auths('client_credentials').length, 0);
  });

  test('a -32602 on refresh (stale refresh token) falls back to client_credentials and the call succeeds', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => ['ok']);
    server.revokeAll(); // access AND refresh token are dead
    assert.deepEqual(await api.priv('get_positions', { currency: 'USDC', kind: 'future' }), ['ok']);
    assert.deepEqual(
      server.calls.map((c) => c.method + (c.method === 'public/auth' ? ':' + c.params.grant_type : '')),
      ['private/get_positions', 'public/auth:refresh_token', 'public/auth:client_credentials', 'private/get_positions'],
    );
    assert.deepEqual(server.auths('client_credentials')[0].params, { grant_type: 'client_credentials', client_id: 'unit-client-id', client_secret: 'unit-client-secret' });
    assert.equal(server.of('private/get_positions').at(-1).bearer, 'access-2');
    // and the pair from the new grant is what gets refreshed next time
    server.expireAccess();
    await api.priv('get_positions', {});
    assert.deepEqual(server.auths().at(-1).params, { grant_type: 'refresh_token', refresh_token: 'refresh-2' });
  });

  test('three parallel calls with a stale refresh token: one refresh attempt, one new grant, all succeed', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/a', () => 1).on('private/b', () => 2).on('private/c', () => 3);
    server.revokeAll();
    assert.deepEqual(await Promise.all([api.priv('a', {}), api.priv('b', {}), api.priv('c', {})]), [1, 2, 3]);
    assert.equal(server.auths('refresh_token').length, 1);
    assert.equal(server.auths('client_credentials').length, 1);
  });

  test('other definite refusals of the refresh token also fall back to the key', async (t) => {
    for (const [code, message] of [[13009, 'unauthorized'], [13004, 'invalid_credentials'], [-32600, 'Invalid Request']]) {
      const { server, api } = await connected(t);
      server.on('private/get_positions', () => ['ok']);
      server.expireAccess();
      server.on(
        'public/auth',
        () => {
          throw new RpcError(code, message);
        },
        () => server.issue(), // the client_credentials grant that follows
      );
      assert.deepEqual(await api.priv('get_positions', {}), ['ok'], String(code));
      assert.deepEqual(server.auths().map((c) => c.params.grant_type), ['refresh_token', 'client_credentials'], String(code));
    }
  });

  test('when the key is refused as well (13004), that is the error the caller sees', async (t) => {
    const { server, api } = await setup(t);
    api.adoptKeys({ clientId: 'unit-client-id', clientSecret: 'revoked-secret' }, server.issue());
    server.on('private/get_positions', () => []);
    server.revokeAll();
    const e = await rejection(api.priv('get_positions', {}));
    assert.equal(e.code, 13004);
    assert.equal(e.isAuth, true);
    assert.deepEqual(server.auths().map((c) => c.params.grant_type), ['refresh_token', 'client_credentials']);
    assert.equal(server.count('private/get_positions'), 1);
  });
});

describe('token lifetime', SUITE, () => {
  const T0 = 1_800_000_000_000;

  test('a token close to its expiry is refreshed BEFORE the request is sent', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const { server, api } = await connected(t, { expiresIn: 900 });
    server.on('private/get_positions', () => []);

    await api.priv('get_positions', {});
    assert.equal(server.count('public/auth'), 0);

    t.mock.timers.tick(870_000); // 30 s of life left
    await api.priv('get_positions', {});
    assert.equal(server.count('public/auth'), 0, 'still comfortably valid');

    t.mock.timers.tick(15_000); // 15 s left: too close
    await api.priv('get_positions', {});
    assert.deepEqual(server.calls.map((c) => c.method).slice(-2), ['public/auth', 'private/get_positions']);
    assert.deepEqual(server.auths()[0].params, { grant_type: 'refresh_token', refresh_token: 'refresh-1' });
    assert.equal(server.of('private/get_positions').at(-1).bearer, 'access-2');
    assert.equal(server.count('private/get_positions'), 3, 'no request was wasted on the old token');
  });

  test('a token already past its expiry is refreshed first, too', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    const { server, api } = await connected(t, { expiresIn: 900 });
    server.on('private/get_positions', () => []);
    t.mock.timers.tick(3_600_000);
    await api.priv('get_positions', {});
    assert.deepEqual(server.calls.map((c) => c.method), ['public/auth', 'private/get_positions']);
  });

  test('a missing or silly expires_in still gives the token a short life instead of a refresh storm', async (t) => {
    for (const expires_in of [undefined, 0, -5, 'soon', null]) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: T0 });
      const { server, api } = await setup(t);
      api.adoptKeys(server.keys, { ...server.issue(), expires_in });
      server.on('private/get_positions', () => []);
      await api.priv('get_positions', {});
      await api.priv('get_positions', {});
      assert.equal(server.count('public/auth'), 0, `expires_in ${expires_in}: the fresh token is used at least once`);
      t.mock.timers.tick(60_000);
      await api.priv('get_positions', {});
      assert.equal(server.count('public/auth'), 1, `expires_in ${expires_in}: refreshed a minute later`);
    }
  });
});

// --------------------------------------------------------------- credentials

describe('verifyKeys, adoptKeys, clearKeys, tokenScope', SUITE, () => {
  const KEYS = { clientId: 'unit-client-id', clientSecret: 'unit-client-secret' };

  test('verifyKeys asks the exchange and returns the grant, without storing anything', async (t) => {
    const { server, api } = await setup(t);
    const result = await api.verifyKeys(KEYS);
    assert.equal(result.access_token, 'access-1');
    assert.equal(result.refresh_token, 'refresh-1');
    assert.equal(result.token_type, 'bearer');
    assert.equal(result.scope, 'account:read trade:read_write session:rest-abc mainaccount');
    assert.equal(server.count('public/auth'), 1);
    assert.equal(server.calls[0].http, 'POST');
    assert.equal(api.loadKeys(), null, 'nothing was saved');
    assert.equal(api.tokenScope(), '', 'no token was adopted');
    assert.equal(storage.map.size, 0);
  });

  test('verifyKeys rejects bad credentials with 13004', async (t) => {
    const { api } = await setup(t);
    const e = await rejection(api.verifyKeys({ clientId: 'unit-client-id', clientSecret: 'nope' }));
    assert.equal(e.code, 13004);
    assert.equal(e.isAuth, true);
    assert.equal(api.loadKeys(), null);
  });

  test('adoptKeys stores the keys and uses the grant it was handed: no second sign-in', async (t) => {
    const { server, api } = await setup(t);
    const grant = await api.verifyKeys(KEYS);
    assert.equal(api.adoptKeys(KEYS, grant), true);
    assert.deepEqual(api.loadKeys(), KEYS);
    assert.equal(api.tokenScope(), 'account:read trade:read_write session:rest-abc mainaccount');
    server.on('private/get_positions', () => []);
    await api.priv('get_positions', {});
    assert.equal(server.count('public/auth'), 1, 'only the verifyKeys call');
    assert.equal(server.of('private/get_positions')[0].bearer, 'access-1');
  });

  test('adoptKeys without a grant signs in on first use', async (t) => {
    const { server, api } = await setup(t);
    api.adoptKeys(KEYS);
    assert.equal(api.tokenScope(), '');
    server.on('private/get_positions', () => []);
    await api.priv('get_positions', {});
    assert.deepEqual(server.calls.map((c) => c.method), ['public/auth', 'private/get_positions']);
    assert.equal(server.auths()[0].params.grant_type, 'client_credentials');
  });

  test('tokenScope follows the token through a refresh', async (t) => {
    const { server, api } = await setup(t);
    api.adoptKeys(KEYS, { ...server.issue(), scope: 'account:read trade:read' });
    assert.equal(api.tokenScope(), 'account:read trade:read');
    server.on('private/get_positions', () => []);
    server.expireAccess();
    await api.priv('get_positions', {});
    assert.equal(api.tokenScope(), 'account:read trade:read_write session:rest-abc mainaccount');
  });

  test('a grant without a scope gives an empty scope string', async (t) => {
    const { server, api } = await setup(t);
    const grant = server.issue();
    delete grant.scope;
    api.adoptKeys(KEYS, grant);
    assert.equal(api.tokenScope(), '');
  });

  test('clearKeys forgets the token and the keys: the next private call fails with no_keys', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => []);
    await api.priv('get_positions', {});
    api.clearKeys();
    assert.equal(api.tokenScope(), '');
    assert.equal(api.loadKeys(), null);
    const before = server.calls.length;
    const e = await rejection(api.priv('get_positions', {}));
    assert.equal(e.code, 'no_keys');
    assert.equal(server.calls.length, before, 'nothing was sent with the forgotten token');
  });

  test('switching keys drops the old token: the next call is made with the new grant', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => []);
    await api.priv('get_positions', {});
    const other = { clientId: 'unit-client-id', clientSecret: 'unit-client-secret' };
    api.adoptKeys(other, server.issue()); // access-2
    await api.priv('get_positions', {});
    assert.deepEqual(server.of('private/get_positions').map((c) => c.bearer), ['access-1', 'access-2']);
    assert.equal(server.count('public/auth'), 0);
  });

  test('adopting different keys without a grant forgets the old token: the next call signs in with the NEW keys', async (t) => {
    const { server, api } = await connected(t); // holds access-1 for unit-client-id
    server.on('private/get_positions', () => []);
    server.on('public/auth', (call) => {
      assert.equal(call.params.grant_type, 'client_credentials', 'the old refresh token must not be used for the new keys');
      assert.equal(call.params.client_id, 'second-id');
      assert.equal(call.params.client_secret, 'second-secret');
      return server.issue();
    });
    assert.equal(api.adoptKeys({ clientId: 'second-id', clientSecret: 'second-secret' }), true);
    assert.equal(api.tokenScope(), '', 'the token of the previous keys is gone at once');
    await api.priv('get_positions', {});
    assert.deepEqual(server.calls.map((c) => c.method), ['public/auth', 'private/get_positions']);
    assert.equal(server.of('private/get_positions')[0].bearer, 'access-2', 'not the token of the previous keys');
  });

  test('adoptKeys reports false when the browser will not keep the keys', async (t) => {
    const { server, api } = await setup(t);
    const original = globalThis.localStorage;
    t.after(() => (globalThis.localStorage = original));
    globalThis.localStorage = {
      getItem: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
    };
    assert.equal(api.adoptKeys(KEYS, server.issue()), false);
    // the token in hand still works for now
    server.on('private/get_positions', () => ['ok']);
    assert.deepEqual(await api.priv('get_positions', {}), ['ok']);
  });

  /** A browser that will not store anything (private mode, storage full). */
  function refuseStorage(t) {
    const original = globalThis.localStorage;
    t.after(() => (globalThis.localStorage = original));
    globalThis.localStorage = {
      getItem: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
    };
    return () => (globalThis.localStorage = original);
  }

  // The app says "Connected for this visit" when the browser refuses storage: the keys are then
  // kept in memory, so the session outlives its first access token (about 15 minutes).
  test('"connected for this visit": without storage the session still renews its token', async (t) => {
    const { server, api } = await setup(t);
    refuseStorage(t);
    assert.equal(api.adoptKeys(KEYS, server.issue()), false);
    server.on('private/get_positions', () => ['ok']);
    server.expireAccess(); // the access token runs out; refresh-1 is still good
    const outcome = await api.priv('get_positions', {}).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    assert.equal(outcome.error, undefined, `the call failed with ${outcome.error && outcome.error.code}`);
    assert.deepEqual(outcome.value, ['ok']);
    assert.deepEqual(server.auths().map((c) => c.params), [{ grant_type: 'refresh_token', refresh_token: 'refresh-1' }]);
    assert.equal(server.of('private/get_positions').at(-1).bearer, 'access-2');
  });

  test('keys the browser refused to store are kept in memory: loadKeys() returns them until clearKeys()', async (t) => {
    const { server, api } = await setup(t);
    refuseStorage(t);
    assert.equal(api.loadKeys(), null);
    assert.equal(api.adoptKeys(KEYS, server.issue()), false);
    assert.deepEqual(api.loadKeys(), KEYS);
    assert.deepEqual(api.loadKeys(), KEYS, 'reading them does not use them up');
    api.clearKeys();
    assert.equal(api.loadKeys(), null, 'disconnecting forgets the keys held in memory');
    assert.equal(api.tokenScope(), '');
    const e = await rejection(api.priv('get_positions', {}));
    assert.equal(e.code, 'no_keys');
    assert.equal(server.calls.length, 0);
  });

  test('keys held in memory also serve a fresh sign-in when the refresh token has died', async (t) => {
    const { server, api } = await setup(t);
    refuseStorage(t);
    api.adoptKeys(KEYS, server.issue());
    server.on('private/get_positions', () => ['ok']);
    server.revokeAll(); // access AND refresh token are dead
    assert.deepEqual(await api.priv('get_positions', {}), ['ok']);
    assert.deepEqual(server.auths().map((c) => c.params.grant_type), ['refresh_token', 'client_credentials']);
    assert.deepEqual(server.auths('client_credentials')[0].params, { grant_type: 'client_credentials', client_id: KEYS.clientId, client_secret: KEYS.clientSecret });
  });

  test('keys held in memory without a grant sign in on first use', async (t) => {
    const { server, api } = await setup(t);
    refuseStorage(t);
    assert.equal(api.adoptKeys(KEYS), false);
    server.on('private/get_positions', () => []);
    await api.priv('get_positions', {});
    assert.deepEqual(server.calls.map((c) => c.method), ['public/auth', 'private/get_positions']);
  });

  test('a storage that throws on reading falls back to the keys in memory as well', async (t) => {
    const { server, api } = await setup(t);
    const original = globalThis.localStorage;
    t.after(() => (globalThis.localStorage = original));
    const refuse = () => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    };
    globalThis.localStorage = { getItem: refuse, setItem: refuse, removeItem: refuse };
    assert.equal(api.adoptKeys(KEYS, server.issue()), false);
    assert.deepEqual(api.loadKeys(), KEYS);
    assert.doesNotThrow(() => api.clearKeys());
    assert.equal(api.loadKeys(), null);
  });

  test('the memory copy is only a stand-in: keys the browser did store are not kept in memory too', async (t) => {
    const { server, api } = await setup(t);
    const restore = refuseStorage(t);
    assert.equal(api.adoptKeys({ clientId: 'first-id', clientSecret: 'first-secret' }, server.issue()), false);
    restore(); // storage works again (the person freed some space)
    assert.equal(api.adoptKeys(KEYS, server.issue()), true);
    assert.deepEqual(api.loadKeys(), KEYS, 'the stored keys, not the earlier memory copy');
    storage.clear(); // signed out in another tab
    assert.equal(api.loadKeys(), null, 'no memory copy lingers behind stored keys');
  });

  test('verifyKeys alone never puts keys in memory', async (t) => {
    const { api } = await setup(t);
    refuseStorage(t);
    await api.verifyKeys(KEYS);
    assert.equal(api.loadKeys(), null);
  });
});

// -------------------------------------------------------------- stale answers

describe('answers that arrive after the credentials changed', SUITE, () => {
  test('an answer arriving after clearKeys() is rejected as stale', async (t) => {
    const { server, api } = await connected(t);
    const gate = deferred();
    server.on('private/get_account_summary', async () => {
      await gate.promise;
      return { equity: 123456 };
    });
    const p = track(api.priv('get_account_summary', { currency: 'USDC', extended: true }));
    await flush();
    assert.equal(p.state, 'pending');
    assert.equal(server.count('private/get_account_summary'), 1);
    api.clearKeys(); // the person disconnects while the request is in the air
    gate.resolve();
    await flush();
    assert.equal(p.state, 'rejected');
    assert.ok(p.reason instanceof api.DeribitError);
    assert.equal(p.reason.code, 'stale');
    assert.equal(p.reason.isAuth, false, 'a stale answer must not look like a refused key');
    assert.equal(p.reason.isNetwork, false);
  });

  test('an answer arriving after switching to other keys is rejected as stale', async (t) => {
    const { server, api } = await connected(t);
    const gate = deferred();
    server.on('private/get_positions', async () => {
      await gate.promise;
      return [{ instrument_name: 'BTC_USDC-PERPETUAL', size: 1 }];
    });
    const p = track(api.priv('get_positions', {}));
    await flush();
    api.adoptKeys({ clientId: 'someone-else', clientSecret: 'other' }, null);
    gate.resolve();
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale');
  });

  test('an answer that arrives before the disconnect is delivered normally', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => ['fine']);
    assert.deepEqual(await api.priv('get_positions', {}), ['fine']);
    api.clearKeys();
  });

  test('disconnecting while the sign-in is in flight: the call is stale and the late token is NOT kept', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys({ clientId: 'unit-client-id', clientSecret: 'unit-client-secret' });
    const gate = deferred();
    server.hold((call) => (call.method === 'public/auth' ? gate.promise : null));
    server.on('private/get_positions', () => []);
    const p = track(api.priv('get_positions', {}));
    await flush();
    assert.equal(server.count('public/auth'), 1);
    api.clearKeys();
    gate.resolve();
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale');
    assert.equal(api.tokenScope(), '', 'the token that arrived late was dropped');
    assert.equal(server.privates().length, 0, 'the private request was never sent');
  });

  test('switching keys while a sign-in is in flight: the old grant is not used for the new keys', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys({ clientId: 'unit-client-id', clientSecret: 'unit-client-secret' });
    const gate = deferred();
    let held = false;
    server.hold((call) => {
      if (call.method !== 'public/auth' || held) return null;
      held = true;
      return gate.promise;
    });
    server.on('private/get_positions', () => ['mine']);
    const old = track(api.priv('get_positions', {})); // signs in (grant 1), held
    await flush();
    api.adoptKeys({ clientId: 'unit-client-id', clientSecret: 'unit-client-secret' }); // "new" keys, no grant yet
    const fresh = track(api.priv('get_positions', {})); // must sign in again on its own
    await flush();
    gate.resolve();
    await flush(6);
    assert.equal(old.state, 'rejected');
    assert.equal(old.reason.code, 'stale');
    assert.equal(fresh.state, 'fulfilled');
    assert.deepEqual(fresh.value, ['mine']);
    assert.equal(server.count('public/auth'), 2);
    assert.equal(server.of('private/get_positions').at(-1).bearer, 'access-2');
  });

  test('after a stale rejection, a new connection works normally', async (t) => {
    const { server, api } = await connected(t);
    const gate = deferred();
    server.on('private/get_positions', async () => {
      await gate.promise;
      return [];
    });
    const p = track(api.priv('get_positions', {}));
    await flush();
    api.clearKeys();
    gate.resolve();
    await flush();
    assert.equal(p.reason.code, 'stale');
    api.adoptKeys(server.keys, server.issue());
    server.on('private/get_positions', () => ['again']);
    assert.deepEqual(await api.priv('get_positions', {}), ['again']);
  });

  // A refusal for the OLD credentials says nothing about the new ones: were a late 13009 passed on as
  // it is, store.loadAccount would stop the account loop and show "Your session ended" for the new key.
  test('a 13009 for the old token arriving after the keys changed is stale too, not an auth failure', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => []);
    server.expireAccess();
    const gate = deferred();
    server.hold((call) => (call.method === 'private/get_positions' ? gate.promise : null));
    const p = track(api.priv('get_positions', {}));
    await flush();
    api.adoptKeys(server.keys, server.issue()); // reconnect: a new generation of credentials
    gate.resolve(); // the 13009 for access-1 lands now
    await flush();
    assert.equal(p.state, 'rejected');
    assert.ok(p.reason instanceof api.DeribitError);
    assert.equal(p.reason.code, 'stale', `got code ${p.reason.code}`);
    assert.equal(p.reason.message, 'credentials_changed');
    assert.equal(p.reason.isAuth, false);
    assert.equal(server.count('private/get_positions'), 1, 'and the request is not repeated with the new credentials');
    assert.equal(server.count('public/auth'), 0);
  });

  test('ANY error for a request made with credentials that have since changed is stale', async (t) => {
    const failures = [
      ['a refusal by the exchange (10009)', () => { throw new RpcError(10009, 'not_enough_funds'); }],
      ['a refused key (13004)', () => { throw new RpcError(13004, 'invalid_credentials'); }],
      ['a missing permission (13021)', () => { throw new RpcError(13021, 'forbidden'); }],
      ['a rate limit (10028)', () => { throw new RpcError(10028, 'too_many_requests'); }],
      ['a dropped connection', () => { throw new TypeError('Failed to fetch'); }],
      ['an error page (502)', () => htmlResponse(502)],
      ['HTTP 429', () => htmlResponse(429, 'Too Many Requests')],
      ['a truncated 200', () => new Response('{"result":', { status: 200 })],
    ];
    for (const change of ['clearKeys', 'adoptKeys']) {
      for (const [what, handler] of failures) {
        const { server, api } = await connected(t);
        const gate = deferred();
        server.on('private/buy', async () => {
          await gate.promise; // the failure is only known once the person has moved on
          return handler();
        });
        const p = track(api.priv('buy', { instrument_name: 'BTC_USDC-PERPETUAL', amount: 0.0001, type: 'market' }));
        await flush();
        assert.equal(p.state, 'pending', what);
        if (change === 'clearKeys') api.clearKeys();
        else api.adoptKeys({ clientId: 'someone-else', clientSecret: 'other' }, null);
        gate.resolve();
        await flush();
        assert.equal(p.state, 'rejected', what);
        assert.ok(p.reason instanceof api.DeribitError, what);
        assert.equal(p.reason.code, 'stale', `${what} after ${change}: got ${p.reason.code}`);
        assert.equal(p.reason.isAuth || p.reason.isScope || p.reason.isNetwork || p.reason.isTransient || p.reason.isRateLimit, false, what);
        assert.equal(server.count('private/buy'), 1, what);
      }
    }
  });

  test('a timeout that runs out after the keys changed is stale as well', async (t) => {
    const { server, api } = await connected(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    server.on('private/get_positions', () => new Promise(() => {}));
    const p = track(api.priv('get_positions', {}));
    await flush();
    api.clearKeys();
    t.mock.timers.tick(12000);
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale');
  });

  test('the same error BEFORE any change of credentials is passed on as it is', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/buy', () => {
      throw new RpcError(10009, 'not_enough_funds');
    });
    const e = await rejection(api.priv('buy', {}));
    assert.equal(e.code, 10009);
    api.clearKeys(); // changing them afterwards does not rewrite history
    assert.equal(e.code, 10009);
  });

  test('the keys change while the token is being renewed after a 13009: stale, and the request is not resent', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => ['late']);
    server.expireAccess();
    const refreshing = deferred();
    server.hold((call) => (call.method === 'public/auth' ? refreshing.promise : null));
    const p = track(api.priv('get_positions', {}));
    await flush(4);
    assert.equal(server.count('public/auth'), 1, 'the refresh is in flight');
    api.clearKeys();
    refreshing.resolve();
    await flush(6);
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale');
    assert.equal(api.tokenScope(), '', 'the renewed token of the old keys is not kept');
    assert.equal(server.count('private/get_positions'), 1, 'no retry on behalf of credentials that are gone');
  });

  test('the keys change while the retry after a 13009 is in the air: a successful answer is stale', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => ['late']);
    server.expireAccess();
    const gate = deferred();
    server.hold((call) => (call.method === 'private/get_positions' && call.bearer === 'access-2' ? gate.promise : null));
    const p = track(api.priv('get_positions', {}));
    await flush(6);
    assert.equal(server.count('private/get_positions'), 2, 'the retry has been sent');
    assert.equal(p.state, 'pending');
    api.clearKeys();
    gate.resolve();
    await flush(6);
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale');
  });

  // BUG (js/lib/api.js:306 and :315 priv): both `await ensureToken()` calls sit outside the code that
  // turns old-generation failures into "stale" (the first is before the try, the second inside the
  // catch). A sign-in started for the PREVIOUS keys that is refused after the person connected other
  // keys therefore reaches the caller as a raw 13004 (isAuth); a failed refresh as a raw network error.
  // store.loadAccount is shielded by its own epoch check, but loadTrades, cancelOrder and the ticket's
  // margin estimate are not: they report "Deribit did not accept those API credentials" for the new key.
  const BUG_STALE_SIGN_IN = 'BUG api.js priv (lines 306 and 315): a sign-in or token-refresh failure for credentials that have since changed is passed on raw (13004 / network) instead of code "stale"';

  test('a sign-in refused for the old keys after the person connected other keys is stale, not an auth failure', async (t) => {
    const { server, api } = await setup(t);
    api.saveKeys({ clientId: 'unit-client-id', clientSecret: 'mistyped' });
    const gate = deferred();
    let held = false;
    server.hold((call) => {
      if (call.method !== 'public/auth' || held) return null;
      held = true;
      return gate.promise;
    });
    const p = track(api.priv('get_positions', {})); // signs in with the bad secret; the 13004 is on its way
    await flush();
    api.adoptKeys(server.keys, server.issue()); // meanwhile the person connects a good key
    gate.resolve();
    await flush(6);
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale', `got code ${p.reason.code}`);
    assert.equal(p.reason.isAuth, false);
  });

  test('a token refresh that fails after the keys changed is stale, not a network error', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => []);
    server.expireAccess();
    const gate = deferred();
    server.on('public/auth', async () => {
      await gate.promise;
      throw new TypeError('Failed to fetch');
    });
    const p = track(api.priv('get_positions', {}));
    await flush(6);
    api.clearKeys();
    gate.resolve();
    await flush(8);
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale', `got code ${p.reason.code}`);
  });

  // BUG (js/lib/api.js:316 priv): the retry after a 13009 is `return guard(gen, send(...))` with no
  // catch of its own, so only a SUCCESSFUL late answer is turned into "stale". A refusal of the retry
  // that lands after the credentials changed is passed on raw.
  test('the keys change while the retry after a 13009 is in the air: a refusal of that retry is stale too', async (t) => {
    const { server, api } = await connected(t);
    server.expireAccess();
    const gate = deferred();
    server.on('private/get_positions', async (call) => {
      if (call.bearer !== 'access-2') return [];
      await gate.promise;
      throw new RpcError(13009, 'unauthorized', { reason: 'invalid_token' });
    });
    const p = track(api.priv('get_positions', {}));
    await flush(6);
    assert.equal(server.count('private/get_positions'), 2, 'the retry has been sent');
    api.adoptKeys(server.keys, server.issue()); // reconnect while the retry is in the air
    gate.resolve();
    await flush(6);
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale', `got code ${p.reason.code}`);
    assert.equal(p.reason.isAuth, false);
  });

  // BUG (js/lib/api.js:261-273 freshToken): the keys are read once at the top. If the person
  // disconnects while the refresh is in flight and the refresh is then refused, the fallback
  // `grant(keys)` still signs in with the keys that clearKeys() has just forgotten.
  test('disconnecting while a token refresh is in flight: no new sign-in is made with the forgotten keys', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => []);
    server.expireAccess();
    const gate = deferred();
    server.on(
      'public/auth',
      async () => {
        await gate.promise;
        throw new RpcError(-32602, 'Invalid params', { reason: 'invalid token', param: 'refresh_token' });
      },
      () => server.issue(),
    );
    const p = track(api.priv('get_positions', {}));
    await flush(6);
    api.clearKeys(); // the person disconnects
    gate.resolve();
    await flush(8);
    assert.equal(p.state, 'rejected');
    assert.equal(p.reason.code, 'stale');
    assert.deepEqual(server.auths().map((c) => c.params.grant_type), ['refresh_token'], 'the client secret was sent again after the disconnect');
  });

  test('...and at the very least that late 13009 does not trigger a refresh with the new credentials', async (t) => {
    const { server, api } = await connected(t);
    server.on('private/get_positions', () => []);
    server.expireAccess();
    const gate = deferred();
    server.hold((call) => (call.method === 'private/get_positions' ? gate.promise : null));
    const p = track(api.priv('get_positions', {}));
    await flush();
    api.clearKeys();
    gate.resolve();
    await flush();
    assert.equal(p.state, 'rejected');
    assert.equal(server.count('public/auth'), 0);
    assert.equal(server.count('private/get_positions'), 1);
    assert.equal(api.tokenScope(), '');
  });
});
