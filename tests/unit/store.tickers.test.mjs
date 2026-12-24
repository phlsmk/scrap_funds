// js/lib/store.js: the live ticker of the market on screen (watchTicker), from
// the moment it is first received to the moment its last watcher stops, and
// how livePosition and priceOf use it. Prices arrive through js/lib/stream.js:
// polled over REST here (no WebSocket exists), and streamed over a stand-in
// socket in the last suite. Time is faked throughout.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SUITE, installBrowserStubs, offlineFetch, fakeDeribit, fakeTimers, RpcError, deferred, flush, fixture } from './helpers/env.mjs';

installBrowserStubs();
const store = await import('../../js/lib/store.js');

const BTC = 'BTC_USDC-PERPETUAL';
const ETH = 'ETH_USDC-PERPETUAL';
const T0 = 1_797_588_860_000;
const POLL_GAP = 2500; // the REST fallback asks once every 2.5 s
const BATCH = 300; // later prices reach the screen at most this often

const btcTicker = fixture('ticker_BTC_USDC-PERPETUAL.json').result;
const ethTicker = fixture('ticker_ETH_USDC-PERPETUAL.json').result;

/** A clean store, a fresh exchange and a clock frozen at T0. Every watcher a test starts is stopped after it. */
function setup(t) {
  fakeTimers(t, { apis: ['setTimeout', 'setInterval', 'Date'], now: T0 }); // setInterval: the stream's watchdog
  const server = fakeDeribit();
  globalThis.fetch = server.fetch;
  store.set({ tickers: {}, live: false, summaries: { byName: {}, ts: 0, error: null }, positions: { list: [], ts: 0 }, account: { summary: null, ts: 0, error: null } });
  const stops = [];
  const watch = (name) => {
    const stop = store.watchTicker(name);
    stops.push(stop);
    return stop;
  };
  t.after(() => {
    for (const stop of stops) stop();
    globalThis.fetch = offlineFetch;
    store.set({ tickers: {} });
  });
  return { server, watch };
}

/** Script the REST ticker: each call answers with the next mark in `marks` (the last one repeats). */
function quotes(server, name, base, marks) {
  let n = 0;
  server.on('public/ticker', (call) => {
    if (call.params.instrument_name !== name) throw new RpcError(-32602, 'Invalid params');
    const mark = marks[Math.min(n, marks.length - 1)];
    n++;
    return { ...base, instrument_name: name, mark_price: mark, timestamp: base.timestamp + n * 1000 };
  });
}

/** Let fake time pass and give the request it triggers time to be answered. */
async function pass(t, ms) {
  t.mock.timers.tick(ms);
  await flush(6);
}

const position = (over = {}) => ({
  instrument_name: BTC,
  kind: 'future',
  direction: 'buy',
  size: 0.5,
  size_currency: 0.5,
  average_price: 44000,
  mark_price: 44100,
  floating_profit_loss: 10,
  total_profit_loss: 50,
  initial_margin: 441,
  maintenance_margin: 220,
  ...over,
});

