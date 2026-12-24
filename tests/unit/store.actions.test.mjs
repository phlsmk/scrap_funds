// js/lib/store.js: the actions the screens call (orders, closing, triggers,
// trade history, charts, connecting), against the scripted exchange from
// helpers/env.mjs. No browser: the store is driven directly and its state read
// back with get().

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SUITE, installBrowserStubs, offlineFetch, fakeDeribit, fakeTimers, RpcError, deferred, flush, fixture } from './helpers/env.mjs';

const { storage } = installBrowserStubs();
const store = await import('../../js/lib/store.js');
const api = await import('../../js/lib/api.js'); // the same module instance the store uses

const KEYS = { clientId: 'unit-client-id', clientSecret: 'unit-client-secret' };
const BTC = 'BTC_USDC-PERPETUAL';
const ETH = 'ETH_USDC-PERPETUAL';
const DOGE = 'DOGE_USDC-PERPETUAL';

const htmlResponse = (status, text = '<html><body><h1>Bad Gateway</h1></body></html>') =>
  new Response(text, { status, headers: { 'content-type': 'text/html' } });

const instrumentsByName = Object.fromEntries(
  fixture('instruments_usdc_future.json')
    .result.filter((i) => i.settlement_period === 'perpetual')
    .map((i) => [i.instrument_name, { ...i, base: i.base_currency }]),
);

const EMPTY_TRADES = { list: [], status: 'idle', hasMore: false, error: null, phase: 'recent', cursor: null };

/**
 * A fresh exchange and a clean store for one test. With `connect: true` the
 * store already holds keys and a token, without the polling loop running.
 */
function setup(t, { connect = true, now } = {}) {
  // Order actions arm a follow-up timer and the account loop re-arms itself: fake timers keep
  // the tests from waiting on either. With `now`, the clock is frozen at that time as well.
  //
  // A test may call setup() several times: each call starts a new clock, and whatever the previous
  // one still had pending (a follow-up refresh, a retry) is dropped with it. See fakeTimers().
  store.disconnect();
  fakeTimers(t, now === undefined ? { apis: ['setTimeout'] } : { apis: ['setTimeout', 'Date'], now });
  storage.clear();
  const server = fakeDeribit();
  globalThis.fetch = server.fetch;
  store.set({
    instruments: { status: 'ready', byName: instrumentsByName, names: Object.keys(instrumentsByName), error: null },
    tickers: {},
    summaries: { byName: {}, ts: 0, error: null },
    trades: EMPTY_TRADES,
    sheet: null,
    toasts: [],
  });
  if (connect) {
    api.adoptKeys(KEYS, server.issue());
    store.set({ auth: { status: 'ok', clientId: KEYS.clientId, error: null } });
  }
  t.after(() => {
    store.disconnect();
    globalThis.fetch = offlineFetch;
    storage.clear();
  });
  return server;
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

async function until(check, what = 'condition') {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await flush(1);
  }
  assert.fail('timed out waiting for ' + what);
}

/** Let `ms` of (fake) time pass in small steps, giving the requests each step starts time to finish. */
async function advance(t, ms, step = 500) {
  for (let done = 0; done < ms; done += step) {
    t.mock.timers.tick(Math.min(step, ms - done));
    await flush(6);
  }
}

const filledOrder = (over = {}) => ({
  order_id: 'USDC-1001',
  order_state: 'filled',
  order_type: 'market',
  direction: 'buy',
  amount: 0.01,
  filled_amount: 0.01,
  price: 44900,
  average_price: 44240,
  instrument_name: BTC,
  label: '',
  reduce_only: false,
  ...over,
});

const fill = (id, over = {}) => ({
  trade_id: 'USDC-' + id,
  trade_seq: id,
  instrument_name: BTC,
  direction: 'buy',
  amount: 0.01,
  price: 44240,
  fee: 0.22,
  fee_currency: 'USDC',
  profit_loss: 0,
  timestamp: 1797588000000 + id * 1000,
  order_id: 'USDC-1001',
  order_type: 'market',
  state: 'filled',
  liquidity: 'T',
  ...over,
});

const longPosition = (over = {}) => ({
  instrument_name: BTC,
  kind: 'future',
  direction: 'buy',
  size: 0.5,
  size_currency: 0.5,
  average_price: 44000,
  mark_price: 44239.2,
  floating_profit_loss: 10,
  total_profit_loss: 119.6,
  initial_margin: 442,
  maintenance_margin: 221,
  ...over,
});
const shortPosition = (over = {}) => longPosition({ direction: 'sell', size: -0.5, size_currency: -0.5, ...over });

// ------------------------------------------------------------------ placeOrder

