// Number, price and time formatting plus exchange-step rounding.
// Pure functions only: this module is unit-tested under node.

const EPS = 1e-9;

/** Number of decimal places needed to represent a step such as 0.0005 or 1e-06. */
export function decimalsOf(step) {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const s = String(step);
  const exp = s.match(/e-(\d+)$/i);
  if (exp) {
    const mantissa = s.split(/e/i)[0];
    const frac = mantissa.includes('.') ? mantissa.split('.')[1].length : 0;
    return Number(exp[1]) + frac;
  }
  return s.includes('.') ? s.split('.')[1].length : 0;
}

/**
 * Snap a value onto a step grid. Works in integer step units so that
 * 0.1 + 0.2 style float noise cannot push a value off the grid.
 * @param {'floor'|'round'|'ceil'} mode
 */
export function roundToStep(value, step, mode = 'round') {
  if (!Number.isFinite(value)) return NaN;
  if (!Number.isFinite(step) || step <= 0) return value;
  const units = value / step;
  let n;
  if (mode === 'floor') n = Math.floor(units + EPS);
  else if (mode === 'ceil') n = Math.ceil(units - EPS);
  else n = Math.round(units);
  return Number((n * step).toFixed(Math.min(decimalsOf(step), 12)));
}

/** The price tick that applies at a given price (Deribit `tick_size_steps`). */
export function tickFor(price, instrument) {
  if (!instrument) return 0.01;
  let tick = instrument.tick_size;
  const steps = instrument.tick_size_steps || [];
  for (const s of steps) {
    if (price > s.above_price) tick = s.tick_size;
  }
  return tick;
}

export function roundPrice(price, instrument, mode = 'round') {
  return roundToStep(price, tickFor(price, instrument), mode);
}

/** Order amount (base units) for a USD notional, floored to the instrument's lot. */
export function amountForNotional(notionalUsd, price, instrument) {
  if (!(notionalUsd > 0) || !(price > 0) || !instrument) return 0;
  const amt = roundToStep(notionalUsd / price, instrument.min_trade_amount, 'floor');
  return amt >= instrument.min_trade_amount - EPS ? amt : 0;
}

const nf = (min, max) =>
  new Intl.NumberFormat('en-US', { minimumFractionDigits: min, maximumFractionDigits: max });
const nfCache = new Map();
function fixed(value, min, max = min) {
  const key = min + ':' + max;
  let f = nfCache.get(key);
  if (!f) nfCache.set(key, (f = nf(min, max)));
  return f.format(value);
}

export const DASH = '—';

/** Decimal places that keep a price readable when no tick is known. */
export function adaptiveDecimals(price) {
  const a = Math.abs(price);
  if (!(a > 0)) return 2;
  if (a >= 1000) return 1;
  if (a >= 1) return 2;
  if (a >= 0.1) return 4;
  // keep four significant digits for sub-dime prices
  return Math.min(10, Math.ceil(-Math.log10(a)) + 3);
}

/** Decimal places a price in this market is shown with. */
export function priceDecimals(price, instrument) {
  if (!instrument) return Math.min(adaptiveDecimals(price), 10);
  const tick = tickFor(price, instrument);
  const d = decimalsOf(tick);
  // a value smaller than one tick (a price change, say) still needs to be readable
  // (a difference of two on-tick prices can land a hair under one tick: that is still one tick)
  const subTick = price && Math.abs(price) < tick * (1 - 1e-6);
  return Math.min(10, subTick ? Math.max(d, adaptiveDecimals(price)) : d);
}

/** A price, with the precision of the instrument tick (or an adaptive one). */
export function fmtPrice(price, instrument) {
  if (price == null || !Number.isFinite(price)) return DASH;
  return fixed(price, priceDecimals(price, instrument));
}

/** Dollar value. `sign` forces a leading + for gains; `compact` gives $1.2M. */
export function fmtUsd(value, { sign = false, compact = false, decimals } = {}) {
  if (value == null || !Number.isFinite(value)) return DASH;
  const a = Math.abs(value);
  const prefix = value < 0 ? '−' : sign && value > 0 ? '+' : '';
  if (compact && a >= 1000) return prefix + '$' + fmtCompact(a);
  const d = usdDecimals(value, decimals);
  // a value that rounds to zero must not keep its sign ("−$0.00")
  if (Number(a.toFixed(d)) === 0) return '$' + fixed(0, d);
  return prefix + '$' + fixed(a, d);
}

