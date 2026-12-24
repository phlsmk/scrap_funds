// js/lib/format.js: numbers as text (prices, dollars, compact figures,
// percentages, funding, amounts) and the sign / tone helpers that colour them.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DASH,
  adaptiveDecimals,
  fmtAmount,
  fmtCompact,
  fmtFunding,
  fmtPct,
  fmtPrice,
  fmtUsd,
  priceDecimals,
  signOf,
  toneOf,
  usdDecimals,
} from '../../js/lib/format.js';
import { fixture, fixtureInstruments, decimalsByExpansion, rng } from './helpers/env.mjs';

const ALL = fixtureInstruments();
const MINUS = '\u2212'; // the typographic minus the app prints

/** "1,234.50" -> 1234.5 */
const num = (text) => Number(text.replace(/,/g, ''));
const fracLen = (text) => (text.includes('.') ? text.split('.')[1].length : 0);

describe('fmtPrice', () => {
  test('missing or non-finite prices are a dash', () => {
    const btc = { tick_size: 0.1 };
    for (const bad of [null, undefined, NaN, Infinity, -Infinity]) {
      assert.equal(fmtPrice(bad, btc), DASH);
      assert.equal(fmtPrice(bad), DASH);
    }
    assert.equal(DASH, '\u2014');
  });

  test('uses the precision of the instrument tick, with thousands separators', () => {
    assert.equal(fmtPrice(44239.2, { tick_size: 0.1 }), '44,239.2');
    assert.equal(fmtPrice(44239, { tick_size: 0.1 }), '44,239.0');
    assert.equal(fmtPrice(1422.91, { tick_size: 0.01 }), '1,422.91');
    assert.equal(fmtPrice(1422.9, { tick_size: 0.01 }), '1,422.90');
    assert.equal(fmtPrice(1234567.891, { tick_size: 0.01 }), '1,234,567.89');
    assert.equal(fmtPrice(999.999, { tick_size: 0.01 }), '1,000.00');
    assert.equal(fmtPrice(55.3433, { tick_size: 0.001 }), '55.343');
    assert.equal(fmtPrice(0.044579, { tick_size: 0.00001 }), '0.04458');
    assert.equal(fmtPrice(0.003738, { tick_size: 0.000001 }), '0.003738');
    assert.equal(fmtPrice(0.00005671, { tick_size: 1e-8 }), '0.00005671');
    assert.equal(fmtPrice(0.0004286, { tick_size: 1e-7 }), '0.0004286');
    assert.equal(fmtPrice(0.7545, { tick_size: 0.0005 }), '0.7545');
    assert.equal(fmtPrice(44217.5, { tick_size: 2.5 }), '44,217.5');
    assert.equal(fmtPrice(1423.25, { tick_size: 0.25 }), '1,423.25');
    assert.equal(fmtPrice(3, { tick_size: 1 }), '3');
    assert.equal(fmtPrice(1234567, { tick_size: 10 }), '1,234,567');
  });

  test('uses the tick of the price band when the instrument has tick_size_steps', () => {
    const stepped = { tick_size: 0.0001, tick_size_steps: [{ above_price: 1, tick_size: 0.001 }, { above_price: 100, tick_size: 0.5 }] };
    assert.equal(fmtPrice(0.5, stepped), '0.5000');
    assert.equal(fmtPrice(5, stepped), '5.000');
    assert.equal(fmtPrice(1500, stepped), '1,500.0');
  });

  test('never shows more than ten decimals however fine the tick', () => {
    assert.equal(fmtPrice(0.000000000123, { tick_size: 1e-12 }), '0.0000000001');
    assert.equal(fmtPrice(1e-9), '0.0000000010');
  });

  test('without an instrument the precision adapts to the size of the price', () => {
    assert.equal(fmtPrice(44239.2), '44,239.2');
    assert.equal(fmtPrice(1422.91), '1,422.9');
    assert.equal(fmtPrice(999.99), '999.99');
    assert.equal(fmtPrice(1), '1.00');
    assert.equal(fmtPrice(0.75469), '0.7547');
    assert.equal(fmtPrice(0.044579), '0.04458');
    assert.equal(fmtPrice(0.003738), '0.003738');
    assert.equal(fmtPrice(0.00005671), '0.00005671');
    assert.equal(fmtPrice(0.00000315), '0.000003150');
    assert.equal(fmtPrice(0), '0.00');
  });

  test('never uses exponent notation, even for numbers JavaScript prints that way', () => {
    assert.equal(String(1e-7), '1e-7'); // the trap
    assert.equal(fmtPrice(1e-7, { tick_size: 1e-8 }), '0.00000010');
    assert.equal(fmtPrice(3.15e-6, { tick_size: 1e-8 }), '0.00000315');
    assert.equal(fmtPrice(1e21, { tick_size: 0.01 }), '1,000,000,000,000,000,000,000.00');
    assert.equal(fmtPrice(5e-7), '0.0000005000');
    for (const p of [1e-7, 2.5e-9, 1e21, 1.5e22, 6.02e23]) {
      for (const inst of [null, { tick_size: 1e-8 }, { tick_size: 0.01 }]) {
        assert.doesNotMatch(fmtPrice(p, inst), /e/i, `fmtPrice(${p})`);
      }
    }
  });

  test('every fixture instrument: every quoted price prints with the tick decimals, grouped, and reads back', () => {
    let checked = 0;
    const subTick = [];
    for (const { instrument: i, summary } of ALL) {
      const d = Math.min(decimalsByExpansion(i.tick_size), 10);
      const quoted = summary
        ? [summary.mark_price, summary.last, summary.high, summary.low, summary.bid_price, summary.ask_price, summary.estimated_delivery_price]
        : [i.tick_size * 12345, i.tick_size, i.tick_size * 1e6 + i.tick_size];
      for (const price of quoted) {
        if (price == null) continue;
        const text = fmtPrice(price, i);
        const ctx = `${i.instrument_name}: fmtPrice(${price}) with tick ${i.tick_size} -> "${text}"`;
        assert.match(text, /^\d{1,3}(,\d{3})*(\.\d+)?$/, 'plain digits with thousands separators. ' + ctx);
        if (price > 0 && price < i.tick_size) {
          // a price below one tick cannot be shown at the tick precision: it gets enough decimals to be read
          subTick.push(i.instrument_name);
          assert.ok(fracLen(text) > d && fracLen(text) <= 10, 'more decimals than the tick, ten at most. ' + ctx);
          assert.ok(num(text) > 0, 'never printed as zero. ' + ctx);
          assert.ok(Math.abs(num(text) - price) <= price * 5.0001e-4 || fracLen(text) === 10, 'four significant digits. ' + ctx);
        } else {
          assert.equal(fracLen(text), d, 'decimals of the tick. ' + ctx);
          assert.ok(Math.abs(num(text) - price) <= 0.5 * 10 ** -d * (1 + 1e-9) + price * 1e-12, 'reads back to the price. ' + ctx);
        }
        if (price >= 999.9995) assert.ok(text.includes(','), 'thousands separator. ' + ctx);
        checked++;
      }
    }
    assert.ok(checked > 700, `only ${checked} prices were checked`);
    // the testnet lists SHIB with a tick of 0.01 and a price of 0.00000315: the one market this touches
    assert.deepEqual([...new Set(subTick)], ['SHIB_USDC-PERPETUAL']);
  });

  test('a positive price smaller than one tick is shown with adaptive decimals instead of "0.00"', () => {
    const shib = { tick_size: 0.01 };
    assert.equal(fmtPrice(0.00000315, shib), '0.000003150');
    assert.equal(fmtPrice(0.0004286, shib), '0.0004286');
    assert.equal(fmtPrice(0.00999, shib), '0.009990');
    assert.equal(fmtPrice(0.004, { tick_size: 0.1 }), '0.004000');
    assert.equal(fmtPrice(0.05, { tick_size: 0.1 }), '0.05000');
    assert.equal(fmtPrice(0.4, { tick_size: 1 }), '0.4000');
    assert.equal(fmtPrice(2, { tick_size: 5 }), '2.00');
    assert.equal(fmtPrice(1e-12, shib), '0.0000000000', 'ten decimals is the limit');
    // from one tick up, the tick precision is back
    assert.equal(fmtPrice(0.01, shib), '0.01');
    assert.equal(fmtPrice(0.0149, shib), '0.01');
    assert.equal(fmtPrice(0.1, { tick_size: 0.1 }), '0.1');
    // a price change below one tick (it can be negative) is readable too
    assert.equal(fmtPrice(-0.00000315, shib), '-0.000003150');
    assert.equal(fmtPrice(-0.004, { tick_size: 0.1 }), '-0.004000');
    // zero is not "smaller than a tick" in that sense: it keeps the tick precision
    assert.equal(fmtPrice(0, shib), '0.00');
    assert.equal(fmtPrice(0, { tick_size: 0.1 }), '0.0');
  });

  test('below a tick the band of tick_size_steps that applies at that price is the one compared with', () => {
    const stepped = { tick_size: 0.0001, tick_size_steps: [{ above_price: 1, tick_size: 0.001 }, { above_price: 100, tick_size: 0.5 }] };
    assert.equal(fmtPrice(0.00005, stepped), '0.00005000');
    assert.equal(fmtPrice(0.0001, stepped), '0.0001');
    assert.equal(fmtPrice(100.2, stepped), '100.2');
  });

  test('the four ticker fixtures print the way a trader would expect', () => {
    const want = {
      'ticker_BTC_USDC-PERPETUAL.json': /^\d{2,3},\d{3}\.\d$/,
      'ticker_ETH_USDC-PERPETUAL.json': /^\d{1,2},?\d{3}\.\d{2}$/,
      'ticker_SOL_USDC-PERPETUAL.json': /^\d{1,3}\.\d{3}$/,
      'ticker_DOGE_USDC-PERPETUAL.json': /^0\.\d{5}$/,
    };
    const instruments = new Map(ALL.map((x) => [x.instrument.instrument_name, x.instrument]));
    for (const [file, shape] of Object.entries(want)) {
      const t = fixture(file).result;
      const inst = instruments.get(t.instrument_name);
      for (const p of [t.mark_price, t.index_price, t.last_price]) assert.match(fmtPrice(p, inst), shape, `${t.instrument_name} ${p}`);
    }
  });

  // The testnet lists SHIB_USDC-PERPETUAL with tick_size 0.01 and a mark price of 0.00000315.
  test('a positive fixture price is never printed as zero', () => {
    const zeros = [];
    let seen = 0;
    for (const { instrument: i, summary } of ALL) {
      if (!summary) continue;
      for (const price of [summary.mark_price, summary.last, summary.bid_price, summary.ask_price, summary.high, summary.low, summary.estimated_delivery_price]) {
        if (!(price > 0)) continue;
        seen++;
        const text = fmtPrice(price, i);
        if (/^0(\.0*)?$/.test(text)) zeros.push(`${i.instrument_name}: ${price} -> "${text}"`);
      }
    }
    assert.ok(seen > 700);
    assert.deepEqual(zeros, []);
  });

  test('the SHIB fixture row prints its real price', () => {
    const shib = ALL.find((x) => x.instrument.instrument_name === 'SHIB_USDC-PERPETUAL');
    assert.equal(shib.instrument.tick_size, 0.01);
    assert.equal(shib.summary.mark_price, 0.00000315);
    assert.equal(fmtPrice(shib.summary.mark_price, shib.instrument), '0.000003150');
  });
});