describe('placeOrder', SUITE, () => {
  test('a market buy: private/buy with the instrument, the amount, type "market" and a punt label', async (t) => {
    const server = setup(t);
    const answer = { order: filledOrder(), trades: [fill(1)] };
    server.on('private/buy', () => answer);
    const res = await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    assert.deepEqual(res, answer);
    assert.equal(server.count('private/buy'), 1);
    assert.equal(server.count('private/sell'), 0);
    const { params } = server.of('private/buy')[0].body;
    assert.deepEqual(Object.keys(params).sort(), ['amount', 'instrument_name', 'label', 'type']);
    assert.equal(params.instrument_name, BTC);
    assert.strictEqual(params.amount, 0.01);
    assert.equal(params.type, 'market');
    assert.match(params.label, /^punt-[a-z0-9]+$/);
    assert.ok(params.label.length <= 64, 'Deribit labels are 64 characters at most');
    assert.equal(server.of('private/buy')[0].bearer, 'access-1');
  });

  test('a sell goes to private/sell', async (t) => {
    const server = setup(t);
    server.on('private/sell', () => ({ order: filledOrder({ direction: 'sell' }), trades: [] }));
    await store.placeOrder({ instrumentName: BTC, side: 'sell', amount: 0.01 });
    assert.equal(server.count('private/sell'), 1);
    assert.equal(server.count('private/buy'), 0);
  });

  test('the amount is floored to the instrument lot before it is sent', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => ({ order: filledOrder(), trades: [] }));
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.012399 }); // lot 0.0001
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.1 + 0.2 }); // 0.30000000000000004
    await store.placeOrder({ instrumentName: DOGE, side: 'buy', amount: 1234.9 });
    const sent = server.of('private/buy').map((c) => c.body.params.amount);
    const dogeLot = instrumentsByName[DOGE].min_trade_amount;
    assert.deepEqual(sent, [0.0123, 0.3, Math.floor(1234.9 / dogeLot + 1e-9) * dogeLot]);
    for (const c of server.of('private/buy')) {
      const lot = instrumentsByName[c.body.params.instrument_name].min_trade_amount;
      const lots = c.body.params.amount / lot;
      assert.ok(Math.abs(lots - Math.round(lots)) < 1e-6, `${c.body.params.amount} is not a multiple of ${lot}`);
    }
  });

  test('an amount below one lot is refused locally: amount_too_small, nothing is sent', async (t) => {
    const server = setup(t);
    for (const amount of [0.00009, 0, -1, NaN, undefined]) {
      const e = await rejection(store.placeOrder({ instrumentName: BTC, side: 'buy', amount }));
      assert.ok(e instanceof api.DeribitError, `amount ${amount}`);
      assert.equal(e.code, 'amount_too_small', `amount ${amount}`);
    }
    assert.equal(server.calls.length, 0);
    assert.match(api.describeError(new api.DeribitError('amount_too_small', { code: 'amount_too_small' })), /too small/i);
  });

  test('an unknown market is refused locally: unknown_instrument, nothing is sent', async (t) => {
    const server = setup(t);
    const e = await rejection(store.placeOrder({ instrumentName: 'NOPE_USDC-PERPETUAL', side: 'buy', amount: 1 }));
    assert.equal(e.code, 'unknown_instrument');
    assert.equal(server.calls.length, 0);
  });

  test('a limit order carries its price', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => ({ order: filledOrder({ order_type: 'limit', order_state: 'open', filled_amount: 0 }), trades: [] }));
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01, type: 'limit', price: 44000 }); // tick 0.1
    const [a] = server.of('private/buy').map((c) => c.body.params);
    assert.equal(a.type, 'limit');
    assert.strictEqual(a.price, 44000);
    assert.deepEqual(Object.keys(a).sort(), ['amount', 'instrument_name', 'label', 'price', 'type']);
  });

  test('a limit price between two ticks snaps in the person\'s favour: a buy down, a sell up', async (t) => {
    const server = setup(t);
    const resting = () => ({ order: filledOrder({ order_type: 'limit', order_state: 'open', filled_amount: 0 }), trades: [] });
    server.on('private/buy', resting).on('private/sell', resting);
    // BTC ticks in 0.1: never pay more than was typed, never sell for less
    const cases = [
      [43999.96, 43999.9, 44000],
      [43999.94, 43999.9, 44000],
      [43999.99, 43999.9, 44000],
      [43999.91, 43999.9, 44000],
      [44000.01, 44000, 44000.1],
      [44000.05, 44000, 44000.1],
    ];
    for (const [typed, buy, sell] of cases) {
      await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01, type: 'limit', price: typed });
      await store.placeOrder({ instrumentName: BTC, side: 'sell', amount: 0.01, type: 'limit', price: typed });
      assert.strictEqual(server.of('private/buy').at(-1).body.params.price, buy, `buy at ${typed}`);
      assert.strictEqual(server.of('private/sell').at(-1).body.params.price, sell, `sell at ${typed}`);
      assert.ok(server.of('private/buy').at(-1).body.params.price <= typed, `a buy at ${typed} must not pay more`);
      assert.ok(server.of('private/sell').at(-1).body.params.price >= typed, `a sell at ${typed} must not take less`);
    }
  });

  test('a limit price already on a tick is sent as typed on both sides, float noise or not', async (t) => {
    const server = setup(t);
    const resting = () => ({ order: filledOrder({ order_type: 'limit', order_state: 'open', filled_amount: 0 }), trades: [] });
    server.on('private/buy', resting).on('private/sell', resting);
    for (const [typed, want] of [[44000, 44000], [43999.9, 43999.9], [44000.1, 44000.1], [0.1 + 0.2, 0.3], [0.7 + 0.1, 0.8], [4399.1 * 10, 43991], [0.1, 0.1]]) {
      for (const side of ['buy', 'sell']) {
        await store.placeOrder({ instrumentName: BTC, side, amount: 0.01, type: 'limit', price: typed });
        assert.strictEqual(server.of('private/' + side).at(-1).body.params.price, want, `${side} at ${typed}`);
      }
    }
  });

  test('the snapped limit price is on the tick of every fixture market, on the favourable side', async (t) => {
    const server = setup(t);
    const resting = () => ({ order: filledOrder({ order_type: 'limit', order_state: 'open', filled_amount: 0 }), trades: [] });
    server.on('private/buy', resting).on('private/sell', resting);
    const rows = Object.fromEntries(fixture('book_summary_usdc_future.json').result.map((r) => [r.instrument_name, r]));
    let checked = 0;
    for (const [name, i] of Object.entries(instrumentsByName)) {
      const mark = rows[name] && rows[name].mark_price;
      if (!(mark >= i.tick_size * 3)) continue; // a market priced below its own tick has no grid to speak of
      const typed = mark + i.tick_size * 0.37; // somewhere between two ticks
      for (const side of ['buy', 'sell']) {
        await store.placeOrder({ instrumentName: name, side, amount: i.min_trade_amount, type: 'limit', price: typed });
        const sent = server.of('private/' + side).at(-1).body.params.price;
        const ticks = sent / i.tick_size;
        assert.ok(Math.abs(ticks - Math.round(ticks)) < 1e-6, `${name}: ${sent} is not on the ${i.tick_size} tick`);
        assert.ok(Math.abs(sent - typed) < i.tick_size * (1 + 1e-9), `${name}: ${sent} is more than a tick from ${typed}`);
        if (side === 'buy') assert.ok(sent <= typed, `${name}: buy at ${typed} sent ${sent}`);
        else assert.ok(sent >= typed, `${name}: sell at ${typed} sent ${sent}`);
        checked++;
      }
    }
    assert.ok(checked > 250, `only ${checked} orders were checked`);
  });

  test('a sell limit under one tick snaps UP to the first tick; a buy there has no price left and is refused', async (t) => {
    const server = setup(t);
    server.on('private/sell', () => ({ order: filledOrder({ direction: 'sell', order_type: 'limit', order_state: 'open', filled_amount: 0 }), trades: [] }));
    await store.placeOrder({ instrumentName: BTC, side: 'sell', amount: 0.01, type: 'limit', price: 0.04 });
    assert.strictEqual(server.of('private/sell')[0].body.params.price, 0.1);
    const e = await rejection(store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01, type: 'limit', price: 0.04 }));
    assert.equal(e.code, 'invalid_price');
    assert.equal(server.count('private/buy'), 0);
  });

  test('a market order never carries a price, even if one is passed', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => ({ order: filledOrder(), trades: [] }));
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01, type: 'market', price: 1 });
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01, price: 1 });
    for (const c of server.of('private/buy')) {
      assert.equal(c.body.params.type, 'market');
      assert.ok(!('price' in c.body.params));
    }
  });

  test('a limit order without a usable price is refused locally: invalid_price', async (t) => {
    const server = setup(t);
    for (const price of [0, -5, NaN, undefined, null, 0.04]) {
      const e = await rejection(store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01, type: 'limit', price }));
      assert.ok(e instanceof api.DeribitError, `price ${price}`);
      assert.equal(e.code, 'invalid_price', `price ${price}`);
    }
    for (const price of [0, -5, -0.04, NaN, undefined, null, Infinity]) {
      const e = await rejection(store.placeOrder({ instrumentName: BTC, side: 'sell', amount: 0.01, type: 'limit', price }));
      assert.equal(e.code, 'invalid_price', `sell at ${price}`);
    }
    assert.equal(server.calls.length, 0);
    assert.match(api.describeError(new api.DeribitError('invalid_price', { code: 'invalid_price' })), /valid price/i);
  });

  test('local refusals carry text codes, never a number that could be mistaken for an exchange code', async (t) => {
    const server = setup(t);
    const refusals = [
      [store.placeOrder({ instrumentName: 'NOPE_USDC-PERPETUAL', side: 'buy', amount: 1 }), 'unknown_instrument'],
      [store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.00001 }), 'amount_too_small'],
      [store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01, type: 'limit', price: 0 }), 'invalid_price'],
      [store.closePosition(longPosition({ instrument_name: 'NOPE_USDC-PERPETUAL' }), 0.5), 'unknown_instrument'],
      [store.closePosition(longPosition({ size: 0.0001, size_currency: 0.0001 }), 0.5), 'amount_too_small'],
      [store.placeTrigger(longPosition({ instrument_name: 'NOPE_USDC-PERPETUAL' }), 'tp', 50000), 'unknown_instrument'],
      [store.placeTrigger(longPosition(), 'tp', 0), 'invalid_price'],
      [store.placeTrigger(longPosition(), 'tp', 40000), 'wrong_side'],
      [store.placeTrigger(longPosition({ size: 0.00001, size_currency: 0.00001 }), 'tp', 50000), 'amount_too_small'],
    ];
    for (const [promise, code] of refusals) {
      const e = await rejection(promise);
      assert.ok(e instanceof api.DeribitError, code);
      assert.strictEqual(e.code, code);
      assert.equal(e.message, code);
      assert.equal(e.isAuth || e.isScope || e.isNetwork || e.isTransient || e.isRateLimit, false, code);
      assert.match(api.describeError(e), /^[A-Z].*\.$/, code);
      assert.notEqual(api.describeError(e).toLowerCase(), code.replace(/_/g, ' ') + '.', `${code} is explained, not just prettified`);
    }
    assert.equal(server.calls.length, 0, 'nothing was sent');
  });

  test('reduceOnly adds reduce_only: true, and it is absent otherwise', async (t) => {
    const server = setup(t);
    server.on('private/sell', () => ({ order: filledOrder(), trades: [] }));
    await store.placeOrder({ instrumentName: BTC, side: 'sell', amount: 0.01, reduceOnly: true });
    await store.placeOrder({ instrumentName: BTC, side: 'sell', amount: 0.01 });
    const [a, b] = server.of('private/sell').map((c) => c.body.params);
    assert.strictEqual(a.reduce_only, true);
    assert.ok(!('reduce_only' in b));
  });

  test('every order gets its own label', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => ({ order: filledOrder(), trades: [] }));
    for (let i = 0; i < 25; i++) await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    const labels = server.of('private/buy').map((c) => c.body.params.label);
    assert.equal(new Set(labels).size, 25, `labels repeat: ${labels.join(' ')}`);
  });

  test('labels stay unique within one millisecond, across buys, sells, closes and triggers, and fit in 64 characters', async (t) => {
    const server = setup(t, { now: 1797588764043 }); // the clock does not move at all during this test
    const ok = () => ({ order: filledOrder(), trades: [] });
    server.on('private/buy', ok).on('private/sell', ok);
    for (let i = 0; i < 60; i++) {
      await store.placeOrder({ instrumentName: BTC, side: i % 2 ? 'buy' : 'sell', amount: 0.01 });
      await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01, type: 'limit', price: 40000 });
    }
    for (let i = 0; i < 10; i++) {
      await store.closePosition(longPosition(), 0.5);
      await store.closePosition(shortPosition(), 0.5);
      await store.placeTrigger(longPosition(), 'tp', 46000);
      await store.placeTrigger(longPosition(), 'sl', 42000);
      await store.placeTrigger(shortPosition(), 'tp', 42000);
    }
    const labels = [...server.of('private/buy'), ...server.of('private/sell')].map((c) => c.body.params.label);
    assert.equal(labels.length, 170);
    assert.equal(new Set(labels).size, labels.length, 'two orders share a label');
    for (const label of labels) {
      assert.match(label, /^punt(-close|-tp|-sl)?-[a-z0-9]+$/);
      assert.ok(label.length <= 64, `${label} is longer than Deribit allows`);
    }
    // the unique part alone tells them apart: a take-profit and a plain order never share it either
    const tails = labels.map((l) => l.split('-').at(-1));
    assert.equal(new Set(tails).size, tails.length);
    // plain orders are exactly "punt-<base36>": nothing an orphan sweep could mistake for a trigger label
    const plain = server.calls.filter((c) => c.body && c.body.params && c.body.params.type !== 'take_market' && c.body.params.type !== 'stop_market' && !c.body.params.reduce_only).map((c) => c.body.params.label);
    assert.equal(plain.length, 120);
    for (const label of plain) assert.match(label, /^punt-[a-z0-9]+$/);
    for (const label of plain) assert.ok(!label.startsWith('punt-tp') && !label.startsWith('punt-sl'), label);
  });

  test('errors from the exchange reach the caller as they are', async (t) => {
    const server = setup(t);
    for (const [code, message] of [[10009, 'not_enough_funds'], [10021, 'invalid_amount'], [10002, 'qty_too_low'], [13021, 'forbidden']]) {
      server.on('private/buy', () => {
        throw new RpcError(code, message);
      });
      const e = await rejection(store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 }));
      assert.equal(e.code, code);
    }
    assert.equal(server.count('private/buy'), 4, 'none of them was retried');
  });

  test('a dropped connection becomes "unknown_outcome", and the order is not sent twice', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => {
      throw new TypeError('Failed to fetch');
    });
    const e = await rejection(store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 }));
    assert.ok(e instanceof api.DeribitError);
    assert.equal(e.code, 'unknown_outcome');
    assert.equal(e.isNetwork, false);
    assert.equal(server.count('private/buy'), 1);
    assert.match(api.describeError(e), /may or may not/i);
  });

  test('a timeout becomes "unknown_outcome" as well', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => new Promise(() => {}));
    const p = store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    const settled = p.then(
      () => null,
      (e) => e,
    );
    await flush();
    t.mock.timers.tick(12000);
    const e = await settled;
    assert.equal(e.code, 'unknown_outcome');
    assert.equal(server.count('private/buy'), 1);
  });

  test('an order refused for an expired token is sent again once after signing in, and succeeds', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => ({ order: filledOrder(), trades: [] }));
    server.expireAccess();
    const res = await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    assert.equal(store.outcomeOf(res).complete, true);
    assert.deepEqual(server.of('private/buy').map((c) => c.bearer), ['access-1', 'access-2']);
    assert.equal(server.of('private/buy')[0].body.params.label, server.of('private/buy')[1].body.params.label, 'the very same order, not a second one');
  });

  test('an order answered after the person disconnected is "stale": neither a success nor an unknown outcome', async (t) => {
    const server = setup(t);
    const gate = deferred();
    server.on('private/buy', async () => {
      await gate.promise;
      return { order: filledOrder(), trades: [fill(7)] };
    });
    store.set({ trades: { ...EMPTY_TRADES, status: 'ready', list: [] } });
    const settled = store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 }).then(
      () => null,
      (e) => e,
    );
    await flush();
    store.disconnect();
    gate.resolve();
    const e = await settled;
    assert.equal(e.code, 'stale');
    assert.deepEqual(store.get().trades.list, [], 'its fills do not leak into the feed of whoever connects next');
  });

  test('a market order that met no liquidity resolves (cancelled, nothing traded): it is not an error', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => ({ order: filledOrder({ order_state: 'cancelled', filled_amount: 0, average_price: 0 }), trades: [] }));
    const res = await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    const out = store.outcomeOf(res);
    assert.equal(out.filled, 0);
    assert.equal(out.complete, false);
    assert.equal(out.resting, false);
  });

  test('fills returned by an order go straight into a loaded activity feed, once', async (t) => {
    const server = setup(t);
    store.set({ trades: { ...EMPTY_TRADES, status: 'ready', list: [fill(5), fill(4)] } });
    server.on('private/buy', () => ({ order: filledOrder(), trades: [fill(7), fill(8), fill(5), fill(9, { instrument_name: 'BTC_USDC-26MAR27' })] }));
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    assert.deepEqual(store.get().trades.list.map((x) => x.trade_id), ['USDC-8', 'USDC-7', 'USDC-5', 'USDC-4'], 'newest first, no duplicate, perpetuals only');
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    assert.equal(store.get().trades.list.length, 4, 'the same fills are not added twice');
  });

  test('fills are not pushed into a feed that was never loaded', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => ({ order: filledOrder(), trades: [fill(7)] }));
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    assert.deepEqual(store.get().trades.list, []);
    assert.equal(store.get().trades.status, 'idle');
  });
});

// --------------------------------------------------------------- closePosition

