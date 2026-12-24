// js/lib/meta.js: market names, categories and the generated monogram badge.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CATEGORIES, badgeOf, baseOf, categoryOf, instrumentNameOf, nameOf } from '../../js/lib/meta.js';
import { fixture, rng } from './helpers/env.mjs';

const INSTRUMENTS = fixture('instruments_usdc_future.json').result;
const PERPS = INSTRUMENTS.filter((i) => i.settlement_period === 'perpetual');
const MARKET_CATEGORIES = ['crypto', 'stocks', 'commodities', 'private'];

describe('CATEGORIES', () => {
  test('ids are unique and include the two filters plus the four market groups', () => {
    const ids = CATEGORIES.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ['all', 'fav', ...MARKET_CATEGORIES]) assert.ok(ids.includes(id), id);
    for (const c of CATEGORIES) assert.ok(typeof c.label === 'string' && c.label.length > 0, c.id);
  });
});

describe('categoryOf', () => {
  test('every fixture instrument falls into one of the known market categories', () => {
    assert.ok(INSTRUMENTS.length >= 200);
    const known = new Set(CATEGORIES.map((c) => c.id));
    const counts = {};
    for (const i of INSTRUMENTS) {
      const c = categoryOf(i);
      assert.ok(MARKET_CATEGORIES.includes(c), `${i.instrument_name} -> ${c}`);
      assert.ok(known.has(c), `${c} is not in CATEGORIES`);
      counts[c] = (counts[c] || 0) + 1;
    }
    // each tab of the markets screen has something in it
    for (const c of MARKET_CATEGORIES) assert.ok(counts[c] > 0, `no fixture instrument is ${c}: ${JSON.stringify(counts)}`);
  });

  test('well-known markets land where a trader expects', () => {
    const byBase = Object.fromEntries(PERPS.map((i) => [i.base_currency, i]));
    const want = {
      BTC: 'crypto', ETH: 'crypto', SOL: 'crypto', DOGE: 'crypto', '1000PEPE': 'crypto', SHIB: 'crypto', PAXG: 'crypto', COIN50: 'crypto',
      NVDA: 'stocks', AAPL: 'stocks', TSLA: 'stocks', SPY: 'stocks', QQQ: 'stocks', MSTR: 'stocks',
      GOLD: 'commodities', SILVER: 'commodities', WTIOIL: 'commodities', BRENTOIL: 'commodities', NATGAS: 'commodities',
      OPENAI: 'private', SPCX: 'private', ANT: 'private',
    };
    for (const [base, category] of Object.entries(want)) {
      assert.ok(byBase[base], `${base} is missing from the fixture`);
      assert.equal(categoryOf(byBase[base]), category, base);
    }
  });

  test('agrees with the underlying_type the exchange reports', () => {
    // equities the app knows to be private companies are shown under Pre-IPO instead of Stocks
    const allowed = {
      crypto: ['crypto'],
      crypto_index: ['crypto'], // a basket of coins (COIN50) belongs with the coins, not with the stocks
      equity: ['stocks', 'private'],
      equity_etf: ['stocks'],
      commodity: ['commodities'],
      preipo: ['private'],
    };
    const seen = new Set();
    for (const i of INSTRUMENTS) {
      seen.add(i.underlying_type);
      const ok = allowed[i.underlying_type];
      assert.ok(ok, `${i.instrument_name}: the fixture has an underlying_type this test does not know: ${i.underlying_type}`);
      assert.ok(ok.includes(categoryOf(i)), `${i.instrument_name} is ${i.underlying_type} but shown as ${categoryOf(i)}`);
    }
    for (const type of Object.keys(allowed)) assert.ok(seen.has(type), `the fixture has no ${type} instrument`);
  });

  test('a crypto index (COIN50) is crypto, not a stock', () => {
    const coin50 = INSTRUMENTS.filter((i) => i.underlying_type === 'crypto_index');
    assert.ok(coin50.length > 0, 'the fixture has no crypto_index instrument');
    for (const i of coin50) assert.equal(categoryOf(i), 'crypto', i.instrument_name);
    assert.deepEqual([...new Set(coin50.map((i) => i.base_currency))], ['COIN50']);
    const cat = (underlying_type) => categoryOf({ base_currency: 'ZZZNEW', underlying_type });
    // anything the exchange files under "crypto..." is crypto, however it is spelled
    for (const u of ['crypto_index', 'CRYPTO_INDEX', 'Crypto_Index', 'crypto_basket', 'crypto-etf', 'cryptoindex', 'crypto_stock']) assert.equal(cat(u), 'crypto', u);
    // ...but only when the type STARTS with it, and an index of anything else is still a stock
    for (const u of ['index', 'INDEX', 'equity_index', 'stock_index', 'etf_crypto', 'equity_crypto_miners']) assert.equal(cat(u), 'stocks', u);
    assert.equal(cat('commodity_index'), 'commodities');
  });

  test('every equity shown as Pre-IPO is one the app names as a private company', () => {
    const moved = PERPS.filter((i) => i.underlying_type === 'equity' && categoryOf(i) === 'private').map((i) => i.base_currency).sort();
    assert.deepEqual(moved, ['ANT', 'SPCX']);
  });

  test('a dated future is categorised like the perpetual of the same coin', () => {
    const perpCategory = Object.fromEntries(PERPS.map((i) => [i.base_currency, categoryOf(i)]));
    for (const i of INSTRUMENTS) {
      if (i.settlement_period === 'perpetual' || !(i.base_currency in perpCategory)) continue;
      assert.equal(categoryOf(i), perpCategory[i.base_currency], i.instrument_name);
    }
  });

  test('falls back on underlying_type for symbols the app has never heard of', () => {
    const cat = (underlying_type) => categoryOf({ base_currency: 'ZZZNEW', underlying_type });
    assert.equal(cat('crypto'), 'crypto');
    assert.equal(cat('Crypto'), 'crypto');
    assert.equal(cat('equity'), 'stocks');
    assert.equal(cat('equity_etf'), 'stocks');
    assert.equal(cat('commodity'), 'commodities');
    assert.equal(cat('preipo'), 'private');
    assert.equal(cat('private_company'), 'private');
    assert.equal(cat(undefined), 'crypto');
    assert.equal(cat(null), 'crypto');
    assert.equal(cat(''), 'crypto');
  });

  test('an unknown underlying type still yields a known category', () => {
    for (const u of ['crypto_index', 'fx', 'bond', 'something_new', 'INDEX', 42]) {
      assert.ok(MARKET_CATEGORIES.includes(categoryOf({ base_currency: 'ZZZNEW', underlying_type: u })), String(u));
    }
    // something the exchange names but the app has no tab for is listed with the stocks
    for (const u of ['fx', 'bond', 'something_new', 42]) assert.equal(categoryOf({ base_currency: 'ZZZNEW', underlying_type: u }), 'stocks', String(u));
  });

  test('a symbol the app knows keeps its place whatever underlying_type says', () => {
    assert.equal(categoryOf({ base_currency: 'NVDA', underlying_type: 'crypto_index' }), 'stocks');
    assert.equal(categoryOf({ base_currency: 'GOLD', underlying_type: 'crypto' }), 'commodities');
    assert.equal(categoryOf({ base_currency: 'OPENAI', underlying_type: 'crypto_index' }), 'private');
  });

  test('the store keeps only what categoryOf can place: every active USDC perpetual has a category', () => {
    const active = PERPS.filter((i) => i.is_active !== false && i.instrument_type === 'linear' && i.quote_currency === 'USDC');
    assert.ok(active.length > 100);
    for (const i of active) assert.ok(MARKET_CATEGORIES.includes(categoryOf(i)), i.instrument_name);
  });
});

