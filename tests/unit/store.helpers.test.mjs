// js/lib/store.js: the pure helpers that turn exchange answers into what the
// screens show (sizeOf, outcomeOf, accountView, livePosition, priceOf,
// positionFor, amountFor, shallowEqual). No network, no timers.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs, fixture, rng } from './helpers/env.mjs';
import { amountForNotional } from '../../js/lib/format.js';

installBrowserStubs();
const store = await import('../../js/lib/store.js');
const { sizeOf, outcomeOf, accountView, livePosition, priceOf, positionFor, amountFor, shallowEqual } = store;

const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
const assertNear = (a, b, msg) => assert.ok(near(a, b), `${msg || 'values differ'}: ${a} vs ${b}`);

// ---- shapes taken from the Deribit API documentation ----------------------

function summary(over = {}) {
  return {
    currency: 'USDC',
    equity: 10000,
    balance: 9950,
    available_funds: 8000,
    available_withdrawal_funds: 8000,
    initial_margin: 2000,
    maintenance_margin: 1200,
    margin_balance: 10000,
    total_pl: 50,
    session_upl: 30,
    session_rpl: 20,
    margin_model: 'segregated_sm',
    cross_collateral_enabled: false,
    portfolio_margining_enabled: false,
    ...over,
  };
}

function position(over = {}) {
  return {
    instrument_name: 'BTC_USDC-PERPETUAL',
    kind: 'future',
    direction: 'buy',
    size: 0.5,
    size_currency: 0.5,
    average_price: 60000,
    mark_price: 61000,
    index_price: 61010,
    floating_profit_loss: 120,
    total_profit_loss: 500,
    realized_profit_loss: 0,
    realized_funding: 0,
    settlement_price: 60760,
    initial_margin: 610,
    maintenance_margin: 305,
    leverage: 50,
    open_orders_margin: 0,
    interest_value: 0,
    estimated_liquidation_price: null,
    ...over,
  };
}

const short = (over = {}) => position({ direction: 'sell', size: -0.5, size_currency: -0.5, total_profit_loss: -500, floating_profit_loss: -120, ...over });

/** When the positions (and the account summary) of `state()` were loaded, and moments either side of it. */
const SNAPSHOT_AT = 1_797_588_860_000;
const BEFORE = SNAPSHOT_AT - 1500;
const AFTER = SNAPSHOT_AT + 400;

function state({ summary: s = summary(), tickers = {}, summaries = {}, ts = SNAPSHOT_AT } = {}) {
  return { tickers, summaries: { byName: summaries }, account: { summary: s, ts }, positions: { list: [], ts } };
}

function trade(over = {}) {
  return {
    trade_id: 'USDC-777',
    trade_seq: 5,
    instrument_name: 'BTC_USDC-PERPETUAL',
    direction: 'buy',
    amount: 0.1,
    price: 61000,
    fee: 3.05,
    fee_currency: 'USDC',
    profit_loss: 0,
    timestamp: 1797588857523,
    order_id: 'USDC-123',
    order_type: 'market',
    state: 'filled',
    liquidity: 'T',
    mark_price: 61000,
    index_price: 61010,
    reduce_only: false,
    label: 'punt-abc',
    ...over,
  };
}

function order(over = {}) {
  return {
    order_id: 'USDC-123',
    order_state: 'filled',
    order_type: 'market',
    direction: 'buy',
    amount: 0.1,
    filled_amount: 0.1,
    price: 61500,
    average_price: 61000,
    instrument_name: 'BTC_USDC-PERPETUAL',
    label: 'punt-abc',
    reduce_only: false,
    time_in_force: 'good_til_cancelled',
    creation_timestamp: 1797588857523,
    last_update_timestamp: 1797588857523,
    api: true,
    ...over,
  };
}

// ---------------------------------------------------------------------------

describe('sizeOf', () => {
  test('is the base-coin size, always positive', () => {
    assert.equal(sizeOf({ size: 0.5, size_currency: 0.5 }), 0.5);
    assert.equal(sizeOf({ size: -0.5, size_currency: -0.5 }), 0.5);
    assert.equal(sizeOf({ size: -13376, size_currency: -13376 }), 13376);
  });

  test('prefers size_currency when the two differ (inverse-style reporting)', () => {
    assert.equal(sizeOf({ size: 100, size_currency: 0.002 }), 0.002);
    assert.equal(sizeOf({ size: -100, size_currency: -0.002 }), 0.002);
  });

  test('falls back to size when size_currency is missing or zero', () => {
    assert.equal(sizeOf({ size: 3 }), 3);
    assert.equal(sizeOf({ size: -3 }), 3);
    assert.equal(sizeOf({ size: -3, size_currency: null }), 3);
    assert.equal(sizeOf({ size: -3, size_currency: undefined }), 3);
    assert.equal(sizeOf({ size: 3, size_currency: 0 }), 3);
  });

  test('a flat or empty position is 0, never -0 or NaN', () => {
    for (const p of [{}, { size: 0 }, { size: -0 }, { size: 0, size_currency: 0 }, { size: null, size_currency: null }, { size_currency: -0 }]) {
      assert.ok(Object.is(sizeOf(p), 0), JSON.stringify(p) + ' -> ' + sizeOf(p));
    }
  });
});