describe('priceDecimals', () => {
  test('with an instrument: the decimals of its tick', () => {
    assert.equal(priceDecimals(44239.2, { tick_size: 0.1 }), 1);
    assert.equal(priceDecimals(1422.91, { tick_size: 0.01 }), 2);
    assert.equal(priceDecimals(0.7545, { tick_size: 0.0005 }), 4);
    assert.equal(priceDecimals(44217.5, { tick_size: 2.5 }), 1);
    assert.equal(priceDecimals(3, { tick_size: 1 }), 0);
    assert.equal(priceDecimals(1234567, { tick_size: 10 }), 0);
    assert.equal(priceDecimals(0.00005671, { tick_size: 1e-8 }), 8);
  });

  test('the tick of the price band when the instrument has tick_size_steps', () => {
    const stepped = { tick_size: 0.0001, tick_size_steps: [{ above_price: 1, tick_size: 0.001 }, { above_price: 100, tick_size: 0.5 }] };
    assert.equal(priceDecimals(0.5, stepped), 4);
    assert.equal(priceDecimals(5, stepped), 3);
    assert.equal(priceDecimals(1500, stepped), 1);
  });

  test('a value smaller than one tick gets the adaptive decimals, never fewer than the tick has', () => {
    assert.equal(priceDecimals(0.00000315, { tick_size: 0.01 }), 9);
    assert.equal(priceDecimals(-0.00000315, { tick_size: 0.01 }), 9, 'a falling price change');
    assert.equal(priceDecimals(0.004, { tick_size: 0.01 }), 6);
    assert.equal(priceDecimals(0.05, { tick_size: 0.1 }), 5);
    assert.equal(priceDecimals(0.4, { tick_size: 1 }), 4);
    assert.equal(priceDecimals(2, { tick_size: 5 }), 2);
    assert.equal(priceDecimals(2000, { tick_size: 5000 }), 1);
    // an odd tick with more decimals than the adaptive rule would give: the tick's own decimals are the floor
    assert.equal(priceDecimals(1100, { tick_size: 1234.567 }), 3);
    assert.equal(priceDecimals(150, { tick_size: 250.125 }), 3);
    assert.equal(priceDecimals(1.5, { tick_size: 2.125 }), 3);
    // exactly one tick, or anything above it, is back on the tick precision
    assert.equal(priceDecimals(0.01, { tick_size: 0.01 }), 2);
    assert.equal(priceDecimals(-0.01, { tick_size: 0.01 }), 2);
    assert.equal(priceDecimals(0.0101, { tick_size: 0.01 }), 2);
  });

  test('zero and missing prices keep the tick precision', () => {
    for (const nothing of [0, -0, null, undefined, NaN]) {
      assert.equal(priceDecimals(nothing, { tick_size: 0.01 }), 2, String(nothing));
      assert.equal(priceDecimals(nothing, { tick_size: 0.1 }), 1, String(nothing));
    }
  });

  test('never more than ten decimals', () => {
    assert.equal(priceDecimals(0.000000000123, { tick_size: 1e-12 }), 10);
    assert.equal(priceDecimals(1e-13, { tick_size: 1e-12 }), 10);
    assert.equal(priceDecimals(1e-12, { tick_size: 0.01 }), 10);
    assert.equal(priceDecimals(1e-30), 10);
  });

  test('without an instrument: the adaptive decimals for the size of the price', () => {
    for (const price of [44239.2, 1422.91, 999.99, 1, 0.75469, 0.044579, 0.003738, 0.00005671, 0.00000315, 1e-7, 0, -12.5, -0.0004]) {
      assert.equal(priceDecimals(price), adaptiveDecimals(price), `priceDecimals(${price})`);
      assert.equal(priceDecimals(price, null), adaptiveDecimals(price), `priceDecimals(${price}, null)`);
    }
  });

  test('fmtPrice prints exactly that many decimals, for every fixture instrument and price', () => {
    const rand = rng(21);
    let checked = 0;
    for (const { instrument: i, summary } of ALL) {
      const prices = [i.tick_size, i.tick_size * 0.999, i.tick_size / 3, i.tick_size * 12345, rand() * i.tick_size, rand() * i.tick_size * 1e5];
      if (summary) prices.push(summary.mark_price, summary.last, summary.bid_price, summary.ask_price);
      for (const price of prices) {
        if (price == null) continue;
        for (const inst of [i, undefined]) {
          const text = fmtPrice(price, inst);
          assert.equal(fracLen(text), priceDecimals(price, inst), `${i.instrument_name}: fmtPrice(${price}) -> "${text}"`);
          checked++;
        }
      }
    }
    assert.ok(checked > 2000);
  });

  test('is a whole number from 0 to 10 for any price and tick', () => {
    const rand = rng(22);
    for (let n = 0; n < 5000; n++) {
      const tick = Number((10 ** -Math.floor(rand() * 13) * [1, 2.5, 5][Math.floor(rand() * 3)]).toPrecision(3));
      const price = (rand() - 0.3) * 10 ** (Math.floor(rand() * 16) - 10);
      const d = priceDecimals(price, { tick_size: tick });
      assert.ok(Number.isInteger(d) && d >= 0 && d <= 10, `priceDecimals(${price}, tick ${tick}) = ${d}`);
      assert.ok(d >= Math.min(10, decimalsByExpansion(tick)), `fewer decimals than the tick: priceDecimals(${price}, tick ${tick}) = ${d}`);
    }
  });
});