describe('nameOf', () => {
  test('known symbols get a readable name', () => {
    assert.equal(nameOf('BTC'), 'Bitcoin');
    assert.equal(nameOf('ETH'), 'Ethereum');
    assert.equal(nameOf('SOL'), 'Solana');
    assert.equal(nameOf('DOGE'), 'Dogecoin');
    assert.equal(nameOf('NVDA'), 'Nvidia');
    assert.equal(nameOf('GOLD'), 'Gold');
    assert.equal(nameOf('OPENAI'), 'OpenAI');
    assert.match(nameOf('1000PEPE'), /Pepe/);
  });

  test('an unknown symbol falls back to the symbol itself', () => {
    assert.equal(nameOf('ZZZNEW'), 'ZZZNEW');
    assert.equal(nameOf('BASED1'), 'BASED1');
    assert.equal(nameOf(''), '');
  });

  test('every fixture base currency has a non-empty text name', () => {
    for (const i of INSTRUMENTS) {
      const name = nameOf(i.base_currency);
      assert.equal(typeof name, 'string', i.base_currency);
      assert.ok(name.length > 0 && name.trim() === name, `${i.base_currency} -> ${JSON.stringify(name)}`);
    }
  });
});

describe('baseOf / instrumentNameOf', () => {
  test('examples', () => {
    assert.equal(baseOf('BTC_USDC-PERPETUAL'), 'BTC');
    assert.equal(baseOf('1000PEPE_USDC-PERPETUAL'), '1000PEPE');
    assert.equal(baseOf('S_USDC-PERPETUAL'), 'S');
    assert.equal(baseOf('BTC_USDC-26MAR27'), 'BTC');
    assert.equal(instrumentNameOf('BTC'), 'BTC_USDC-PERPETUAL');
    assert.equal(instrumentNameOf('1000PEPE'), '1000PEPE_USDC-PERPETUAL');
  });

  test('round trip for every perpetual in the fixture', () => {
    assert.ok(PERPS.length >= 150);
    for (const i of PERPS) {
      assert.equal(baseOf(i.instrument_name), i.base_currency, i.instrument_name);
      assert.equal(instrumentNameOf(baseOf(i.instrument_name)), i.instrument_name, i.instrument_name);
      assert.equal(instrumentNameOf(i.base_currency), i.instrument_name, i.instrument_name);
      assert.equal(baseOf(instrumentNameOf(i.base_currency)), i.base_currency, i.instrument_name);
    }
  });

  test('baseOf gives the base currency of the dated futures too', () => {
    for (const i of INSTRUMENTS) assert.equal(baseOf(i.instrument_name), i.base_currency, i.instrument_name);
  });

  test('base currencies are unique among perpetuals, so the round trip cannot collide', () => {
    const bases = PERPS.map((i) => i.base_currency);
    assert.equal(new Set(bases).size, bases.length);
  });

  test('baseOf copes with odd input without throwing', () => {
    assert.equal(baseOf('BTC'), 'BTC');
    assert.equal(baseOf(''), '');
    assert.equal(typeof baseOf(undefined), 'string');
    assert.equal(typeof baseOf(null), 'string');
  });
});