describe('outcomeOf', () => {
  test('a market order that filled completely', () => {
    const result = { order: order(), trades: [trade()] };
    const out = outcomeOf(result);
    assert.equal(out.filled, 0.1);
    assert.equal(out.amount, 0.1);
    assert.equal(out.avg, 61000);
    assert.equal(out.complete, true);
    assert.equal(out.resting, false);
    assert.equal(out.fee, 3.05);
    assert.equal(out.pnl, 0);
    assert.equal(out.order, result.order);
    assert.equal(out.trades, result.trades);
  });

  test('a limit order that filled in part and rests for the remainder', () => {
    const out = outcomeOf({
      order: order({ order_type: 'limit', order_state: 'open', amount: 1, filled_amount: 0.4, price: 60900, average_price: 60895.5 }),
      trades: [trade({ amount: 0.1, price: 60880 }), trade({ amount: 0.3, price: 60900.67, trade_id: 'USDC-778' })],
    });
    assert.equal(out.filled, 0.4);
    assert.equal(out.amount, 1);
    assert.equal(out.complete, false);
    assert.equal(out.resting, true);
    assert.equal(out.avg, 60895.5); // the exchange's own average wins over the one derived from trades
    assert.equal(out.limitPrice, 60900);
  });

  test('a limit order that rests untouched', () => {
    const out = outcomeOf({ order: order({ order_type: 'limit', order_state: 'open', amount: 0.2, filled_amount: 0, price: 59000, average_price: 0 }), trades: [] });
    assert.equal(out.filled, 0);
    assert.equal(out.amount, 0.2);
    assert.equal(out.avg, null);
    assert.equal(out.complete, false);
    assert.equal(out.resting, true);
    assert.equal(out.limitPrice, 59000);
  });

  test('a market order that filled in part and had the rest cancelled', () => {
    const out = outcomeOf({
      order: order({ order_state: 'cancelled', amount: 1, filled_amount: 0.4, average_price: 61020 }),
      trades: [trade({ amount: 0.4, price: 61020, fee: 12.2 })],
    });
    assert.equal(out.filled, 0.4);
    assert.equal(out.amount, 1);
    assert.equal(out.complete, false);
    assert.equal(out.resting, false);
    assert.equal(out.avg, 61020);
    assert.equal(out.fee, 12.2);
  });

  test('a market order that met no liquidity: success, cancelled, nothing traded', () => {
    const out = outcomeOf({ order: order({ order_state: 'cancelled', amount: 0.1, filled_amount: 0, average_price: 0, price: 'market_price' }), trades: [] });
    assert.equal(out.filled, 0);
    assert.equal(out.amount, 0.1);
    assert.equal(out.avg, null);
    assert.equal(out.complete, false);
    assert.equal(out.resting, false);
    assert.equal(out.limitPrice, null);
    assert.equal(out.pnl, 0);
    assert.equal(out.fee, 0);
  });

  test('an untriggered stop or take-profit: price is the STRING "market_price" and nothing has filled', () => {
    const stop = {
      order_id: 'USDC-SLTS-45',
      order_state: 'untriggered',
      order_type: 'stop_market',
      direction: 'sell',
      amount: 0.5,
      price: 'market_price',
      trigger: 'mark_price',
      trigger_price: 58000,
      triggered: false,
      reduce_only: true,
      instrument_name: 'BTC_USDC-PERPETUAL',
      label: 'punt-sl-abc',
    };
    const out = outcomeOf({ order: stop, trades: [] });
    assert.equal(out.limitPrice, null, 'the string "market_price" is not a limit price');
    assert.equal(out.filled, 0);
    assert.equal(out.amount, 0.5);
    assert.equal(out.avg, null);
    assert.equal(out.resting, true);
    assert.equal(out.complete, false);
    for (const k of ['filled', 'amount', 'pnl', 'fee']) assert.ok(Number.isFinite(out[k]), `${k} is ${out[k]}`);
  });

  test('only trades, no order object: everything is derived from the trades', () => {
    const out = outcomeOf({ trades: [trade({ amount: 0.1, price: 100, fee: 0.01, profit_loss: 1 }), trade({ amount: 0.3, price: 104, fee: 0.03, profit_loss: -0.25 })] });
    assertNear(out.filled, 0.4);
    assertNear(out.amount, 0.4);
    assertNear(out.avg, 103); // (0.1 * 100 + 0.3 * 104) / 0.4
    assert.equal(out.complete, true);
    assert.equal(out.resting, false);
    assert.equal(out.limitPrice, null);
    assertNear(out.pnl, 0.75);
    assertNear(out.fee, 0.04);
    assert.deepEqual(out.order, {});
  });

  test('the average price falls back to the trades when the order has none', () => {
    const trades = [trade({ amount: 0.2, price: 61000 }), trade({ amount: 0.6, price: 61200 })];
    for (const average_price of [0, null, undefined]) {
      const out = outcomeOf({ order: order({ amount: 0.8, filled_amount: 0.8, average_price }), trades });
      assertNear(out.avg, 61150, `average_price ${average_price}`); // volume weighted
    }
    const noField = order({ amount: 0.8, filled_amount: 0.8 });
    delete noField.average_price;
    assertNear(outcomeOf({ order: noField, trades }).avg, 61150);
  });

  test('the average is volume weighted, not a plain mean of prices', () => {
    const out = outcomeOf({ trades: [trade({ amount: 9, price: 100 }), trade({ amount: 1, price: 200 })] });
    assertNear(out.avg, 110);
  });

  test('filled falls back to the traded amount when the order omits filled_amount', () => {
    const o = order({ amount: 0.3 });
    delete o.filled_amount;
    const out = outcomeOf({ order: o, trades: [trade({ amount: 0.1 }), trade({ amount: 0.2 })] });
    assertNear(out.filled, 0.3);
    assert.equal(out.complete, true, '0.1 + 0.2 must count as a complete fill of 0.3');
  });

  test('profit and fees are summed over every trade, missing fields count as nothing', () => {
    const out = outcomeOf({
      order: order({ direction: 'sell', amount: 0.5, filled_amount: 0.5, reduce_only: true }),
      trades: [
        trade({ amount: 0.2, profit_loss: 120.5, fee: 6.1 }),
        trade({ amount: 0.2, profit_loss: -20.25, fee: 6.1 }),
        trade({ amount: 0.1, profit_loss: undefined, fee: undefined }),
        { amount: 0, price: 0 },
      ],
    });
    assertNear(out.pnl, 100.25);
    assertNear(out.fee, 12.2);
  });

  test('a maker rebate (negative fee) is kept as it is', () => {
    const out = outcomeOf({ order: order(), trades: [trade({ fee: -0.5 }), trade({ fee: 0.2 })] });
    assertNear(out.fee, -0.3);
  });

  test('float noise in the fill does not make a complete order look partial', () => {
    assert.equal(outcomeOf({ order: order({ amount: 0.3, filled_amount: 0.1 + 0.2 }), trades: [] }).complete, true);
    assert.equal(outcomeOf({ order: order({ amount: 0.3, filled_amount: 0.3 - 1e-15 }), trades: [] }).complete, true);
    assert.equal(outcomeOf({ order: order({ amount: 0.3, filled_amount: 0.2999 }), trades: [] }).complete, false);
    assert.equal(outcomeOf({ order: order({ amount: 0.0002, filled_amount: 0.0001 }), trades: [] }).complete, false);
  });

  test('resting only for open and untriggered orders', () => {
    for (const [order_state, resting] of [['open', true], ['untriggered', true], ['filled', false], ['cancelled', false], ['rejected', false], ['triggered', false]]) {
      assert.equal(outcomeOf({ order: order({ order_state }), trades: [] }).resting, resting, order_state);
    }
  });

  test('nothing at all: zeros, not a crash', () => {
    for (const nothing of [null, undefined, {}, { order: null, trades: null }, { order: {}, trades: [] }]) {
      const out = outcomeOf(nothing);
      assert.equal(out.filled, 0);
      assert.equal(out.amount, 0);
      assert.equal(out.avg, null);
      assert.equal(out.complete, false);
      assert.equal(out.resting, false);
      assert.equal(out.limitPrice, null);
      assert.equal(out.pnl, 0);
      assert.equal(out.fee, 0);
      assert.deepEqual(out.trades, []);
    }
  });

  test('a close_position answer: the whole position sold, with its realised profit', () => {
    const out = outcomeOf({
      order: order({ direction: 'sell', amount: 0.5, filled_amount: 0.5, average_price: 61990.4, reduce_only: true }),
      trades: [trade({ direction: 'sell', amount: 0.3, price: 61991, profit_loss: 597.3, fee: 9.3 }), trade({ direction: 'sell', amount: 0.2, price: 61989.5, profit_loss: 397.9, fee: 6.2 })],
    });
    assert.equal(out.complete, true);
    assert.equal(out.filled, 0.5);
    assert.equal(out.avg, 61990.4);
    assertNear(out.pnl, 995.2);
    assertNear(out.fee, 15.5);
  });
});