describe('adaptiveDecimals', () => {
  test('bands', () => {
    const cases = [
      [0, 2], [NaN, 2], [undefined, 2],
      [1e6, 1], [1000, 1], [999.99, 2], [1, 2], [0.9999, 4], [0.1, 4],
      [0.0999, 5], [0.05, 5], [0.01, 5], [0.00999, 6], [0.001, 6], [0.0001, 7], [0.00005671, 8], [0.00000315, 9],
      [1e-7, 10], [1e-9, 10], [1e-30, 10],
    ];
    for (const [price, want] of cases) assert.equal(adaptiveDecimals(price), want, `adaptiveDecimals(${price})`);
  });

  test('the sign of the price does not matter', () => {
    for (const p of [1234.5, 12.5, 0.5, 0.05, 0.0005, 3.15e-6]) assert.equal(adaptiveDecimals(-p), adaptiveDecimals(p));
  });

  test('is a whole number from 1 to 10, and never shrinks as the price gets smaller', () => {
    let prev = 0;
    for (let e = 9; e >= -14; e -= 0.01) {
      const d = adaptiveDecimals(10 ** e);
      assert.ok(Number.isInteger(d) && d >= 1 && d <= 10, `adaptiveDecimals(1e${e}) = ${d}`);
      assert.ok(d >= prev, `decimals dropped from ${prev} to ${d} at 1e${e}`);
      prev = d;
    }
  });

  test('prices under a dime keep at least four significant digits', () => {
    const rand = rng(31);
    for (let n = 0; n < 5000; n++) {
      const price = Number((10 ** -(1 + rand() * 5.9)).toPrecision(7)); // 0.1 down to about 1e-7
      const d = adaptiveDecimals(price);
      const shown = Number(price.toFixed(d));
      // four significant digits put the rounding error at or under 5 parts in 10,000
      assert.ok(Math.abs(shown - price) / price <= 5.0001e-4, `${price} shown with ${d} decimals as ${shown}`);
    }
  });
});