describe('closePosition', SUITE, () => {
  test('closing everything uses private/close_position at market', async (t) => {
    const server = setup(t);
    server.on('private/close_position', () => ({ order: filledOrder({ direction: 'sell', amount: 0.5, filled_amount: 0.5, reduce_only: true }), trades: [fill(1, { direction: 'sell', amount: 0.5, profit_loss: 119.6 })] }));
    const res = await store.closePosition(longPosition());
    assert.equal(store.outcomeOf(res).complete, true);
    assert.equal(server.count('private/close_position'), 1);
    assert.deepEqual(server.of('private/close_position')[0].body.params, { instrument_name: BTC, type: 'market' });
    assert.equal(server.count('private/buy') + server.count('private/sell'), 0);
  });

  test('a full close is the same request for a long and a short, with or without an explicit 1', async (t) => {
    const server = setup(t);
    server.on('private/close_position', () => ({ order: filledOrder({ amount: 0.5, filled_amount: 0.5 }), trades: [] }));
    await store.closePosition(longPosition(), 1);
    await store.closePosition(shortPosition(), 1);
    await store.closePosition(shortPosition({ instrument_name: ETH }));
    assert.deepEqual(server.of('private/close_position').map((c) => c.body.params), [
      { instrument_name: BTC, type: 'market' },
      { instrument_name: BTC, type: 'market' },
      { instrument_name: ETH, type: 'market' },
    ]);
    assert.equal(server.privates().filter((c) => c.method !== 'private/close_position' && !c.method.startsWith('private/get_')).length, 0);
  });

  test('a full close never calls cancel_all_by_instrument: other orders on that market are not the app\'s to cancel', async (t) => {
    const server = setup(t);
    server.on('private/close_position', () => ({ order: filledOrder({ direction: 'sell', amount: 0.5, filled_amount: 0.5 }), trades: [] }));
    server.on('private/cancel_all_by_instrument', () => 2);
    server.on('private/cancel_all', () => 2);
    const res = await store.closePosition(longPosition(), 1);
    assert.equal(store.outcomeOf(res).complete, true);
    await advance(t, 10_000);
    assert.equal(server.count('private/cancel_all_by_instrument'), 0);
    assert.equal(server.count('private/cancel_all'), 0);
    assert.equal(server.count('private/cancel'), 0);
  });

  test('closing everything does not need the market details: it works while the instrument list is still loading', async (t) => {
    const server = setup(t);
    store.set({ instruments: { status: 'loading', byName: {}, names: [], error: null } });
    server.on('private/close_position', () => ({ order: filledOrder({ direction: 'sell', amount: 0.5, filled_amount: 0.5 }), trades: [] }));
    const res = await store.closePosition(longPosition());
    assert.equal(store.outcomeOf(res).complete, true);
    assert.deepEqual(server.of('private/close_position')[0].body.params, { instrument_name: BTC, type: 'market' });
  });

  test('a full close of a position in a market the app does not list is sent to the exchange, which decides', async (t) => {
    const server = setup(t);
    server.on('private/close_position', (call) => {
      if (call.body.params.instrument_name === 'GONE_USDC-PERPETUAL') throw new RpcError(10020, 'invalid_or_unsupported_instrument');
      return { order: filledOrder({ instrument_name: call.body.params.instrument_name, amount: 0.5, filled_amount: 0.5 }), trades: [] };
    });
    const res = await store.closePosition(longPosition({ instrument_name: 'NOPE_USDC-PERPETUAL' }));
    assert.equal(store.outcomeOf(res).complete, true);
    assert.deepEqual(server.of('private/close_position')[0].body.params, { instrument_name: 'NOPE_USDC-PERPETUAL', type: 'market' });
    // and the exchange's own refusal comes back as it is
    const e = await rejection(store.closePosition(longPosition({ instrument_name: 'GONE_USDC-PERPETUAL' })));
    assert.equal(e.code, 10020);
    assert.match(api.describeError(e), /not available/i);
  });

  test('closing a PART of a position in an unknown market is still refused locally: the step size is needed', async (t) => {
    const server = setup(t);
    for (const fraction of [0.25, 0.5, 0.75]) {
      const e = await rejection(store.closePosition(longPosition({ instrument_name: 'NOPE_USDC-PERPETUAL' }), fraction));
      assert.equal(e.code, 'unknown_instrument', `fraction ${fraction}`);
    }
    store.set({ instruments: { status: 'loading', byName: {}, names: [], error: null } });
    assert.equal((await rejection(store.closePosition(longPosition(), 0.5))).code, 'unknown_instrument');
    assert.equal(server.calls.length, 0);
  });

  test('closing a part of a long sells that part, reduce-only, floored to the lot', async (t) => {
    const server = setup(t);
    server.on('private/sell', () => ({ order: filledOrder({ direction: 'sell' }), trades: [] }));
    await store.closePosition(longPosition({ size: 0.5, size_currency: 0.5 }), 0.25); // 0.125
    await store.closePosition(longPosition({ size: 0.0003, size_currency: 0.0003 }), 0.5); // 0.00015 -> 0.0001
    await store.closePosition(longPosition({ size: 0.3, size_currency: 0.3 }), 0.75); // 0.225
    const sent = server.of('private/sell').map((c) => c.body.params);
    assert.deepEqual(sent.map((p) => p.amount), [0.125, 0.0001, 0.225]);
    for (const p of sent) {
      assert.deepEqual(Object.keys(p).sort(), ['amount', 'instrument_name', 'label', 'reduce_only', 'type']);
      assert.equal(p.instrument_name, BTC);
      assert.equal(p.type, 'market');
      assert.strictEqual(p.reduce_only, true);
      assert.match(p.label, /^punt-close-[a-z0-9]+$/);
      assert.ok(p.label.length <= 64);
    }
    assert.equal(server.count('private/close_position'), 0);
    assert.equal(server.count('private/buy'), 0);
  });

  test('closing a part of a short buys', async (t) => {
    const server = setup(t);
    server.on('private/buy', () => ({ order: filledOrder(), trades: [] }));
    await store.closePosition(shortPosition(), 0.5);
    const p = server.of('private/buy')[0].body.params;
    assert.strictEqual(p.amount, 0.25, 'the size of a short is negative; the order amount is not');
    assert.strictEqual(p.reduce_only, true);
    assert.equal(server.count('private/sell'), 0);
  });

  test('a part smaller than one lot is refused locally', async (t) => {
    const server = setup(t);
    const e = await rejection(store.closePosition(longPosition({ size: 0.0001, size_currency: 0.0001 }), 0.5));
    assert.equal(e.code, 'amount_too_small');
    assert.equal(server.calls.length, 0);
  });

  test('...but all of a position smaller than one lot can still be closed', async (t) => {
    const server = setup(t);
    server.on('private/close_position', () => ({ order: filledOrder({ amount: 0.00005, filled_amount: 0.00005 }), trades: [] }));
    await store.closePosition(longPosition({ size: 0.00005, size_currency: 0.00005 }), 1);
    assert.deepEqual(server.of('private/close_position')[0].body.params, { instrument_name: BTC, type: 'market' });
  });

  test('a dropped connection while closing is an unknown outcome', async (t) => {
    const server = setup(t);
    server.on('private/close_position', () => {
      throw new TypeError('Failed to fetch');
    });
    const e = await rejection(store.closePosition(longPosition()));
    assert.equal(e.code, 'unknown_outcome');
    assert.equal(server.count('private/close_position'), 1);
    assert.equal(server.count('private/cancel_all_by_instrument'), 0);
  });

  test('the exchange\'s refusal of a close reaches the caller as it is, and nothing is retried', async (t) => {
    const server = setup(t);
    for (const [code, message] of [[10009, 'not_enough_funds'], [10012, 'book_closed'], [13021, 'forbidden'], [11094, 'internal_server_error']]) {
      server.on('private/close_position', () => {
        throw new RpcError(code, message);
      });
      assert.equal((await rejection(store.closePosition(longPosition()))).code, code);
    }
    assert.equal(server.count('private/close_position'), 4);
  });
});

// ------------------------------------------------- when the outcome is unknown

describe('an order whose answer never arrived in a usable form', SUITE, () => {
  /** Every way the app sends an order, and the endpoint it uses. */
  const ACTIONS = [
    ['a market buy', 'private/buy', () => store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 })],
    ['a limit sell', 'private/sell', () => store.placeOrder({ instrumentName: BTC, side: 'sell', amount: 0.01, type: 'limit', price: 50000 })],
    ['a full close', 'private/close_position', () => store.closePosition(longPosition(), 1)],
    ['a partial close', 'private/sell', () => store.closePosition(longPosition(), 0.5)],
    ['a take-profit', 'private/sell', () => store.placeTrigger(longPosition(), 'tp', 46000)],
    ['a stop-loss on a short', 'private/buy', () => store.placeTrigger(shortPosition(), 'sl', 46000)],
  ];

  // The exchange may or may not have acted: the person has to be told exactly that.
  const UNSURE = [
    ['a dropped connection', () => { throw new TypeError('Failed to fetch'); }],
    ['a 502 error page', () => htmlResponse(502)],
    ['a 504 gateway timeout', () => htmlResponse(504, 'Gateway Timeout')],
    ['a 500 error page', () => htmlResponse(500, 'Internal Server Error')],
    ['a 503 error page', () => htmlResponse(503, 'Service Unavailable')],
    ['an empty 502', () => new Response('', { status: 502 })],
    ['a truncated 200', () => new Response('{"jsonrpc":"2.0","result":{"order":{"order_id":"USDC-1"', { status: 200 })],
    ['an empty 200', () => new Response('', { status: 200 })],
    ['an HTML page under 200', () => htmlResponse(200, '<html>Sign in to the hotel wifi</html>')],
    ['JSON without a result under 200', () => new Response('{"jsonrpc":"2.0","testnet":true}', { status: 200 })],
    ['a bare string under 200', () => new Response('"ok"', { status: 200 })],
    ['a result under a 500 status', () => new Response('{"jsonrpc":"2.0","result":{"order":{},"trades":[]}}', { status: 500 })],
    ['a redirect', () => htmlResponse(302, '')],
  ];

  // The request was turned away before it could do anything: an ordinary failure.
  const PLAIN = [
    ['a 400 that is not JSON', () => htmlResponse(400, 'Bad Request'), 'http', 400],
    ['a 403 page', () => htmlResponse(403, 'Forbidden'), 'http', 403],
    ['a 404 page', () => htmlResponse(404, 'Not Found'), 'http', 404],
    ['a 413 page', () => htmlResponse(413, 'Payload Too Large'), 'http', 413],
    ['a 499', () => htmlResponse(499, ''), 'http', 499],
    ['HTTP 429 without JSON', () => htmlResponse(429, 'Too Many Requests'), 'http429', 429],
    ['a JSON refusal', () => { throw new RpcError(10009, 'not_enough_funds'); }, 10009, 400],
    ['a JSON refusal under HTTP 500', () => new Response('{"jsonrpc":"2.0","error":{"code":11094,"message":"internal_server_error"}}', { status: 500 }), 11094, 500],
    ['a JSON rate limit', () => { throw new RpcError(10028, 'too_many_requests'); }, 10028, 400],
  ];

  for (const [what, method, act] of ACTIONS) {
    test(`${what}: a lost or unreadable answer is "unknown_outcome", and the order is not sent twice`, async (t) => {
      for (const [how, handler] of UNSURE) {
        const server = setup(t);
        server.on(method, handler);
        const e = await rejection(act());
        assert.ok(e instanceof api.DeribitError, how);
        assert.equal(e.code, 'unknown_outcome', `${how}: got ${e.code}`);
        assert.equal(e.message, 'unknown_outcome', how);
        assert.equal(e.isNetwork, false, how);
        assert.equal(e.isTransient, false, `${how}: nothing may treat this as safe to retry`);
        assert.match(api.describeError(e), /may or may not/i, how);
        await advance(t, 30_000, 5000);
        assert.equal(server.count(method), 1, `${how}: the order was sent again`);
      }
    });

    test(`${what}: a request the server turned away is a plain failure, with its own code`, async (t) => {
      for (const [how, handler, code, status] of PLAIN) {
        const server = setup(t);
        server.on(method, handler);
        const e = await rejection(act());
        assert.ok(e instanceof api.DeribitError, how);
        assert.strictEqual(e.code, code, `${how}: got ${e.code}`);
        assert.equal(e.status, status, how);
        assert.equal(e.method, method, how);
        assert.doesNotMatch(api.describeError(e), /may or may not/i, how);
        assert.equal(server.count(method), 1, how);
      }
    });

    test(`${what}: no answer within 12 seconds, or a body that stalls, is an unknown outcome too`, async (t) => {
      const stalled = (call) => ({
        ok: true,
        status: 200,
        json: () => new Promise((_, reject) => call.init.signal.addEventListener('abort', () => reject(call.init.signal.reason), { once: true })),
      });
      for (const [how, handler] of [['no answer', () => new Promise(() => {})], ['a stalled body', stalled]]) {
        const server = setup(t);
        server.on(method, handler);
        const settled = act().then(
          () => null,
          (e) => e,
        );
        await flush();
        t.mock.timers.tick(11_999);
        await flush();
        assert.equal(server.count(method), 1, how);
        t.mock.timers.tick(1);
        const e = await settled;
        assert.equal(e.code, 'unknown_outcome', `${how}: got ${e && e.code}`);
        await advance(t, 30_000, 5000);
        assert.equal(server.count(method), 1, how);
      }
    });
  }

  test('whatever the outcome, the account is refreshed at once and again 1.2 s later', async (t) => {
    const outcomes = [
      ['a fill', () => ({ order: filledOrder(), trades: [] })],
      ['a refusal', () => { throw new RpcError(10009, 'not_enough_funds'); }],
      ['a lost answer', () => { throw new TypeError('Failed to fetch'); }],
      ['a 502', () => htmlResponse(502)],
    ];
    for (const [what, handler] of outcomes) {
      const server = await connectAndLoad(t, {});
      server.on('private/buy', handler);
      const before = server.count('private/get_positions');
      await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 }).catch(() => {});
      await until(() => server.count('private/get_positions') === before + 1, `the refresh after ${what}`);
      await flush(6);
      t.mock.timers.tick(1199);
      await flush(6);
      assert.equal(server.count('private/get_positions'), before + 1, what);
      t.mock.timers.tick(1);
      await until(() => server.count('private/get_positions') === before + 2, `the second look after ${what}`);
    }
  });
});

// ---------------------------------------------------------------- placeTrigger