describe('watchTicker: a market that is being watched', SUITE, () => {
  test('nothing is fetched until a market is watched; then its ticker is polled with a plain GET', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44239.2]);
    await pass(t, 10_000);
    assert.equal(server.calls.length, 0);
    watch(BTC);
    await pass(t, 0);
    assert.equal(server.count('public/ticker'), 1);
    assert.equal(server.calls[0].url, 'https://test.deribit.com/api/v2/public/ticker?instrument_name=BTC_USDC-PERPETUAL');
    assert.equal(server.calls[0].http, 'GET');
  });

  test('the first ticker is shown at once, whole, and stamped with the LOCAL time it was received', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44239.2]);
    watch(BTC);
    await pass(t, 0);
    const got = store.get().tickers[BTC];
    assert.ok(got, 'no ticker in the store');
    assert.equal(got.mark_price, 44239.2);
    assert.equal(got.instrument_name, BTC);
    assert.equal(got.at, T0, 'the local receive time');
    assert.notEqual(got.at, got.timestamp, 'not the time the exchange put on it');
    assert.equal(got.timestamp, btcTicker.timestamp + 1000);
    // everything the exchange sent is still there
    for (const key of ['best_bid_price', 'best_ask_price', 'index_price', 'funding_8h', 'stats', 'min_price', 'max_price']) {
      assert.deepEqual(got[key], btcTicker[key], key);
    }
    assert.equal(store.priceOf(store.get(), BTC), 44239.2);
  });

  test('later tickers reach the screen in batches; each keeps the time it was RECEIVED, not the time it was shown', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44000, 44100, 44200]);
    watch(BTC);
    await pass(t, 0);
    assert.equal(store.get().tickers[BTC].mark_price, 44000);
    await pass(t, POLL_GAP); // the second answer arrives...
    assert.equal(server.count('public/ticker'), 2);
    assert.equal(store.get().tickers[BTC].mark_price, 44000, '...and waits for the next batch');
    await pass(t, BATCH - 1);
    assert.equal(store.get().tickers[BTC].mark_price, 44000);
    await pass(t, 1);
    const second = store.get().tickers[BTC];
    assert.equal(second.mark_price, 44100);
    assert.equal(second.at, T0 + POLL_GAP, 'stamped on arrival, 300 ms before it was shown');
  });

  test('a ticker older than the one already held (by the exchange timestamp) is dropped; a newer one replaces it', async (t) => {
    const { server, watch } = setup(t);
    const answers = [
      { ...btcTicker, mark_price: 44200, timestamp: 2000 },
      { ...btcTicker, mark_price: 43000, timestamp: 1000 }, // out of order: older
      { ...btcTicker, mark_price: 44200.5, timestamp: 2000 }, // same instant: accepted
      { ...btcTicker, mark_price: 44300, timestamp: 3000 },
    ];
    server.on('public/ticker', ...answers.map((a) => () => a));
    watch(BTC);
    await pass(t, 0);
    assert.equal(store.get().tickers[BTC].mark_price, 44200);
    await pass(t, POLL_GAP);
    await pass(t, BATCH);
    assert.equal(store.get().tickers[BTC].mark_price, 44200, 'the older price must not replace the newer one');
    assert.equal(store.get().tickers[BTC].at, T0, 'nor does it refresh the receive time');
    await pass(t, POLL_GAP - BATCH);
    await pass(t, BATCH);
    assert.equal(store.get().tickers[BTC].mark_price, 44200.5);
    await pass(t, POLL_GAP - BATCH);
    await pass(t, BATCH);
    assert.equal(store.get().tickers[BTC].mark_price, 44300);
  });

  test('an answer that is not a ticker is ignored', async (t) => {
    const { server, watch } = setup(t);
    server.on('public/ticker', () => null, () => ({}), () => ({ mark_price: 1 }), () => ({ ...btcTicker, mark_price: 44239.2 }));
    watch(BTC);
    await pass(t, 0);
    await pass(t, POLL_GAP);
    await pass(t, POLL_GAP);
    assert.deepEqual(store.get().tickers, {});
    await pass(t, POLL_GAP);
    assert.equal(store.get().tickers[BTC].mark_price, 44239.2);
  });

  test('a failed poll changes nothing on screen and the polling carries on, more slowly', async (t) => {
    const { server, watch } = setup(t);
    server.on(
      'public/ticker',
      () => ({ ...btcTicker, mark_price: 44000 }),
      () => {
        throw new TypeError('Failed to fetch');
      },
      () => ({ ...btcTicker, mark_price: 44500, timestamp: btcTicker.timestamp + 9000 }),
    );
    watch(BTC);
    await pass(t, 0);
    await pass(t, POLL_GAP);
    assert.equal(server.count('public/ticker'), 2);
    assert.equal(store.get().tickers[BTC].mark_price, 44000);
    await pass(t, POLL_GAP);
    assert.equal(server.count('public/ticker'), 2, 'it waits longer after a failure');
    await pass(t, POLL_GAP);
    await pass(t, BATCH);
    assert.equal(server.count('public/ticker'), 3);
    assert.equal(store.get().tickers[BTC].mark_price, 44500);
  });
});