describe('accountView', () => {
  test('no summary, no view', () => {
    assert.equal(accountView(null), null);
    assert.equal(accountView(undefined), null);
  });

  test('a segregated account reads straight from the USDC summary', () => {
    const v = accountView(summary());
    assert.equal(v.value, 10000);
    assert.equal(v.cash, 9950);
    assert.equal(v.free, 8000);
    assert.equal(v.marginBalance, 10000);
    assert.equal(v.initialMargin, 2000);
    assert.equal(v.maintenanceMargin, 1200);
    assertNear(v.used, 0.2);
    assertNear(v.health, 0.12);
    assert.equal(v.cross, false);
    assert.equal(v.model, 'segregated_sm');
    assert.equal(v.funded, true);
  });

  test('a segregated account ignores total_equity_usd even if the field is present', () => {
    assert.equal(accountView(summary({ total_equity_usd: 99999 })).value, 10000);
  });

  test('with cross collateral the account value is the USD total, not the USDC leg', () => {
    const v = accountView(summary({ cross_collateral_enabled: true, margin_model: 'cross_sm', equity: 1500, total_equity_usd: 48250.75 }));
    assert.equal(v.cross, true);
    assert.equal(v.model, 'cross_sm');
    assert.equal(v.value, 48250.75);
    assert.equal(v.cash, 9950);
  });

  test('with cross collateral but no USD total, it falls back to the USDC equity', () => {
    assert.equal(accountView(summary({ cross_collateral_enabled: true, equity: 1500 })).value, 1500);
    assert.equal(accountView(summary({ cross_collateral_enabled: true, equity: 1500, total_equity_usd: null })).value, 1500);
    assert.equal(accountView(summary({ cross_collateral_enabled: true, equity: 1500, total_equity_usd: 0 })).value, 0);
  });

  test('margin balance falls back to equity when the field is missing', () => {
    const s = summary({ equity: 4000, initial_margin: 1000 });
    delete s.margin_balance;
    const v = accountView(s);
    assert.equal(v.marginBalance, 4000);
    assertNear(v.used, 0.25);
  });

  test('a zero margin balance: nothing used, no division by zero', () => {
    const v = accountView(summary({ equity: 0, balance: 0, available_funds: 0, margin_balance: 0, initial_margin: 0, maintenance_margin: 0 }));
    assert.equal(v.used, 0);
    assert.equal(v.health, 0);
    assert.equal(v.funded, false);
    assert.equal(v.value, 0);
  });

  test('a zero margin balance with margin still required does not produce Infinity or NaN', () => {
    const v = accountView(summary({ margin_balance: 0, initial_margin: 50, maintenance_margin: 25, available_funds: 0 }));
    assert.equal(v.used, 0);
    assert.equal(v.health, 0);
  });

  test('used margin is clamped to 0..1', () => {
    assert.equal(accountView(summary({ margin_balance: 100, initial_margin: 150 })).used, 1);
    assert.equal(accountView(summary({ margin_balance: 100, initial_margin: 100 })).used, 1);
    assert.equal(accountView(summary({ margin_balance: 100, initial_margin: 0 })).used, 0);
    assert.equal(accountView(summary({ margin_balance: 100, initial_margin: -5 })).used, 0);
    assert.equal(accountView(summary({ margin_balance: -100, initial_margin: 50 })).used, 0);
    assertNear(accountView(summary({ margin_balance: 100, initial_margin: 37.5 })).used, 0.375);
  });

  test('used margin stays in 0..1 for any finite numbers', () => {
    const rand = rng(501);
    for (let n = 0; n < 5000; n++) {
      const mb = (rand() - 0.2) * 10 ** Math.floor(rand() * 8);
      const im = (rand() - 0.1) * 10 ** Math.floor(rand() * 8);
      const v = accountView(summary({ margin_balance: mb, initial_margin: im, maintenance_margin: im / 2 }));
      assert.ok(v.used >= 0 && v.used <= 1, `margin balance ${mb}, initial margin ${im} -> used ${v.used}`);
      assert.ok(Number.isFinite(v.health), `health ${v.health}`);
      if (mb > 0 && im > 0 && im < mb) assertNear(v.used, im / mb);
    }
  });

  test('funded when there is anything to trade with', () => {
    assert.equal(accountView(summary({ available_funds: 5, margin_balance: 0 })).funded, true);
    assert.equal(accountView(summary({ available_funds: 0, margin_balance: 5 })).funded, true);
    assert.equal(accountView(summary({ available_funds: 0, margin_balance: 0 })).funded, false);
    assert.equal(accountView(summary({ available_funds: -3, margin_balance: -3 })).funded, false);
  });

  test('a missing margin model is an empty string', () => {
    const s = summary();
    delete s.margin_model;
    assert.equal(accountView(s).model, '');
  });
});