describe('placeTrigger (take-profit and stop-loss)', SUITE, () => {
  const ok = () => ({ order: { order_id: 'USDC-SLTS-45', order_state: 'untriggered', price: 'market_price', amount: 0.5 }, trades: [] });

  test('take-profit on a long: a reduce-only take_market SELL that triggers on the mark price above', async (t) => {
    const server = setup(t);
    server.on('private/sell', ok);
    const res = await store.placeTrigger(longPosition(), 'tp', 46000.04);
    assert.equal(store.outcomeOf(res).resting, true);
    const p = server.of('private/sell')[0].body.params;
    assert.deepEqual(Object.keys(p).sort(), ['amount', 'instrument_name', 'label', 'reduce_only', 'trigger', 'trigger_price', 'type']);
    assert.equal(p.instrument_name, BTC);
    assert.strictEqual(p.amount, 0.5);
    assert.equal(p.type, 'take_market');
    assert.equal(p.trigger, 'mark_price');
    assert.strictEqual(p.trigger_price, 46000, 'rounded to the 0.1 tick');
    assert.strictEqual(p.reduce_only, true);
    assert.match(p.label, /^punt-tp-[a-z0-9]+$/);
    assert.ok(p.label.length <= 64);
    assert.ok(!('price' in p), 'a market trigger has no limit price');
  });

  test('stop-loss on a long: a stop_market SELL below the mark', async (t) => {
    const server = setup(t);
    server.on('private/sell', ok);
    await store.placeTrigger(longPosition(), 'sl', 42000);
    const p = server.of('private/sell')[0].body.params;
    assert.equal(p.type, 'stop_market');
    assert.strictEqual(p.trigger_price, 42000);
    assert.match(p.label, /^punt-sl-/);
    assert.strictEqual(p.reduce_only, true);
  });

  test('on a short the sides flip: both are BUYs, take-profit below the mark and stop-loss above', async (t) => {
    const server = setup(t);
    server.on('private/buy', ok);
    await store.placeTrigger(shortPosition(), 'tp', 42000);
    await store.placeTrigger(shortPosition(), 'sl', 46000);
    const [tp, sl] = server.of('private/buy').map((c) => c.body.params);
    assert.equal(tp.type, 'take_market');
    assert.strictEqual(tp.trigger_price, 42000);
    assert.strictEqual(tp.amount, 0.5, 'a positive amount for a negative (short) size');
    assert.equal(sl.type, 'stop_market');
    assert.strictEqual(sl.trigger_price, 46000);
    assert.equal(server.count('private/sell'), 0);
  });

  test('a trigger on the wrong side of the mark is refused locally: wrong_side, nothing is sent', async (t) => {
    const server = setup(t); // mark 44239.2
    const wrong = [
      [longPosition(), 'tp', 44000], // a long takes profit ABOVE
      [longPosition(), 'tp', 44239.2], // exactly at the mark would fire at once
      [longPosition(), 'sl', 45000], // a long stops out BELOW
      [longPosition(), 'sl', 44239.2],
      [shortPosition(), 'tp', 45000],
      [shortPosition(), 'tp', 44239.2],
      [shortPosition(), 'sl', 44000],
      [shortPosition(), 'sl', 44239.2],
    ];
    for (const [pos, kind, price] of wrong) {
      const e = await rejection(store.placeTrigger(pos, kind, price));
      assert.equal(e.code, 'wrong_side', `${pos.direction} ${kind} at ${price}`);
    }
    assert.equal(server.calls.length, 0);
    assert.match(api.describeError(new api.DeribitError('wrong_side', { code: 'wrong_side' })), /wrong side/i);
  });

  test('the side is judged against the freshest mark the app has, not the one stored on the position', async (t) => {
    const server = setup(t);
    server.on('private/sell', ok);
    store.set({ tickers: { [BTC]: { instrument_name: BTC, mark_price: 46500, timestamp: 2 } } });
    // 46000 is above the position's stale mark (44239.2) but below the live one: no longer a valid take-profit
    assert.equal((await rejection(store.placeTrigger(longPosition(), 'tp', 46000))).code, 'wrong_side');
    // ...and by the same token it is now a valid stop-loss
    await store.placeTrigger(longPosition(), 'sl', 46000);
    assert.equal(server.of('private/sell')[0].body.params.type, 'stop_market');
  });

  test('a price that rounds onto the mark is on the wrong side too', async (t) => {
    const server = setup(t);
    const e = await rejection(store.placeTrigger(longPosition(), 'tp', 44239.24)); // rounds to 44239.2
    assert.equal(e.code, 'wrong_side');
    assert.equal(server.calls.length, 0);
  });

  test('no price, or one that rounds to nothing, is refused locally: invalid_price', async (t) => {
    const server = setup(t);
    for (const price of [0, NaN, -100, undefined, 0.04]) {
      const e = await rejection(store.placeTrigger(longPosition(), 'sl', price));
      assert.equal(e.code, 'invalid_price', `price ${price}`);
    }
    assert.equal(server.calls.length, 0);
  });

  test('an unknown market is refused locally', async (t) => {
    const server = setup(t);
    const e = await rejection(store.placeTrigger(longPosition({ instrument_name: 'NOPE_USDC-PERPETUAL' }), 'tp', 50000));
    assert.equal(e.code, 'unknown_instrument');
    assert.equal(server.calls.length, 0);
  });

  test("the exchange's own refusal (11036 invalid_trigger_price) is passed on", async (t) => {
    const server = setup(t);
    server.on('private/sell', () => {
      throw new RpcError(11036, 'invalid_trigger_price');
    });
    const e = await rejection(store.placeTrigger(longPosition(), 'tp', 46000));
    assert.equal(e.code, 11036);
    assert.match(api.describeError(e), /wrong side/i);
  });

  test('the trigger price is rounded to the NEAREST tick, whichever side that is', async (t) => {
    const server = setup(t);
    server.on('private/sell', ok).on('private/buy', ok);
    const cases = [
      [46000.04, 46000],
      [46000.06, 46000.1],
      [45999.96, 46000],
      [45999.94, 45999.9],
      [46000, 46000],
      [46000.1, 46000.1],
    ];
    for (const [typed, want] of cases) {
      await store.placeTrigger(longPosition(), 'tp', typed);
      assert.strictEqual(server.of('private/sell').at(-1).body.params.trigger_price, want, `long take-profit at ${typed}`);
      await store.placeTrigger(shortPosition(), 'sl', typed);
      assert.strictEqual(server.of('private/buy').at(-1).body.params.trigger_price, want, `short stop-loss at ${typed}`);
    }
  });

  test('without a streamed price the list price is the mark the side is judged against, then the position\'s own', async (t) => {
    const server = setup(t);
    server.on('private/sell', ok);
    store.set({ summaries: { byName: { [BTC]: { instrument_name: BTC, mark_price: 46500 } }, ts: 1, error: null } });
    assert.equal((await rejection(store.placeTrigger(longPosition(), 'tp', 46000))).code, 'wrong_side', 'below the list mark of 46500');
    await store.placeTrigger(longPosition(), 'tp', 47000);
    store.set({ summaries: { byName: {}, ts: 0, error: null } });
    await store.placeTrigger(longPosition(), 'tp', 46000); // only the position's own 44239.2 is known now
    assert.deepEqual(server.of('private/sell').map((c) => c.body.params.trigger_price), [47000, 46000]);
  });

  test('with no mark known at all the side cannot be judged locally: the exchange decides', async (t) => {
    const server = setup(t);
    server.on('private/sell', ok);
    await store.placeTrigger(longPosition({ mark_price: undefined }), 'tp', 100);
    assert.equal(server.count('private/sell'), 1);
  });

  test('a position smaller than one lot cannot carry a trigger: amount_too_small, nothing is sent', async (t) => {
    const server = setup(t);
    const e = await rejection(store.placeTrigger(longPosition({ size: 0.00009, size_currency: 0.00009 }), 'sl', 42000));
    assert.equal(e.code, 'amount_too_small');
    assert.equal(server.calls.length, 0);
  });

  test('the size comes from size_currency (base units), floored to the lot, for every direction and kind', async (t) => {
    const server = setup(t);
    server.on('private/sell', ok).on('private/buy', ok);
    await store.placeTrigger(longPosition({ size: 100, size_currency: 0.25009 }), 'sl', 42000);
    await store.placeTrigger(shortPosition({ size: -100, size_currency: -0.25009 }), 'tp', 42000);
    assert.strictEqual(server.of('private/sell')[0].body.params.amount, 0.25);
    assert.strictEqual(server.of('private/buy')[0].body.params.amount, 0.25);
  });

  test('the trigger covers the whole position, in whole lots', async (t) => {
    const server = setup(t);
    server.on('private/sell', ok);
    await store.placeTrigger(longPosition({ size: 0.12345, size_currency: 0.12345 }), 'tp', 46000);
    assert.strictEqual(server.of('private/sell')[0].body.params.amount, 0.1234);
  });
});

// ------------------------------------------------- cancelOrder, estimateMargins

describe('cancelOrder and estimateMargins', SUITE, () => {
  test('cancelOrder calls private/cancel with the order id and returns the cancelled order', async (t) => {
    const server = setup(t);
    server.on('private/cancel', (call) => ({ order_id: call.body.params.order_id, order_state: 'cancelled' }));
    const res = await store.cancelOrder('USDC-SLTS-45');
    assert.deepEqual(res, { order_id: 'USDC-SLTS-45', order_state: 'cancelled' });
    assert.deepEqual(server.of('private/cancel')[0].body.params, { order_id: 'USDC-SLTS-45' });
  });

  test('cancelling an order that is already gone surfaces 11044', async (t) => {
    const server = setup(t);
    server.on('private/cancel', () => {
      throw new RpcError(11044, 'not_open_order');
    });
    const e = await rejection(store.cancelOrder('USDC-123'));
    assert.equal(e.code, 11044);
    assert.match(api.describeError(e), /no longer open/i);
  });

  test('estimateMargins asks private/get_margins and passes the caller signal through', async (t) => {
    const server = setup(t);
    server.on('private/get_margins', () => ({ buy: 8.85, sell: 8.84, min_price: 43000, max_price: 45500 }));
    const res = await store.estimateMargins(BTC, 0.01, 44239.2);
    assert.deepEqual(res, { buy: 8.85, sell: 8.84, min_price: 43000, max_price: 45500 });
    assert.deepEqual(server.of('private/get_margins')[0].body.params, { instrument_name: BTC, amount: 0.01, price: 44239.2 });

    server.on('private/get_margins', () => new Promise(() => {}));
    const ctrl = new AbortController();
    const p = store.estimateMargins(BTC, 0.02, 44239.2, { signal: ctrl.signal }).then(
      () => null,
      (e) => e,
    );
    await flush();
    ctrl.abort();
    const e = await p;
    assert.equal(e.name, 'AbortError');
  });
});

// ------------------------------------------------------------------ loadTrades

/** An exchange-side trade history: `recent` covers the last 24 h, `old` the historical store. */
function tradeHistory(server, { recent, old }) {
  const idOf = (tr) => Number(tr.trade_id.split('-')[1]);
  server.on('private/get_user_trades_by_currency', (call) => {
    const p = call.body.params;
    let pool = (p.historical ? old : recent).slice().sort((a, b) => idOf(b) - idOf(a)); // sorting: desc
    if (p.end_id) pool = pool.filter((tr) => idOf(tr) <= Number(p.end_id.split('-')[1])); // end_id is INCLUSIVE
    const page = pool.slice(0, p.count);
    return { trades: page, has_more: pool.length > page.length };
  });
}
const ids = (from, to) => {
  const out = [];
  for (let i = from; i >= to; i--) out.push(i);
  return out;
};