describe('watchTicker: when the last watcher stops', SUITE, () => {
  test('the ticker is removed from the store at once', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44239.2]);
    const stop = watch(BTC);
    await pass(t, 0);
    assert.ok(BTC in store.get().tickers);
    stop();
    assert.ok(!(BTC in store.get().tickers), 'an unwatched ticker goes stale at once: nothing may prefer it');
    assert.deepEqual(store.get().tickers, {});
    assert.equal(store.priceOf(store.get(), BTC), null);
  });

  test('and no more requests are made for it', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44239.2]);
    const stop = watch(BTC);
    await pass(t, 0);
    await pass(t, POLL_GAP);
    const calls = server.calls.length;
    stop();
    await pass(t, 60_000);
    assert.equal(server.calls.length, calls);
    assert.deepEqual(store.get().tickers, {});
  });

  test('with two watchers of one market it stays until the second stops, and is polled once, not twice', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44239.2]);
    const stopA = watch(BTC); // the market page
    const stopB = watch(BTC); // the ticket sheet on top of it
    await pass(t, 0);
    assert.equal(server.count('public/ticker'), 1);
    stopB();
    assert.ok(BTC in store.get().tickers, 'the page underneath still watches it');
    await pass(t, POLL_GAP);
    assert.equal(server.count('public/ticker'), 2, 'still polled, still one request per round');
    stopA();
    assert.ok(!(BTC in store.get().tickers));
    await pass(t, 30_000);
    assert.equal(server.count('public/ticker'), 2);
  });

  test('stopping the same watcher twice does not take another watcher\'s ticker away', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44239.2]);
    const stopA = watch(BTC);
    const stopB = watch(BTC);
    await pass(t, 0);
    stopB();
    assert.ok(BTC in store.get().tickers);
    stopA();
    assert.ok(!(BTC in store.get().tickers));
    assert.doesNotThrow(() => stopA());
    assert.deepEqual(store.get().tickers, {});
  });

  test('only that market is dropped: another one being watched keeps its ticker', async (t) => {
    const { server, watch } = setup(t);
    server.on('public/ticker', (call) => (call.params.instrument_name === BTC ? { ...btcTicker } : { ...ethTicker }));
    const stopBtc = watch(BTC);
    watch(ETH);
    await pass(t, 0);
    await pass(t, POLL_GAP);
    assert.deepEqual(Object.keys(store.get().tickers).sort(), [BTC, ETH]);
    const eth = store.get().tickers[ETH];
    stopBtc();
    assert.deepEqual(Object.keys(store.get().tickers), [ETH]);
    assert.equal(store.get().tickers[ETH], eth, 'the other ticker is the very same object: nothing re-renders for it');
  });

  test('a price still waiting for its batch when the watcher stops is thrown away, not shown 300 ms later', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44000, 44100]);
    const stop = watch(BTC);
    await pass(t, 0);
    await pass(t, POLL_GAP); // 44100 has arrived and waits for the batch
    assert.equal(store.get().tickers[BTC].mark_price, 44000);
    stop();
    await pass(t, BATCH * 4);
    assert.deepEqual(store.get().tickers, {}, 'the dropped ticker came back');
  });

  test('an answer that arrives after the watcher stopped is not put back either', async (t) => {
    const { server, watch } = setup(t);
    const gate = deferred();
    server.on('public/ticker', async () => {
      await gate.promise;
      return { ...btcTicker, mark_price: 44239.2 };
    });
    const stop = watch(BTC);
    await pass(t, 0);
    assert.equal(server.count('public/ticker'), 1, 'the request is in flight');
    stop();
    gate.resolve();
    await pass(t, BATCH * 4);
    assert.deepEqual(store.get().tickers, {});
  });

  test('stopping before any price arrived leaves the store untouched (the very same tickers object)', async (t) => {
    const { server, watch } = setup(t);
    server.on('public/ticker', () => null);
    const before = store.get().tickers;
    const stop = watch(BTC);
    await pass(t, 0);
    stop();
    assert.equal(store.get().tickers, before);
  });

  test('watching again later starts over: the first new price is shown at once, with its own receive time', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44000, 45000]);
    const stop = watch(BTC);
    await pass(t, 0);
    stop();
    await pass(t, 90_000);
    watch(BTC);
    await pass(t, 0);
    const got = store.get().tickers[BTC];
    assert.equal(got.mark_price, 45000);
    assert.equal(got.at, T0 + 90_000);
  });
});