describe('priceOf and positionFor', () => {
  const name = 'BTC_USDC-PERPETUAL';

  test('the streamed ticker wins over the list summary', () => {
    const s = state({ tickers: { [name]: { mark_price: 62000 } }, summaries: { [name]: { mark_price: 61500 } } });
    assert.equal(priceOf(s, name), 62000);
  });

  test('the list summary is used when there is no ticker, or the ticker has no mark', () => {
    assert.equal(priceOf(state({ summaries: { [name]: { mark_price: 61500 } } }), name), 61500);
    assert.equal(priceOf(state({ tickers: { [name]: { mark_price: null } }, summaries: { [name]: { mark_price: 61500 } } }), name), 61500);
    assert.equal(priceOf(state({ tickers: { [name]: {} }, summaries: { [name]: { mark_price: 61500 } } }), name), 61500);
  });

  test('no price known is null', () => {
    assert.equal(priceOf(state(), name), null);
    assert.equal(priceOf(state({ tickers: { 'ETH_USDC-PERPETUAL': { mark_price: 1 } } }), name), null);
  });

  test('a mark price of 0 is still a price', () => {
    assert.equal(priceOf(state({ tickers: { [name]: { mark_price: 0 } }, summaries: { [name]: { mark_price: 5 } } }), name), 0);
  });

  test('works on the real fixtures', () => {
    const ticker = fixture('ticker_BTC_USDC-PERPETUAL.json').result;
    const rows = Object.fromEntries(fixture('book_summary_usdc_future.json').result.map((r) => [r.instrument_name, r]));
    assert.equal(priceOf(state({ tickers: { [name]: ticker }, summaries: rows }), name), ticker.mark_price);
    assert.equal(priceOf(state({ summaries: rows }), name), rows[name].mark_price);
    assert.equal(priceOf(state({ summaries: rows }), 'ETH_USDC-PERPETUAL'), rows['ETH_USDC-PERPETUAL'].mark_price);
  });

  test('positionFor finds the position of an instrument, or null', () => {
    const btc = position();
    const eth = position({ instrument_name: 'ETH_USDC-PERPETUAL' });
    const s = { positions: { list: [btc, eth] } };
    assert.equal(positionFor(s, 'ETH_USDC-PERPETUAL'), eth);
    assert.equal(positionFor(s, name), btc);
    assert.equal(positionFor(s, 'SOL_USDC-PERPETUAL'), null);
    assert.equal(positionFor({ positions: { list: [] } }, name), null);
  });
});

