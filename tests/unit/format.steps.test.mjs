// js/lib/format.js: exchange-step arithmetic (decimalsOf, roundToStep,
// tickFor, roundPrice, amountForNotional).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { decimalsOf, roundToStep, tickFor, roundPrice, amountForNotional } from '../../js/lib/format.js';
import { fixtureInstruments, decimalsByExpansion, rng } from './helpers/env.mjs';

const ALL = fixtureInstruments();
const MODES = ['floor', 'round', 'ceil'];

/** The clean decimal number k * step, built from text so it carries no float noise. */
function grid(k, step) {
  return Number((k * step).toFixed(decimalsByExpansion(step)));
}

describe('decimalsOf', () => {
  const cases = [
    [0.1, 1],
    [0.0005, 4],
    [1e-6, 6],
    [1e-8, 8],
    [5e-5, 5],
    [1, 0],
    [10, 0],
    [100000, 0],
    [2.5, 1],
    [0.25, 2],
    [0.05, 2],
    [0.000005, 6],
    [1e-7, 7],
    [1.5e-7, 8],
    [2.5e-9, 10],
    [1e-10, 10],
    [123.456, 3],
    [1e21, 0],
  ];
  for (const [step, want] of cases) {
    test(`decimalsOf(${step}) is ${want}`, () => assert.equal(decimalsOf(step), want));
  }

  test('zero, negative and non-finite steps have no decimals', () => {
    for (const bad of [0, -0, NaN, -0.1, -1e-8, -5, Infinity, -Infinity, undefined, null]) {
      assert.equal(decimalsOf(bad), 0, `decimalsOf(${bad})`);
    }
  });

  test('every power of ten from 1 down to 1e-12, and its multiples 2.5x and 5x', () => {
    for (let d = 0; d <= 12; d++) {
      assert.equal(decimalsOf(Number('1e-' + d)), d, `1e-${d}`);
      assert.equal(decimalsOf(Number('5e-' + d)), d, `5e-${d}`);
      assert.equal(decimalsOf(Number('25e-' + (d + 1))), d + 1, `25e-${d + 1}`);
    }
  });

  test('matches the fixed-point expansion of every tick and lot size in the fixture', () => {
    for (const { instrument: i } of ALL) {
      assert.equal(decimalsOf(i.tick_size), decimalsByExpansion(i.tick_size), `${i.instrument_name} tick ${i.tick_size}`);
      assert.equal(decimalsOf(i.min_trade_amount), decimalsByExpansion(i.min_trade_amount), `${i.instrument_name} lot ${i.min_trade_amount}`);
    }
  });
});

