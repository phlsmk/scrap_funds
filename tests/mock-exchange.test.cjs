'use strict';
// The mock exchange is what every browser test stands on, so its own behaviour
// is pinned down here, without a browser.
//
//   node --test tests/mock-exchange.test.cjs

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { MockExchange, DEFAULT_KEY, CORS_ALLOW_HEADERS, CORS_ALLOW_METHODS } = require('./mock-exchange.cjs');

const BTC = 'BTC_USDC-PERPETUAL';
const ETH = 'ETH_USDC-PERPETUAL';
const DAY = 86400000;

/** A mock with BTC at a round price, and a signed-in caller. */
function setup(opts) {
  const mock = new MockExchange(opts);
  mock.setPrice(BTC, 50000, { bid: 49999.5, ask: 50000 });
  const auth = mock.handle('public/auth', { grant_type: 'client_credentials', client_id: DEFAULT_KEY.clientId, client_secret: DEFAULT_KEY.clientSecret });
  assert.equal(auth.status, 200);
  const headers = { Authorization: 'Bearer ' + auth.body.result.access_token };
  const call = (method, params) => mock.handle(method, params, headers);
  const ok = (method, params) => {
    const res = call(method, params);
    assert.equal(res.status, 200, `${method} failed: ${JSON.stringify(res.body.error)}`);
    return res.body.result;
  };
  const err = (method, params) => {
    const res = call(method, params);
    assert.equal(res.status, 400, `${method} should have failed`);
    return res.body.error;
  };
  return { mock, auth: auth.body.result, headers, call, ok, err };
}