describe('badgeOf', () => {
  const BASES = [...new Set(INSTRUMENTS.map((i) => i.base_currency))];
  const HSL = /^hsl\((-?\d+) (\d+)% (\d+)%\)$/;

  test('is deterministic', () => {
    for (const base of BASES) {
      assert.deepEqual(badgeOf(base), badgeOf(base), base);
      assert.deepEqual(badgeOf(String(base)), badgeOf(base));
    }
    assert.deepEqual(badgeOf('BTC'), badgeOf('BTC'));
    assert.notDeepEqual(badgeOf('BTC'), badgeOf('ETH'));
  });

  test('the monogram is 1 to 3 characters for every fixture market', () => {
    for (const base of BASES) {
      const { text } = badgeOf(base);
      assert.equal(typeof text, 'string');
      assert.ok(text.length >= 1 && text.length <= 3, `${base} -> ${JSON.stringify(text)}`);
      assert.match(text, /^[A-Z0-9]+$/, base);
    }
  });

  test('the monogram comes from the symbol, with a 1000 multiplier prefix dropped', () => {
    assert.equal(badgeOf('BTC').text, 'BTC');
    assert.equal(badgeOf('S').text, 'S');
    assert.equal(badgeOf('IP').text, 'IP');
    assert.equal(badgeOf('DOGE').text, 'DOG');
    assert.equal(badgeOf('FARTCOIN').text, 'FAR');
    assert.equal(badgeOf('1000PEPE').text, 'PEP');
    assert.equal(badgeOf('1000BONK').text, 'BON');
    assert.equal(badgeOf('COIN50').text, 'COI');
    for (const base of BASES) {
      const stem = base.replace(/^1000/, '');
      assert.ok(stem.startsWith(badgeOf(base).text), `${base} -> ${badgeOf(base).text}`);
    }
  });

  test('colours are valid CSS hsl() values and the angle is a finite number of degrees', () => {
    for (const base of [...BASES, 'A', 'ZZZZZZZZZZZZ', 'x', '']) {
      const b = badgeOf(base);
      for (const colour of [b.from, b.to]) {
        const m = HSL.exec(colour);
        assert.ok(m, `${base}: ${colour}`);
        assert.ok(Number(m[2]) <= 100 && Number(m[3]) <= 100, `${base}: ${colour}`);
      }
      assert.ok(Number.isInteger(b.angle), `${base}: angle ${b.angle}`);
    }
  });

  test('different markets mostly get different colours', () => {
    const hues = new Set(BASES.map((b) => badgeOf(b).from));
    assert.ok(hues.size > BASES.length * 0.6, `only ${hues.size} distinct colours for ${BASES.length} markets`);
  });

  // The hash is an unsigned 32-bit number, so it must be shifted unsigned (>>>): with a signed shift
  // the "% 50" and "% 90" terms went negative for half of all symbols (BTC: 248 -> 253, W: 358 -> 2,
  // nearly a flat colour) and the angle fell to 31..119.
  const spread = (base) => {
    const b = badgeOf(base);
    const from = Number(HSL.exec(b.from)[1]);
    const to = Number(HSL.exec(b.to)[1]);
    return { from, to, offset: (((to - from) % 360) + 360) % 360, angle: b.angle };
  };

  test('the gradient runs 40 to 89 degrees of hue, at an angle of 120 to 209 degrees', () => {
    const wrong = [];
    for (const base of BASES) {
      const { from, to, offset, angle } = spread(base);
      const ok = from >= 0 && from < 360 && to >= 0 && to < 360 && offset >= 40 && offset <= 89 && angle >= 120 && angle <= 209;
      if (!ok) wrong.push(`${base}: ${from} -> ${to} at ${angle}deg`);
    }
    assert.equal(wrong.length, 0, `${wrong.length} of ${BASES.length} badges, e.g. ${wrong.slice(0, 5).join('; ')}`);
  });

  test('...for any symbol at all, and the whole of both ranges is used', () => {
    const rand = rng(901);
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const offsets = new Set();
    const angles = new Set();
    const hues = new Set();
    for (let n = 0; n < 20000; n++) {
      let base = '';
      const len = 1 + Math.floor(rand() * 10);
      for (let k = 0; k < len; k++) base += letters[Math.floor(rand() * letters.length)];
      const { from, to, offset, angle } = spread(base);
      assert.ok(Number.isInteger(from) && from >= 0 && from < 360, `${base}: first hue ${from}`);
      assert.ok(Number.isInteger(to) && to >= 0 && to < 360, `${base}: second hue ${to}`);
      assert.ok(offset >= 40 && offset <= 89, `${base}: the hues are ${offset} degrees apart (${from} -> ${to})`);
      assert.ok(Number.isInteger(angle) && angle >= 120 && angle <= 209, `${base}: angle ${angle}`);
      offsets.add(offset);
      angles.add(angle);
      hues.add(from);
    }
    assert.deepEqual([Math.min(...offsets), Math.max(...offsets), offsets.size], [40, 89, 50]);
    assert.deepEqual([Math.min(...angles), Math.max(...angles), angles.size], [120, 209, 90]);
    assert.equal(hues.size, 360);
  });

  test('the two symbols that used to come out nearly flat now have a real gradient', () => {
    assert.ok(spread('BTC').offset >= 40, JSON.stringify(spread('BTC')));
    assert.ok(spread('W').offset >= 40, JSON.stringify(spread('W')));
    assert.ok(spread('BTC').angle >= 120 && spread('W').angle >= 120);
  });
});