describe('livePosition', () => {
  const name = 'BTC_USDC-PERPETUAL';
  /** A streamed ticker as the store keeps it: `at` is the local time it was received. */
  const ticker = (mark, at = AFTER) => ({ instrument_name: name, mark_price: mark, timestamp: at - 80, at });
  /** A mark streamed AFTER the position snapshot was taken. */
  const withMark = (mark, s) => state({ summary: s === undefined ? summary() : s, tickers: { [name]: ticker(mark, AFTER) } });
  /** A mark received BEFORE the snapshot: the snapshot already accounts for it (and for whatever came after). */
  const withStaleMark = (mark, at = BEFORE) => state({ tickers: { [name]: ticker(mark, at) } });

  test('a long with no newer price: the exchange figures as reported', () => {
    const p = position();
    const v = livePosition(state(), p);
    assert.equal(v.long, true);
    assert.equal(v.base, 'BTC');
    assert.equal(v.absSize, 0.5);
    assert.equal(v.mark, 61000);
    assert.equal(v.pnl, 500);
    assert.equal(v.notional, 30500);
    assertNear(v.pnlPct, (500 / 610) * 100);
    assertNear(v.movePct, (1000 / 60000) * 100);
    // the original fields are still there, and the input was not modified
    assert.equal(v.instrument_name, name);
    assert.equal(v.average_price, 60000);
    assert.deepEqual(p, position());
  });

  test('a short has a positive size on screen and is not long', () => {
    const v = livePosition(state(), short());
    assert.equal(v.long, false);
    assert.equal(v.absSize, 0.5);
    assert.equal(v.notional, 30500);
    assert.equal(v.pnl, -500);
    assertNear(v.movePct, -(1000 / 60000) * 100);
  });

  test('long: a newer, higher mark adds to the profit; a lower one takes away', () => {
    const p = position(); // reported at 61000 with +500
    assertNear(livePosition(withMark(61400), p).pnl, 500 + 400 * 0.5);
    assertNear(livePosition(withMark(60000), p).pnl, 500 - 1000 * 0.5);
    assertNear(livePosition(withMark(59000), p).pnl, 500 - 2000 * 0.5); // now a loss
    assert.ok(livePosition(withMark(59000), p).pnl < 0);
    assert.equal(livePosition(withMark(61000), p).pnl, 500);
  });

  test('short: a newer, higher mark takes away; a lower one adds', () => {
    const p = short(); // reported at 61000 with -500
    assertNear(livePosition(withMark(61400), p).pnl, -500 - 400 * 0.5);
    assertNear(livePosition(withMark(60000), p).pnl, -500 + 1000 * 0.5);
    assert.equal(livePosition(withMark(60000), p).pnl, 0);
    assert.ok(livePosition(withMark(59000), p).pnl > 0);
  });

  test('the sign of the drift follows the direction for any size and price move', () => {
    const rand = rng(601);
    for (let n = 0; n < 2000; n++) {
      const size = Number((rand() * 10 ** Math.floor(rand() * 5)).toFixed(4)) || 0.0001;
      const was = 100 + rand() * 60000;
      const now = was * (0.7 + rand() * 0.6);
      const reported = (rand() - 0.5) * 1000;
      const long = livePosition(withMark(now), position({ size, size_currency: size, mark_price: was, total_profit_loss: reported }));
      const shrt = livePosition(withMark(now), short({ size: -size, size_currency: -size, mark_price: was, total_profit_loss: reported }));
      assertNear(long.pnl, reported + (now - was) * size, 'long');
      assertNear(shrt.pnl, reported - (now - was) * size, 'short');
      // a long and an equal short drift by exactly opposite amounts
      assertNear(long.pnl - reported, -(shrt.pnl - reported), 'mirror');
    }
  });

  describe('a streamed mark counts only if it was received after the position snapshot', () => {
    test('a ticker received BEFORE the snapshot is ignored: mark, profit and notional are the snapshot figures', () => {
      for (const p of [position(), short()]) {
        const reported = p.total_profit_loss;
        for (const mark of [59000, 61400, 70000]) {
          const v = livePosition(withStaleMark(mark), p);
          assert.equal(v.mark, 61000, `stale mark ${mark}`);
          assert.equal(v.pnl, reported, `no drift from a stale mark ${mark}`);
          assert.equal(v.notional, 30500);
          assertNear(v.pnlPct, (reported / 610) * 100);
          assertNear(Math.abs(v.movePct), (1000 / 60000) * 100);
        }
      }
    });

    test('the boundary: received in the very millisecond of the snapshot is not newer; one millisecond later is', () => {
      const p = position();
      const same = livePosition(withStaleMark(61400, SNAPSHOT_AT), p);
      assert.equal(same.mark, 61000);
      assert.equal(same.pnl, 500);
      const next = livePosition(withStaleMark(61400, SNAPSHOT_AT + 1), p);
      assert.equal(next.mark, 61400);
      assertNear(next.pnl, 700);
      const prev = livePosition(withStaleMark(61400, SNAPSHOT_AT - 1), p);
      assert.equal(prev.mark, 61000);
      assert.equal(prev.pnl, 500);
    });

    test('it is the LOCAL receive time (at) that is compared, not the timestamp the exchange put on the ticker', () => {
      const p = position();
      // stamped by the exchange after the snapshot (its clock runs ahead), but received before it
      const ahead = state({ tickers: { [name]: { instrument_name: name, mark_price: 61400, timestamp: SNAPSHOT_AT + 60_000, at: BEFORE } } });
      assert.equal(livePosition(ahead, p).mark, 61000);
      assert.equal(livePosition(ahead, p).pnl, 500);
      // stamped long ago by the exchange (its clock runs behind), but received after the snapshot
      const behind = state({ tickers: { [name]: { instrument_name: name, mark_price: 61400, timestamp: SNAPSHOT_AT - 60_000, at: AFTER } } });
      assert.equal(livePosition(behind, p).mark, 61400);
      assertNear(livePosition(behind, p).pnl, 700);
    });

    test('a ticker without a receive time is never trusted over the snapshot', () => {
      const p = position();
      for (const at of [undefined, null, NaN, 0]) {
        const s = state({ tickers: { [name]: { instrument_name: name, mark_price: 61400, timestamp: SNAPSHOT_AT + 5000, at } } });
        assert.equal(livePosition(s, p).mark, 61000, `at ${at}`);
        assert.equal(livePosition(s, p).pnl, 500, `at ${at}`);
      }
      const bare = state({ tickers: { [name]: { mark_price: 61400 } } });
      assert.equal(livePosition(bare, p).mark, 61000);
      assert.equal(livePosition(bare, p).pnl, 500);
    });

    test('a fresh ticker that carries no mark is not a price', () => {
      const p = position();
      for (const mark_price of [null, undefined]) {
        const s = state({ tickers: { [name]: { instrument_name: name, mark_price, at: AFTER } } });
        assert.equal(livePosition(s, p).mark, 61000);
        assert.equal(livePosition(s, p).pnl, 500);
      }
    });

    test('a new snapshot makes the ticker of a moment ago stale again', () => {
      const p = position();
      const tickers = { [name]: ticker(61400, AFTER) };
      assertNear(livePosition(state({ tickers }), p).pnl, 700);
      // the account is reloaded later: its figures already include that move
      const reloaded = state({ tickers, ts: AFTER + 3500 });
      const fresh = position({ mark_price: 61400, total_profit_loss: 700 });
      assert.equal(livePosition(reloaded, fresh).pnl, 700, 'the move must not be counted twice');
      assert.equal(livePosition(reloaded, fresh).mark, 61400);
    });

    test('before any snapshot exists (ts 0) a received ticker counts', () => {
      const s = state({ tickers: { [name]: ticker(61400, AFTER) }, ts: 0 });
      assert.equal(livePosition(s, position()).mark, 61400);
    });

    test('the ticker of another market does not move this position', () => {
      const s = state({ tickers: { 'ETH_USDC-PERPETUAL': { instrument_name: 'ETH_USDC-PERPETUAL', mark_price: 1500, at: AFTER } } });
      assert.equal(livePosition(s, position()).mark, 61000);
      assert.equal(livePosition(s, position()).pnl, 500);
    });
  });

  test('total_profit_loss (since entry) is preferred over floating_profit_loss (since settlement)', () => {
    assert.equal(livePosition(state(), position({ total_profit_loss: 500, floating_profit_loss: 120 })).pnl, 500);
    assert.equal(livePosition(state(), position({ total_profit_loss: -75, floating_profit_loss: 120 })).pnl, -75);
    assert.equal(livePosition(state(), position({ total_profit_loss: 0, floating_profit_loss: 120 })).pnl, 0, 'a total of exactly 0 is still the total');
  });

  test('floating_profit_loss is the fallback, and nothing reported counts as 0', () => {
    assert.equal(livePosition(state(), position({ total_profit_loss: undefined, floating_profit_loss: 120 })).pnl, 120);
    assert.equal(livePosition(state(), position({ total_profit_loss: null, floating_profit_loss: 120 })).pnl, 120);
    assert.equal(livePosition(state(), position({ total_profit_loss: null, floating_profit_loss: null })).pnl, 0);
    assert.equal(livePosition(state(), position({ total_profit_loss: null, floating_profit_loss: 0 })).pnl, 0);
    const bare = position();
    delete bare.total_profit_loss;
    delete bare.floating_profit_loss;
    assert.equal(livePosition(state(), bare).pnl, 0);
    // the drift of a fresh streamed mark is added to whichever figure was reported
    assertNear(livePosition(withMark(61100), bare).pnl, 50);
    assertNear(livePosition(withMark(61100), position({ total_profit_loss: null, floating_profit_loss: 120 })).pnl, 170);
    assert.equal(livePosition(withStaleMark(61100), bare).pnl, 0);
  });

  test('which mark is used: a fresh streamed one, else the position\'s own, else the list summary', () => {
    const p = position(); // its own mark is 61000
    const listRow = { [name]: { mark_price: 61500 } };
    // 1. a streamed mark newer than the snapshot wins over everything
    assert.equal(livePosition(state({ tickers: { [name]: ticker(62000, AFTER) }, summaries: listRow }), p).mark, 62000);
    // 2. otherwise the position's own mark, NOT the list summary (which is polled on its own clock)
    const v = livePosition(state({ summaries: listRow }), p);
    assert.equal(v.mark, 61000);
    assert.equal(v.notional, 30500);
    assert.equal(v.pnl, 500, 'the list price does not shift the reported profit');
    assert.equal(livePosition(state({ tickers: { [name]: ticker(62000, BEFORE) }, summaries: listRow }), p).mark, 61000);
    // 3. the list summary only when the position carries no mark at all
    for (const mark_price of [null, undefined]) {
      const bare = livePosition(state({ summaries: listRow }), position({ mark_price }));
      assert.equal(bare.mark, 61500, `mark_price ${mark_price}`);
      assert.equal(bare.notional, 30750);
      assert.equal(bare.pnl, 500, 'without a mark of its own there is nothing to measure a drift from');
    }
    // 4. nothing known at all: no mark, and the notional falls back to the entry price
    const blind = livePosition(state(), position({ mark_price: null }));
    assert.equal(blind.mark, null);
    assert.equal(blind.notional, 30000);
    assert.equal(blind.movePct, null);
    assert.equal(blind.pnl, 500);
  });

  test('a fresh streamed mark on a position without a mark of its own: used as the mark, but no drift is invented', () => {
    const v = livePosition(withMark(62000), position({ mark_price: null }));
    assert.equal(v.mark, 62000);
    assert.equal(v.notional, 31000);
    assert.equal(v.pnl, 500);
  });

  test('the notional and the price move follow the mark in use', () => {
    assert.equal(livePosition(withMark(62000), position()).notional, 31000);
    assert.equal(livePosition(withMark(62000), short()).notional, 31000);
    assert.equal(livePosition(withStaleMark(62000), position()).notional, 30500);
  });

  test('return on margin: percent of the initial margin, null when the margin is unknown', () => {
    assertNear(livePosition(state(), position({ total_profit_loss: 61, initial_margin: 610 })).pnlPct, 10);
    assertNear(livePosition(state(), short({ total_profit_loss: -305, initial_margin: 610 })).pnlPct, -50);
    assert.equal(livePosition(state(), position({ initial_margin: 0 })).pnlPct, null);
    assert.equal(livePosition(state(), position({ initial_margin: undefined })).pnlPct, null);
    assert.equal(livePosition(state(), position({ initial_margin: null })).pnlPct, null);
    // it includes the drift of a fresh mark
    assertNear(livePosition(withMark(61122), position({ total_profit_loss: 0, initial_margin: 610 })).pnlPct, 10);
  });

  test('price move: signed in favour of the position, null without an entry price', () => {
    assertNear(livePosition(withMark(66000), position()).movePct, 10);
    assertNear(livePosition(withMark(54000), position()).movePct, -10);
    assertNear(livePosition(withMark(66000), short()).movePct, -10);
    assertNear(livePosition(withMark(54000), short()).movePct, 10);
    assert.equal(livePosition(state(), position({ average_price: 0 })).movePct, null);
    // a stale ticker does not move it
    assertNear(livePosition(withStaleMark(66000), position()).movePct, (1000 / 60000) * 100);
  });

  describe('estimated liquidation price', () => {
    // margin balance 10000, maintenance 1200: a cushion of 8800 before liquidation
    test('long: below the mark, by the cushion spread over the size', () => {
      const v = livePosition(state(), position()); // 0.5 BTC at 61000
      assertNear(v.liq, 61000 - 8800 / 0.5);
      assert.ok(v.liq < v.mark && v.liq > 0);
    });

    test('short: above the mark, by the cushion spread over the size', () => {
      const v = livePosition(state(), short());
      assertNear(v.liq, 61000 + 8800 / 0.5);
      assert.ok(v.liq > v.mark);
    });

    // The margin balance and the maintenance margin are what they were when the position's own mark
    // was taken. Measuring the cushion from a newer, streamed mark would count that price move twice.
    test('it is worked out from the position\'s own mark and the account snapshot, not from a streamed mark', () => {
      for (const streamed of [59000, 62000, 75000]) {
        const long = livePosition(withMark(streamed), position());
        assert.equal(long.mark, streamed, 'the streamed mark is what the position shows...');
        assertNear(long.liq, 61000 - 17600, `...but the estimate stays put (streamed ${streamed})`);
        assertNear(livePosition(withMark(streamed), short()).liq, 61000 + 17600);
      }
      assert.equal(livePosition(withMark(62000), position()).liq, livePosition(state(), position()).liq);
      assert.equal(livePosition(withStaleMark(62000), position()).liq, livePosition(state(), position()).liq);
      assert.equal(livePosition(state({ summaries: { [name]: { mark_price: 62000 } } }), position()).liq, livePosition(state(), position()).liq);
    });

    test('a position without a mark of its own is measured from the mark in use', () => {
      assertNear(livePosition(withMark(62000), position({ mark_price: null })).liq, 62000 - 17600);
      assertNear(livePosition(state({ summaries: { [name]: { mark_price: 61500 } } }), short({ mark_price: undefined })).liq, 61500 + 17600);
      // and with no price at all there is nothing to estimate from
      assert.equal(livePosition(state(), position({ mark_price: null })).liq, null);
    });

    test('a mark of exactly 0 on the position is still its mark', () => {
      const v = livePosition(withMark(5), short({ mark_price: 0 }));
      assertNear(v.liq, 0 + 17600);
    });

    test('long: 0 when no price could liquidate (the cushion outlasts a fall to zero)', () => {
      // 0.01 BTC is worth 610; the 8800 cushion cannot be lost
      const v = livePosition(state(), position({ size: 0.01, size_currency: 0.01 }));
      assert.ok(Object.is(v.liq, 0), `liq is ${v.liq}`);
      // exactly at the edge: the cushion equals the whole notional
      const edge = livePosition(state({ summary: summary({ margin_balance: 30500 + 1200, maintenance_margin: 1200 }) }), position());
      assert.ok(Object.is(edge.liq, 0), `liq at the edge is ${edge.liq}`);
    });

    test('short: there is always a price that liquidates', () => {
      const v = livePosition(state(), short({ size: -0.0001, size_currency: -0.0001 }));
      assertNear(v.liq, 61000 + 8800 / 0.0001);
      assert.ok(v.liq > v.mark);
    });

    test('already at or past maintenance margin: the liquidation price is the mark itself', () => {
      for (const maintenance_margin of [10000, 12000]) {
        const s = state({ summary: summary({ margin_balance: 10000, maintenance_margin }) });
        assert.equal(livePosition(s, position()).liq, 61000);
        assert.equal(livePosition(s, short()).liq, 61000);
      }
    });

    test('null without an account summary', () => {
      assert.equal(livePosition(state({ summary: null }), position()).liq, null);
      assert.equal(livePosition(state({ summary: null }), short()).liq, null);
      assert.equal(livePosition(withMark(62000, null), position()).liq, null, 'a streamed price is no substitute for the account');
      // everything that does not need the account is still worked out
      const v = livePosition(state({ summary: null }), position());
      assert.equal(v.pnl, 500);
      assert.equal(v.notional, 30500);
    });

    test('null when the margin balance is not positive, or the position is empty', () => {
      assert.equal(livePosition(state({ summary: summary({ margin_balance: 0, equity: 0 }) }), position()).liq, null);
      assert.equal(livePosition(state(), position({ size: 0, size_currency: 0 })).liq, null);
    });

    test('with cross collateral the margin figures of the summary are still used', () => {
      const s = state({ summary: summary({ cross_collateral_enabled: true, total_equity_usd: 50000, margin_balance: 20000, maintenance_margin: 2000 }) });
      assertNear(livePosition(s, position()).liq, 61000 - 18000 / 0.5);
    });

    test('direction and solvency hold for random accounts and positions', () => {
      const rand = rng(602);
      for (let n = 0; n < 4000; n++) {
        const mark = Number((10 ** (rand() * 9 - 4)).toPrecision(6));
        const size = Number((10 ** (rand() * 8 - 4)).toPrecision(4));
        const mm = rand() * 5000;
        const cushion = rand() < 0.1 ? 0 : rand() * 10 ** Math.floor(rand() * 6);
        const s = state({ summary: summary({ margin_balance: mm + cushion + 1e-9, maintenance_margin: mm }) });
        const long = livePosition(s, position({ size, size_currency: size, mark_price: mark })).liq;
        const shrt = livePosition(s, short({ size: -size, size_currency: -size, mark_price: mark })).liq;
        const ctx = `mark ${mark}, size ${size}, cushion ${cushion}: long ${long}, short ${shrt}`;
        assert.ok(long !== null && shrt !== null && Number.isFinite(long) && Number.isFinite(shrt), ctx);
        assert.ok(long >= 0 && long <= mark, 'a long is liquidated at or below the mark, never below zero. ' + ctx);
        assert.ok(shrt >= mark, 'a short is liquidated at or above the mark. ' + ctx);
        if (cushion > mark * size * 1e-9) {
          assert.ok(shrt > mark, 'short strictly above. ' + ctx);
          // at the liquidation price the loss equals the cushion
          // (the subtraction below cancels digits, so allow for the float resolution of the mark)
          const tol = cushion * 1e-6 + mark * size * 1e-11;
          assert.ok(Math.abs((shrt - mark) * size - cushion) <= tol, 'short loss at liquidation equals the cushion. ' + ctx);
          if (long > 0) {
            assert.ok(long < mark, 'long strictly below. ' + ctx);
            assert.ok(Math.abs((mark - long) * size - cushion) <= tol, 'long loss at liquidation equals the cushion. ' + ctx);
          } else {
            assert.ok(cushion >= mark * size * (1 - 1e-9), 'liq 0 only when the whole notional is covered. ' + ctx);
          }
        }
      }
    });
  });
});