describe('fmtUsd', () => {
  test('missing or non-finite values are a dash', () => {
    for (const bad of [null, undefined, NaN, Infinity, -Infinity]) {
      assert.equal(fmtUsd(bad), DASH);
      assert.equal(fmtUsd(bad, { sign: true, compact: true }), DASH);
    }
  });

  test('two decimals, thousands separators, a typographic minus before the dollar sign', () => {
    assert.equal(fmtUsd(0), '$0.00');
    assert.equal(fmtUsd(1), '$1.00');
    assert.equal(fmtUsd(1234.5), '$1,234.50');
    assert.equal(fmtUsd(1234567.891), '$1,234,567.89');
    assert.equal(fmtUsd(-1234.567), MINUS + '$1,234.57');
    assert.equal(fmtUsd(-0.5), MINUS + '$0.50');
    assert.equal(fmtUsd(99.999), '$100.00');
    assert.equal(fmtUsd(0.01), '$0.01');
  });

  test('sign: gains get a plus, losses a minus, zero neither', () => {
    assert.equal(fmtUsd(12.3, { sign: true }), '+$12.30');
    assert.equal(fmtUsd(-12.3, { sign: true }), MINUS + '$12.30');
    assert.equal(fmtUsd(0, { sign: true }), '$0.00');
    assert.equal(fmtUsd(-0, { sign: true }), '$0.00');
    assert.equal(fmtUsd(12.3), '$12.30');
    assert.equal(fmtUsd(12.3, { sign: false }), '$12.30');
  });

  test('values under a cent get four decimals instead of vanishing', () => {
    assert.equal(fmtUsd(0.004), '$0.0040');
    assert.equal(fmtUsd(0.0099), '$0.0099');
    assert.equal(fmtUsd(0.0001), '$0.0001');
    assert.equal(fmtUsd(-0.0042, { sign: true }), MINUS + '$0.0042');
    assert.equal(fmtUsd(0.0042, { sign: true }), '+$0.0042');
    assert.equal(fmtUsd(0.01), '$0.01');
    assert.equal(fmtUsd(0.0123), '$0.01');
  });

  test('an explicit number of decimals wins', () => {
    assert.equal(fmtUsd(1.23456, { decimals: 4 }), '$1.2346');
    assert.equal(fmtUsd(0.02212, { decimals: 4 }), '$0.0221');
    assert.equal(fmtUsd(1234.5, { decimals: 0 }), '$1,235');
    assert.equal(fmtUsd(0.004, { decimals: 2 }), '$0.00');
    assert.equal(fmtUsd(-3.14159, { decimals: 3, sign: true }), MINUS + '$3.142');
  });

  test('a value that rounds to zero never keeps a sign ("-$0.00", "+$0.00")', () => {
    const tiny = [0.004, 0.0049, 0.00499999, 0.001, 1e-5, 0.00004, 0.000049, 1e-9, 1e-300, Number.MIN_VALUE];
    for (const v of tiny) {
      for (const opts of [{}, { sign: true }, { decimals: 2 }, { decimals: 2, sign: true }, { decimals: 0, sign: true }, { decimals: 4, sign: true }, { compact: true, sign: true }]) {
        for (const value of [v, -v]) {
          const text = fmtUsd(value, opts);
          assert.doesNotMatch(text, /^[+\u2212-]\$0(\.0+)?$/, `fmtUsd(${value}, ${JSON.stringify(opts)}) = ${text}`);
          if (num(text.replace(/[^\d.,]/g, '')) === 0) assert.match(text, /^\$0(\.0+)?$/, `fmtUsd(${value}, ${JSON.stringify(opts)}) = ${text}`);
        }
      }
    }
    assert.equal(fmtUsd(-0.004, { decimals: 2 }), '$0.00');
    assert.equal(fmtUsd(-0.00004), '$0.0000');
    assert.equal(fmtUsd(-1e-12, { sign: true }), '$0.0000');
  });

  test('compact: thousands and up are abbreviated, smaller values are not', () => {
    assert.equal(fmtUsd(999.99, { compact: true }), '$999.99');
    assert.equal(fmtUsd(12.5, { compact: true }), '$12.50');
    assert.equal(fmtUsd(0, { compact: true }), '$0.00');
    assert.equal(fmtUsd(1000, { compact: true }), '$1.00K');
    assert.equal(fmtUsd(1500, { compact: true }), '$1.50K');
    assert.equal(fmtUsd(45678, { compact: true }), '$45.7K');
    assert.equal(fmtUsd(1234567, { compact: true }), '$1.23M');
    assert.equal(fmtUsd(492180706.25, { compact: true }), '$492M');
    assert.equal(fmtUsd(2438912345.67, { compact: true }), '$2.44B');
    assert.equal(fmtUsd(-2500000, { compact: true }), MINUS + '$2.50M');
    assert.equal(fmtUsd(-2500000, { compact: true, sign: true }), MINUS + '$2.50M');
    assert.equal(fmtUsd(1500, { compact: true, sign: true }), '+$1.50K');
  });

  test('reads back to the value it was given, with the right sign', () => {
    const rand = rng(41);
    for (let n = 0; n < 4000; n++) {
      const scale = 10 ** (Math.floor(rand() * 11) - 4);
      const v = (rand() - 0.5) * 2 * scale;
      const text = fmtUsd(v, { sign: true });
      const m = /^([+\u2212]?)\$(\d{1,3}(?:,\d{3})*\.(\d+))$/.exec(text);
      assert.ok(m, `fmtUsd(${v}) = ${text}`);
      const shown = num(m[2]);
      const d = m[3].length;
      assert.ok(Math.abs(shown - Math.abs(v)) <= 0.5 * 10 ** -d * (1 + 1e-9) + Math.abs(v) * 1e-12, `fmtUsd(${v}) = ${text}`);
      if (shown === 0) assert.equal(m[1], '', `zero must be unsigned: fmtUsd(${v}) = ${text}`);
      else assert.equal(m[1], v > 0 ? '+' : MINUS, `fmtUsd(${v}) = ${text}`);
    }
  });
});

describe('usdDecimals', () => {
  test('two decimals, four for a value under a cent', () => {
    for (const v of [0, -0, 0.01, 0.0100001, 0.5, 1, 12.345, 1234.5, 1e9]) {
      assert.equal(usdDecimals(v), 2, `usdDecimals(${v})`);
      assert.equal(usdDecimals(-v), 2, `usdDecimals(${-v})`);
    }
    for (const v of [0.0099999, 0.009, 0.004, 0.0001, 0.00004, 1e-9, Number.MIN_VALUE]) {
      assert.equal(usdDecimals(v), 4, `usdDecimals(${v})`);
      assert.equal(usdDecimals(-v), 4, `usdDecimals(${-v})`);
    }
  });

  test('an explicit number of decimals wins, including 0; null and undefined mean "not asked for"', () => {
    assert.equal(usdDecimals(0.004, 2), 2);
    assert.equal(usdDecimals(1234.5, 0), 0);
    assert.equal(usdDecimals(1234.5, 4), 4);
    assert.equal(usdDecimals(0.004, 0), 0);
    assert.equal(usdDecimals(0.004, 6), 6);
    assert.equal(usdDecimals(0.004, undefined), 4);
    assert.equal(usdDecimals(0.004, null), 4);
    assert.equal(usdDecimals(5, null), 2);
  });

  test('something that is not a number still gets a usable precision', () => {
    for (const bad of [NaN, null, undefined, Infinity, -Infinity]) assert.equal(usdDecimals(bad), 2, String(bad));
  });

  test('is exactly the number of decimals fmtUsd prints', () => {
    const rand = rng(43);
    const values = [0, 0.004, 0.0099, 0.00995, 0.009999, 0.01, 0.0100001, 0.5, 999.99, 1234.5];
    for (let n = 0; n < 3000; n++) values.push(rand() * 10 ** (Math.floor(rand() * 10) - 6));
    for (const v of values) {
      for (const value of [v, -v]) {
        for (const decimals of [undefined, 0, 2, 3, 4]) {
          const text = fmtUsd(value, { sign: true, decimals });
          assert.equal(fracLen(text), usdDecimals(value, decimals), `fmtUsd(${value}, {decimals: ${decimals}}) = ${text}`);
        }
      }
    }
  });
});

// ------------------------------------------------------------------ compact

