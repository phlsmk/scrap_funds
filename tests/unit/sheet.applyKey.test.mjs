// js/ui/sheet.js applyKey: the keypad's text editing rules.
// sheet.js pulls in the store, so browser globals are stubbed before import.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs, rng } from './helpers/env.mjs';
import { groupInput, parseInput } from '../../js/lib/format.js';

installBrowserStubs();
const { applyKey } = await import('../../js/ui/sheet.js');

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** Type a sequence of keys from an empty field. Keys are single characters, "<" is delete. */
function type(keys, opts, start = '') {
  let text = start;
  for (const k of keys) text = applyKey(text, k === '<' ? 'del' : k, opts);
  return text;
}

describe('applyKey: digits', () => {
  test('digits append', () => {
    assert.equal(applyKey('', '5'), '5');
    assert.equal(applyKey('5', '0'), '50');
    assert.equal(type('1250'), '1250');
    assert.equal(type('907'), '907');
  });

  test('every digit works from an empty field', () => {
    for (const d of DIGITS) assert.equal(applyKey('', d), d);
  });

  test('a missing text is treated as empty', () => {
    assert.equal(applyKey(undefined, '7'), '7');
    assert.equal(applyKey(null, '7'), '7');
    assert.equal(applyKey(undefined, 'del'), '');
    assert.equal(applyKey(null, '.'), '0.');
  });
});

describe('applyKey: leading zero', () => {
  test('a lone zero is replaced by the next digit', () => {
    assert.equal(applyKey('0', '5'), '5');
    assert.equal(applyKey('0', '0'), '0');
    assert.equal(type('05'), '5');
    assert.equal(type('0005'), '5');
    assert.equal(type('00'), '0');
    assert.equal(type('0012'), '12');
  });

  test('zeros after another digit are kept', () => {
    assert.equal(type('100'), '100');
    assert.equal(type('1000000'), '1000000');
    assert.equal(type('50.05'), '50.05');
  });

  test('a zero before the point is kept', () => {
    assert.equal(type('0.5'), '0.5');
    assert.equal(type('0.05'), '0.05');
    assert.equal(type('0.00'), '0.00');
  });
});

describe('applyKey: decimal point', () => {
  test('only one decimal point', () => {
    assert.equal(type('1.5.'), '1.5');
    assert.equal(type('1..'), '1.');
    assert.equal(type('1..5'), '1.5');
    assert.equal(type('.5.5', { maxDecimals: 4 }), '0.55');
    assert.equal(applyKey('12.3', '.'), '12.3');
  });

  test('"." on an empty field builds "0."', () => {
    assert.equal(applyKey('', '.'), '0.');
    assert.equal(type('.'), '0.');
    assert.equal(type('.5'), '0.5');
    assert.equal(type('.05'), '0.05');
    assert.equal(type('<.'), '0.');
  });

  test('a point after digits is kept as typed ("12.")', () => {
    assert.equal(type('12.'), '12.');
    assert.equal(type('0.'), '0.');
  });
});

describe('applyKey: maxDecimals', () => {
  test('defaults to two decimals', () => {
    assert.equal(type('1.234'), '1.23');
    assert.equal(type('0.999'), '0.99');
    assert.equal(type('.12345'), '0.12');
  });

  test('extra decimals are ignored, not rounded or shifted', () => {
    assert.equal(type('1.239'), '1.23');
    assert.equal(type('1.2399999'), '1.23');
    assert.equal(applyKey('1.23', '9'), '1.23');
  });

  test('honours the limit it is given', () => {
    assert.equal(type('1.23456789', { maxDecimals: 4 }), '1.2345');
    assert.equal(type('0.00005671999', { maxDecimals: 8 }), '0.00005671');
    assert.equal(type('1.23', { maxDecimals: 1 }), '1.2');
    assert.equal(type('44239.27', { maxDecimals: 1 }), '44239.2');
    assert.equal(type('1.0123456789012', { maxDecimals: 10 }), '1.0123456789');
  });

  test('maxDecimals 0 refuses the decimal point altogether', () => {
    assert.equal(applyKey('12', '.', { maxDecimals: 0 }), '12');
    assert.equal(applyKey('', '.', { maxDecimals: 0 }), '');
    assert.equal(type('12.5', { maxDecimals: 0 }), '125');
    assert.equal(type('.5', { maxDecimals: 0 }), '5');
    assert.equal(type('1.2.3.4', { maxDecimals: 0 }), '1234');
  });

  test('a negative maxDecimals behaves like 0', () => {
    assert.equal(type('1.5', { maxDecimals: -1 }), '15');
  });

  test('the integer limit does not apply to decimals and the decimal limit does not apply to integers', () => {
    assert.equal(type('123456789.12', { maxDecimals: 2, maxDigits: 9 }), '123456789.12');
    assert.equal(type('12345.123456', { maxDecimals: 6, maxDigits: 5 }), '12345.123456');
  });
});