describe('envelope and transport', () => {
  test('every answer is a JSON-RPC envelope marked testnet; errors are HTTP 400', () => {
    const mock = new MockExchange();
    const good = mock.handle('public/get_time', {});
    assert.equal(good.status, 200);
    assert.deepEqual(Object.keys(good.body).sort(), ['jsonrpc', 'result', 'testnet', 'usDiff', 'usIn', 'usOut']);
    assert.equal(good.body.jsonrpc, '2.0');
    assert.equal(good.body.testnet, true);
    const bad = mock.handle('public/no_such_method', {});
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body.error, { code: -32601, message: 'Method not found' });
    assert.equal('result' in bad.body, false);
  });

  test('an unknown or malformed instrument is -32602 Invalid params, as on the live testnet', () => {
    const mock = new MockExchange();
    assert.deepEqual(mock.handle('public/ticker', { instrument_name: 'NOPE_USDC-PERPETUAL' }).body.error, {
      code: -32602,
      message: 'Invalid params',
      data: { reason: 'wrong format', param: 'instrument_name' },
    });
    assert.deepEqual(mock.handle('public/ticker', {}).body.error.data, { reason: 'value required', param: 'instrument_name' });
  });

  test('the call log records method, parameters and outcome', () => {
    const { mock, call } = setup();
    mock.clearCalls();
    call('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market', label: 'a' });
    call('private/buy', { instrument_name: BTC, amount: 1000, type: 'market' });
    const calls = mock.callsTo('private/buy');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].params, { instrument_name: BTC, amount: 0.01, type: 'market', label: 'a' });
    assert.equal(calls[0].status, 200);
    assert.equal(calls[0].authorized, true);
    assert.equal(calls[1].code, 10009);
  });

  test('routing: preflight gets 204 with the headers Deribit sends, answers carry CORS headers and echo the id, strangers are aborted', async () => {
    const mock = new MockExchange();
    const routes = [];
    const target = {
      addInitScript: async () => {},
      on: () => {},
      route: async (matcher, handler) => routes.push({ matcher, handler }),
    };
    await mock.install(target);
    assert.equal(routes.length, 2);
    assert.equal(routes[0].matcher, 'https://test.deribit.com/**');
    const send = async (handler, { url, method = 'GET', headers = {}, body = null }) => {
      const out = {};
      await handler({
        request: () => ({ url: () => url, method: () => method, headers: () => headers, postData: () => body }),
        fulfill: async (r) => Object.assign(out, { fulfilled: r }),
        abort: async (reason) => Object.assign(out, { aborted: reason }),
      });
      return out;
    };
    const origin = 'http://127.0.0.1:8080';

    const pre = await send(routes[0].handler, { url: 'https://test.deribit.com/api/v2/private/buy', method: 'OPTIONS', headers: { origin } });
    assert.equal(pre.fulfilled.status, 204);
    assert.equal(pre.fulfilled.headers['access-control-allow-origin'], origin);
    assert.equal(pre.fulfilled.headers['access-control-allow-methods'], CORS_ALLOW_METHODS);
    assert.equal(pre.fulfilled.headers['access-control-allow-headers'], CORS_ALLOW_HEADERS);
    assert.equal(CORS_ALLOW_METHODS, 'GET, POST, OPTIONS');
    assert.equal(CORS_ALLOW_HEADERS, 'Authorization,User-Agent,Range,X-Requested-With,Content-Type,Partner');
    assert.equal(mock.calls.length, 0, 'a preflight is not an API call');

    // GET: typed from the query string
    const get = await send(routes[0].handler, { url: `https://test.deribit.com/api/v2/public/get_tradingview_chart_data?instrument_name=${BTC}&resolution=5&start_timestamp=1700000000000&end_timestamp=1700086400000`, headers: { origin } });
    assert.equal(get.fulfilled.status, 200);
    assert.equal(get.fulfilled.headers['access-control-allow-origin'], origin);
    assert.equal(JSON.parse(get.fulfilled.body).result.status, 'ok');
    assert.deepEqual(mock.calls[0].params, { instrument_name: BTC, resolution: '5', start_timestamp: 1700000000000, end_timestamp: 1700086400000 });
    assert.equal(mock.calls[0].http, 'GET');

    // POST: JSON-RPC body, id echoed
    const post = await send(routes[0].handler, {
      url: 'https://test.deribit.com/api/v2/public/auth',
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'public/auth', params: { grant_type: 'client_credentials', client_id: 'x', client_secret: 'y' } }),
    });
    assert.equal(post.fulfilled.status, 400);
    const body = JSON.parse(post.fulfilled.body);
    assert.equal(body.id, 42);
    assert.deepEqual(body.error, { code: 13004, message: 'invalid_credentials' });
    assert.equal(post.fulfilled.headers['access-control-allow-origin'], origin);

    // a body that names another method than the path
    const mismatch = await send(routes[0].handler, { url: 'https://test.deribit.com/api/v2/public/get_time', method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'public/test', params: {} }) });
    assert.equal(JSON.parse(mismatch.fulfilled.body).error.code, 11050);

    // dropped connection
    mock.dropNext('public/get_time');
    assert.equal((await send(routes[0].handler, { url: 'https://test.deribit.com/api/v2/public/get_time' })).aborted, 'connectionreset');

    // a raw answer keeps its status, type and body, and still carries the CORS headers
    mock.respondNext('public/get_time', { status: 504, contentType: 'text/html', body: '<h1>504</h1>' });
    const page504 = await send(routes[0].handler, { url: 'https://test.deribit.com/api/v2/public/get_time', headers: { origin } });
    assert.equal(page504.fulfilled.status, 504);
    assert.equal(page504.fulfilled.contentType, 'text/html');
    assert.equal(page504.fulfilled.body, '<h1>504</h1>');
    assert.equal(page504.fulfilled.headers['access-control-allow-origin'], origin);

    // a delayed call counts as pending from the moment it arrives until it is answered
    assert.equal(mock.pending('public/get_time'), 0);
    mock.delayNext('public/get_time', 60);
    const before = mock.callsTo('public/get_time').length;
    const slow = send(routes[0].handler, { url: 'https://test.deribit.com/api/v2/public/get_time' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mock.pending('public/get_time'), 1);
    assert.equal(mock.held('public/get_time'), 1, 'and as held back by delayNext');
    assert.equal(mock.pending('public/ticker'), 0);
    assert.equal(mock.held('public/ticker'), 0);
    assert.equal(mock.callsTo('public/get_time').length, before, 'not handled yet');
    assert.equal((await slow).fulfilled.status, 200);
    assert.equal(mock.pending('public/get_time'), 0);
    assert.equal(mock.held('public/get_time'), 0);
    assert.equal(mock.callsTo('public/get_time').length, before + 1);
    // a call that is merely slow to answer (the mock's own latency) is pending, not held
    mock.latency = 40;
    const plain = send(routes[0].handler, { url: 'https://test.deribit.com/api/v2/public/get_time' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mock.pending('public/get_time'), 1);
    assert.equal(mock.held('public/get_time'), 0);
    await plain;
    mock.latency = 0;

    // anything on the exchange host that is not the API, and any other host
    assert.equal((await send(routes[0].handler, { url: 'https://test.deribit.com/account/BTC/api' })).aborted, 'blockedbyclient');
    const stranger = routes[1];
    assert.equal(stranger.matcher(new URL('https://fonts.googleapis.com/css2')), true);
    assert.equal(stranger.matcher(new URL('https://www.deribit.com/api/v2/public/get_time')), true, 'the production exchange is a stranger too');
    assert.equal(stranger.matcher(new URL('http://127.0.0.1:8080/js/app.js')), false);
    assert.equal(stranger.matcher(new URL('https://test.deribit.com/api/v2/public/get_time')), false);
    assert.equal((await send(stranger.handler, { url: 'https://fonts.googleapis.com/css2' })).aborted, 'blockedbyclient');
    assert.deepEqual(mock.blocked, ['https://test.deribit.com/account/BTC/api', 'https://fonts.googleapis.com/css2']);
  });
});