describe('what a watched ticker means for a position', SUITE, () => {
  test('a ticker received AFTER the positions were loaded moves the position; one received before does not', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44300, 44500]);
    const p = position(); // snapshot: mark 44100, profit 50
    watch(BTC);
    await pass(t, 0); // 44300 received at T0
    t.mock.timers.tick(1000);
    store.set({ positions: { list: [p], ts: Date.now() } }); // the account is loaded at T0 + 1 s
    let v = store.livePosition(store.get(), p);
    assert.equal(v.mark, 44100, 'the snapshot is newer than the ticker');
    assert.equal(v.pnl, 50);

    await pass(t, POLL_GAP - 1000); // 44500 received at T0 + 2.5 s...
    await pass(t, BATCH); // ...and shown
    v = store.livePosition(store.get(), p);
    assert.equal(v.mark, 44500);
    assert.equal(v.pnl, 50 + (44500 - 44100) * 0.5);
    assert.equal(v.notional, 22250);

    // the next account load already includes that move: the same ticker is stale again
    const reloaded = position({ mark_price: 44500, total_profit_loss: 250 });
    t.mock.timers.tick(700);
    store.set({ positions: { list: [reloaded], ts: Date.now() } });
    v = store.livePosition(store.get(), reloaded);
    assert.equal(v.mark, 44500);
    assert.equal(v.pnl, 250, 'the move is not counted twice');
  });

  test('once nobody watches the market, the position is back on its own snapshot figures', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44500]);
    const p = position();
    store.set({ positions: { list: [p], ts: T0 - 5000 } });
    const stop = watch(BTC);
    await pass(t, 0);
    assert.equal(store.livePosition(store.get(), p).mark, 44500);
    stop();
    const v = store.livePosition(store.get(), p);
    assert.equal(v.mark, 44100);
    assert.equal(v.pnl, 50);
  });

  test('priceOf: the watched ticker first, the list summary once it is gone', async (t) => {
    const { server, watch } = setup(t);
    quotes(server, BTC, btcTicker, [44500]);
    store.set({ summaries: { byName: { [BTC]: { instrument_name: BTC, mark_price: 44111 } }, ts: T0, error: null } });
    assert.equal(store.priceOf(store.get(), BTC), 44111);
    const stop = watch(BTC);
    await pass(t, 0);
    assert.equal(store.priceOf(store.get(), BTC), 44500);
    stop();
    assert.equal(store.priceOf(store.get(), BTC), 44111, 'a ticker nobody refreshes must not outrank the list, which is still polled');
  });
});

// ------------------------------------------------------------- streaming