describe('loadTrades (activity feed)', SUITE, () => {
  test('does nothing when no account is connected', async (t) => {
    const server = setup(t, { connect: false });
    await store.loadTrades();
    assert.equal(server.calls.length, 0);
    assert.equal(store.get().trades.status, 'idle');
  });

  test('asks for USDC futures, newest first, 50 at a time', async (t) => {
    const server = setup(t);
    tradeHistory(server, { recent: ids(20, 11).map((i) => fill(i)), old: [] });
    await store.loadTrades();
    const p = server.of('private/get_user_trades_by_currency')[0].body.params;
    assert.deepEqual(p, { currency: 'USDC', kind: 'future', count: 50, sorting: 'desc' });
  });

  test('a short history: the recent store first, the historical store on "load older"', async (t) => {
    const server = setup(t);
    tradeHistory(server, { recent: ids(20, 11).map((i) => fill(i)), old: ids(10, 1).map((i) => fill(i)) });
    await store.loadTrades();
    let s = store.get().trades;
    assert.equal(s.status, 'ready');
    assert.deepEqual(s.list.map((x) => x.trade_seq), ids(20, 11));
    assert.equal(s.hasMore, true, 'older fills may still exist in the historical store');
    assert.equal(s.error, null);

    await store.loadTrades({ more: true });
    s = store.get().trades;
    assert.deepEqual(s.list.map((x) => x.trade_seq), ids(20, 1));
    const last = server.of('private/get_user_trades_by_currency').at(-1).body.params;
    assert.strictEqual(last.historical, true);
    assert.equal(s.hasMore, false);
    assert.equal(s.status, 'ready');

    const before = server.calls.length;
    await store.loadTrades({ more: true });
    assert.equal(server.calls.length, before, 'nothing more to ask for');
  });

  test('a long history pages through both stores without duplicates or gaps (end_id is inclusive)', async (t) => {
    const server = setup(t);
    tradeHistory(server, { recent: ids(300, 181).map((i) => fill(i)), old: ids(180, 1).map((i) => fill(i)) });
    await store.loadTrades();
    assert.deepEqual(store.get().trades.list.map((x) => x.trade_seq), ids(300, 251));
    let rounds = 0;
    while (store.get().trades.hasMore && rounds++ < 40) {
      const had = store.get().trades.list.length;
      await store.loadTrades({ more: true });
      assert.ok(store.get().trades.list.length > had || !store.get().trades.hasMore, 'each "load older" shows something new or ends the feed');
    }
    const list = store.get().trades.list.map((x) => x.trade_seq);
    assert.deepEqual(list, ids(300, 1), 'every fill exactly once, newest first');
    assert.equal(store.get().trades.hasMore, false);
    assert.ok(server.count('private/get_user_trades_by_currency') <= 12, `${server.count('private/get_user_trades_by_currency')} requests for 300 fills`);
    // every follow-up page names the last fill it already has
    const pages = server.of('private/get_user_trades_by_currency').map((c) => c.body.params);
    assert.ok(!('end_id' in pages[0]));
    assert.equal(pages[1].end_id, 'USDC-251');
  });

  test('an account with no fills at all ends up ready and empty', async (t) => {
    const server = setup(t);
    tradeHistory(server, { recent: [], old: [] });
    await store.loadTrades();
    const s = store.get().trades;
    assert.equal(s.status, 'ready');
    assert.deepEqual(s.list, []);
    assert.equal(s.hasMore, false);
    assert.ok(server.count('private/get_user_trades_by_currency') <= 2);
  });

  test('nothing in the last 24 hours: the first load already reaches into the historical store', async (t) => {
    const server = setup(t);
    tradeHistory(server, { recent: [], old: ids(5, 1).map((i) => fill(i)) });
    await store.loadTrades();
    assert.deepEqual(store.get().trades.list.map((x) => x.trade_seq), ids(5, 1));
    assert.equal(store.get().trades.status, 'ready');
  });

  test('fills on dated futures are left out, and a page full of them does not stall the feed', async (t) => {
    const server = setup(t);
    const dated = ids(120, 61).map((i) => fill(i, { instrument_name: 'BTC_USDC-26MAR27' }));
    const perps = ids(60, 41).map((i) => fill(i));
    tradeHistory(server, { recent: [...dated, ...perps], old: [] });
    await store.loadTrades();
    const s = store.get().trades;
    assert.ok(s.list.length > 0, 'the first load kept going past the page of dated futures');
    assert.ok(s.list.every((x) => x.instrument_name.endsWith('-PERPETUAL')));
    let rounds = 0;
    while (store.get().trades.hasMore && rounds++ < 10) await store.loadTrades({ more: true });
    assert.deepEqual(store.get().trades.list.map((x) => x.trade_seq), ids(60, 41));
  });

  test('a failure is shown as an error and keeps what was already loaded', async (t) => {
    const server = setup(t);
    tradeHistory(server, { recent: ids(120, 1).map((i) => fill(i)), old: [] });
    await store.loadTrades();
    assert.equal(store.get().trades.list.length, 50);
    server.on('private/get_user_trades_by_currency', () => {
      throw new RpcError(13028, 'temporarily_unavailable');
    });
    await store.loadTrades({ more: true });
    const s = store.get().trades;
    assert.equal(s.status, 'error');
    assert.match(s.error, /unavailable/i);
    assert.equal(s.list.length, 50, 'the loaded fills are still there');
    assert.equal(s.hasMore, true, 'and "load older" can be tried again');

    tradeHistory(server, { recent: ids(120, 1).map((i) => fill(i)), old: [] });
    await store.loadTrades({ more: true });
    assert.equal(store.get().trades.status, 'ready');
    assert.deepEqual(store.get().trades.list.map((x) => x.trade_seq), ids(120, 22));
  });

  test('a first load that fails reports the error in plain language', async (t) => {
    const server = setup(t);
    server.on('private/get_user_trades_by_currency', () => {
      throw new RpcError(13021, 'forbidden');
    });
    await store.loadTrades();
    assert.equal(store.get().trades.status, 'error');
    assert.match(store.get().trades.error, /not allowed/i);
  });

  test('a reload replaces the list instead of appending to it', async (t) => {
    const server = setup(t);
    tradeHistory(server, { recent: ids(10, 1).map((i) => fill(i)), old: [] });
    await store.loadTrades();
    await store.loadTrades();
    assert.deepEqual(store.get().trades.list.map((x) => x.trade_seq), ids(10, 1));
  });

  test('a reload that starts while an older load is in flight wins; the late answer is dropped', async (t) => {
    const server = setup(t);
    const gate = deferred();
    let first = true;
    server.on('private/get_user_trades_by_currency', async () => {
      if (first) {
        first = false;
        await gate.promise;
        return { trades: [fill(1)], has_more: false }; // the slow, outdated answer
      }
      return { trades: [fill(9), fill(8)], has_more: false };
    });
    const slow = store.loadTrades();
    await flush();
    await store.loadTrades();
    gate.resolve();
    await slow;
    await flush();
    assert.deepEqual(store.get().trades.list.map((x) => x.trade_seq), [9, 8]);
    assert.equal(store.get().trades.status, 'ready');
  });

  test('disconnecting while the feed is loading leaves an empty, idle feed', async (t) => {
    const server = setup(t);
    const gate = deferred();
    server.on('private/get_user_trades_by_currency', async () => {
      await gate.promise;
      return { trades: [fill(1)], has_more: false };
    });
    const loading = store.loadTrades();
    await flush();
    store.disconnect();
    gate.resolve();
    await loading;
    await flush();
    const s = store.get().trades;
    assert.deepEqual(s.list, [], 'fills of the account that was disconnected must not appear');
    assert.notEqual(s.status, 'error');
  });
});

// ------------------------------------------------------------------- loadChart

describe('loadChart', SUITE, () => {
  const chart = fixture('chart_BTC_USDC-PERPETUAL_5.json').result;

  test('asks for the candles of the range and returns the points', async (t) => {
    const server = setup(t, { connect: false, now: 1797588764043 });
    server.on('public/get_tradingview_chart_data', () => chart);
    const data = await store.loadChart('ETH_USDC-PERPETUAL', '1D');
    const call = server.of('public/get_tradingview_chart_data')[0];
    assert.equal(call.http, 'GET');
    assert.deepEqual(call.params, {
      instrument_name: 'ETH_USDC-PERPETUAL',
      resolution: '5',
      start_timestamp: String(1797588764043 - 24 * 3600 * 1000),
      end_timestamp: '1797588764043',
    });
    assert.equal(data.range, '1D');
    assert.equal(data.to, 1797588764043);
    assert.equal(data.from, 1797588764043 - 24 * 3600 * 1000);
    assert.equal(data.points.length, chart.ticks.length);
    data.points.forEach((p, i) => {
      assert.deepEqual(p, { t: chart.ticks[i], c: chart.close[i], o: chart.open[i], h: chart.high[i], l: chart.low[i] });
    });
    // oldest first, as the chart draws them
    for (let i = 1; i < data.points.length; i++) assert.ok(data.points[i].t > data.points[i - 1].t);
  });

  test('each range maps to its own resolution and time span', async (t) => {
    const server = setup(t, { connect: false, now: 1797588764043 });
    server.on('public/get_tradingview_chart_data', () => ({ status: 'ok', ticks: [], open: [], high: [], low: [], close: [], volume: [], cost: [] }));
    const want = { '1H': ['1', 3600e3], '1D': ['5', 86400e3], '1W': ['60', 7 * 86400e3], '1M': ['360', 30 * 86400e3], '1Y': ['1D', 365 * 86400e3] };
    assert.deepEqual(store.RANGES.map((r) => r.id), Object.keys(want));
    for (const [id, [resolution, span]] of Object.entries(want)) {
      await store.loadChart('SOL_USDC-PERPETUAL', id);
      const p = server.of('public/get_tradingview_chart_data').at(-1).params;
      assert.equal(p.resolution, resolution, id);
      assert.equal(Number(p.end_timestamp) - Number(p.start_timestamp), span, id);
      assert.match(p.start_timestamp, /^\d+$/, 'whole milliseconds');
    }
  });

  test('candles without a close are skipped, and "no_data" is an empty chart rather than an error', async (t) => {
    const server = setup(t, { connect: false });
    server.on('public/get_tradingview_chart_data', () => ({ status: 'ok', ticks: [1, 2, 3, 4], open: [1, 2, 3, 4], high: [1, 2, 3, 4], low: [1, 2, 3, 4], close: [10, null, NaN, 40] }));
    const a = await store.loadChart('DOGE_USDC-PERPETUAL', '1H');
    assert.deepEqual(a.points.map((p) => [p.t, p.c]), [[1, 10], [4, 40]]);
    server.on('public/get_tradingview_chart_data', () => ({ status: 'no_data', ticks: [], open: [], high: [], low: [], close: [] }));
    const b = await store.loadChart('XRP_USDC-PERPETUAL', '1H');
    assert.deepEqual(b.points, []);
  });

  test('a chart loaded moments ago is served from memory; a different range is fetched', async (t) => {
    const server = setup(t, { connect: false, now: 1797588764043 });
    server.on('public/get_tradingview_chart_data', () => chart);
    const first = await store.loadChart('ADA_USDC-PERPETUAL', '1D');
    const again = await store.loadChart('ADA_USDC-PERPETUAL', '1D');
    assert.equal(again, first);
    assert.equal(server.count('public/get_tradingview_chart_data'), 1);
    await store.loadChart('ADA_USDC-PERPETUAL', '1W');
    assert.equal(server.count('public/get_tradingview_chart_data'), 2);
    t.mock.timers.tick(21_000); // the cached copy has gone stale
    const later = await store.loadChart('ADA_USDC-PERPETUAL', '1D');
    assert.equal(server.count('public/get_tradingview_chart_data'), 3);
    assert.notEqual(later, first);
  });

  test('a failed load is not cached, and an unknown range falls back to one day', async (t) => {
    const server = setup(t, { connect: false });
    server.on('public/get_tradingview_chart_data', () => {
      throw new RpcError(10028, 'too_many_requests');
    });
    const e = await rejection(store.loadChart('LINK_USDC-PERPETUAL', '1D'));
    assert.equal(e.code, 10028);
    server.on('public/get_tradingview_chart_data', () => chart);
    const data = await store.loadChart('LINK_USDC-PERPETUAL', 'bogus');
    assert.equal(data.range, '1D');
    assert.equal(server.of('public/get_tradingview_chart_data').at(-1).params.resolution, '5');
  });
});

// --------------------------------------------------- connect and the account loop

const SUMMARY = {
  currency: 'USDC',
  equity: 10000,
  balance: 9950,
  available_funds: 8000,
  initial_margin: 2000,
  maintenance_margin: 1200,
  margin_balance: 10000,
  margin_model: 'segregated_sm',
  cross_collateral_enabled: false,
};
const restingLimit = { order_id: 'USDC-123', order_state: 'open', order_type: 'limit', direction: 'buy', amount: 0.3, filled_amount: 0.1, price: 43000, average_price: 43000, instrument_name: BTC, label: 'punt-x', reduce_only: false };
const stopOrder = { order_id: 'USDC-SLTS-45', order_state: 'untriggered', order_type: 'stop_market', direction: 'sell', amount: 0.5, price: 'market_price', trigger: 'mark_price', trigger_price: 42000, triggered: false, reduce_only: true, instrument_name: BTC, label: 'punt-sl-abc' };
const takeOrder = { ...stopOrder, order_id: 'USDC-SLTS-46', order_type: 'take_market', trigger_price: 47000, label: 'punt-tp-abc' };

function account(server, { positions = [longPosition()], orders = [], summary = SUMMARY } = {}) {
  server.on('private/get_account_summary', () => summary);
  server.on('private/get_positions', () => positions);
  server.on('private/get_open_orders_by_currency', () => orders);
}

/** Connect through the store (so the account loop runs) and wait for the first account load. */
async function connectAndLoad(t, data, options = { connect: false }) {
  const server = setup(t, options);
  account(server, data);
  await store.connect('unit-client-id', 'unit-client-secret');
  await until(() => store.get().auth.status !== 'connecting' && store.get().positions.ts > 0, 'the first account load');
  await flush(4);
  return server;
}