describe('authentication', () => {
  test('client credentials issue a bearer token pair with a space-separated scope', () => {
    const { auth } = setup();
    assert.equal(auth.token_type, 'bearer');
    assert.equal(typeof auth.access_token, 'string');
    assert.equal(typeof auth.refresh_token, 'string');
    assert.ok(auth.expires_in > 0);
    assert.ok(auth.scope.split(' ').includes('trade:read_write'));
    assert.ok(auth.scope.split(' ').includes('account:read'));
  });

  test('bad credentials are 13004; private calls without a valid token are 13009', () => {
    const mock = new MockExchange();
    assert.equal(mock.handle('public/auth', { grant_type: 'client_credentials', client_id: DEFAULT_KEY.clientId, client_secret: 'nope' }).body.error.code, 13004);
    assert.deepEqual(mock.handle('private/get_positions', { currency: 'USDC' }, {}).body.error, { code: 13009, message: 'unauthorized', data: { reason: 'invalid_token' } });
    assert.equal(mock.handle('private/get_positions', { currency: 'USDC' }, { authorization: 'Bearer made-up' }).body.error.code, 13009);
  });

  test('a refresh issues a new pair and kills the old one; a stale refresh token is -32602', () => {
    const { mock, auth, call } = setup();
    const next = mock.handle('public/auth', { grant_type: 'refresh_token', refresh_token: auth.refresh_token }).body.result;
    assert.notEqual(next.access_token, auth.access_token);
    assert.notEqual(next.refresh_token, auth.refresh_token);
    assert.equal(call('private/get_positions', { currency: 'USDC' }).body.error.code, 13009, 'the old access token is dead');
    assert.equal(mock.handle('private/get_positions', { currency: 'USDC' }, { Authorization: 'Bearer ' + next.access_token }).status, 200);
    assert.deepEqual(mock.handle('public/auth', { grant_type: 'refresh_token', refresh_token: auth.refresh_token }).body.error, {
      code: -32602,
      message: 'Invalid params',
      data: { reason: 'invalid token', param: 'refresh_token' },
    });
  });

  test('expireToken: access tokens die, the refresh token still works unless asked otherwise', () => {
    const { mock, auth, call } = setup();
    mock.expireToken();
    assert.equal(call('private/get_account_summary', { currency: 'USDC' }).body.error.code, 13009);
    assert.equal(mock.handle('public/auth', { grant_type: 'refresh_token', refresh_token: auth.refresh_token }).status, 200);
    const second = setup();
    second.mock.expireToken({ refresh: true });
    assert.equal(second.mock.handle('public/auth', { grant_type: 'refresh_token', refresh_token: second.auth.refresh_token }).status, 400);
  });

  test('a key without trade:read_write may read but not trade (13021)', () => {
    const mock = new MockExchange();
    mock.addKey('ro', 's', { scope: 'account:read trade:read' });
    const token = mock.handle('public/auth', { grant_type: 'client_credentials', client_id: 'ro', client_secret: 's' }).body.result.access_token;
    const headers = { Authorization: 'Bearer ' + token };
    assert.equal(mock.handle('private/get_positions', { currency: 'USDC' }, headers).status, 200);
    assert.equal(mock.handle('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' }, headers).body.error.code, 13021);
  });
});

