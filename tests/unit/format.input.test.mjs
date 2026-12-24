// js/lib/format.js: what a person types on the keypad (parseInput) and how
// it is echoed back with grouped thousands (groupInput).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { decimalsOf, groupInput, parseInput, roundPrice } from '../../js/lib/format.js';
import { fixtureInstruments, rng } from './helpers/env.mjs';

describe('parseInput', () => {
  const good = [
    ['1,234.50', 1234.5],
    ['.', 0],
    ['', 0],
    ['12.', 12],
    ['0.05', 0.05],
    ['.5', 0.5],
    ['0', 0],
    ['0.', 0],
    ['007', 7],
    ['1250', 1250],
    ['$1,250.5', 1250.5],
    [' 12 ', 12],
    ['1 234.5', 1234.5],
    ['99999999.99', 99999999.99],
    ['0.00005671', 0.00005671],
    ['1,000,000', 1000000],
    [',', 0],
  ];
  for (const [text, want] of good) {
    test(`parseInput(${JSON.stringify(text)}) is ${want}`, () => assert.equal(parseInput(text), want));
  }

  test('junk is NaN, never a silently wrong number', () => {
    for (const junk of ['abc', '12abc', 'a12', '1.2.3', '..', '1..2', '-5', '+5', '1e5', '1e-7', '0x10', 'NaN', 'Infinity', '1/2', '१२', '12%', '(5)', '5-']) {
      assert.ok(Number.isNaN(parseInput(junk)), `parseInput(${JSON.stringify(junk)}) = ${parseInput(junk)}`);
    }
  });

  test('anything that is not a string is NaN', () => {
    for (const bad of [5, 0, null, undefined, {}, [], ['1'], true, 12.5]) {
      assert.ok(Number.isNaN(parseInput(bad)), `parseInput(${JSON.stringify(bad)})`);
    }
  });

  test('never returns a negative number or -0', () => {
    for (const text of ['', '.', '0', '0.0', '000', ',']) assert.ok(Object.is(parseInput(text), 0), JSON.stringify(text));
  });
});

describe('groupInput', () => {
  const cases = [
    ['', '0'],
    ['0', '0'],
    ['.', '0.'],
    ['12.', '12.'],
    ['0.05', '0.05'],
    ['.5', '0.5'],
    ['999', '999'],
    ['1000', '1,000'],
    ['1234.50', '1,234.50'],
    ['12345', '12,345'],
    ['123456', '123,456'],
    ['1234567', '1,234,567'],
    ['100000000', '100,000,000'],
    ['1000000.', '1,000,000.'],
    ['1234.5678', '1,234.5678'],
    ['1234.00000001', '1,234.00000001'],
    ['0.123456789', '0.123456789'],
  ];
  for (const [text, want] of cases) {
    test(`groupInput(${JSON.stringify(text)}) is ${JSON.stringify(want)}`, () => assert.equal(groupInput(text), want));
  }

  test('nothing typed yet shows as 0', () => {
    assert.equal(groupInput(''), '0');
    assert.equal(groupInput(null), '0');
    assert.equal(groupInput(undefined), '0');
  });

  test('the digits after the point are never grouped or trimmed', () => {
    assert.equal(groupInput('1.1234567'), '1.1234567');
    assert.equal(groupInput('1234567.1234567'), '1,234,567.1234567');
    assert.equal(groupInput('5.00'), '5.00');
    assert.equal(groupInput('5.10'), '5.10');
  });
});