export function fmtCompact(value) {
  if (value == null || !Number.isFinite(value)) return DASH;
  const a = Math.abs(value);
  if (a === 0) return '0';
  const units = ['', 'K', 'M', 'B', 'T'];
  let i = 0;
  let v = a;
  while (i < units.length - 1 && v >= 1000) {
    v /= 1000;
    i++;
  }
  const digits = (x) => (i === 0 ? (x >= 100 ? 0 : x >= 1 ? 2 : 4) : x >= 100 ? 0 : x >= 10 ? 1 : 2);
  // rounding can carry into the next unit (999,950 is "1.00M", not "1,000K")
  if (Number(v.toFixed(digits(v))) >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  // decimals are chosen from the rounded value, so 9,996 is "10.0K" rather than "10.00K"
  const r = Number(v.toFixed(digits(v)));
  const text = fixed(r, digits(r));
  const isZero = r === 0;
  return (value < 0 && !isZero ? '−' : '') + text + units[i];
}

/** Decimal places `fmtUsd` uses for a value when none are asked for. */
export function usdDecimals(value, decimals) {
  if (decimals != null) return decimals;
  const a = Math.abs(value);
  return a > 0 && a < 0.01 ? 4 : 2;
}

/** Percent already expressed in percent units (1.23 -> +1.23%). */
export function fmtPct(value, { sign = true, decimals = 2 } = {}) {
  if (value == null || !Number.isFinite(value)) return DASH;
  const a = Math.abs(value);
  if (Number(a.toFixed(decimals)) === 0) return fixed(0, decimals) + '%';
  const prefix = value < 0 ? '−' : sign ? '+' : '';
  return prefix + fixed(a, decimals) + '%';
}

/** Base-asset amount, with the precision of the instrument lot. */
export function fmtAmount(amount, instrument) {
  if (amount == null || !Number.isFinite(amount)) return DASH;
  const step = instrument ? instrument.min_trade_amount : null;
  const a = Math.abs(amount);
  if (step) return fixed(a, 0, Math.min(decimalsOf(step), 8));
  return fixed(a, 0, a >= 100 ? 2 : 6);
}

/** Funding rate fraction -> "0.0100%". */
export function fmtFunding(rate) {
  if (rate == null || !Number.isFinite(rate)) return DASH;
  return fmtPct(rate * 100, { decimals: 4 });
}

/** -1, 0 or 1 once a value is rounded to the precision it is shown at. */
export function signOf(value, decimals = 2) {
  if (value == null || !Number.isFinite(value)) return 0;
  const r = Number(value.toFixed(decimals));
  return r > 0 ? 1 : r < 0 ? -1 : 0;
}

export function toneOf(value, decimals = 2) {
  const s = signOf(value, decimals);
  return s > 0 ? 'up' : s < 0 ? 'down' : 'flat';
}

const pad = (n) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function fmtClock(ts) {
  const d = new Date(ts);
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export function fmtDate(ts, { year = false } = {}) {
  const d = new Date(ts);
  return d.getDate() + ' ' + MONTHS[d.getMonth()] + (year ? ' ' + d.getFullYear() : '');
}

export function fmtDateTime(ts) {
  return fmtDate(ts) + ', ' + fmtClock(ts);
}

/** Heading for a day bucket in a list: Today, Yesterday or a date. */
export function fmtDayHeading(ts, now = Date.now()) {
  const day = (t) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const diff = Math.round((day(now) - day(ts)) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return fmtDate(ts, { year: new Date(ts).getFullYear() !== new Date(now).getFullYear() });
}

/** Parse what a person typed on the keypad ("1,250.5") into a number. */
export function parseInput(text) {
  if (typeof text !== 'string') return NaN;
  const cleaned = text.replace(/[,\s$]/g, '');
  if (cleaned === '' || cleaned === '.') return 0;
  return /^\d*\.?\d*$/.test(cleaned) ? Number(cleaned) : NaN;
}

/** Group the integer part of a keypad string without touching what was typed after the dot. */
export function groupInput(text) {
  if (!text) return '0';
  const [int, frac] = text.split('.');
  const grouped = (int || '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac !== undefined ? grouped + '.' + frac : grouped;
}