describe('orders, positions and the account', () => {
  test('a market buy fills at the best ask, pays the taker fee and opens a position', () => {
    const { mock, ok } = setup();
    const { order, trades } = ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market', label: 'punt-1' });
    assert.equal(order.order_state, 'filled');
    assert.equal(order.order_type, 'market');
    assert.equal(order.filled_amount, 0.02);
    assert.equal(order.average_price, 50000);
    assert.equal(typeof order.price, 'number');
    assert.match(order.order_id, /^USDC-\d+$/);
    assert.equal(order.label, 'punt-1');
    assert.equal(order.api, true);
    assert.equal(trades.length, 1);
    const t = trades[0];
    assert.match(t.trade_id, /^USDC-\d+$/);
    assert.equal(t.price, 50000);
    assert.equal(t.amount, 0.02);
    assert.equal(t.fee, 0.5); // 0.05% of 1,000
    assert.equal(t.fee_currency, 'USDC');
    assert.equal(t.liquidity, 'T');
    assert.equal(t.profit_loss, 0);
    assert.equal(t.order_id, order.order_id);

    const [pos] = ok('private/get_positions', { currency: 'USDC', kind: 'future' });
    assert.equal(pos.direction, 'buy');
    assert.equal(pos.size, 0.02);
    assert.equal(pos.size_currency, 0.02);
    assert.equal(pos.average_price, 50000);
    assert.equal(pos.estimated_liquidation_price, null);
    assert.equal(pos.initial_margin, 20); // notional / max_leverage (50)
    assert.equal(pos.maintenance_margin, 10);

    const acct = ok('private/get_account_summary', { currency: 'USDC', extended: true });
    assert.equal(acct.balance, 10000);
    assert.equal(acct.equity, 9999.5); // less the fee
    assert.equal(acct.initial_margin, 20);
    assert.equal(acct.available_funds, 9979.5);
    assert.equal(acct.margin_model, 'segregated_sm');
    assert.equal(acct.username, 'punt_tester');
    assert.equal(mock.position(BTC).size, 0.02);
  });

  test('marking: profit follows the mark; total_profit_loss is since entry, floating_profit_loss since settlement', () => {
    const { mock, ok } = setup();
    ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    mock.setPrice(BTC, 51000);
    let [pos] = ok('private/get_positions', { currency: 'USDC', kind: 'future' });
    assert.equal(pos.total_profit_loss, 20);
    assert.equal(pos.floating_profit_loss, 20);
    assert.equal(pos.mark_price, 51000);
    assert.equal(ok('private/get_account_summary', { currency: 'USDC' }).equity, 10019.5);
    mock.settle();
    mock.setPrice(BTC, 51500);
    [pos] = ok('private/get_positions', { currency: 'USDC', kind: 'future' });
    assert.equal(pos.total_profit_loss, 30);
    assert.equal(pos.floating_profit_loss, 10);
    const acct = ok('private/get_account_summary', { currency: 'USDC' });
    assert.equal(acct.balance, 10019.5, 'settlement moved session P&L into the balance');
    assert.equal(acct.equity, 10029.5);
  });

  test('netting: selling reduces, realises P&L on the closed part, then flips; shorts are negative', () => {
    const { mock, ok } = setup();
    ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    mock.setPrice(BTC, 51000, { bid: 51000, ask: 51000.5 });
    const reduce = ok('private/sell', { instrument_name: BTC, amount: 0.01, type: 'market' });
    assert.equal(reduce.trades[0].profit_loss, 10);
    assert.equal(mock.position(BTC).size, 0.01);
    assert.equal(mock.position(BTC).avg, 50000, 'reducing keeps the entry price');
    const flip = ok('private/sell', { instrument_name: BTC, amount: 0.03, type: 'market' });
    assert.equal(flip.trades[0].profit_loss, 10, 'only the closed 0.01 realises anything');
    const [pos] = ok('private/get_positions', { currency: 'USDC', kind: 'future' });
    assert.equal(pos.direction, 'sell');
    assert.equal(pos.size, -0.02);
    assert.equal(pos.size_currency, -0.02);
    assert.equal(pos.average_price, 51000, 'the flipped part was opened at the fill price');
    assert.equal(pos.realized_profit_loss, 20);
    mock.setPrice(BTC, 50000);
    assert.equal(ok('private/get_positions', { currency: 'USDC', kind: 'future' })[0].total_profit_loss, 20, 'a short gains when the price falls');
  });

  test('setFunding shows up as the position\'s realized_funding; it needs an open position', () => {
    const { mock, ok } = setup();
    assert.throws(() => mock.setFunding(BTC, 1), /no open position/);
    mock.seedPosition(BTC, 0.02, 50000);
    assert.equal(ok('private/get_positions', { currency: 'USDC', kind: 'future' })[0].realized_funding, 0);
    mock.setFunding(BTC, -0.0123456789);
    assert.equal(ok('private/get_positions', { currency: 'USDC', kind: 'future' })[0].realized_funding, -0.012346);
  });

  test('a closed position is still listed, flat, with direction "zero"', () => {
    const { ok } = setup();
    ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    ok('private/close_position', { instrument_name: BTC, type: 'market' });
    const [pos] = ok('private/get_positions', { currency: 'USDC', kind: 'future' });
    assert.equal(pos.direction, 'zero');
    assert.equal(pos.size, 0);
  });

  test('amount validation: below the minimum 10002, off the step grid 10021, missing -32602', () => {
    const { err } = setup();
    assert.deepEqual(err('private/buy', { instrument_name: BTC, amount: 0.00005, type: 'market' }), { code: 10002, message: 'qty_too_low' });
    assert.deepEqual(err('private/buy', { instrument_name: BTC, amount: 0.00015, type: 'market' }), { code: 10021, message: 'invalid_amount' });
    assert.equal(err('private/buy', { instrument_name: BTC, type: 'market' }).code, -32602);
    assert.equal(err('private/buy', { instrument_name: 'NOPE_USDC-PERPETUAL', amount: 1, type: 'market' }).code, -32602);
    assert.equal(err('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market', label: 'x'.repeat(65) }).code, -32602);
  });

  test('not enough margin is 10009; a reducing order always fits', () => {
    const { mock, ok, err } = setup({ balance: 100 });
    assert.deepEqual(err('private/buy', { instrument_name: BTC, amount: 0.2, type: 'market' }), { code: 10009, message: 'not_enough_funds' }); // needs 200
    ok('private/buy', { instrument_name: BTC, amount: 0.09, type: 'market' }); // needs 90 + fee
    mock.setBalance(1);
    ok('private/sell', { instrument_name: BTC, amount: 0.09, type: 'market' });
    assert.equal(mock.position(BTC), null);
  });

  test('liquidity knob: none comes back cancelled with no trades; a fraction fills partly and cancels the rest', () => {
    const { mock, ok } = setup();
    mock.setLiquidity(BTC, 'none');
    const none = ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    assert.equal(none.order.order_state, 'cancelled');
    assert.equal(none.order.filled_amount, 0);
    assert.deepEqual(none.trades, []);
    mock.setLiquidity(BTC, 0.5);
    const part = ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    assert.equal(part.order.order_state, 'cancelled');
    assert.equal(part.order.amount, 0.02);
    assert.equal(part.order.filled_amount, 0.01);
    assert.equal(part.trades.length, 1);
    assert.deepEqual(mock.openOrders(), []);
    mock.setLiquidity(BTC, 'full');
    assert.equal(ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' }).order.order_state, 'filled');
  });

  test('a market order falls back to the mark when the book side is empty', () => {
    const { mock, ok } = setup();
    mock.setPrice(ETH, 2000, { bid: 0, ask: 0 });
    assert.equal(ok('private/buy', { instrument_name: ETH, amount: 0.1, type: 'market' }).trades[0].price, 2000);
  });

  test('a stray quote outside the price band is shown on the ticker but is out of a market order\'s reach', () => {
    const { mock, ok } = setup();
    mock.setPrice(BTC, 50000, { bid: 10, ask: 90000 });
    const ticker = mock.handle('public/ticker', { instrument_name: BTC }).body.result;
    assert.equal(ticker.best_ask_price, 90000);
    assert.equal(ticker.best_bid_price, 10);
    assert.equal(ticker.min_price, 48500);
    assert.equal(ticker.max_price, 51500);
    for (const side of ['buy', 'sell']) {
      const res = ok('private/' + side, { instrument_name: BTC, amount: 0.02, type: 'market' });
      assert.equal(res.order.order_state, 'cancelled', side);
      assert.equal(res.order.filled_amount, 0, side);
      assert.deepEqual(res.trades, [], side);
    }
    assert.equal(mock.position(BTC), null);
    // funds are checked at the mark, not at the stray quote: $1,000 at 50x fits a $25 account
    mock.setBalance(25);
    assert.equal(ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' }).order.order_state, 'cancelled');
    // a quote on the edge of the band is still reachable
    mock.setPrice(BTC, 50000, { bid: 48500, ask: 51500 });
    assert.equal(ok('private/buy', { instrument_name: BTC, amount: 0.0002, type: 'market' }).trades[0].price, 51500);
    assert.equal(ok('private/sell', { instrument_name: BTC, amount: 0.0002, type: 'market' }).trades[0].price, 48500);
  });

  test('a limit order rests until the mark crosses it, then fills as maker at its own price', () => {
    const { mock, ok } = setup();
    const { order, trades } = ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'limit', price: 48000, label: 'l1' });
    assert.equal(order.order_state, 'open');
    assert.equal(order.price, 48000);
    assert.equal(order.filled_amount, 0);
    assert.deepEqual(trades, []);
    const open = ok('private/get_open_orders_by_currency', { currency: 'USDC', kind: 'future' });
    assert.equal(open.length, 1);
    assert.equal(open[0].order_id, order.order_id);
    assert.equal(ok('private/get_account_summary', { currency: 'USDC' }).initial_margin, 19.2, 'margin is reserved for it');
    mock.setPrice(BTC, 48500);
    assert.equal(mock.openOrders().length, 1);
    mock.setPrice(BTC, 47900);
    assert.deepEqual(mock.openOrders(), []);
    assert.equal(mock.position(BTC).size, 0.02);
    assert.equal(mock.position(BTC).avg, 48000);
    const fill = mock.trades.at(-1);
    assert.equal(fill.liquidity, 'M');
    assert.equal(fill.fee, 0, 'the maker fee is zero on BTC');
  });

  test('a limit order through the book fills at once as taker; an off-tick price is refused', () => {
    const { ok, err } = setup();
    const crossed = ok('private/buy', { instrument_name: BTC, amount: 0.01, type: 'limit', price: 50100 });
    assert.equal(crossed.order.order_state, 'filled');
    assert.equal(crossed.trades[0].price, 50000);
    assert.equal(crossed.trades[0].liquidity, 'T');
    assert.equal(err('private/buy', { instrument_name: BTC, amount: 0.01, type: 'limit', price: 48000.05 }).code, 10043);
    assert.equal(err('private/buy', { instrument_name: BTC, amount: 0.01, type: 'limit' }).code, -32602);
  });

  test('stop and take-profit orders: untriggered, string price, no fill fields; wrong side is 11036', () => {
    const { mock, ok, err } = setup();
    ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    const tp = ok('private/sell', { instrument_name: BTC, amount: 0.02, type: 'take_market', trigger: 'mark_price', trigger_price: 52000, reduce_only: true, label: 'punt-tp-1' }).order;
    assert.equal(tp.order_state, 'untriggered');
    assert.equal(tp.order_type, 'take_market');
    assert.equal(tp.price, 'market_price');
    assert.equal(tp.trigger, 'mark_price');
    assert.equal(tp.trigger_price, 52000);
    assert.equal(tp.triggered, false);
    assert.equal(tp.reduce_only, true);
    assert.equal('filled_amount' in tp, false);
    assert.equal('average_price' in tp, false);
    assert.match(tp.order_id, /^USDC-SLTS-\d+$/);
    // wrong side of the mark
    assert.deepEqual(err('private/sell', { instrument_name: BTC, amount: 0.02, type: 'take_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true }), { code: 11036, message: 'invalid_trigger_price' });
    assert.equal(err('private/sell', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 51000, reduce_only: true }).code, 11036);
    ok('private/sell', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true, label: 'punt-sl-1' });
    assert.equal(ok('private/get_open_orders_by_currency', { currency: 'USDC', kind: 'future' }).length, 2);

    // the mark reaches the take profit: the position closes at the bid, the stop stays behind
    mock.setPrice(BTC, 52100, { bid: 52100, ask: 52100.5 });
    assert.equal(mock.position(BTC), null);
    const fill = mock.trades.at(-1);
    assert.equal(fill.direction, 'sell');
    assert.equal(fill.price, 52100);
    assert.equal(fill.profit_loss, 42);
    assert.equal(fill.reduce_only, true);
    assert.deepEqual(mock.openOrders().map((o) => o.order_type), ['stop_market']);
    // and a leftover stop that later fires has nothing to sell
    mock.setPrice(BTC, 48000);
    assert.deepEqual(mock.openOrders(), []);
    assert.equal(mock.position(BTC), null);
  });

  test('a stop loss fires when the mark falls to it', () => {
    const { mock, ok } = setup();
    ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    ok('private/sell', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true });
    mock.setPrice(BTC, 49500);
    assert.equal(mock.position(BTC).size, 0.02);
    mock.setPrice(BTC, 48990, { bid: 48990, ask: 48990.5 });
    assert.equal(mock.position(BTC), null);
    assert.equal(mock.trades.at(-1).profit_loss, -20.2);
  });

  test('reduce_only: trimmed to the position, refused when there is nothing to reduce', () => {
    const { mock, ok, err } = setup();
    assert.equal(err('private/sell', { instrument_name: BTC, amount: 0.01, type: 'market', reduce_only: true }).code, 11030);
    ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    assert.equal(err('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market', reduce_only: true }).code, 11030, 'buying cannot reduce a long');
    const r = ok('private/sell', { instrument_name: BTC, amount: 0.05, type: 'market', reduce_only: true });
    assert.equal(r.order.filled_amount, 0.02);
    assert.equal(mock.position(BTC), null, 'it did not flip into a short');
  });

  test('close_position sends a reduce-only order for the whole position', () => {
    const { mock, ok, err } = setup();
    ok('private/sell', { instrument_name: BTC, amount: 0.03, type: 'market' });
    const { order, trades } = ok('private/close_position', { instrument_name: BTC, type: 'market' });
    assert.equal(order.direction, 'buy');
    assert.equal(order.reduce_only, true);
    assert.equal(order.amount, 0.03);
    assert.equal(order.order_state, 'filled');
    assert.equal(trades[0].price, 50000);
    assert.equal(mock.position(BTC), null);
    assert.equal(err('private/close_position', { instrument_name: BTC, type: 'market' }).code, 10010);
  });

  test('cancel returns the cancelled order, 11044 for one that is not open; cancel_all_by_instrument counts by type', () => {
    const { mock, ok, err } = setup();
    ok('private/buy', { instrument_name: BTC, amount: 0.02, type: 'market' });
    const limit = ok('private/buy', { instrument_name: BTC, amount: 0.01, type: 'limit', price: 48000 }).order;
    ok('private/sell', { instrument_name: BTC, amount: 0.02, type: 'take_market', trigger: 'mark_price', trigger_price: 52000, reduce_only: true });
    ok('private/sell', { instrument_name: BTC, amount: 0.02, type: 'stop_market', trigger: 'mark_price', trigger_price: 49000, reduce_only: true });
    assert.equal(ok('private/cancel_all_by_instrument', { instrument_name: BTC, type: 'trigger_all' }), 2);
    assert.deepEqual(mock.openOrders().map((o) => o.order_id), [limit.order_id]);
    const cancelled = ok('private/cancel', { order_id: limit.order_id });
    assert.equal(cancelled.order_id, limit.order_id);
    assert.equal(cancelled.order_state, 'cancelled');
    assert.deepEqual(err('private/cancel', { order_id: limit.order_id }), { code: 11044, message: 'not_open_order' });
    assert.equal(err('private/cancel', { order_id: 'USDC-1' }).code, 11044);
    assert.equal(ok('private/cancel_all_by_instrument', { instrument_name: BTC, type: 'all' }), 0);
  });

  test('get_margins quotes notional / max_leverage per side', () => {
    const { ok } = setup();
    const m = ok('private/get_margins', { instrument_name: BTC, amount: 0.02, price: 50000 });
    assert.equal(m.buy, 20);
    assert.equal(m.sell, 20);
    assert.ok(m.min_price < 50000 && m.max_price > 50000);
  });

  test('setMarginQuote scales the quote for one market only, and 1 puts it back', () => {
    const { mock, ok, err } = setup();
    mock.setPrice(ETH, 2000);
    mock.setMarginQuote(BTC, 1.25);
    assert.deepEqual(
      (({ buy, sell }) => ({ buy, sell }))(ok('private/get_margins', { instrument_name: BTC, amount: 0.02, price: 50000 })),
      { buy: 25, sell: 25 },
    );
    assert.equal(ok('private/get_margins', { instrument_name: ETH, amount: 1, price: 2000 }).buy, 40);
    mock.setMarginQuote(BTC, 1);
    assert.equal(ok('private/get_margins', { instrument_name: BTC, amount: 0.02, price: 50000 }).buy, 20);
    assert.throws(() => mock.setMarginQuote('NOPE_USDC-PERPETUAL', 2));
    assert.equal(err('private/get_margins', { instrument_name: BTC, amount: 0, price: 50000 }).code, -32602);
  });
});