describe('roundToStep', () => {
  test('floor, round and ceil between two grid lines', () => {
    assert.equal(roundToStep(1.234, 0.01, 'floor'), 1.23);
    assert.equal(roundToStep(1.234, 0.01, 'round'), 1.23);
    assert.equal(roundToStep(1.234, 0.01, 'ceil'), 1.24);
    assert.equal(roundToStep(1.236, 0.01, 'floor'), 1.23);
    assert.equal(roundToStep(1.236, 0.01, 'round'), 1.24);
    assert.equal(roundToStep(1.236, 0.01, 'ceil'), 1.24);
    assert.equal(roundToStep(7, 2, 'floor'), 6);
    assert.equal(roundToStep(7, 2, 'ceil'), 8);
    assert.equal(roundToStep(44239.27, 2.5, 'floor'), 44237.5);
    assert.equal(roundToStep(44239.27, 2.5, 'round'), 44240);
    assert.equal(roundToStep(44239.27, 2.5, 'ceil'), 44240);
    assert.equal(roundToStep(1423.3, 0.25, 'floor'), 1423.25);
    assert.equal(roundToStep(1423.3, 0.25, 'ceil'), 1423.5);
  });

  test('the default mode is round, and an unknown mode behaves like round', () => {
    assert.equal(roundToStep(1.236, 0.01), 1.24);
    assert.equal(roundToStep(1.234, 0.01), 1.23);
    assert.equal(roundToStep(1.236, 0.01, 'nearest'), 1.24);
  });

  test('float noise cannot push an on-grid value off the grid', () => {
    // each of these divisions lands a hair under or over a whole number of steps
    assert.equal(roundToStep(0.1 + 0.2, 0.1, 'floor'), 0.3); // 0.30000000000000004
    assert.equal(roundToStep(0.1 + 0.2, 0.1, 'ceil'), 0.3);
    assert.equal(roundToStep(0.1 + 0.2, 0.1, 'round'), 0.3);
    assert.equal(roundToStep(0.3, 0.1, 'floor'), 0.3); // 0.3 / 0.1 = 2.9999999999999996
    assert.equal(roundToStep(0.3, 0.1, 'ceil'), 0.3);
    assert.equal(roundToStep(0.0003, 0.0001, 'floor'), 0.0003); // 2.9999999999999996
    assert.equal(roundToStep(0.0003, 0.0001, 'ceil'), 0.0003);
    assert.equal(roundToStep(0.7, 0.1, 'floor'), 0.7); // 6.999999999999999
    assert.equal(roundToStep(4.35, 0.01, 'floor'), 4.35); // 434.99999999999994
    assert.equal(roundToStep(1.1, 0.1, 'ceil'), 1.1); // 11.000000000000002
    assert.equal(roundToStep(8.2, 0.1, 'floor'), 8.2); // 81.99999999999999
    assert.equal(roundToStep(0.57, 0.01, 'floor'), 0.57); // 56.99999999999999
    assert.equal(roundToStep(1.15, 0.05, 'floor'), 1.15); // 22.999999999999996
    assert.equal(roundToStep(0.3 - 0.1, 0.1, 'ceil'), 0.2); // 0.19999999999999998
    assert.equal(roundToStep(0.1 * 3, 0.1, 'ceil'), 0.3);
  });

  test('the result carries no float noise of its own', () => {
    assert.equal(String(roundToStep(0.1 + 0.2, 0.1)), '0.3');
    assert.equal(String(roundToStep(0.1 * 3, 0.01, 'ceil')), '0.3');
    assert.equal(String(roundToStep(1.1 + 2.2, 0.1, 'floor')), '3.3');
    assert.equal(String(roundToStep(3 * 1.1, 0.01, 'round')), '3.3');
    assert.equal(String(roundToStep(0.07 * 100, 1, 'floor')), '7'); // 7.000000000000001
  });

  test('huge steps (a lot of 100000)', () => {
    assert.equal(roundToStep(250000, 100000, 'floor'), 200000);
    assert.equal(roundToStep(250000, 100000, 'ceil'), 300000);
    assert.equal(roundToStep(249999, 100000, 'round'), 200000);
    assert.equal(roundToStep(250001, 100000, 'round'), 300000);
    assert.equal(roundToStep(99999, 100000, 'floor'), 0);
    assert.equal(roundToStep(99999.999, 100000, 'floor'), 0);
    assert.equal(roundToStep(100000, 100000, 'floor'), 100000);
    assert.equal(roundToStep(100000, 100000, 'ceil'), 100000);
    assert.equal(roundToStep(1, 100000, 'ceil'), 100000);
    assert.equal(roundToStep(101587.3, 100000, 'floor'), 100000);
    assert.equal(roundToStep(12345678901, 100000, 'floor'), 12345600000);
  });

  test('tiny steps (a tick of 1e-8)', () => {
    assert.equal(roundToStep(0.00005671, 1e-8, 'floor'), 0.00005671);
    assert.equal(roundToStep(0.00005671, 1e-8, 'round'), 0.00005671);
    assert.equal(roundToStep(0.00005671, 1e-8, 'ceil'), 0.00005671);
    assert.equal(roundToStep(0.000056714, 1e-8, 'floor'), 0.00005671);
    assert.equal(roundToStep(0.000056714, 1e-8, 'round'), 0.00005671);
    assert.equal(roundToStep(0.000056714, 1e-8, 'ceil'), 0.00005672);
    assert.equal(roundToStep(0.000056716, 1e-8, 'round'), 0.00005672);
    assert.equal(roundToStep(1e-9, 1e-8, 'floor'), 0);
    assert.equal(roundToStep(1e-9, 1e-8, 'ceil'), 1e-8);
    assert.equal(roundToStep(1e-8, 1e-8, 'floor'), 1e-8);
    assert.equal(roundToStep(0.12345678, 1e-8, 'floor'), 0.12345678);
    assert.equal(roundToStep(0.123456789, 1e-8, 'floor'), 0.12345678);
    assert.equal(roundToStep(0.123456781, 1e-8, 'ceil'), 0.12345679);
  });

  test('a value clearly below a grid line is not snapped up, clearly above is not snapped down', () => {
    for (const step of [0.1, 0.01, 0.0001, 1e-8, 2.5, 1, 100000]) {
      for (const k of [1, 3, 10, 999, 12345]) {
        const line = grid(k, step);
        const under = line - step * 1e-5;
        const over = line + step * 1e-5;
        assert.equal(roundToStep(under, step, 'floor'), grid(k - 1, step), `floor just under ${line} (step ${step})`);
        assert.equal(roundToStep(under, step, 'ceil'), line, `ceil just under ${line} (step ${step})`);
        assert.equal(roundToStep(under, step, 'round'), line, `round just under ${line} (step ${step})`);
        assert.equal(roundToStep(over, step, 'floor'), line, `floor just over ${line} (step ${step})`);
        assert.equal(roundToStep(over, step, 'ceil'), grid(k + 1, step), `ceil just over ${line} (step ${step})`);
        assert.equal(roundToStep(over, step, 'round'), line, `round just over ${line} (step ${step})`);
      }
    }
  });

  test('negative values: floor goes down, ceil goes up, and the result is never -0', () => {
    assert.equal(roundToStep(-0.25, 0.1, 'floor'), -0.3);
    assert.equal(roundToStep(-0.25, 0.1, 'ceil'), -0.2);
    assert.equal(roundToStep(-0.26, 0.1, 'round'), -0.3);
    assert.equal(roundToStep(-0.24, 0.1, 'round'), -0.2);
    assert.equal(roundToStep(-0.3, 0.1, 'floor'), -0.3); // -2.9999999999999996 steps
    assert.equal(roundToStep(-0.3, 0.1, 'ceil'), -0.3);
    assert.equal(roundToStep(-(0.1 + 0.2), 0.1, 'floor'), -0.3);
    assert.equal(roundToStep(-(0.1 + 0.2), 0.1, 'ceil'), -0.3);
    assert.equal(roundToStep(-250000, 100000, 'floor'), -300000);
    assert.equal(roundToStep(-250000, 100000, 'ceil'), -200000);
    assert.equal(roundToStep(-12.34, 0.05, 'floor'), -12.35);
    assert.equal(roundToStep(-12.34, 0.05, 'ceil'), -12.3);
    for (const mode of MODES) {
      assert.ok(Object.is(roundToStep(-0.004, 0.01, mode === 'floor' ? 'ceil' : mode), 0), `-0.004 ${mode} must be +0`);
      assert.ok(Object.is(roundToStep(-0, 0.01, mode), 0), `-0 ${mode} must be +0`);
      assert.ok(Object.is(roundToStep(0, 0.01, mode), 0));
    }
    assert.equal(roundToStep(-0.004, 0.01, 'floor'), -0.01);
  });

  test('bad input: a non-finite value is NaN, a useless step leaves the value alone', () => {
    for (const mode of MODES) {
      assert.ok(Number.isNaN(roundToStep(NaN, 0.1, mode)));
      assert.ok(Number.isNaN(roundToStep(Infinity, 0.1, mode)));
      assert.ok(Number.isNaN(roundToStep(-Infinity, 0.1, mode)));
      assert.ok(Number.isNaN(roundToStep(undefined, 0.1, mode)));
      for (const step of [0, -0.1, NaN, Infinity, undefined, null]) {
        assert.equal(roundToStep(1.2345, step, mode), 1.2345, `step ${step}`);
      }
    }
  });

  const STEPS = [0.1, 0.01, 0.001, 0.0001, 0.00001, 0.000001, 1e-7, 1e-8, 0.0005, 0.005, 0.05, 0.25, 2.5, 0.00005, 0.000005, 1, 2, 10, 100, 1000, 100000];

  test('every on-grid value is a fixed point of all three modes', () => {
    const rand = rng(11);
    for (const step of STEPS) {
      const ks = [];
      for (let k = 0; k <= 400; k++) ks.push(k);
      for (let i = 0; i < 400; i++) ks.push(Math.floor(rand() * 2_000_000));
      for (const k of ks) {
        const v = grid(k, step);
        for (const mode of MODES) {
          const got = roundToStep(v, step, mode);
          if (got !== v) assert.fail(`roundToStep(${v}, ${step}, '${mode}') = ${got}`);
        }
      }
    }
  });

  test('an on-grid value reached through noisy arithmetic still lands on its grid line', () => {
    for (const step of STEPS) {
      let sum = 0;
      for (let k = 1; k <= 1000; k++) {
        sum += step; // accumulates float error the way repeated UI arithmetic would
        const want = grid(k, step);
        for (const noisy of [sum, k * step, (k * step * 3) / 3, want * 1.0000000000001, want / 1.0000000000001]) {
          for (const mode of MODES) {
            const got = roundToStep(noisy, step, mode);
            if (got !== want) assert.fail(`roundToStep(${noisy}, ${step}, '${mode}') = ${got}, want ${want}`);
          }
        }
      }
    }
  });

  test('between grid lines: floor is the line below, ceil the line above, round the nearer', () => {
    const rand = rng(12);
    for (const step of STEPS) {
      for (let i = 0; i < 300; i++) {
        const k = Math.floor(rand() * (i % 3 === 0 ? 1_000_000 : 2000));
        for (const frac of [0.001, 0.25, 0.4999, 0.5001, 0.75, 0.999]) {
          const v = (k + frac) * step;
          const below = grid(k, step);
          const above = grid(k + 1, step);
          const f = roundToStep(v, step, 'floor');
          const c = roundToStep(v, step, 'ceil');
          const r = roundToStep(v, step, 'round');
          if (f !== below) assert.fail(`floor(${v}, ${step}) = ${f}, want ${below}`);
          if (c !== above) assert.fail(`ceil(${v}, ${step}) = ${c}, want ${above}`);
          const want = frac < 0.5 ? below : above;
          if (r !== want) assert.fail(`round(${v}, ${step}) = ${r}, want ${want}`);
        }
      }
    }
  });

  test('an exact half step rounds to one of its two neighbours', () => {
    // which neighbour is a matter of float representation; landing anywhere else is a bug
    for (const [v, step] of [[0.15, 0.1], [1.005, 0.01], [0.0025, 0.005], [1.25, 2.5], [0.125, 0.25], [250000, 100000], [5e-9, 1e-8]]) {
      const r = roundToStep(v, step, 'round');
      const lo = roundToStep(v, step, 'floor');
      const hi = roundToStep(v, step, 'ceil');
      assert.ok(r === lo || r === hi, `round(${v}, ${step}) = ${r}, neighbours ${lo} and ${hi}`);
      assert.ok(Math.abs(hi - lo - step) < step * 1e-6, `neighbours of ${v} are one step apart`);
    }
  });

  test('properties over random values: ordering, distance, idempotence, clean decimals', () => {
    const rand = rng(13);
    for (const step of STEPS) {
      const d = decimalsByExpansion(step);
      for (let i = 0; i < 1500; i++) {
        const magnitude = 10 ** Math.floor(rand() * 7); // up to a million steps
        const sign = i % 5 === 0 ? -1 : 1;
        const v = sign * rand() * magnitude * step;
        const tol = step * 1e-8;
        const f = roundToStep(v, step, 'floor');
        const c = roundToStep(v, step, 'ceil');
        const r = roundToStep(v, step, 'round');
        const ctx = `value ${v}, step ${step}: floor ${f}, round ${r}, ceil ${c}`;
        assert.ok(f <= v + tol && v - f < step + tol, 'floor is the grid line at or below. ' + ctx);
        assert.ok(c >= v - tol && c - v < step + tol, 'ceil is the grid line at or above. ' + ctx);
        assert.ok(Math.abs(r - v) <= step / 2 + tol, 'round is within half a step. ' + ctx);
        assert.ok(f <= r && r <= c, 'floor <= round <= ceil. ' + ctx);
        const gap = c - f;
        assert.ok(Math.abs(gap) < tol || Math.abs(gap - step) < tol, 'floor and ceil are the same line or one step apart. ' + ctx);
        for (const [mode, x] of [['floor', f], ['round', r], ['ceil', c]]) {
          assert.ok(Object.is(roundToStep(x, step, mode), x), `${mode} is idempotent. ` + ctx);
          const units = x / step;
          assert.ok(Math.abs(units - Math.round(units)) < 1e-6, `${mode} is a whole number of steps. ` + ctx);
          assert.equal(Number(x.toFixed(d)), x, `${mode} has no more decimals than the step. ` + ctx);
          assert.ok(!Object.is(x, -0), `${mode} never yields -0. ` + ctx);
        }
      }
    }
  });
});