describe('amountFor', () => {
  const instruments = fixture('instruments_usdc_future.json').result;
  const byName = Object.fromEntries(instruments.map((i) => [i.instrument_name, i]));
  const rows = Object.fromEntries(fixture('book_summary_usdc_future.json').result.map((r) => [r.instrument_name, r]));

  test('is 0 until the instrument is known to the store', () => {
    store.set({ instruments: { status: 'loading', byName: {}, names: [], error: null } });
    assert.equal(amountFor('BTC_USDC-PERPETUAL', 1000, 44239.2), 0);
  });

  test('looks the instrument up in the store and floors to its lot', () => {
    store.set({ instruments: { status: 'ready', byName, names: Object.keys(byName), error: null } });
    assert.equal(amountFor('BTC_USDC-PERPETUAL', 1000, 44239.2), 0.0226);
    assert.equal(amountFor('BTC_USDC-PERPETUAL', 4.42, 44239.2), 0);
    assert.equal(amountFor('BTC_USDC-PERPETUAL', 4.43, 44239.2), 0.0001);
    assert.equal(amountFor('NOPE_USDC-PERPETUAL', 1000, 1), 0);
    assert.equal(amountFor('BTC_USDC-PERPETUAL', 0, 44239.2), 0);
    assert.equal(amountFor('BTC_USDC-PERPETUAL', 1000, 0), 0);
    assert.equal(amountFor('BTC_USDC-PERPETUAL', 1000, null), 0);
  });

  test('agrees with amountForNotional for every fixture instrument at its mark price', () => {
    store.set({ instruments: { status: 'ready', byName, names: Object.keys(byName), error: null } });
    for (const i of instruments) {
      const row = rows[i.instrument_name];
      const price = row && row.mark_price > 0 ? row.mark_price : i.tick_size * 12345;
      for (const notional of [1, 10, 100, 2500.5, 99999999.99]) {
        assert.equal(amountFor(i.instrument_name, notional, price), amountForNotional(notional, price, i), `${i.instrument_name} $${notional}`);
      }
    }
  });
});