/**
 * An account whose book changes: `book.positions` and `book.orders` are served as they are at
 * the moment of each request, and a cancelled order leaves the list.
 */
function liveAccount(server, book) {
  server.on('private/get_account_summary', () => SUMMARY);
  server.on('private/get_positions', () => book.positions.slice());
  server.on('private/get_open_orders_by_currency', () => book.orders.slice());
  server.on('private/cancel', (call) => {
    const id = call.body.params.order_id;
    const order = book.orders.find((o) => o.order_id === id);
    if (!order) throw new RpcError(11044, 'not_open_order');
    book.orders = book.orders.filter((o) => o !== order);
    return { ...order, order_state: 'cancelled' };
  });
  return book;
}
const cancelled = (server) => server.of('private/cancel').map((c) => c.body.params.order_id);

describe('connect', SUITE, () => {
  test('missing id or secret is refused before anything is sent', async (t) => {
    const server = setup(t, { connect: false });
    for (const [id, secret] of [['', ''], ['abc', ''], ['', 'def'], ['   ', 'def'], ['abc', '  ']]) {
      const e = await rejection(store.connect(id, secret));
      assert.equal(e.code, 'missing');
    }
    assert.equal(server.calls.length, 0);
    assert.equal(store.get().auth.status, 'none');
  });

  test('verifies the (trimmed) credentials, stores them and loads the account', async (t) => {
    const server = setup(t, { connect: false });
    account(server);
    const res = await store.connect('  unit-client-id \n', '\tunit-client-secret  ');
    assert.deepEqual(res, { kept: true, canTrade: true, canRead: true });
    assert.deepEqual(server.calls[0].body.params, { grant_type: 'client_credentials', client_id: 'unit-client-id', client_secret: 'unit-client-secret' });
    assert.deepEqual(api.loadKeys(), KEYS);
    assert.equal(store.get().auth.clientId, 'unit-client-id');

    await until(() => store.get().auth.status === 'ok', 'the first account load');
    const s = store.get();
    assert.deepEqual(s.account.summary, SUMMARY);
    assert.equal(s.account.error, null);
    assert.equal(s.positions.list.length, 1);
    assert.equal(server.count('public/auth'), 1, 'the verified grant is reused: no second sign-in');
    assert.deepEqual(server.of('private/get_account_summary')[0].body.params, { currency: 'USDC', extended: true });
    assert.deepEqual(server.of('private/get_positions')[0].body.params, { currency: 'USDC', kind: 'future' });
    assert.deepEqual(server.of('private/get_open_orders_by_currency')[0].body.params, { currency: 'USDC', kind: 'future' });
  });

  test('refused credentials: the 13004 reaches the caller and nothing is stored', async (t) => {
    const server = setup(t, { connect: false });
    const e = await rejection(store.connect('unit-client-id', 'wrong'));
    assert.equal(e.code, 13004);
    assert.equal(api.loadKeys(), null);
    assert.equal(store.get().auth.status, 'none');
    assert.equal(server.privates().length, 0);
  });

  test('what the key may do is read from the scope of the grant', async (t) => {
    const cases = [
      ['account:read trade:read_write session:rest-abc mainaccount', { canTrade: true, canRead: true }],
      ['account:read_write trade:read_write', { canTrade: true, canRead: true }],
      ['account:read trade:read', { canTrade: false, canRead: true }],
      ['trade:read_write', { canTrade: true, canRead: false }],
      ['account:read', { canTrade: false, canRead: false }],
      ['account:read trade:none', { canTrade: false, canRead: false }],
      ['', { canTrade: false, canRead: false }],
      ['block_trade:read_write wallet:read_write', { canTrade: false, canRead: false }],
    ];
    for (const [scope, want] of cases) {
      const server = setup(t, { connect: false });
      account(server);
      server.on('public/auth', () => ({ ...server.issue(), scope }));
      const res = await store.connect('unit-client-id', 'unit-client-secret');
      assert.deepEqual({ canTrade: res.canTrade, canRead: res.canRead }, want, JSON.stringify(scope));
      await flush(4);
    }
  });
});