describe('applyKey: maxDigits', () => {
  test('defaults to nine integer digits', () => {
    assert.equal(type('1234567890'), '123456789');
    assert.equal(type('12345678901234'), '123456789');
    assert.equal(type('9999999999.99'), '999999999.99');
  });

  test('honours the limit it is given', () => {
    assert.equal(type('123456789', { maxDigits: 8 }), '12345678');
    assert.equal(type('123', { maxDigits: 1 }), '1');
    assert.equal(type('99999999.99', { maxDigits: 8, maxDecimals: 2 }), '99999999.99');
    assert.equal(type('999999999.99', { maxDigits: 8, maxDecimals: 2 }), '99999999.99');
  });

  test('a full integer part still takes a decimal point and decimals', () => {
    assert.equal(type('123456789.5'), '123456789.5');
    assert.equal(applyKey('123456789', '.'), '123456789.');
  });

  test('replacing a lone zero works even at the smallest limit', () => {
    assert.equal(type('05', { maxDigits: 1 }), '5');
    assert.equal(type('057', { maxDigits: 1 }), '5');
  });

  test('after deleting, there is room again', () => {
    assert.equal(type('1234567890<0'), '123456780');
    assert.equal(type('123<<<<456', { maxDigits: 3 }), '456');
  });
});

describe('applyKey: delete', () => {
  test('removes the last character', () => {
    assert.equal(applyKey('123', 'del'), '12');
    assert.equal(applyKey('1.5', 'del'), '1.');
    assert.equal(applyKey('1.', 'del'), '1');
    assert.equal(applyKey('0.', 'del'), '0');
    assert.equal(applyKey('5', 'del'), '');
  });

  test('on an empty field does nothing', () => {
    assert.equal(applyKey('', 'del'), '');
    assert.equal(type('<<<<'), '');
    assert.equal(type('5<<<<'), '');
    assert.equal(type('<<5'), '5');
  });

  test('typing after deleting carries on normally', () => {
    assert.equal(type('1.5<<<25'), '25');
    assert.equal(type('1.5<7'), '1.7');
    assert.equal(type('1.55<<<.25'), '1.25');
    assert.equal(type('0.5<<5'), '5'); // back to a lone zero, which the 5 replaces
    assert.equal(type('.<'), '0');
    assert.equal(type('.<<'), '');
  });

  test('deleting everything that was typed always empties the field', () => {
    const rand = rng(201);
    for (let n = 0; n < 500; n++) {
      let text = '';
      const len = 1 + Math.floor(rand() * 20);
      for (let i = 0; i < len; i++) text = applyKey(text, rand() < 0.15 ? '.' : DIGITS[Math.floor(rand() * 10)], { maxDecimals: 6 });
      let guard = 0;
      while (text !== '' && guard++ < 100) {
        const next = applyKey(text, 'del');
        assert.equal(next.length, text.length - 1, `delete on ${JSON.stringify(text)} gave ${JSON.stringify(next)}`);
        assert.ok(text.startsWith(next));
        text = next;
      }
      assert.equal(text, '');
    }
  });
});

describe('applyKey: does not mutate or surprise', () => {
  test('unknown limits object is optional', () => {
    assert.equal(applyKey('1', '2', {}), '12');
    assert.equal(applyKey('1', '2', undefined), '12');
  });

  test('always returns a string', () => {
    for (const text of ['', '0', '1.5', undefined, null]) {
      for (const key of [...DIGITS, '.', 'del']) assert.equal(typeof applyKey(text, key), 'string');
    }
  });
});

// ----------------------------------------------------------------- fuzzing

/**
 * An independent model of the keypad: the field is an integer digit list, a
 * "has point" flag and a fraction digit list, rendered to text at the end.
 */
function model(limits) {
  const maxDecimals = limits.maxDecimals ?? 2;
  const maxDigits = limits.maxDigits ?? 9;
  const s = { int: [], point: false, frac: [] };
  return {
    press(key) {
      if (key === 'del') {
        if (s.frac.length) s.frac.pop();
        else if (s.point) s.point = false;
        else s.int.pop();
        return;
      }
      if (key === '.') {
        if (s.point || maxDecimals <= 0) return;
        if (!s.int.length) s.int.push('0');
        s.point = true;
        return;
      }
      if (s.point) {
        if (s.frac.length < maxDecimals) s.frac.push(key);
        return;
      }
      if (s.int.length === 1 && s.int[0] === '0') {
        s.int[0] = key;
        return;
      }
      if (s.int.length < maxDigits) s.int.push(key);
    },
    text: () => s.int.join('') + (s.point ? '.' + s.frac.join('') : ''),
  };
}