describe('parseInput and groupInput together', () => {
  /** Every shape the keypad can produce: [integer digits][.[fraction digits]] */
  function* typed() {
    const rand = rng(101);
    yield* ['', '.', '0', '0.', '12.', '0.05', '1234.50', '5', '10', '100', '1000', '999999999', '0.0000000001'];
    for (let n = 0; n < 4000; n++) {
      const intLen = Math.floor(rand() * 10);
      let int = '';
      for (let i = 0; i < intLen; i++) int += String(Math.floor(rand() * 10));
      int = int.replace(/^0+(?=\d)/, ''); // the keypad replaces a lone leading zero
      let text = int;
      if (rand() < 0.6) {
        if (text === '') text = '0'; // "." on an empty field becomes "0."
        text += '.';
        const fracLen = Math.floor(rand() * 11);
        for (let i = 0; i < fracLen; i++) text += String(Math.floor(rand() * 10));
      }
      yield text;
    }
  }

  test('grouping does not change the number', () => {
    for (const text of typed()) {
      const grouped = groupInput(text);
      const a = parseInput(text);
      const b = parseInput(grouped);
      assert.ok(Number.isFinite(a) && a >= 0, `parseInput(${JSON.stringify(text)}) = ${a}`);
      assert.equal(b, a, `${JSON.stringify(text)} grouped as ${JSON.stringify(grouped)} parses to ${b}, not ${a}`);
      assert.equal(a, Number(text === '' || text === '.' ? 0 : text), JSON.stringify(text));
    }
  });

  test('grouping only inserts commas into the integer part', () => {
    for (const text of typed()) {
      const grouped = groupInput(text);
      const plain = text === '' ? '0' : text.startsWith('.') ? '0' + text : text;
      assert.equal(grouped.replace(/,/g, ''), plain, `${JSON.stringify(text)} -> ${JSON.stringify(grouped)}`);
      const [int, ...rest] = grouped.split('.');
      assert.match(int, /^\d{1,3}(,\d{3})*$/, `${JSON.stringify(text)} -> ${JSON.stringify(grouped)}`);
      assert.ok(rest.length <= 1 && !(rest[0] || '').includes(','), `${JSON.stringify(text)} -> ${JSON.stringify(grouped)}`);
    }
  });

  test('grouping what is already grouped changes nothing more', () => {
    for (const text of ['1234567.89', '1000', '12.', '999']) {
      const once = groupInput(text);
      assert.equal(parseInput(once), parseInput(text));
      assert.equal(groupInput(once.replace(/,/g, '')), once);
    }
  });

  /** What position.js puts into the trigger field when a +/- nudge button is pressed. */
  const nudged = (mark, pct, dir, instrument) =>
    roundPrice(mark * (1 + (dir * pct) / 100), instrument, dir > 0 ? 'ceil' : 'floor').toFixed(Math.min(decimalsOf(instrument.tick_size), 10));

  test('a price put into the field by the +/- nudge buttons reads back, for every fixture market', () => {
    let checked = 0;
    for (const { instrument: i, summary } of fixtureInstruments()) {
      if (!summary || !(summary.mark_price > 0)) continue;
      for (const pct of [1, 2, 5, 10, 25]) {
        for (const [dir, mode] of [[1, 'ceil'], [-1, 'floor']]) {
          const price = roundPrice(summary.mark_price * (1 + (dir * pct) / 100), i, mode);
          const text = nudged(summary.mark_price, pct, dir, i);
          assert.match(text, /^\d+(\.\d+)?$/, `${i.instrument_name}: nudged to ${JSON.stringify(text)}`);
          assert.equal(parseInput(text), price, `${i.instrument_name}: nudged to ${text}`);
          assert.equal(parseInput(groupInput(text)), price, `${i.instrument_name}: nudged to ${text}`);
          checked++;
        }
      }
    }
    assert.ok(checked > 1500);
  });

  // String(number) switches to exponent notation below 1e-6 ("4.5e-7"), which parseInput rejects;
  // the field is therefore filled with the fixed-point text at the decimals of the tick.
  test('a nudged price below 0.000001 reads back too', () => {
    const micro = { tick_size: 1e-8, tick_size_steps: [] };
    const price = roundPrice(4.2e-7 * 1.05, micro, 'ceil');
    assert.equal(price, 4.5e-7);
    assert.equal(String(price), '4.5e-7'); // the trap
    const text = nudged(4.2e-7, 5, 1, micro);
    assert.equal(text, '0.00000045');
    assert.equal(parseInput(text), price, `the trigger field would hold ${JSON.stringify(text)}`);
    assert.equal(nudged(4.2e-7, 10, -1, micro), '0.00000037');
    assert.equal(parseInput(nudged(4.2e-7, 10, -1, micro)), 3.7e-7);
    // ...down to the finest tick the app prints (ten decimals)
    assert.equal(nudged(4.2e-9, 5, 1, { tick_size: 1e-10 }), '0.0000000045');
    assert.equal(parseInput(nudged(4.2e-9, 5, 1, { tick_size: 1e-10 })), 4.5e-9);
  });
});