describe('watchTicker over the streaming connection', SUITE, () => {
  // The REST fallback asks once before the stream delivers. It gets an answer without a price here,
  // so that every price in these tests comes over the socket. (It must be answered: the poller makes
  // one request at a time, and one left hanging would block the polling of every later test.)
  const NO_REST_PRICE = () => null;

  /** A stand-in for the browser WebSocket: records what is sent, and lets the test play the server. */
  function fakeSocket(t) {
    const sockets = [];
    class Socket {
      constructor(url) {
        this.url = url;
        this.sent = [];
        this.closed = false;
        sockets.push(this);
      }
      send(text) {
        this.sent.push(JSON.parse(text));
      }
      close() {
        this.closed = true;
      }
      open() {
        this.onopen();
      }
      push(name, data) {
        this.onmessage({ data: JSON.stringify({ jsonrpc: '2.0', method: 'subscription', params: { channel: `ticker.${name}.100ms`, data } }) });
      }
    }
    const original = globalThis.WebSocket;
    globalThis.WebSocket = Socket;
    t.after(() => (globalThis.WebSocket = original));
    return sockets;
  }

  test('subscribes to the 100 ms ticker channel on the testnet socket, and unsubscribes when the watcher stops', async (t) => {
    const { server, watch } = setup(t);
    const sockets = fakeSocket(t);
    server.on('public/ticker', NO_REST_PRICE);
    const stop = watch(BTC);
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].url, 'wss://test.deribit.com/ws/api/v2');
    sockets[0].open();
    await pass(t, 20);
    const subscribe = sockets[0].sent.find((m) => m.method === 'public/subscribe');
    assert.deepEqual(subscribe.params, { channels: ['ticker.BTC_USDC-PERPETUAL.100ms'] });
    watch(ETH);
    await pass(t, 20);
    stop();
    const unsubscribe = sockets[0].sent.find((m) => m.method === 'public/unsubscribe');
    assert.deepEqual(unsubscribe.params, { channels: ['ticker.BTC_USDC-PERPETUAL.100ms'] });
    assert.equal(sockets[0].closed, false, 'the socket stays for the other market');
  });

  test('ten prices a second reach the screen at most once per 300 ms, always ending on the latest', async (t) => {
    const { server, watch } = setup(t);
    const sockets = fakeSocket(t);
    server.on('public/ticker', NO_REST_PRICE);
    watch(BTC);
    sockets[0].open();
    let changes = 0;
    let last = store.get().tickers;
    const count = () => {
      if (store.get().tickers !== last) changes++;
      last = store.get().tickers;
    };
    for (let i = 0; i < 30; i++) {
      sockets[0].push(BTC, { ...btcTicker, mark_price: 44000 + i, timestamp: T0 + i * 100 });
      count();
      t.mock.timers.tick(100);
      count();
    }
    // 3 seconds of streaming: the first price at once, then one batch every 300 ms
    assert.ok(changes >= 9 && changes <= 11, `${changes} screen updates for 30 prices in 3 s`);
    t.mock.timers.tick(BATCH);
    const shown = store.get().tickers[BTC];
    assert.equal(shown.mark_price, 44029, 'the last price received is the one shown');
    assert.equal(shown.at, T0 + 2900, 'with the time it was received');
    assert.equal(store.get().live, true, 'prices are streaming');
  });

  test('a streamed price received after the account snapshot moves the position within one batch', async (t) => {
    const { server, watch } = setup(t);
    const sockets = fakeSocket(t);
    server.on('public/ticker', NO_REST_PRICE);
    const p = position();
    watch(BTC);
    sockets[0].open();
    sockets[0].push(BTC, { ...btcTicker, mark_price: 44100, timestamp: T0 });
    t.mock.timers.tick(500);
    store.set({ positions: { list: [p], ts: Date.now() } });
    assert.equal(store.livePosition(store.get(), p).pnl, 50);
    t.mock.timers.tick(100);
    sockets[0].push(BTC, { ...btcTicker, mark_price: 44200, timestamp: T0 + 600 });
    t.mock.timers.tick(BATCH);
    assert.equal(store.livePosition(store.get(), p).mark, 44200);
    assert.equal(store.livePosition(store.get(), p).pnl, 100);
  });

  test('when the last watcher stops the socket is closed, the ticker dropped and "live" switched off', async (t) => {
    const { server, watch } = setup(t);
    const sockets = fakeSocket(t);
    server.on('public/ticker', NO_REST_PRICE);
    const stop = watch(BTC);
    sockets[0].open();
    sockets[0].push(BTC, { ...btcTicker, mark_price: 44100, timestamp: T0 });
    assert.equal(store.get().live, true);
    stop();
    assert.equal(sockets[0].closed, true);
    assert.deepEqual(store.get().tickers, {});
    assert.equal(store.get().live, false);
    // a message that was already on its way is not applied
    assert.doesNotThrow(() => sockets[0].push(BTC, { ...btcTicker, mark_price: 44999, timestamp: T0 + 100 }));
    t.mock.timers.tick(BATCH * 2);
    assert.deepEqual(store.get().tickers, {});
  });
});