describe('shallowEqual', () => {
  test('the same reference, and equal primitives', () => {
    const o = { a: 1 };
    assert.equal(shallowEqual(o, o), true);
    assert.equal(shallowEqual(1, 1), true);
    assert.equal(shallowEqual('a', 'a'), true);
    assert.equal(shallowEqual(null, null), true);
    assert.equal(shallowEqual(undefined, undefined), true);
    assert.equal(shallowEqual(NaN, NaN), true);
  });

  test('objects with the same keys and identical values', () => {
    const shared = { deep: true };
    assert.equal(shallowEqual({ a: 1, b: 'x', c: null }, { a: 1, b: 'x', c: null }), true);
    assert.equal(shallowEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true, 'key order does not matter');
    assert.equal(shallowEqual({ a: shared }, { a: shared }), true);
    assert.equal(shallowEqual({}, {}), true);
    assert.equal(shallowEqual({ a: NaN }, { a: NaN }), true);
  });

  test('any differing value, or a different number of keys, is unequal', () => {
    assert.equal(shallowEqual({ a: 1 }, { a: 2 }), false);
    assert.equal(shallowEqual({ a: 1 }, { a: '1' }), false);
    assert.equal(shallowEqual({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(shallowEqual({ a: 1, b: 2 }, { a: 1 }), false);
    assert.equal(shallowEqual({ a: 1 }, { b: 1 }), false);
    assert.equal(shallowEqual({ a: 0 }, { a: -0 }), false);
    assert.equal(shallowEqual({ a: null }, { a: undefined }), false);
  });

  test('it is shallow: equal-looking nested objects are different', () => {
    assert.equal(shallowEqual({ a: { x: 1 } }, { a: { x: 1 } }), false);
    assert.equal(shallowEqual({ a: [1] }, { a: [1] }), false);
  });

  test('an object never equals nothing or a primitive', () => {
    for (const other of [null, undefined, 0, 1, '', 'a', true, NaN]) {
      assert.equal(shallowEqual({ a: 1 }, other), false, String(other));
      assert.equal(shallowEqual(other, { a: 1 }), false, String(other));
      assert.equal(shallowEqual({}, other), false, String(other));
    }
    assert.equal(shallowEqual(null, undefined), false);
    assert.equal(shallowEqual(0, null), false);
    assert.equal(shallowEqual(1, 2), false);
  });

  test('arrays compare element by element', () => {
    assert.equal(shallowEqual([1, 2, 3], [1, 2, 3]), true);
    assert.equal(shallowEqual([1, 2, 3], [1, 2, 4]), false);
    assert.equal(shallowEqual([1, 2], [1, 2, 3]), false);
    assert.equal(shallowEqual([], []), true);
  });

  test('two live positions that differ only in the mark are unequal; identical ones are equal', () => {
    const p = position();
    const a = livePosition(state(), p);
    const b = livePosition(state(), p);
    const c = livePosition(state({ tickers: { 'BTC_USDC-PERPETUAL': { mark_price: 61000.1, at: AFTER } } }), p);
    const stale = livePosition(state({ tickers: { 'BTC_USDC-PERPETUAL': { mark_price: 61000.1, at: BEFORE } } }), p);
    assert.equal(shallowEqual(a, b), true);
    assert.equal(shallowEqual(a, c), false);
    assert.equal(shallowEqual(a, stale), true, 'a stale ticker changes nothing on screen, so nothing re-renders');
  });

  // Every key of a must be a key b OWNS: looking a's keys up in b is not enough, because an
  // undefined value in a would then "match" a key that b does not have at all.
  test('a key holding undefined does not match a different key on the other side', () => {
    assert.equal(shallowEqual({ a: 1, b: undefined }, { a: 1, c: 2 }), false);
    assert.equal(shallowEqual({ a: 1, c: 2 }, { a: 1, b: undefined }), false);
    assert.equal(shallowEqual({ a: undefined }, { b: undefined }), false);
    assert.equal(shallowEqual({ a: 1, b: undefined }, { a: 1, b: undefined }), true);
  });

  test('b must OWN each key: a value it merely inherits does not count', () => {
    const inherited = Object.create({ b: 2 });
    inherited.a = 1;
    inherited.c = 3;
    assert.equal(shallowEqual({ a: 1, b: 2 }, inherited), false);
    assert.equal(shallowEqual({ a: 1, toString: Object.prototype.toString }, { a: 1, x: 2 }), false, 'a key that every object inherits');
    assert.equal(shallowEqual({ a: 1, constructor: Object }, { a: 1, x: 2 }), false);
    // an object without a prototype (JSON-like maps) compares like any other
    const bare = Object.assign(Object.create(null), { a: 1 });
    assert.equal(shallowEqual({ a: 1 }, bare), true);
    assert.equal(shallowEqual(bare, { a: 1 }), true);
  });
});