describe('the account loop', SUITE, () => {
  test('keeps only open perpetual positions', async (t) => {
    await connectAndLoad(t, {
      positions: [
        longPosition(),
        shortPosition({ instrument_name: 'ETH_USDC-PERPETUAL' }),
        longPosition({ instrument_name: 'SOL_USDC-PERPETUAL', direction: 'zero', size: 0, size_currency: 0 }),
        longPosition({ instrument_name: 'XRP_USDC-PERPETUAL', size: 0, size_currency: 0 }),
        longPosition({ instrument_name: 'BTC_USDC-26MAR27' }),
      ],
    });
    assert.deepEqual(store.get().positions.list.map((p) => p.instrument_name), [BTC, 'ETH_USDC-PERPETUAL']);
    assert.equal(store.positionFor(store.get(), 'ETH_USDC-PERPETUAL').direction, 'sell');
    assert.equal(store.positionFor(store.get(), 'SOL_USDC-PERPETUAL'), null);
  });

  test('normalises both shapes of open order: resting limits and untriggered stop / take orders', async (t) => {
    await connectAndLoad(t, { orders: [restingLimit, stopOrder, takeOrder, { ...restingLimit, order_id: 'USDC-9', instrument_name: 'BTC_USDC-26MAR27' }] });
    const [limit, stop, take, ...rest] = store.get().orders.list;
    assert.deepEqual(rest, [], 'orders on dated futures are left out');

    assert.equal(limit.isTrigger, false);
    assert.equal(limit.kind, null);
    assert.equal(limit.limitPrice, 43000);
    assert.equal(limit.filled_amount, 0.1);
    assert.ok(Math.abs(limit.remaining - 0.2) < 1e-12);

    assert.equal(stop.isTrigger, true);
    assert.equal(stop.kind, 'sl');
    assert.equal(stop.limitPrice, null, 'the string "market_price" is not a number');
    assert.equal(stop.filled_amount, 0, 'the exchange omits filled_amount on untriggered orders');
    assert.equal(stop.remaining, 0.5);
    assert.equal(stop.trigger_price, 42000);
    assert.equal(stop.order_id, 'USDC-SLTS-45');

    assert.equal(take.isTrigger, true);
    assert.equal(take.kind, 'tp');
    assert.equal(take.remaining, 0.5);
  });

  test('a stop or take-profit this app placed is cancelled, once, when its position is gone', async (t) => {
    const server = setup(t, { connect: false });
    account(server, {
      positions: [longPosition({ instrument_name: 'ETH_USDC-PERPETUAL' })],
      orders: [
        stopOrder, // BTC: no BTC position any more -> orphan
        { ...takeOrder, instrument_name: 'ETH_USDC-PERPETUAL', order_id: 'USDC-SLTS-50' }, // still protects ETH
        { ...stopOrder, order_id: 'USDC-SLTS-51', label: 'someone-else' }, // not ours
        { ...stopOrder, order_id: 'USDC-SLTS-52', reduce_only: false }, // could open a position: leave it
        { ...restingLimit, label: 'punt-tp-looks-like-ours' }, // a resting limit, not a trigger
      ],
    });
    server.on('private/cancel', (call) => ({ order_id: call.body.params.order_id, order_state: 'cancelled' }));
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => server.count('private/cancel') >= 1, 'the orphan to be cancelled');
    await flush(8);
    assert.deepEqual(server.of('private/cancel').map((c) => c.body.params.order_id), ['USDC-SLTS-45']);
    // the loop runs again after the cancel; the same orphan (still listed) is not cancelled twice
    await until(() => server.count('private/get_positions') >= 2, 'the follow-up account load');
    await flush(8);
    assert.equal(server.count('private/cancel'), 1);
  });

  test('once a position is fully closed, the take-profit and stop-loss the app placed for it are cancelled, one by one', async (t) => {
    const ethStop = { ...stopOrder, order_id: 'USDC-SLTS-60', instrument_name: ETH, label: 'punt-sl-eth1' };
    const foreignStop = { ...stopOrder, order_id: 'USDC-SLTS-51', label: 'someone-else' };
    const book = { positions: [longPosition(), longPosition({ instrument_name: ETH })], orders: [stopOrder, takeOrder, ethStop, restingLimit, foreignStop] };
    const server = setup(t, { connect: false });
    liveAccount(server, book);
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().orders.ts > 0 && store.get().positions.ts > 0, 'the first account load');
    await advance(t, 7000);
    assert.deepEqual(cancelled(server), [], 'nothing is cancelled while the position is open');

    server.on('private/close_position', () => {
      book.positions = book.positions.filter((p) => p.instrument_name !== BTC); // the exchange closes it
      return { order: filledOrder({ direction: 'sell', amount: 0.5, filled_amount: 0.5 }), trades: [] };
    });
    await store.closePosition(longPosition(), 1);
    await until(() => server.count('private/cancel') === 2, 'the two leftovers to be cancelled');
    await advance(t, 20_000);
    assert.deepEqual(cancelled(server).sort(), ['USDC-SLTS-45', 'USDC-SLTS-46'], 'each by its own id, each once');
    for (const c of server.of('private/cancel')) assert.deepEqual(c.body.params, { order_id: c.body.params.order_id });
    assert.equal(server.count('private/cancel_all_by_instrument'), 0);
    assert.equal(server.count('private/cancel_all'), 0);
    // what is left: the stop of the ETH position that is still open, the resting limit, and the foreign stop
    assert.deepEqual(store.get().orders.list.map((o) => o.order_id).sort(), ['USDC-123', 'USDC-SLTS-51', 'USDC-SLTS-60']);
    assert.deepEqual(store.get().positions.list.map((p) => p.instrument_name), [ETH]);
  });

  test('if the close only filled in part, the position is still there and its protective orders are left alone', async (t) => {
    const book = { positions: [longPosition()], orders: [stopOrder, takeOrder] };
    const server = setup(t, { connect: false });
    liveAccount(server, book);
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().orders.ts > 0, 'the first account load');
    server.on('private/close_position', () => {
      book.positions = [longPosition({ size: 0.3, size_currency: 0.3 })];
      return { order: filledOrder({ direction: 'sell', order_state: 'cancelled', amount: 0.5, filled_amount: 0.2 }), trades: [] };
    });
    const res = await store.closePosition(longPosition(), 1);
    assert.equal(store.outcomeOf(res).complete, false);
    await advance(t, 20_000);
    assert.deepEqual(cancelled(server), []);
    assert.equal(server.count('private/cancel_all_by_instrument'), 0);
    assert.equal(store.get().orders.list.length, 2);
  });

  test('a failure to cancel the leftovers does not fail the close, and raises nothing unhandled', async (t) => {
    const book = { positions: [longPosition()], orders: [stopOrder, takeOrder] };
    const server = setup(t, { connect: false });
    liveAccount(server, book);
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().orders.ts > 0, 'the first account load');
    server.on('private/cancel', () => {
      throw new RpcError(13021, 'forbidden');
    });
    server.on('private/close_position', () => {
      book.positions = [];
      return { order: filledOrder({ direction: 'sell', amount: 0.5, filled_amount: 0.5 }), trades: [] };
    });
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    const res = await store.closePosition(longPosition(), 1);
    assert.equal(store.outcomeOf(res).complete, true);
    await until(() => server.count('private/cancel') === 2, 'the cancel attempts');
    await advance(t, 60_000, 1000);
    assert.deepEqual(unhandled, []);
    assert.deepEqual(cancelled(server).sort(), ['USDC-SLTS-45', 'USDC-SLTS-46'], 'a refusal that will not go away is not retried');
    assert.equal(store.get().auth.status, 'ok');
    assert.deepEqual(store.get().positions.list, []);
  });

  test('which orders count as leftovers: ours by label (punt-tp / punt-sl), reduce-only, trigger orders, with no position', async (t) => {
    const server = setup(t, { connect: false });
    const orphan = (id, over) => ({ ...stopOrder, order_id: id, ...over });
    account(server, {
      positions: [
        longPosition({ instrument_name: ETH }),
        longPosition({ instrument_name: 'SOL_USDC-PERPETUAL', direction: 'zero', size: 0, size_currency: 0 }), // flat: as good as gone
      ],
      orders: [
        orphan('ours-sl'),
        orphan('ours-tp', { order_type: 'take_market', label: 'punt-tp-k3x9' }),
        orphan('ours-sol', { instrument_name: 'SOL_USDC-PERPETUAL', label: 'punt-sl-flat' }),
        orphan('ours-stop-limit', { order_type: 'stop_limit', price: 41000, label: 'punt-sl-lim' }),
        orphan('held', { instrument_name: ETH }),
        orphan('no-label', { label: '' }),
        orphan('null-label', { label: null }),
        orphan('plain-punt', { label: 'punt-m3k2a9' }), // an ordinary order of ours is not a protective order
        orphan('close-label', { label: 'punt-close-m3k2a9' }),
        orphan('other-app', { label: 'xpunt-sl-1' }),
        orphan('upper', { label: 'PUNT-SL-1' }),
        orphan('not-reduce-only', { reduce_only: false }),
        orphan('no-reduce-flag', { reduce_only: undefined }),
        { ...restingLimit, order_id: 'resting-reduce', label: 'punt-sl-rest', reduce_only: true }, // open limit order, not a trigger
        orphan('dated', { instrument_name: 'BTC_USDC-26MAR27' }), // not a perpetual: not ours to manage
      ],
    });
    server.on('private/cancel', (call) => ({ order_id: call.body.params.order_id, order_state: 'cancelled' }));
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => server.count('private/cancel') >= 4, 'the leftovers to be cancelled');
    await advance(t, 20_000);
    assert.deepEqual(cancelled(server).sort(), ['ours-sl', 'ours-sol', 'ours-stop-limit', 'ours-tp']);
  });

  test('a leftover cancel that fails for a passing reason is tried again later, four times at most', async (t) => {
    const passing = [
      ['10028 too_many_requests', () => { throw new RpcError(10028, 'too_many_requests'); }],
      ['13028 temporarily_unavailable', () => { throw new RpcError(13028, 'temporarily_unavailable'); }],
      ['10040 retry', () => { throw new RpcError(10040, 'retry'); }],
      ['HTTP 429', () => htmlResponse(429, 'Too Many Requests')],
      ['a dropped connection', () => { throw new TypeError('Failed to fetch'); }],
    ];
    for (const [what, handler] of passing) {
      const server = setup(t, { connect: false });
      account(server, { positions: [], orders: [stopOrder] });
      server.on('private/cancel', handler);
      await store.connect('unit-client-id', 'unit-client-secret');
      await until(() => server.count('private/cancel') === 1, `the first attempt (${what})`);
      await advance(t, 3900, 100);
      assert.equal(server.count('private/cancel'), 1, `${what}: not again within 4 seconds, although the account was reloaded meanwhile`);
      assert.ok(server.count('private/get_positions') >= 2);
      await advance(t, 6000);
      assert.equal(server.count('private/cancel'), 2, `${what}: tried again at the first account load after the wait`);
      await advance(t, 180_000, 1000);
      assert.equal(server.count('private/cancel'), 4, `${what}: it gives up after four attempts`);
      assert.deepEqual([...new Set(cancelled(server))], ['USDC-SLTS-45']);
      assert.equal(store.get().auth.status, 'ok', what);
    }
  });

  test('...with a longer wait each time, and it stops as soon as one attempt gets through', async (t) => {
    const server = setup(t, { connect: false });
    const book = liveAccount(server, { positions: [], orders: [stopOrder] });
    let attempts = 0;
    const at = [];
    let clock = 0;
    const cancel = (call) => {
      attempts++;
      at.push(clock);
      if (attempts < 3) throw new RpcError(10028, 'too_many_requests');
      book.orders = [];
      return { order_id: call.body.params.order_id, order_state: 'cancelled' };
    };
    server.on('private/cancel', cancel);
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => attempts === 1, 'the first attempt');
    for (; clock < 120_000; clock += 500) {
      t.mock.timers.tick(500);
      await flush(6);
    }
    assert.equal(attempts, 3, 'no attempt after the one that succeeded');
    assert.ok(at[1] - at[0] >= 4000, `second attempt ${at[1] - at[0]} ms after the first`);
    assert.ok(at[2] - at[1] >= 8000, `third attempt ${at[2] - at[1]} ms after the second`);
    assert.ok(at[2] <= 30_000, 'and all of it within half a minute');
    assert.deepEqual(store.get().orders.list, []);
  });

  test('a leftover the exchange says is already gone (11044), or refuses outright, is not tried again', async (t) => {
    const final = [
      [11044, 'not_open_order'],
      [10004, 'order_not_found'],
      [10010, 'already_closed'],
      [13021, 'forbidden'],
      [-32602, 'Invalid params'],
      [11094, 'internal_server_error'],
    ];
    for (const [code, message] of final) {
      const server = setup(t, { connect: false });
      account(server, { positions: [], orders: [stopOrder, takeOrder] });
      server.on('private/cancel', () => {
        throw new RpcError(code, message);
      });
      const unhandled = [];
      const onUnhandled = (e) => unhandled.push(e);
      process.on('unhandledRejection', onUnhandled);
      await store.connect('unit-client-id', 'unit-client-secret');
      await until(() => server.count('private/cancel') === 2, `the attempts (${code})`);
      await advance(t, 120_000, 1000);
      process.off('unhandledRejection', onUnhandled);
      assert.deepEqual(cancelled(server).sort(), ['USDC-SLTS-45', 'USDC-SLTS-46'], `${code}: one attempt per order, no more`);
      assert.deepEqual(unhandled, [], String(code));
      assert.ok(server.count('private/get_positions') > 10, 'the account kept refreshing all the while');
    }
  });

  test('nothing is cancelled on a guess: if the positions could not be loaded, the orders are left alone', async (t) => {
    const server = setup(t, { connect: false });
    account(server, { positions: [], orders: [stopOrder, takeOrder] });
    server.on('private/get_positions', () => {
      throw new TypeError('Failed to fetch');
    });
    server.on('private/cancel', (call) => ({ order_id: call.body.params.order_id, order_state: 'cancelled' }));
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().orders.ts > 0, 'the orders to load');
    await advance(t, 20_000);
    assert.equal(store.get().orders.list.length, 2);
    assert.deepEqual(cancelled(server), [], 'no position list, no proof that the position is gone');
    // once the positions do load (and there are none), the leftovers go
    server.on('private/get_positions', () => []);
    await advance(t, 20_000);
    assert.deepEqual(cancelled(server).sort(), ['USDC-SLTS-45', 'USDC-SLTS-46']);
  });

  test('...and likewise nothing is cancelled when the position list loaded but the orders did not', async (t) => {
    const server = setup(t, { connect: false });
    account(server, { positions: [], orders: [stopOrder] });
    server.on('private/cancel', (call) => ({ order_id: call.body.params.order_id, order_state: 'cancelled' }));
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => server.count('private/cancel') === 1, 'the first sweep');
    // the leftover is still listed (the exchange is slow to drop it), then the order list stops loading
    server.on('private/get_open_orders_by_currency', () => {
      throw new RpcError(13028, 'temporarily_unavailable');
    });
    await advance(t, 30_000);
    assert.equal(server.count('private/cancel'), 1);
  });

  test('a new session starts the sweep afresh: a leftover skipped before is tried again after reconnecting', async (t) => {
    const server = setup(t, { connect: false });
    account(server, { positions: [], orders: [stopOrder] });
    server.on('private/cancel', () => {
      throw new RpcError(13021, 'forbidden'); // this key may not trade
    });
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => server.count('private/cancel') === 1, 'the first attempt');
    await advance(t, 30_000);
    assert.equal(server.count('private/cancel'), 1);

    store.disconnect();
    server.on('private/cancel', (call) => ({ order_id: call.body.params.order_id, order_state: 'cancelled' }));
    await store.connect('unit-client-id', 'unit-client-secret'); // now with a key that may
    await until(() => server.count('private/cancel') === 2, 'the attempt of the new session');
    assert.deepEqual(cancelled(server), ['USDC-SLTS-45', 'USDC-SLTS-45']);
  });

  test('disconnecting while a leftover is waiting for its retry: the retry never happens', async (t) => {
    const server = setup(t, { connect: false });
    account(server, { positions: [], orders: [stopOrder] });
    server.on('private/cancel', () => {
      throw new RpcError(10028, 'too_many_requests');
    });
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => server.count('private/cancel') === 1, 'the first attempt');
    await flush(6);
    store.disconnect();
    const calls = server.calls.length;
    await advance(t, 120_000, 2000);
    assert.equal(server.calls.length, calls, 'nothing at all is sent after the disconnect');
  });

  test('a key that lacks one permission (13021) stays connected and says what is missing', async (t) => {
    const server = setup(t, { connect: false });
    account(server);
    server.on('private/get_positions', () => {
      throw new RpcError(13021, 'forbidden');
    });
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().auth.status !== 'connecting', 'the first account load');
    const s = store.get();
    assert.equal(s.auth.status, 'ok', 'one answer is enough to know the key works');
    assert.equal(s.auth.error, null);
    assert.match(s.scopeError, /not allowed/i);
    assert.match(s.scopeError, /read_write/, 'it names the permission to grant');
    assert.deepEqual(s.account.summary, SUMMARY);
    assert.deepEqual(s.positions.list, []);
    assert.equal(s.positions.ts, 0, 'positions were never loaded');
    assert.ok(s.orders.ts > 0, 'the open orders were');
  });

  test('...and the session keeps polling; once the permission is granted the warning clears by itself', async (t) => {
    const server = setup(t, { connect: false });
    account(server);
    server.on('private/get_positions', () => {
      throw new RpcError(13021, 'forbidden');
    });
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().scopeError, 'the scope warning');
    await flush(6);
    const before = server.count('private/get_account_summary');
    await advance(t, 3500);
    assert.ok(server.count('private/get_account_summary') > before, 'the loop was not stopped by the 13021');
    assert.equal(store.get().auth.status, 'ok');
    assert.match(store.get().scopeError, /not allowed/i, 'still warned while the permission is missing');
    assert.equal(server.count('public/auth'), 1, 'a missing permission does not trigger a new sign-in');

    server.on('private/get_positions', () => [longPosition()]); // the person fixed the key on Deribit
    await advance(t, 3500);
    assert.equal(store.get().scopeError, null);
    assert.equal(store.get().positions.list.length, 1);
    assert.equal(store.get().auth.status, 'ok');
  });

  test('a key with none of the permissions (13021 on every call) is not signed out or marked refused', async (t) => {
    const server = setup(t, { connect: false });
    for (const m of ['private/get_account_summary', 'private/get_positions', 'private/get_open_orders_by_currency']) {
      server.on(m, () => {
        throw new RpcError(13021, 'forbidden', { reason: 'scope' });
      });
    }
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().scopeError, 'the scope warning');
    let s = store.get();
    assert.notEqual(s.auth.status, 'error', 'a scope problem is not a refused key');
    assert.notEqual(s.auth.status, 'none');
    assert.equal(s.auth.error, null);
    assert.equal(s.auth.clientId, 'unit-client-id');
    assert.match(s.scopeError, /not allowed/i);
    assert.match(s.account.error, /not allowed/i);
    assert.deepEqual(api.loadKeys(), KEYS, 'the key is kept');
    const calls = server.privates().length;
    await advance(t, 60_000, 1000);
    assert.ok(server.privates().length > calls, 'the account is still being polled');

    account(server); // permissions granted
    await advance(t, 60_000, 1000);
    s = store.get();
    assert.equal(s.auth.status, 'ok');
    assert.equal(s.scopeError, null);
    assert.equal(s.account.error, null);
    assert.deepEqual(s.account.summary, SUMMARY);
  });

  test('scopeError is about permissions only: other partial failures leave it empty', async (t) => {
    const server = setup(t, { connect: false });
    account(server);
    server.on('private/get_open_orders_by_currency', () => {
      throw new RpcError(13028, 'temporarily_unavailable');
    });
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().auth.status !== 'connecting' && store.get().positions.ts > 0, 'the first account load');
    assert.equal(store.get().scopeError, null);
    assert.equal(store.get().auth.status, 'ok');
    assert.deepEqual(store.get().account.summary, SUMMARY);
    assert.equal(store.get().account.error, null, 'the summary itself loaded');
  });

  test('a refused key (13004 on every call) flips the account to an error state and stops polling', async (t) => {
    const server = setup(t, { connect: false });
    for (const m of ['private/get_account_summary', 'private/get_positions', 'private/get_open_orders_by_currency']) {
      server.on(m, () => {
        throw new RpcError(13004, 'invalid_credentials');
      });
    }
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().auth.status === 'error', 'the auth error');
    assert.match(store.get().auth.error, /credential/i);
    const calls = server.calls.length;
    t.mock.timers.tick(60_000);
    await flush(6);
    assert.equal(server.calls.length, calls, 'no more polling with a refused key');
  });

  test('each of the four "key refused" codes stops the loop, even when only one of the three calls reports it', async (t) => {
    const cases = [
      [10000, 'authorization_required', /connect again/i],
      [13004, 'invalid_credentials', /credential/i],
      [13009, 'unauthorized', /connect again/i],
      [14071, 'api_key_expired', /expired/i],
    ];
    for (const [code, message, text] of cases) {
      const server = setup(t, { connect: false });
      account(server);
      server.on('private/get_open_orders_by_currency', () => {
        throw new RpcError(code, message);
      });
      await store.connect('unit-client-id', 'unit-client-secret');
      await until(() => store.get().auth.status === 'error', `the auth error for ${code}`);
      assert.match(store.get().auth.error, text, String(code));
      assert.equal(store.get().auth.clientId, 'unit-client-id', 'the screen can still say which key it was');
      assert.deepEqual(api.loadKeys(), KEYS, 'the keys are kept so that "Try again" can use them');
      await flush(6);
      const calls = server.calls.length;
      await advance(t, 60_000, 2000);
      assert.equal(server.calls.length, calls, `${code}: no more polling with a refused key`);
    }
  });

  test('nothing else stops the loop: busy, rate-limited, forbidden, broken or unreachable, it keeps trying', async (t) => {
    const failures = [
      ['13021 forbidden', () => { throw new RpcError(13021, 'forbidden'); }],
      ['13028 temporarily_unavailable', () => { throw new RpcError(13028, 'temporarily_unavailable'); }],
      ['10028 too_many_requests', () => { throw new RpcError(10028, 'too_many_requests'); }],
      ['11051 system_maintenance', () => { throw new RpcError(11051, 'system_maintenance'); }],
      ['11094 internal_server_error', () => { throw new RpcError(11094, 'internal_server_error'); }],
      ['-32602 Invalid params', () => { throw new RpcError(-32602, 'Invalid params'); }],
      ['a 502 page', () => htmlResponse(502)],
      ['HTTP 429', () => htmlResponse(429, 'Too Many Requests')],
      ['no network', () => { throw new TypeError('Failed to fetch'); }],
    ];
    for (const [what, handler] of failures) {
      const server = await connectAndLoad(t, {});
      for (const m of ['private/get_account_summary', 'private/get_positions', 'private/get_open_orders_by_currency']) server.on(m, handler);
      const before = server.count('private/get_positions');
      await advance(t, 120_000, 1000);
      const s = store.get();
      assert.equal(s.auth.status, 'ok', `${what}: the session is still connected`);
      assert.equal(s.auth.error, null, what);
      assert.deepEqual(s.account.summary, SUMMARY, `${what}: the last good numbers stay on screen`);
      assert.equal(s.positions.list.length, 1, what);
      assert.equal(typeof s.account.error, 'string', `${what}: the trouble is reported`);
      const tries = server.count('private/get_positions') - before;
      assert.ok(tries >= 3, `${what}: only ${tries} attempts in two minutes`);
      assert.ok(tries <= 20, `${what}: ${tries} attempts in two minutes is hammering a struggling exchange (it should back off)`);
      // and it recovers by itself
      account(server);
      await advance(t, 60_000, 1000);
      assert.equal(store.get().account.error, null, `${what}: recovered`);
    }
  });

  test('connected, but the very first account load gets no answer: still "connecting", never "ok" on no evidence', async (t) => {
    const server = setup(t, { connect: false });
    for (const m of ['private/get_account_summary', 'private/get_positions', 'private/get_open_orders_by_currency']) {
      server.on(m, () => {
        throw new TypeError('Failed to fetch');
      });
    }
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().account.error, 'the failed first load');
    let s = store.get();
    assert.equal(s.auth.status, 'connecting', 'no answer yet says the key works');
    assert.equal(s.auth.error, null);
    assert.match(s.account.error, /no connection/i);
    assert.equal(s.account.summary, null);
    assert.equal(s.scopeError, null);
    // one answer out of three is enough
    server.on('private/get_positions', () => [longPosition()]);
    await advance(t, 30_000, 1000);
    s = store.get();
    assert.equal(s.auth.status, 'ok');
    assert.equal(s.positions.list.length, 1);
    assert.equal(s.account.summary, null, 'the summary is still missing...');
    assert.match(s.account.error, /no connection/i, '...and that is still reported');
  });

  test('a network blip keeps the account connected and the last good numbers on screen', async (t) => {
    const server = await connectAndLoad(t, {});
    assert.equal(store.get().auth.status, 'ok');
    for (const m of ['private/get_account_summary', 'private/get_positions', 'private/get_open_orders_by_currency']) {
      server.on(m, () => {
        throw new TypeError('Failed to fetch');
      });
    }
    const before = server.count('private/get_positions');
    store.refreshAccount();
    await until(() => server.count('private/get_positions') > before && store.get().account.error, 'the failed refresh');
    const s = store.get();
    assert.equal(s.auth.status, 'ok');
    assert.deepEqual(s.account.summary, SUMMARY, 'the summary is not blanked');
    assert.equal(s.positions.list.length, 1);
    assert.match(s.account.error, /no connection/i);
  });

  // Answers to requests made with the PREVIOUS credentials are dropped as "stale", refusals included.
  // A late 13009 passed on as an auth failure would stop the loop that connect() has just restarted
  // and mark the freshly accepted key as "Your session ended".
  test('reconnecting while old requests are still in the air: their late 13009s do not knock out the new session', async (t) => {
    const server = setup(t, { connect: false });
    account(server);
    // first sign-in: the token it returns dies at once (as if revoked), so the first account load gets 13009s
    server.on(
      'public/auth',
      () => {
        const grant = server.issue();
        server.expireAccess();
        return grant;
      },
      () => server.issue(),
    );
    const late = deferred();
    server.hold((call) => (call.method.startsWith('private/') && call.bearer === 'access-1' ? late.promise : null));
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => server.privates().length === 3, 'the first account load to be sent');

    // the person connects again (same key) before those answers arrive; this grant is good
    await store.connect('unit-client-id', 'unit-client-secret');
    late.resolve(); // now the three 13009s for the old token land
    await flush(30); // ample turns for the late answers and the follow-up account load

    const s = store.get();
    assert.equal(s.auth.status, 'ok', `auth is "${s.auth.status}" (${s.auth.error})`);
    assert.equal(s.auth.error, null);
    assert.deepEqual(s.account.summary, SUMMARY);
    assert.equal(server.count('public/auth'), 2, 'the late refusals did not trigger a token refresh either');
    // the loop is alive
    const loads = server.count('private/get_positions');
    await advance(t, 3500);
    assert.ok(server.count('private/get_positions') > loads);
  });

  test('answers for a session that ended meanwhile are ignored: nothing of the old account reappears after a disconnect', async (t) => {
    const server = await connectAndLoad(t, { orders: [restingLimit] });
    const gate = deferred();
    let held = 0;
    server.hold((call) => (call.method.startsWith('private/get_') ? (held++, gate.promise) : null));
    store.refreshAccount();
    await until(() => held === 3, 'the refresh to be in flight');
    store.disconnect(); // the person disconnects while the three answers are on their way
    gate.resolve();
    await flush(20);
    const s = store.get();
    assert.deepEqual(s.auth, { status: 'none', clientId: '', error: null });
    assert.equal(s.account.summary, null);
    assert.equal(s.account.error, null);
    assert.deepEqual(s.positions, { list: [], ts: 0 });
    assert.deepEqual(s.orders, { list: [], ts: 0 });
    assert.equal(s.scopeError, null);
    const calls = server.calls.length;
    await advance(t, 30_000, 2000);
    assert.equal(server.calls.length, calls, 'and the loop stays stopped');
  });

  test('a sign-in for the old key that is refused after another key was connected does not touch the new session', async (t) => {
    const server = setup(t, { connect: false });
    account(server);
    // the app starts with a stored key whose secret is wrong; its first sign-in is slow to be refused
    api.saveKeys({ clientId: 'unit-client-id', clientSecret: 'mistyped' });
    const gate = deferred();
    let first = true;
    server.hold((call) => {
      if (call.method !== 'public/auth' || !first) return null;
      first = false;
      return gate.promise;
    });
    store.retryAuth();
    await until(() => server.count('public/auth') === 1, 'the first sign-in to be sent');
    assert.equal(store.get().auth.status, 'connecting');

    // meanwhile the person pastes the right secret and connects
    await store.connect('unit-client-id', 'unit-client-secret');
    gate.resolve(); // the 13004 for the mistyped secret lands now
    await until(() => store.get().account.summary, 'the account of the new key');
    await flush(10);
    const s = store.get();
    assert.equal(s.auth.status, 'ok', `auth is "${s.auth.status}" (${s.auth.error})`);
    assert.equal(s.auth.error, null);
    assert.deepEqual(s.account.summary, SUMMARY);
    const loads = server.count('private/get_positions');
    await advance(t, 3500);
    assert.ok(server.count('private/get_positions') > loads, 'the loop of the new session is running');
  });

  test('the stored key vanishing (cleared in another tab) is a sign-out, not an error', async (t) => {
    const server = await connectAndLoad(t, { orders: [restingLimit] });
    store.set({ trades: { ...EMPTY_TRADES, status: 'ready', list: [fill(1)] } });
    storage.clear(); // signed out elsewhere
    server.expireAccess(); // ...and the token in hand needs renewing, which takes the key
    const auths = server.count('public/auth');
    store.refreshAccount();
    await until(() => store.get().auth.status === 'none', 'the sign-out');
    const s = store.get();
    assert.deepEqual(s.auth, { status: 'none', clientId: '', error: null }, 'no error is shown: the person signed out');
    assert.equal(s.account.summary, null);
    assert.equal(s.account.error, null);
    assert.deepEqual(s.positions, { list: [], ts: 0 });
    assert.deepEqual(s.orders, { list: [], ts: 0 });
    assert.deepEqual(s.trades.list, []);
    assert.equal(s.trades.status, 'idle');
    assert.equal(s.scopeError, null);
    assert.equal(server.count('public/auth'), auths, 'there was no key to sign in with');
    await flush(6);
    const calls = server.calls.length;
    await advance(t, 60_000, 2000);
    assert.equal(server.calls.length, calls, 'polling has stopped');
    // Try again has nothing to try with...
    store.retryAuth();
    await flush(6);
    assert.equal(store.get().auth.status, 'none');
    assert.equal(server.calls.length, calls);
    // ...and connecting afresh works as on day one
    account(server);
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().auth.status === 'ok', 'the new session');
    assert.deepEqual(store.get().account.summary, SUMMARY);
  });

  test('while the token in hand is still good, a vanished key is not noticed and nothing breaks', async (t) => {
    const server = await connectAndLoad(t, {});
    storage.clear();
    const loads = server.count('private/get_positions');
    await advance(t, 7000);
    assert.ok(server.count('private/get_positions') > loads);
    assert.equal(store.get().auth.status, 'ok');
    assert.deepEqual(store.get().account.summary, SUMMARY);
  });

  test('retryAuth after a refused key starts over: connecting, then ok once the key works again', async (t) => {
    const server = setup(t, { connect: false });
    for (const m of ['private/get_account_summary', 'private/get_positions', 'private/get_open_orders_by_currency']) {
      server.on(m, () => {
        throw new RpcError(13004, 'invalid_credentials');
      });
    }
    await store.connect('unit-client-id', 'unit-client-secret');
    await until(() => store.get().auth.status === 'error', 'the auth error');
    account(server);
    store.retryAuth();
    assert.deepEqual(store.get().auth, { status: 'connecting', clientId: 'unit-client-id', error: null });
    await until(() => store.get().auth.status === 'ok', 'the retry');
    assert.deepEqual(store.get().account.summary, SUMMARY);
  });

  test('disconnect clears the account, forgets the keys and stops polling', async (t) => {
    const server = await connectAndLoad(t, { orders: [restingLimit] });
    store.disconnect();
    const s = store.get();
    assert.deepEqual(s.auth, { status: 'none', clientId: '', error: null });
    assert.equal(s.account.summary, null);
    assert.deepEqual(s.positions.list, []);
    assert.deepEqual(s.orders.list, []);
    assert.deepEqual(s.trades.list, []);
    assert.equal(s.scopeError, null);
    assert.equal(api.loadKeys(), null);
    const calls = server.calls.length;
    t.mock.timers.tick(60_000);
    await flush(6);
    assert.equal(server.calls.length, calls);
  });

  test('an order makes the account refresh at once', async (t) => {
    const server = await connectAndLoad(t, {});
    server.on('private/buy', () => ({ order: filledOrder(), trades: [] }));
    const before = server.count('private/get_positions');
    await store.placeOrder({ instrumentName: BTC, side: 'buy', amount: 0.01 });
    await until(() => server.count('private/get_positions') > before, 'the account refresh after the order');
  });
});