describe('tickFor', () => {
  test('falls back to a cent when no instrument is known', () => {
    assert.equal(tickFor(123.45, null), 0.01);
    assert.equal(tickFor(123.45, undefined), 0.01);
  });

  test('is the plain tick_size when there are no steps', () => {
    assert.equal(tickFor(5, { tick_size: 0.5 }), 0.5);
    assert.equal(tickFor(5, { tick_size: 0.5, tick_size_steps: [] }), 0.5);
    assert.equal(tickFor(5, { tick_size: 0.5, tick_size_steps: null }), 0.5);
    assert.equal(tickFor(0, { tick_size: 1e-8, tick_size_steps: [] }), 1e-8);
  });

  test('no fixture instrument declares tick_size_steps, so each uses its tick_size at any price', () => {
    for (const { instrument: i, summary } of ALL) {
      assert.deepEqual(i.tick_size_steps, [], i.instrument_name);
      for (const price of [0, i.tick_size, summary ? summary.mark_price : 1, 1e9]) {
        assert.equal(tickFor(price, i), i.tick_size, `${i.instrument_name} at ${price}`);
      }
    }
  });

  const stepped = {
    tick_size: 0.0001,
    tick_size_steps: [
      { above_price: 1, tick_size: 0.001 },
      { above_price: 100, tick_size: 0.01 },
      { above_price: 10000, tick_size: 0.5 },
    ],
  };

  test('with tick_size_steps the tick grows with the price', () => {
    assert.equal(tickFor(0.00005, stepped), 0.0001);
    assert.equal(tickFor(0.5, stepped), 0.0001);
    assert.equal(tickFor(0.9999, stepped), 0.0001);
    assert.equal(tickFor(1.0001, stepped), 0.001);
    assert.equal(tickFor(50, stepped), 0.001);
    assert.equal(tickFor(99.999, stepped), 0.001);
    assert.equal(tickFor(100.01, stepped), 0.01);
    assert.equal(tickFor(9999.99, stepped), 0.01);
    assert.equal(tickFor(10000.5, stepped), 0.5);
    assert.equal(tickFor(1e9, stepped), 0.5);
  });

  test('exactly on a step boundary the tick is one of the two adjoining ticks', () => {
    // the boundary price is valid on both grids, so either reading of "above" is acceptable
    assert.ok([0.0001, 0.001].includes(tickFor(1, stepped)));
    assert.ok([0.001, 0.01].includes(tickFor(100, stepped)));
    assert.ok([0.01, 0.5].includes(tickFor(10000, stepped)));
  });

  test('a single step, as Deribit documents it for options', () => {
    const option = { tick_size: 0.0001, tick_size_steps: [{ above_price: 0.005, tick_size: 0.0005 }] };
    assert.equal(tickFor(0.0049, option), 0.0001);
    assert.equal(tickFor(0.0051, option), 0.0005);
    assert.equal(tickFor(0.12, option), 0.0005);
  });
});