describe('knobs', () => {
  test('failNext answers the next call(s) with the given error, then steps aside', () => {
    const { mock, ok, err } = setup();
    mock.failNext('private/buy', { code: 10009, message: 'not_enough_funds' });
    assert.deepEqual(err('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' }), { code: 10009, message: 'not_enough_funds' });
    assert.equal(mock.position(BTC), null, 'a forced failure changes nothing');
    ok('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' });
    mock.failNext('public/ticker', { code: 10028, message: 'too_many_requests' }, { times: 2 });
    assert.equal(mock.handle('public/ticker', { instrument_name: BTC }).status, 400);
    assert.equal(mock.handle('public/ticker', { instrument_name: BTC }).status, 400);
    assert.equal(mock.handle('public/ticker', { instrument_name: BTC }).status, 200);
  });

  test('dropNext loses the request, or with after:true only the answer', () => {
    const { mock, call } = setup();
    mock.dropNext('private/buy');
    assert.deepEqual(call('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' }), { drop: true });
    assert.equal(mock.position(BTC), null);
    mock.dropNext('private/buy', { after: true });
    assert.deepEqual(call('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' }), { drop: true });
    assert.equal(mock.position(BTC).size, 0.01, 'the exchange did act');
    assert.equal(call('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' }).status, 200);
  });

  test('respondNext answers with a raw HTTP response; with after:true the exchange acts first', () => {
    const { mock, call } = setup();
    mock.clearCalls();
    mock.respondNext('private/buy', { status: 504, contentType: 'text/html', body: '<h1>504 Gateway Time-out</h1>' });
    assert.deepEqual(call('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' }), {
      status: 504,
      raw: { contentType: 'text/html', body: '<h1>504 Gateway Time-out</h1>' },
    });
    assert.equal(mock.position(BTC), null, 'the request went nowhere');
    assert.equal(mock.trades.length, 0);
    assert.equal(mock.calls[0].status, 504);
    assert.equal(mock.calls[0].raw, true);
    assert.equal(mock.calls[0].processed, undefined);

    mock.respondNext('private/buy', { status: 200, body: '{"jsonrpc":"2.0","result":{"order":{"order_id":"USDC-50' }, { after: true });
    const cut = call('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' });
    assert.deepEqual(cut, { status: 200, raw: { contentType: 'application/json', body: '{"jsonrpc":"2.0","result":{"order":{"order_id":"USDC-50' } });
    assert.throws(() => JSON.parse(cut.raw.body), SyntaxError);
    assert.equal(mock.position(BTC).size, 0.01, 'the exchange did act');
    assert.equal(mock.calls[1].processed, 200);
    assert.equal(mock.calls[1].raw, true);

    // then it steps aside; `times` repeats it; other methods are untouched
    assert.equal(call('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' }).body.result.order.order_state, 'filled');
    mock.respondNext('public/ticker', { status: 429, contentType: 'text/plain', body: 'Too Many Requests' }, { times: 2 });
    assert.equal(mock.handle('public/get_time', {}).status, 200);
    assert.equal(mock.handle('public/ticker', { instrument_name: BTC }).status, 429);
    assert.equal(mock.handle('public/ticker', { instrument_name: BTC }).raw.body, 'Too Many Requests');
    assert.equal(mock.handle('public/ticker', { instrument_name: BTC }).body.result.mark_price, 50000);
    // defaults: a bare 502 with an empty JSON-typed body
    mock.respondNext('public/get_time');
    assert.deepEqual(mock.handle('public/get_time', {}), { status: 502, raw: { contentType: 'application/json', body: '' } });
  });

  test('prices: the ticker, the book summary and positions all show the same mark', () => {
    const { mock, ok } = setup();
    ok('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' });
    mock.setPrice(BTC, 43210.5);
    const ticker = mock.handle('public/ticker', { instrument_name: BTC }).body.result;
    const row = mock.handle('public/get_book_summary_by_currency', { currency: 'USDC', kind: 'future' }).body.result.find((r) => r.instrument_name === BTC);
    assert.equal(ticker.mark_price, 43210.5);
    assert.equal(ticker.best_bid_price, 43210.4);
    assert.equal(ticker.best_ask_price, 43210.6);
    assert.equal(ticker.state, 'open');
    assert.equal(row.mark_price, 43210.5);
    assert.equal(ok('private/get_positions', { currency: 'USDC', kind: 'future' })[0].mark_price, 43210.5);
  });

  test('market data comes from the captured fixtures', () => {
    const mock = new MockExchange();
    const instruments = mock.handle('public/get_instruments', { currency: 'USDC', kind: 'future' }).body.result;
    assert.equal(instruments.length, 220);
    assert.equal(instruments.find((i) => i.instrument_name === BTC).min_trade_amount, 0.0001);
    assert.equal(mock.handle('public/ticker', { instrument_name: ETH }).body.result.mark_price, 1422.73);
    assert.equal(mock.handle('public/ticker', { instrument_name: 'DOGE_USDC-PERPETUAL' }).body.result.state, 'locked');
    assert.deepEqual(mock.handle('public/get_instruments', { currency: 'BTC', kind: 'future' }).body.result, []);
    const chart = mock.handle('public/get_tradingview_chart_data', { instrument_name: ETH, resolution: '60', start_timestamp: Date.now() - 7 * DAY, end_timestamp: Date.now() }).body.result;
    assert.equal(chart.status, 'ok');
    assert.equal(chart.ticks.length, chart.close.length);
    assert.ok(chart.ticks.length > 100);
    assert.equal(chart.ticks.at(-1) - chart.ticks.at(-2), 3600000);
    assert.equal(chart.close.at(-1), 1422.73, 'the series ends at the current mark');
  });
});