describe('applyKey: long random key sequences', () => {
  const KEYS = [...DIGITS, '.', 'del'];
  const LIMITS = [
    {},
    { maxDecimals: 2, maxDigits: 8 }, // the ticket's dollar field
    { maxDecimals: 1, maxDigits: 9 }, // BTC limit price
    { maxDecimals: 8, maxDigits: 9 }, // the finest tick in the fixture
    { maxDecimals: 10, maxDigits: 9 },
    { maxDecimals: 0, maxDigits: 9 },
    { maxDecimals: 0, maxDigits: 1 },
    { maxDecimals: 3, maxDigits: 1 },
    { maxDecimals: 4, maxDigits: 3 },
  ];

  /** Keys drawn with a bias, so that long numbers, many points and long delete runs all occur. */
  function nextKey(rand, bias) {
    const r = rand();
    if (r < bias.del) return 'del';
    if (r < bias.del + bias.point) return '.';
    if (r < bias.del + bias.point + bias.zero) return '0';
    return DIGITS[Math.floor(rand() * 10)];
  }
  const BIASES = [
    { del: 0.08, point: 0.08, zero: 0.1 },
    { del: 0.3, point: 0.15, zero: 0.2 },
    { del: 0.02, point: 0.02, zero: 0.05 },
    { del: 0.45, point: 0.25, zero: 0.25 },
  ];

  for (const limits of LIMITS) {
    const maxDecimals = limits.maxDecimals ?? 2;
    const maxDigits = limits.maxDigits ?? 9;
    test(`matches the reference model and keeps its invariants with ${JSON.stringify(limits)}`, () => {
      const rand = rng(300 + maxDecimals * 31 + maxDigits);
      const shape = new RegExp(`^(?:(?:0|[1-9]\\d{0,${Math.max(0, maxDigits - 1)}})(?:\\.\\d{0,${Math.max(0, maxDecimals)}})?)?$`);
      for (let run = 0; run < 60; run++) {
        const bias = BIASES[run % BIASES.length];
        const ref = model(limits);
        let text = '';
        const typedSoFar = [];
        for (let step = 0; step < 400; step++) {
          const key = run < 2 ? KEYS[Math.floor(rand() * KEYS.length)] : nextKey(rand, bias);
          typedSoFar.push(key === 'del' ? '<' : key);
          const before = text;
          text = applyKey(text, key, limits);
          ref.press(key);
          const ctx = `after "${typedSoFar.slice(-25).join('')}" (${JSON.stringify(before)} + ${key}) with ${JSON.stringify(limits)}`;

          // 1. agrees with the independent model
          if (text !== ref.text()) assert.fail(`got ${JSON.stringify(text)}, model says ${JSON.stringify(ref.text())} ${ctx}`);

          // 2. always a well-formed, bounded decimal: no leading zeros, one point, limits respected
          if (!shape.test(text)) assert.fail(`malformed ${JSON.stringify(text)} ${ctx}`);

          // 3. always parses to a finite, non-negative number that survives grouping
          const value = parseInput(text);
          if (!(Number.isFinite(value) && value >= 0)) assert.fail(`parseInput(${JSON.stringify(text)}) = ${value} ${ctx}`);
          if (parseInput(groupInput(text)) !== value) assert.fail(`grouping changed the value of ${JSON.stringify(text)} ${ctx}`);
          if (value >= 10 ** maxDigits) assert.fail(`${value} is over the ${maxDigits}-digit limit ${ctx}`);

          // 4. one key changes the text by at most one character (or swaps a lone zero)
          if (key === 'del') {
            if (text !== before.slice(0, -1)) assert.fail(`delete turned ${JSON.stringify(before)} into ${JSON.stringify(text)} ${ctx}`);
          } else if (text !== before) {
            const appended = text === before + key || (before === '' && key === '.' && text === '0.');
            const swapped = before === '0' && key !== '.' && text === key;
            if (!appended && !swapped) assert.fail(`${JSON.stringify(before)} + ${key} became ${JSON.stringify(text)} ${ctx}`);
          }
        }
      }
    });
  }

  test('digits typed straight through read back as the same number', () => {
    const rand = rng(401);
    for (let n = 0; n < 3000; n++) {
      const cents = Math.floor(rand() * 10 ** (2 + Math.floor(rand() * 8)));
      const want = cents / 100;
      const keys = want.toFixed(2);
      const text = type(keys, { maxDecimals: 2, maxDigits: 8 });
      assert.equal(text, keys);
      assert.equal(parseInput(text), want);
    }
  });
});