describe('roundPrice', () => {
  test('without an instrument, prices round to the cent', () => {
    assert.equal(roundPrice(1.234, null), 1.23);
    assert.equal(roundPrice(1.236, null), 1.24);
    assert.equal(roundPrice(1.231, null, 'ceil'), 1.24);
    assert.equal(roundPrice(1.239, null, 'floor'), 1.23);
  });

  test('with a plain tick', () => {
    const btc = { tick_size: 0.1, tick_size_steps: [] };
    assert.equal(roundPrice(44239.27, btc), 44239.3);
    assert.equal(roundPrice(44239.27, btc, 'floor'), 44239.2);
    assert.equal(roundPrice(44239.21, btc, 'ceil'), 44239.3);
    assert.equal(roundPrice(44239.2, btc, 'ceil'), 44239.2);
    const half = { tick_size: 0.0005 };
    assert.equal(roundPrice(0.75469, half), 0.7545);
    assert.equal(roundPrice(0.75469, half, 'ceil'), 0.755);
    assert.equal(roundPrice(0.75469, half, 'floor'), 0.7545);
    const coarse = { tick_size: 2.5 };
    assert.equal(roundPrice(44217.36, coarse), 44217.5);
    assert.equal(roundPrice(44217.36, coarse, 'floor'), 44215);
  });

  test('with tick_size_steps the grid of the price band is used', () => {
    const stepped = {
      tick_size: 0.0001,
      tick_size_steps: [
        { above_price: 1, tick_size: 0.001 },
        { above_price: 100, tick_size: 0.01 },
      ],
    };
    assert.equal(roundPrice(0.50004, stepped), 0.5);
    assert.equal(roundPrice(0.50006, stepped), 0.5001);
    assert.equal(roundPrice(5.0004, stepped), 5);
    assert.equal(roundPrice(5.0006, stepped), 5.001);
    assert.equal(roundPrice(5.0004, stepped, 'ceil'), 5.001);
    assert.equal(roundPrice(100.004, stepped), 100);
    assert.equal(roundPrice(100.004, stepped, 'ceil'), 100.01);
    assert.equal(roundPrice(250.126, stepped), 250.13);
    assert.equal(roundPrice(250.126, stepped, 'floor'), 250.12);
    // rounding up out of a band lands on the boundary, which both grids share
    assert.equal(roundPrice(0.99996, stepped), 1);
    assert.equal(roundPrice(99.9996, stepped), 100);
    // the boundaries themselves stay put
    for (const mode of MODES) {
      assert.equal(roundPrice(1, stepped, mode), 1);
      assert.equal(roundPrice(100, stepped, mode), 100);
    }
  });

  test('a price that rounds to nothing is 0 (callers reject it as invalid)', () => {
    assert.equal(roundPrice(0.004, { tick_size: 0.01 }), 0);
    assert.equal(roundPrice(0.00000315, { tick_size: 0.01 }, 'floor'), 0);
    assert.equal(roundPrice(0.00000315, { tick_size: 0.01 }, 'ceil'), 0.01);
    assert.ok(Number.isNaN(roundPrice(NaN, { tick_size: 0.01 })));
  });

  test('every fixture instrument: its mark price snaps onto its own tick grid', () => {
    for (const { instrument: i, summary } of ALL) {
      const d = decimalsByExpansion(i.tick_size);
      const prices = summary ? [summary.mark_price, summary.mark_price * 1.05, summary.mark_price * 0.95] : [i.tick_size * 12345.4, i.tick_size * 7.6];
      for (const price of prices) {
        const ctx = `${i.instrument_name} price ${price} tick ${i.tick_size}`;
        const f = roundPrice(price, i, 'floor');
        const r = roundPrice(price, i, 'round');
        const c = roundPrice(price, i, 'ceil');
        for (const [mode, x] of [['floor', f], ['round', r], ['ceil', c]]) {
          const units = x / i.tick_size;
          assert.ok(Math.abs(units - Math.round(units)) < 1e-6, `${mode} ${x} is not on the tick grid. ${ctx}`);
          assert.equal(Number(x.toFixed(d)), x, `${mode} ${x} has stray decimals. ${ctx}`);
          assert.ok(Math.abs(x - price) < i.tick_size * (1 + 1e-9), `${mode} ${x} moved by a tick or more. ${ctx}`);
          assert.equal(roundPrice(x, i, mode), x, `${mode} is not idempotent. ${ctx}`);
        }
        assert.ok(f <= price * (1 + 1e-12) && c >= price * (1 - 1e-12) && f <= r && r <= c, `ordering. ${ctx}`);
      }
    }
  });
});