describe('trade history', () => {
  test('recent and historical stores, newest first, end_id inclusive, has_more', () => {
    const { mock, ok } = setup();
    const HOUR = 3600000;
    mock.addTrades([
      { instrument_name: BTC, direction: 'buy', amount: 0.01, price: 50000, ageMs: HOUR },
      { instrument_name: BTC, direction: 'sell', amount: 0.01, price: 50100, ageMs: 2 * HOUR, profit_loss: 1 },
      { instrument_name: BTC, direction: 'buy', amount: 0.01, price: 50000, ageMs: 3 * HOUR },
    ]);
    mock.addHistoricalTrades(Array.from({ length: 5 }, (_, i) => ({ instrument_name: ETH, direction: 'buy', amount: 0.1, price: 1400 + i, ageMs: 2 * DAY + i * HOUR })));
    const base = { currency: 'USDC', kind: 'future', sorting: 'desc' };

    const recent = ok('private/get_user_trades_by_currency', { ...base, count: 2 });
    assert.equal(recent.trades.length, 2);
    assert.equal(recent.has_more, true);
    assert.ok(recent.trades[0].timestamp > recent.trades[1].timestamp, 'newest first');
    const rest = ok('private/get_user_trades_by_currency', { ...base, count: 2, end_id: recent.trades[1].trade_id });
    assert.equal(rest.trades[0].trade_id, recent.trades[1].trade_id, 'end_id is inclusive');
    assert.equal(rest.trades.length, 2);
    assert.equal(rest.has_more, false);
    assert.ok(ok('private/get_user_trades_by_currency', { ...base, count: 50 }).trades.every((t) => t.instrument_name === BTC), 'the default store holds only the last 24 hours');

    const old = ok('private/get_user_trades_by_currency', { ...base, count: 3, historical: true });
    assert.equal(old.trades.length, 3);
    assert.equal(old.has_more, true);
    assert.ok(old.trades.every((t) => t.instrument_name === ETH));
    const oldRest = ok('private/get_user_trades_by_currency', { ...base, count: 3, historical: true, end_id: old.trades[2].trade_id });
    assert.equal(oldRest.trades[0].trade_id, old.trades[2].trade_id);
    assert.equal(oldRest.trades.length, 3);
    assert.equal(oldRest.has_more, false);
    // a cursor from the recent store carries over into the historical one
    const carried = ok('private/get_user_trades_by_currency', { ...base, count: 50, historical: true, end_id: rest.trades[1].trade_id });
    assert.equal(carried.trades.length, 5);
    const ids = [...recent.trades, ...rest.trades, ...old.trades, ...oldRest.trades].map((t) => t.trade_id);
    assert.equal(new Set(ids).size, 8, 'eight distinct fills in all');
  });

  test('fills from orders join the recent store', () => {
    const { ok } = setup();
    ok('private/buy', { instrument_name: BTC, amount: 0.01, type: 'market' });
    ok('private/sell', { instrument_name: BTC, amount: 0.01, type: 'market' });
    const { trades, has_more } = ok('private/get_user_trades_by_currency', { currency: 'USDC', kind: 'future', count: 50, sorting: 'desc' });
    assert.equal(has_more, false);
    assert.deepEqual(trades.map((t) => t.direction), ['sell', 'buy']);
    assert.equal(trades[0].profit_loss, -0.005); // sold half a dollar below the ask it bought at
  });
});