const UNIT = { '': 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

function parseCompact(text) {
  const m = /^(\u2212?)(\d[\d,]*(?:\.\d+)?)([KMBT]?)$/.exec(text);
  assert.ok(m, `not a compact number: ${JSON.stringify(text)}`);
  return { value: (m[1] ? -1 : 1) * num(m[2]) * UNIT[m[3]], mantissa: num(m[2]), suffix: m[3], negative: !!m[1] };
}

/**
 * Values whose mantissa rounds up to 1000 in their unit (999.5K and so on):
 * the rounding carries, so they are shown as 1.00 of the next unit.
 */
function roundsToAThousand(v) {
  const a = Math.abs(v);
  if (a >= 999.5 && a < 999.995) return true;
  for (const unit of [1e3, 1e6, 1e9]) if (a / unit >= 999.5 && a / unit < 1000) return true;
  return false;
}

function compactSweep() {
  const rand = rng(51);
  const mantissas = [1, 1.004, 1.005, 1.5, 2.5, 9.994, 9.999, 10, 10.04, 50, 99.94, 99.99, 100, 100.4, 500, 999, 999.4, 999.49];
  const values = [];
  for (const unit of [1, 1e3, 1e6, 1e9, 1e12]) {
    for (const m of mantissas) values.push(m * unit);
    for (let n = 0; n < 400; n++) values.push(Number((1 + rand() * 998).toPrecision(1 + Math.floor(rand() * 9))) * unit);
  }
  return values;
}

function checkCompact(v) {
  const text = fmtCompact(v);
  const p = parseCompact(text);
  const ctx = `fmtCompact(${v}) = "${text}"`;
  // three significant digits: the text is within half a percent of the value
  assert.ok(Math.abs(p.value - v) <= Math.abs(v) * 0.00501, 'wrong magnitude. ' + ctx);
  // the mantissa stays under 1000 until there is no bigger unit left
  if (p.suffix !== 'T') assert.ok(p.mantissa < 1000, 'mantissa of 1000 or more should move to the next unit. ' + ctx);
  assert.equal(p.negative, v < 0, 'sign. ' + ctx);
  assert.doesNotMatch(text, /e/i, ctx);
}

describe('fmtCompact', () => {
  test('missing or non-finite values are a dash', () => {
    for (const bad of [null, undefined, NaN, Infinity, -Infinity]) assert.equal(fmtCompact(bad), DASH);
  });

  test('exact text across the units', () => {
    const cases = [
      [1, '1.00'], [12.345, '12.35'], [99.5, '99.50'], [100, '100'], [999, '999'], [999.4, '999'],
      [999.995, '1.00K'], [1000, '1.00K'], [1500, '1.50K'], [12345, '12.3K'], [123456, '123K'], [999499, '999K'],
      [1e6, '1.00M'], [1234567, '1.23M'], [10780448.8, '10.8M'], [492180706.25, '492M'],
      [1e9, '1.00B'], [2.5e9, '2.50B'], [1e12, '1.00T'], [1.5e13, '15.0T'], [1e15, '1,000T'], [1.5e15, '1,500T'],
    ];
    for (const [v, want] of cases) assert.equal(fmtCompact(v), want, `fmtCompact(${v})`);
  });

  test('negatives carry a typographic minus', () => {
    assert.equal(fmtCompact(-999), MINUS + '999');
    assert.equal(fmtCompact(-1000), MINUS + '1.00K');
    assert.equal(fmtCompact(-1500), MINUS + '1.50K');
    assert.equal(fmtCompact(-1e6), MINUS + '1.00M');
    assert.equal(fmtCompact(-2.5e9), MINUS + '2.50B');
    assert.equal(fmtCompact(-1e12), MINUS + '1.00T');
    assert.equal(fmtCompact(-1e15), MINUS + '1,000T');
  });

  test('zero is a plain "0", and fractions are plain numbers', () => {
    assert.equal(fmtCompact(0), '0');
    assert.equal(fmtCompact(-0), '0');
    for (const v of [0, -0, 0.5, 0.0001, 0.00001, 0.00004]) {
      const text = fmtCompact(v);
      assert.match(text, /^\d+(\.\d+)?$/, `fmtCompact(${v}) = ${text}`);
    }
    assert.equal(parseCompact(fmtCompact(0)).value, 0);
    assert.equal(parseCompact(fmtCompact(-0)).value, 0);
    assert.equal(fmtCompact(0.5), '0.5000');
    assert.equal(fmtCompact(0.1234567), '0.1235');
    assert.equal(fmtCompact(0.0001), '0.0001');
    assert.equal(fmtCompact(0.00004), '0.0000', 'too small to show, but not the exact zero');
    assert.equal(fmtCompact(0.99994), '0.9999');
    assert.equal(fmtCompact(-0.5), MINUS + '0.5000');
    assert.equal(fmtCompact(-0.004), MINUS + '0.0040');
  });

  test('a negative value that rounds to zero is not printed as a negative zero', () => {
    for (const v of [-0.00001, -0.00004, -0.0000499, -1e-9, -Number.MIN_VALUE]) {
      const text = fmtCompact(v);
      assert.doesNotMatch(text, /^[\u2212-]0(\.0+)?$/, `fmtCompact(${v}) = ${text}`);
      assert.equal(text, '0.0000', `fmtCompact(${v})`);
    }
    // the smallest value that still shows a digit keeps its sign
    assert.equal(fmtCompact(-0.00005), MINUS + '0.0001');
    assert.equal(fmtCompact(-0.0001), MINUS + '0.0001');
  });

  test('magnitude, unit and sign hold across a sweep of every unit', () => {
    const values = compactSweep();
    assert.ok(values.length > 2000);
    for (const v of values) {
      checkCompact(v);
      checkCompact(-v);
    }
  });

  test('the text never goes down when the value goes up', () => {
    const rand = rng(53);
    const values = compactSweep();
    // ...including across every carry into the next unit
    for (const unit of [1, 1e3, 1e6, 1e9]) {
      for (const m of [999.4, 999.49, 999.5, 999.6, 999.94, 999.95, 999.99, 999.994, 999.995, 999.999, 1000, 1000.4, 1004.9, 1005]) values.push(m * unit);
      for (let n = 0; n < 100; n++) values.push((999 + rand() * 7) * unit);
    }
    values.sort((a, b) => a - b);
    let prev = -Infinity;
    let prevV = 0;
    for (const v of values) {
      const shown = parseCompact(fmtCompact(v)).value;
      assert.ok(shown >= prev, `fmtCompact(${prevV}) reads ${prev} but fmtCompact(${v}) reads ${shown}`);
      prev = shown;
      prevV = v;
    }
  });

  test('every 24h volume in the book-summary fixture', () => {
    let zeros = 0;
    let checked = 0;
    for (const { summary } of ALL) {
      if (!summary) continue;
      for (const v of [summary.volume, summary.volume_usd, summary.open_interest]) {
        if (v == null) continue;
        checked++;
        if (v === 0) {
          zeros++;
          assert.equal(fmtCompact(v), '0', 'a market that has not traded shows a plain 0');
        } else if (v >= 1) checkCompact(v);
        else assert.match(fmtCompact(v), /^\d\.\d{4}$/, `fmtCompact(${v})`);
      }
    }
    assert.ok(checked > 500, `only ${checked} figures were checked`);
    assert.ok(zeros > 0, 'the fixture has markets without volume');
  });

  // When the mantissa rounds up to 1,000 the figure moves to the next unit: 999,950 is "1.00M",
  // never "1,000K" (and never, as an earlier version printed, "1.00K").
  test('boundary: 999,500 to 999,999 is "1.00M"', () => {
    assert.equal(fmtCompact(999950), '1.00M');
    assert.equal(fmtCompact(999999), '1.00M');
    assert.equal(fmtCompact(999500), '1.00M');
    assert.equal(fmtCompact(999999.99), '1.00M');
    assert.equal(fmtCompact(-999950), MINUS + '1.00M');
    // just below the carry the figure stays in thousands
    assert.equal(fmtCompact(999499), '999K');
    assert.equal(fmtCompact(999499.99), '999K');
    assert.equal(fmtCompact(-999499), MINUS + '999K');
  });

  test('boundary: 999.95e6 is "1.00B" and 999.95e9 is "1.00T"', () => {
    assert.equal(fmtCompact(999.95e6), '1.00B');
    assert.equal(fmtCompact(999.5e6), '1.00B');
    assert.equal(fmtCompact(-999.95e6), MINUS + '1.00B');
    assert.equal(fmtCompact(999.4e6), '999M');
    assert.equal(fmtCompact(999.95e9), '1.00T');
    assert.equal(fmtCompact(999.5e9), '1.00T');
    assert.equal(fmtCompact(999.4e9), '999B');
  });

  test('boundary: 999.5 to 999.99 is "1.00K", not "1,000"', () => {
    assert.equal(fmtCompact(999.5), '1.00K');
    assert.equal(fmtCompact(999.994), '1.00K');
    assert.equal(fmtCompact(999.99), '1.00K');
    assert.equal(fmtCompact(999.999), '1.00K');
    assert.equal(fmtCompact(-999.994), MINUS + '1.00K');
    assert.equal(fmtCompact(999.49), '999');
    assert.equal(fmtCompact(-999.49), MINUS + '999');
  });

  test('there is no unit above T: trillions keep counting instead of carrying', () => {
    assert.equal(fmtCompact(999.4e12), '999T');
    assert.equal(fmtCompact(999.5e12), '1,000T');
    assert.equal(fmtCompact(999.95e12), '1,000T');
    assert.equal(fmtCompact(123456e12), '123,456T');
  });

  // BUG (js/lib/format.js:118-124 fmtCompact): the number of decimals is chosen from the mantissa
  // BEFORE it is rounded. A mantissa of 9.995..9.999 is given two decimals and prints "10.00", one of
  // 99.95..99.99 is given one and prints "100.0": four significant digits where the neighbours on
  // either side ("9.99K", "10.0K"; "99.9K", "100K") have three. Only the carry at 1,000 is handled.
  test('a mantissa that rounds up to 10 or to 100 keeps three significant digits ("10.0K", "100K")', () => {
    assert.equal(fmtCompact(9994), '9.99K');
    assert.equal(fmtCompact(9996), '10.0K');
    assert.equal(fmtCompact(10000), '10.0K');
    assert.equal(fmtCompact(99940), '99.9K');
    assert.equal(fmtCompact(99960), '100K');
    assert.equal(fmtCompact(100000), '100K');
    assert.equal(fmtCompact(9.996e6), '10.0M');
    assert.equal(fmtCompact(99.96e9), '100B');
    assert.equal(fmtCompact(-9996), MINUS + '10.0K');
    assert.equal(fmtUsd(9996000, { compact: true }), '$10.0M');
  });

  test('magnitude and unit hold inside the rounds-to-1000 windows too', () => {
    const rand = rng(52);
    const values = [];
    for (const unit of [1, 1e3, 1e6, 1e9]) {
      for (const m of [999.5, 999.6, 999.94, 999.95, 999.99, 999.994, 999.999]) values.push(m * unit);
      for (let n = 0; n < 50; n++) values.push((999.5 + rand() * 0.4999) * unit);
    }
    const inWindow = values.filter(roundsToAThousand);
    assert.ok(inWindow.length > 200);
    const bad = [];
    for (const v of inWindow) {
      try {
        checkCompact(v);
        checkCompact(-v);
        // and each of them is exactly 1.00 of the next unit up
        assert.match(fmtCompact(v), /^1\.00[KMBT]$/, `fmtCompact(${v}) = ${fmtCompact(v)}`);
      } catch (e) {
        bad.push(e.message);
      }
    }
    assert.equal(bad.length, 0, `${bad.length} of ${inWindow.length} values are wrong, e.g. ${bad.slice(0, 4).join(' | ')}`);
  });

  test('fmtUsd compact: a $999,950 volume is "$1.00M"', () => {
    assert.equal(fmtUsd(999950, { compact: true }), '$1.00M');
    assert.equal(fmtUsd(999.95e6, { compact: true }), '$1.00B');
    assert.equal(fmtUsd(-999950, { compact: true }), MINUS + '$1.00M');
    assert.equal(fmtUsd(999950, { compact: true, sign: true }), '+$1.00M');
    assert.equal(fmtUsd(999499, { compact: true }), '$999K');
  });
});

describe('fmtPct', () => {
  test('missing or non-finite values are a dash', () => {
    for (const bad of [null, undefined, NaN, Infinity, -Infinity]) assert.equal(fmtPct(bad), DASH);
  });

  test('signed by default, two decimals', () => {
    assert.equal(fmtPct(1.23), '+1.23%');
    assert.equal(fmtPct(-1.23), MINUS + '1.23%');
    assert.equal(fmtPct(0), '0.00%');
    assert.equal(fmtPct(-0), '0.00%');
    assert.equal(fmtPct(100), '+100.00%');
    assert.equal(fmtPct(1234.567), '+1,234.57%');
    assert.equal(fmtPct(-1.9429), MINUS + '1.94%');
  });

  test('sign: false drops the plus but a loss still shows its minus', () => {
    assert.equal(fmtPct(1.23, { sign: false }), '1.23%');
    assert.equal(fmtPct(-1.23, { sign: false }), MINUS + '1.23%');
    assert.equal(fmtPct(0, { sign: false }), '0.00%');
  });

  test('custom decimals, as used for commissions', () => {
    assert.equal(fmtPct(0.00035 * 100, { sign: false, decimals: 3 }), '0.035%');
    assert.equal(fmtPct(0.00015 * 100, { sign: false, decimals: 3 }), '0.015%');
    assert.equal(fmtPct(0 * 100, { sign: false, decimals: 3 }), '0.000%');
    assert.equal(fmtPct(-0.0001 * 100, { sign: false, decimals: 3 }), MINUS + '0.010%');
    assert.equal(fmtPct(12.3456, { decimals: 0 }), '+12%');
    assert.equal(fmtPct(12.3456, { decimals: 1 }), '+12.3%');
    for (const { instrument: i } of ALL) {
      for (const c of [i.maker_commission, i.taker_commission]) {
        assert.match(fmtPct(c * 100, { sign: false, decimals: 3 }), /^\u2212?\d\.\d{3}%$/, `${i.instrument_name} commission ${c}`);
      }
    }
  });

  test('never "-0.00%" or "+0.00%"', () => {
    const rand = rng(61);
    for (const decimals of [0, 1, 2, 3, 4]) {
      const half = 0.5 * 10 ** -decimals;
      const tiny = [0, half * 0.001, half * 0.2, half * 0.5, half * 0.98, half * 0.999999, 1e-12, 1e-300, Number.MIN_VALUE];
      for (let n = 0; n < 300; n++) tiny.push(rand() * half * 0.9999);
      for (const v of tiny) {
        for (const value of [v, -v]) {
          for (const sign of [true, false]) {
            const text = fmtPct(value, { decimals, sign });
            assert.match(text, /^0(\.0+)?%$/, `fmtPct(${value}, {decimals: ${decimals}, sign: ${sign}}) = ${text}`);
          }
        }
      }
    }
    assert.equal(fmtPct(-0.004), '0.00%');
    assert.equal(fmtPct(0.004), '0.00%');
    assert.equal(fmtPct(-0.0049999), '0.00%');
  });

  test('a signed zero can never be produced by any value', () => {
    const rand = rng(62);
    const values = [0.005, 0.0050000001, 0.015, 0.025, 1.005, 2.675, 1.115, 0.045, 100.005, 1e-7, 5e-5, 4.9999e-5, 5.0001e-5];
    for (let n = 0; n < 3000; n++) values.push((rand() - 0.5) * 10 ** (Math.floor(rand() * 8) - 5));
    for (const v of values) {
      for (const decimals of [0, 1, 2, 3, 4]) {
        for (const value of [v, -v]) {
          const text = fmtPct(value, { decimals });
          assert.doesNotMatch(text, /^[+\u2212-]0(\.0+)?%$/, `fmtPct(${value}, {decimals: ${decimals}}) = ${text}`);
          assert.match(text, /^[+\u2212]?\d{1,3}(,\d{3})*(\.\d+)?%$/, `fmtPct(${value}, {decimals: ${decimals}}) = ${text}`);
        }
      }
    }
  });
});

describe('fmtFunding', () => {
  test('a rate fraction becomes a percentage with four decimals', () => {
    // the doc comment says "0.0100%"; a leading plus is tolerated here, see the report notes
    assert.match(fmtFunding(0.0001), /^\+?0\.0100%$/);
    assert.match(fmtFunding(0.00001011), /^\+?0\.0010%$/);
    assert.equal(fmtFunding(-0.0001), MINUS + '0.0100%');
    assert.equal(fmtFunding(-3.398e-5), MINUS + '0.0034%');
    assert.equal(fmtFunding(0), '0.0000%');
    assert.match(fmtFunding(0.0125), /^\+?1\.2500%$/);
  });

  test('missing or non-finite rates are a dash', () => {
    for (const bad of [null, undefined, NaN, Infinity]) assert.equal(fmtFunding(bad), DASH);
  });

  test('a rate too small to show is an unsigned zero', () => {
    for (const r of [1e-8, -1e-8, 4.9e-7, -4.9e-7, 1e-12, -1e-12, -0]) assert.equal(fmtFunding(r), '0.0000%', `fmtFunding(${r})`);
  });

  test('every funding rate in the fixtures prints and reads back', () => {
    const rates = ALL.filter((x) => x.summary).map((x) => x.summary.funding_8h);
    for (const f of ['ticker_BTC_USDC-PERPETUAL.json', 'ticker_ETH_USDC-PERPETUAL.json', 'ticker_SOL_USDC-PERPETUAL.json', 'ticker_DOGE_USDC-PERPETUAL.json']) {
      const t = fixture(f).result;
      rates.push(t.funding_8h, t.current_funding);
    }
    let seen = 0;
    for (const rate of rates) {
      if (rate == null) continue;
      const text = fmtFunding(rate);
      const m = /^([+\u2212]?)(\d+\.\d{4})%$/.exec(text);
      assert.ok(m, `fmtFunding(${rate}) = ${text}`);
      assert.ok(Math.abs(Number(m[2]) - Math.abs(rate * 100)) <= 0.00005 * (1 + 1e-6), `fmtFunding(${rate}) = ${text}`);
      if (Number(m[2]) === 0) assert.equal(m[1], '');
      else assert.equal(m[1] === MINUS, rate < 0, `fmtFunding(${rate}) = ${text}`);
      seen++;
    }
    assert.ok(seen > 150);
  });
});

describe('fmtAmount', () => {
  test('missing or non-finite amounts are a dash', () => {
    for (const bad of [null, undefined, NaN, Infinity]) assert.equal(fmtAmount(bad, { min_trade_amount: 0.1 }), DASH);
  });

  test('uses the precision of the lot, without padding zeros', () => {
    assert.equal(fmtAmount(0.0001, { min_trade_amount: 0.0001 }), '0.0001');
    assert.equal(fmtAmount(0.0226, { min_trade_amount: 0.0001 }), '0.0226');
    assert.equal(fmtAmount(1.5, { min_trade_amount: 0.01 }), '1.5');
    assert.equal(fmtAmount(2, { min_trade_amount: 0.01 }), '2');
    assert.equal(fmtAmount(1234.5, { min_trade_amount: 0.1 }), '1,234.5');
    assert.equal(fmtAmount(13376, { min_trade_amount: 1 }), '13,376');
    assert.equal(fmtAmount(100000, { min_trade_amount: 100000 }), '100,000');
    assert.equal(fmtAmount(317460000000, { min_trade_amount: 100000 }), '317,460,000,000');
    assert.equal(fmtAmount(0, { min_trade_amount: 0.01 }), '0');
  });

  test('the precision is that of min_trade_amount, whatever contract_size says', () => {
    assert.equal(fmtAmount(1.2345, { min_trade_amount: 0.01, contract_size: 0.0001 }), '1.23');
    assert.equal(fmtAmount(1.2345, { min_trade_amount: 0.0001, contract_size: 1 }), '1.2345');
    assert.equal(fmtAmount(12.4, { min_trade_amount: 1, contract_size: 0.1 }), '12');
    assert.equal(fmtAmount(0.5, { min_trade_amount: 0.1, contract_size: 10 }), '0.5');
  });

  test('a size is shown without its sign (the side is shown separately)', () => {
    assert.equal(fmtAmount(-0.5, { min_trade_amount: 0.1 }), '0.5');
    assert.equal(fmtAmount(-1234, { min_trade_amount: 1 }), '1,234');
    assert.equal(fmtAmount(-0, { min_trade_amount: 1 }), '0');
  });

  test('without an instrument: six decimals for small sizes, two from 100 up', () => {
    assert.equal(fmtAmount(0.12345678), '0.123457');
    assert.equal(fmtAmount(1.5), '1.5');
    assert.equal(fmtAmount(99.1234567), '99.123457');
    assert.equal(fmtAmount(1234.5678), '1,234.57');
    assert.equal(fmtAmount(0), '0');
    assert.equal(fmtAmount(0, null), '0');
  });

  test('never more than eight decimals', () => {
    assert.equal(fmtAmount(0.123456789012, { min_trade_amount: 1e-12 }), '0.12345679');
  });

  test('every fixture instrument: whole lots print exactly and read back', () => {
    for (const { instrument: i } of ALL) {
      const lot = i.min_trade_amount;
      const d = decimalsByExpansion(lot);
      for (const k of [1, 7, 123, 10001, 1234567]) {
        const amount = Number((k * lot).toFixed(d));
        const text = fmtAmount(amount, i);
        assert.match(text, /^\d{1,3}(,\d{3})*(\.\d+)?$/, `${i.instrument_name}: fmtAmount(${amount}) = ${text}`);
        assert.equal(num(text), amount, `${i.instrument_name}: fmtAmount(${amount}) = ${text}`);
        assert.doesNotMatch(text, /\.\d*0$/, `trailing zero: ${text}`);
        assert.equal(fmtAmount(-amount, i), text);
      }
    }
  });
});

// ------------------------------------------------------------ sign and tone

describe('signOf / toneOf', () => {
  test('signOf is -1, 0 or 1 at the precision shown', () => {
    assert.equal(signOf(5), 1);
    assert.equal(signOf(-5), -1);
    assert.equal(signOf(0), 0);
    assert.equal(signOf(0.005), 1);
    assert.equal(signOf(-0.005), -1);
    assert.equal(signOf(0.004), 0);
    assert.equal(signOf(-0.004), 0);
    assert.equal(signOf(0.00004, 4), 0);
    assert.equal(signOf(0.00006, 4), 1);
    assert.equal(signOf(-0.00006, 4), -1);
    assert.equal(signOf(0.4, 0), 0);
    assert.equal(signOf(0.6, 0), 1);
    assert.equal(signOf(1e-7 * 100, 4), 0);
  });

  test('signOf of nothing is 0, and it never returns -0', () => {
    for (const bad of [null, undefined, NaN, Infinity, -Infinity]) assert.ok(Object.is(signOf(bad), 0), `signOf(${bad})`);
    for (const v of [-0, -0.001, -0.004, -1e-300]) assert.ok(Object.is(signOf(v), 0), `signOf(${v})`);
  });

  test('toneOf names the sign', () => {
    assert.equal(toneOf(1), 'up');
    assert.equal(toneOf(-1), 'down');
    assert.equal(toneOf(0), 'flat');
    assert.equal(toneOf(0.004), 'flat');
    assert.equal(toneOf(-0.004), 'flat');
    assert.equal(toneOf(0.00006, 4), 'up');
    assert.equal(toneOf(null), 'flat');
    assert.equal(toneOf(undefined), 'flat');
    assert.equal(toneOf(NaN), 'flat');
  });

  /** The sign a reader sees in formatted text: +1, -1, or 0 for an unsigned zero. */
  function shownSign(text, zero) {
    if (zero.test(text)) return 0;
    if (text.startsWith('+')) return 1;
    if (text.startsWith(MINUS)) return -1;
    assert.fail(`"${text}" is neither zero nor signed`);
    return NaN;
  }
  const TONE = { '-1': 'down', 0: 'flat', 1: 'up' };

  function sweep(decimals, seed) {
    const rand = rng(seed);
    const unit = 10 ** -decimals;
    const half = unit / 2;
    const values = [0, half * 0.2, half * 0.98, half * 0.999999, half, half * 1.000001, half * 1.02, unit, unit * 1.5, unit * 2.5];
    values.push(0.005, 0.015, 0.025, 0.035, 0.045, 1.005, 1.115, 2.675, 100.005, 1234.565, 5e-5, 5e-7, 4.9e-5, 0.3 - 0.1 - 0.2);
    for (let n = 0; n < 1500; n++) values.push(rand() * unit * 3);
    for (let n = 0; n < 1500; n++) values.push(rand() * 10 ** (Math.floor(rand() * 8) - 4));
    return values.flatMap((v) => [v, -v]);
  }

  test('fmtPct and toneOf agree: a value shown as 0.00% is flat, a signed one is up or down', () => {
    for (const decimals of [0, 1, 2, 3, 4]) {
      for (const v of sweep(decimals, 70 + decimals)) {
        const text = fmtPct(v, { decimals });
        const shown = shownSign(text, /^0(\.0+)?%$/);
        assert.equal(signOf(v, decimals), shown, `fmtPct(${v}, {decimals: ${decimals}}) = ${text} but signOf says ${signOf(v, decimals)}`);
        assert.equal(toneOf(v, decimals), TONE[shown], `fmtPct(${v}, {decimals: ${decimals}}) = ${text} but toneOf says ${toneOf(v, decimals)}`);
      }
    }
  });

  test('fmtFunding and toneOf(rate * 100, 4) agree, as the market screen pairs them', () => {
    const rates = sweep(4, 81).map((v) => v / 100);
    for (const { summary } of ALL) if (summary && summary.funding_8h != null) rates.push(summary.funding_8h, summary.current_funding);
    for (const rate of rates) {
      const text = fmtFunding(rate);
      const shown = shownSign(text, /^0\.0000%$/);
      assert.equal(toneOf(rate * 100, 4), TONE[shown], `fmtFunding(${rate}) = ${text} but the tone is ${toneOf(rate * 100, 4)}`);
    }
  });

  test('fmtUsd with explicit decimals and toneOf at the same decimals agree', () => {
    for (const decimals of [0, 2, 4]) {
      for (const v of sweep(decimals, 90 + decimals)) {
        const text = fmtUsd(v, { sign: true, decimals });
        const shown = shownSign(text, /^\$0(\.0+)?$/);
        assert.equal(toneOf(v, decimals), TONE[shown], `fmtUsd(${v}, {decimals: ${decimals}}) = ${text} but toneOf says ${toneOf(v, decimals)}`);
      }
    }
  });

  test('fmtUsd at its default precision: anything shown as $0.00 is flat', () => {
    for (const v of sweep(2, 95)) {
      const text = fmtUsd(v, { sign: true });
      if (/^\$0(\.0+)?$/.test(text)) assert.equal(toneOf(v), 'flat', `fmtUsd(${v}) = ${text}`);
      if (Math.abs(v) >= 0.01) assert.equal(toneOf(v), TONE[shownSign(text, /^\$0(\.0+)?$/)], `fmtUsd(${v}) = ${text}`);
    }
  });

  // Money (js/ui/kit.js) colours a figure with toneOf(value, usdDecimals(value, decimals)): the
  // precision fmtUsd prints it at. With the plain toneOf(value) a P&L of +0.004 USDC was printed
  // "+$0.0040" in the flat (grey) tone.
  const moneyTone = (value, decimals) => toneOf(value, usdDecimals(value, decimals));

  test('fmtUsd at its default precision: a signed sub-cent value is coloured to match', () => {
    const wrong = [];
    for (const v of [0.004, -0.004, 0.0001, -0.0025, 0.00499, 0.00006, -0.00006, 0.0099, -0.0099]) {
      const text = fmtUsd(v, { sign: true }); // what Money prints
      const tone = moneyTone(v); // how Money colours it
      const shown = shownSign(text, /^\$0(\.0+)?$/);
      if (tone !== TONE[shown]) wrong.push(`${text} is ${tone}`);
    }
    assert.deepEqual(wrong, []);
    assert.equal(moneyTone(0.004), 'up');
    assert.equal(moneyTone(-0.004), 'down');
    assert.equal(moneyTone(0.00004), 'flat', 'shown as $0.0000');
    assert.equal(moneyTone(-0.00004), 'flat');
    assert.equal(moneyTone(0), 'flat');
  });

  test('Money: the tone at usdDecimals() agrees with the sign fmtUsd prints, for any value and any decimals', () => {
    for (const decimals of [undefined, 0, 2, 4]) {
      const values = sweep(decimals ?? 2, 110 + (decimals ?? 9));
      // the hand-over from four decimals to two, where the default precision changes
      values.push(0.00994, 0.00995, 0.009949, 0.0099949, 0.0099951, 0.01, 0.010001, 0.0149, 0.015, -0.00995, -0.0099951, -0.01);
      for (const v of values) {
        const text = fmtUsd(v, { sign: true, decimals });
        const shown = shownSign(text, /^\$0(\.0+)?$/);
        assert.equal(moneyTone(v, decimals), TONE[shown], `fmtUsd(${v}, {decimals: ${decimals}}) = ${text} but Money colours it ${moneyTone(v, decimals)}`);
      }
    }
  });

  test('an explicit precision wins for the colour as it does for the text', () => {
    assert.equal(moneyTone(0.004, 2), 'flat'); // printed "$0.00"
    assert.equal(fmtUsd(0.004, { sign: true, decimals: 2 }), '$0.00');
    assert.equal(moneyTone(0.4, 0), 'flat'); // printed "$0"
    assert.equal(moneyTone(0.6, 0), 'up');
    assert.equal(moneyTone(-0.00006, 4), 'down');
  });
});