describe('amountForNotional', () => {
  const btc = { min_trade_amount: 0.0001, tick_size: 0.1 };
  const price = 44239.2; // BTC mark in the fixture: the smallest order is worth 4.42392

  test('nothing to buy: bad notional, bad price or no instrument', () => {
    for (const n of [0, -0, -5, NaN, null, undefined]) assert.equal(amountForNotional(n, price, btc), 0, `notional ${n}`);
    for (const p of [0, -1, NaN, null, undefined]) assert.equal(amountForNotional(100, p, btc), 0, `price ${p}`);
    assert.equal(amountForNotional(100, price, null), 0);
    assert.equal(amountForNotional(100, price, undefined), 0);
  });

  test('below the minimum order is 0', () => {
    assert.equal(amountForNotional(4.42, price, btc), 0);
    assert.equal(amountForNotional(4.4239, price, btc), 0);
    assert.equal(amountForNotional(0.01, price, btc), 0);
    assert.equal(amountForNotional(99, 100, { min_trade_amount: 1 }), 0);
    assert.equal(amountForNotional(99999, 1, { min_trade_amount: 100000 }), 0);
  });

  test('exactly the minimum order is accepted', () => {
    assert.equal(amountForNotional(0.0001 * price, price, btc), 0.0001);
    assert.equal(amountForNotional(4.42392, price, btc), 0.0001);
    assert.equal(amountForNotional(100, 100, { min_trade_amount: 1 }), 1);
    assert.equal(amountForNotional(100000, 1, { min_trade_amount: 100000 }), 100000);
    assert.equal(amountForNotional(0.3, 0.1, { min_trade_amount: 3 }), 3); // 0.3 / 0.1 = 2.9999999999999996
    assert.equal(amountForNotional(0.03, 0.3, { min_trade_amount: 0.1 }), 0.1);
  });

  test('floors to whole lots', () => {
    assert.equal(amountForNotional(4.43, price, btc), 0.0001);
    assert.equal(amountForNotional(8.84, price, btc), 0.0001); // two lots cost 8.84784
    assert.equal(amountForNotional(8.85, price, btc), 0.0002);
    assert.equal(amountForNotional(100, price, btc), 0.0022); // 0.00226...
    assert.equal(amountForNotional(1000, price, btc), 0.0226);
    assert.equal(amountForNotional(50, 0.003738, { min_trade_amount: 1 }), 13376);
    assert.equal(amountForNotional(250, 55.3433, { min_trade_amount: 0.1 }), 4.5);
    assert.equal(amountForNotional(250, 1422.91, { min_trade_amount: 0.001 }), 0.175);
    assert.equal(amountForNotional(999999, 0.00000315, { min_trade_amount: 100000 }), 317460000000);
    assert.equal(amountForNotional(1, 0.00000315, { min_trade_amount: 100000 }), 300000); // 317460.3 SHIB
  });

  test('the step is min_trade_amount, whatever contract_size says', () => {
    // one lot of 0.01 although a contract is 0.001: 0.0226 would be refused by the exchange
    assert.equal(amountForNotional(1000, price, { min_trade_amount: 0.01, contract_size: 0.001 }), 0.02);
    assert.equal(amountForNotional(300, price, { min_trade_amount: 0.01, contract_size: 0.001 }), 0, 'under one lot, though worth six contracts');
    // and the other way round: a lot finer than the contract
    assert.equal(amountForNotional(1000, price, { min_trade_amount: 0.0001, contract_size: 0.01 }), 0.0226);
    assert.equal(amountForNotional(1000, 3, { min_trade_amount: 1, contract_size: 10 }), 333);
    // an instrument that names no lot at all cannot be sized: 0, not NaN and not a guess from contract_size
    assert.equal(amountForNotional(100, 50, { contract_size: 1 }), 0);
  });

  test('every fixture instrument at its mark price: whole lots, never more than the notional, never a lot short', () => {
    let checked = 0;
    for (const { instrument: i, summary } of ALL) {
      const lot = i.min_trade_amount;
      const d = decimalsByExpansion(lot);
      // inactive markets have no book summary: give them a plausible on-tick price instead
      const mark = summary && summary.mark_price > 0 ? summary.mark_price : i.tick_size * 12345;
      const minNotional = lot * mark;
      const notionals = [minNotional * 0.5, minNotional * 0.999, minNotional, minNotional * 1.5, minNotional * 2, 1, 10, 25, 100, 999.99, 1234.56, 50000, 1e6, 99999999.99];
      for (const notional of notionals) {
        const amt = amountForNotional(notional, mark, i);
        const ctx = `${i.instrument_name}: notional ${notional} at ${mark}, lot ${lot} -> ${amt}`;
        const exactLots = notional / mark / lot;
        if (exactLots < 1 - 1e-6) {
          assert.equal(amt, 0, 'below the minimum must be 0. ' + ctx);
          continue;
        }
        if (exactLots < 1 + 1e-6 && amt === 0) continue; // within float noise of the minimum: either answer is fair
        assert.ok(amt >= lot * (1 - 1e-9), 'at least one lot. ' + ctx);
        const nearest = Math.round(amt / lot) * lot;
        assert.ok(Math.abs(amt - nearest) <= lot * 1e-6 + amt * 1e-12, 'a whole number of lots. ' + ctx);
        assert.equal(Number(amt.toFixed(d)), amt, 'no stray decimals. ' + ctx);
        assert.ok(amt * mark <= notional * (1 + 1e-9), 'must not cost more than the notional. ' + ctx);
        assert.ok((amt + lot) * mark > notional * (1 - 1e-9), 'one more lot must not fit. ' + ctx);
        checked++;
      }
    }
    assert.ok(checked > 1500, `only ${checked} cases were checked`);
  });

  test('the minimum the ticket advertises (min order value rounded up to a cent) always buys something', () => {
    // ticket.js shows "Minimum is $X" with X = ceil(min_trade_amount * price * 100) / 100
    for (const { instrument: i, summary } of ALL) {
      if (!summary || !(summary.mark_price > 0)) continue;
      for (const p of [summary.mark_price, summary.mark_price * 1.0137, summary.last || summary.mark_price]) {
        const advertised = Math.ceil(i.min_trade_amount * p * 100) / 100;
        const amt = amountForNotional(advertised, p, i);
        assert.ok(amt >= i.min_trade_amount, `${i.instrument_name}: $${advertised} at ${p} bought ${amt}`);
      }
    }
  });

  test('random notionals and prices: the floored amount never overshoots', () => {
    const rand = rng(21);
    for (const lot of [0.0001, 0.001, 0.01, 0.1, 1, 2, 10, 100, 1000, 100000]) {
      const d = decimalsByExpansion(lot);
      for (let n = 0; n < 2000; n++) {
        const p = Number((10 ** (rand() * 10 - 6)).toPrecision(6));
        const notional = Math.round(rand() * 10 ** (1 + Math.floor(rand() * 7)) * 100) / 100;
        const amt = amountForNotional(notional, p, { min_trade_amount: lot });
        const ctx = `notional ${notional} at ${p}, lot ${lot} -> ${amt}`;
        assert.ok(amt === 0 || amt >= lot, 'zero or at least a lot. ' + ctx);
        assert.ok(amt * p <= notional * (1 + 1e-9) + 1e-12, 'overshoot. ' + ctx);
        assert.equal(Number(amt.toFixed(d)), amt, 'stray decimals. ' + ctx);
        if (notional / p / lot < 1e9) assert.ok((amt + lot) * p > notional * (1 - 1e-9), 'a lot short. ' + ctx);
      }
    }
  });
});
