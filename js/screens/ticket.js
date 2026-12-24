// The order ticket: amount in dollars on a keypad, market or limit, slide to send.

import { html, useEffect, useMemo, useRef, useState } from '../vendor/preact-htm.js';
import { baseOf } from '../lib/meta.js';
import { DASH, amountForNotional, decimalsOf, fmtAmount, fmtPrice, fmtUsd, groupInput, parseInput, roundPrice, roundToStep } from '../lib/format.js';
import {
  buzz,
  closeSheet,
  estimateMargins,
  get,
  openSheet,
  outcomeOf,
  placeOrder,
  positionFor,
  priceOf,
  sizeOf,
  toast,
  useStore,
  watchTicker,
} from '../lib/store.js';
import { describeError } from '../lib/api.js';
import { Badge, Button, Icon, Line, Money, Segmented } from '../ui/kit.js';
import { Keypad, Sheet, SheetHeader, SlideToConfirm, applyKey } from '../ui/sheet.js';

const PRESETS = [25, 100, 500, 1000];
const FRACTIONS = [
  { label: '10%', f: 0.1 },
  { label: '25%', f: 0.25 },
  { label: '50%', f: 0.5 },
  { label: 'Max', f: 0.97, max: true }, // leaves room for a moving price
];

/**
 * Exchange-quoted margin for the order being typed. Refetched when the size
 * changes or the price moves by about 0.2%; the last quote stays on screen
 * while a price-only refresh is on its way.
 */
function useMargin(instrumentName, amount, price, enabled) {
  const [quote, setQuote] = useState(null); // { amount, margin }
  const bucket = enabled && price > 0 ? Math.round(Math.log(price) / Math.log(1.002)) : 0;
  useEffect(() => {
    if (!enabled || !(amount > 0) || !(price > 0)) {
      setQuote(null);
      return undefined;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      estimateMargins(instrumentName, amount, price, { signal: ctrl.signal }).then(
        (margin) => !ctrl.signal.aborted && setQuote({ amount, margin }),
        () => {},
      );
    }, 350);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [instrumentName, amount, enabled, bucket]);
  // a quote for a different size is not a quote for this order
  return quote && quote.amount === amount ? quote.margin : null;
}

/** What happened to an order, in a few words (also used when its sheet is gone). */
function summarise(out) {
  if (out.complete) return 'Order filled';
  if (out.filled > 0) return 'Order partly filled';
  if (out.resting) return 'Limit order placed';
  return 'Nothing filled';
}

function Result({ result, instrument, side, reduced, onDone, closing }) {
  const base = baseOf(instrument.instrument_name);
  const out = outcomeOf(result);
  const long = side === 'buy';
  let mark = long ? 'up' : 'down';
  let icon = 'check';
  let title;
  let body;
  if (out.complete) {
    // an order that only cut an opposite position did not open a long or a short
    title = `${reduced ? (long ? 'Bought' : 'Sold') : long ? 'Long' : 'Short'} ${fmtAmount(out.filled, instrument)} ${base}`;
    body = html`Filled at $${fmtPrice(out.avg, instrument)}. Worth <${Money} value=${out.filled * out.avg} />.${reduced ? ' This reduced your position.' : ''}`;
  } else if (out.filled > 0) {
    mark = 'warn';
    icon = 'info';
    title = 'Partly filled';
    body =
      `${fmtAmount(out.filled, instrument)} of ${fmtAmount(out.amount, instrument)} ${base} filled at $${fmtPrice(out.avg, instrument)}. ` +
      (out.resting ? 'The rest is waiting as an open order.' : 'The rest was cancelled because the book ran out.');
  } else if (out.resting) {
    mark = 'plain';
    title = 'Limit order placed';
    body = `${long ? 'Buy' : 'Sell'} ${fmtAmount(out.amount, instrument)} ${base}${out.limitPrice != null ? ` at $${fmtPrice(out.limitPrice, instrument)}` : ''}. It waits in Portfolio until the price gets there.`;
  } else {
    mark = 'warn';
    icon = 'alert';
    title = 'Nothing filled';
    body = 'There was no one to trade with at this size on the testnet book. Try a smaller amount or a limit order.';
  }
  return html`<${Sheet} title=${title} closing=${closing}>
    <div class="result" role="status">
      <div class=${'result-mark ' + mark}><${Icon} name=${icon} size=${38} /></div>
      <h2>${title}</h2>
      <p>${body}</p>
    </div>
    <div class="sheet-foot">
      <${Button} kind="primary" cls="btn-block" onClick=${() => onDone()}>Done<//>
    </div>
  <//>`;
}

export function TicketSheet({ sheet, closing }) {
  const name = sheet.instrumentName;
  const base = baseOf(name);
  const instrument = useStore((s) => s.instruments.byName[name]);
  const mark = useStore((s) => priceOf(s, name));
  const ticker = useStore((s) => s.tickers[name]);
  const auth = useStore((s) => s.auth.status);
  const summary = useStore((s) => s.account.summary);
  const held = useStore((s) => positionFor(s, name));

  const [side, setSide] = useState(sheet.side === 'sell' ? 'sell' : 'buy');
  const [type, setType] = useState('market');
  const [text, setText] = useState('');
  const [limitText, setLimitText] = useState('');
  const [focus, setFocus] = useState('amount');
  const [wantMax, setWantMax] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null); // { res, side }
  const sending = useRef(false);
  const autoLimit = useRef(false); // the limit price is one this ticket filled in, not one that was typed
  const fillEl = useRef(null);
  // false once this ticket is unmounted (a reopened ticket for the same market is a different one)
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  useEffect(() => watchTicker(name), [name]);

  const long = side === 'buy';
  const connected = auth === 'ok' || auth === 'connecting';
  const tickDecimals = instrument ? Math.min(decimalsOf(instrument.tick_size), 10) : 2;

  // The price a market order is expected to trade at: the near side of the
  // book, unless that quote lies outside the band the exchange will trade in
  // (test books hold stray quotes), in which case the mark.
  const touch = ticker ? (long ? ticker.best_ask_price : ticker.best_bid_price) : 0;
  const touchUsable =
    touch > 0 && (long ? !(ticker.max_price > 0) || touch <= ticker.max_price : !(ticker.min_price > 0) || touch >= ticker.min_price);
  const marketPrice = touchUsable ? touch : mark;
  const limitPrice = parseInput(limitText);
  const price = type === 'limit' ? (limitPrice > 0 ? limitPrice : null) : marketPrice;

  const notional = parseInput(text);
  const amount = instrument && price ? amountForNotional(notional, price, instrument) : 0;
  const realNotional = amount * (price || 0);
  const minNotional = instrument && price ? instrument.min_trade_amount * price : 0;

  // An order against a position held the other way reduces it, and only the
  // part beyond that position needs new margin.
  const offset = held && held.direction !== side ? sizeOf(held) : 0;
  const adds = instrument ? roundToStep(Math.max(0, amount - offset), instrument.min_trade_amount, 'floor') : 0;
  const reducing = amount > 0 && adds === 0;

  const available = summary ? summary.available_funds : null;
  // margin of 1/leverage plus the taker fee comes out of free funds
  const power =
    available != null && instrument ? Math.max(0, available) / (1 / instrument.max_leverage + Math.max(0, instrument.taker_commission)) : null;
  const margin = useMargin(name, amount, price, connected && !result);
  const quotedOrder = margin ? (long ? margin.buy : margin.sell) : null;
  const estimate = instrument && price ? (adds * price) / instrument.max_leverage : null;
  // The quote is for the whole order. When the order flips a position only the
  // part beyond it needs margin: take that share of the quote (never less than
  // the leverage cap asks for that part, never more than the quote itself).
  const flip = offset > 0 && adds > 0;
  const quoted = quotedOrder == null ? null : flip ? Math.min(quotedOrder, Math.max(estimate || 0, quotedOrder * (adds / amount))) : quotedOrder;
  const needed = reducing ? 0 : quoted != null ? quoted : estimate;

  // A limit that crosses the book trades at once and pays the taker fee.
  const crosses =
    type === 'limit' &&
    !!ticker &&
    limitPrice > 0 &&
    (long ? ticker.best_ask_price > 0 && limitPrice >= ticker.best_ask_price : ticker.best_bid_price > 0 && limitPrice <= ticker.best_bid_price);
  const feeRate = instrument ? (type === 'market' || crosses ? instrument.taker_commission : Math.max(0, instrument.maker_commission)) : 0;
  const fee = realNotional * feeRate;

  // "Max" was sized from the leverage cap; if the exchange asks for more margin
  // than that at this size, bring the amount down to what the account can carry.
  useEffect(() => {
    if (!wantMax || reducing || quoted == null || !(available > 0) || !(notional > 0)) return;
    if (quoted > available * 0.98) setText(String(Math.max(0, Math.floor(notional * ((available * 0.97) / quoted) * 100) / 100)));
  }, [wantMax, quoted, available]);

  const problem = useMemo(() => {
    if (!instrument) return 'Loading market…';
    if (!(notional > 0)) return 'Enter an amount';
    if (type === 'limit' && !(limitPrice > 0)) return 'Enter a limit price';
    if (!price) return 'Waiting for a price…';
    if (!amount) return `Minimum is ${fmtUsd(Math.ceil(minNotional * 100) / 100)}`;
    if (connected && !reducing && available != null && needed != null && needed > available) return 'Not enough free margin';
    return '';
  }, [instrument, notional, type, limitPrice, price, amount, minNotional, connected, reducing, available, needed]);

  // keep the field being typed in view when the sheet is squeezed (landscape, split screen)
  useEffect(() => {
    const el = fillEl.current && fillEl.current.querySelector(focus === 'limit' ? '.field' : '.amount');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  }, [focus, type]);

  // the market left the list while its ticket was open: an invisible sheet would hold the whole app inert
  const missing = !instrument;
  useEffect(() => {
    if (!missing) return;
    toast('Market no longer listed', { detail: base });
    closeSheet();
  }, [missing]);

  if (!instrument) return null;
  if (result) return html`<${Result} result=${result.res} instrument=${instrument} side=${result.side} reduced=${result.reduced} onDone=${closeSheet} closing=${closing} />`;

  const onKey = (k) => {
    if (busy) return;
    setError('');
    if (focus === 'limit') {
      autoLimit.current = false;
      setLimitText((t) => applyKey(t, k, { maxDecimals: tickDecimals, maxDigits: 9 }));
    } else {
      setWantMax(false);
      setText((t) => applyKey(t, k, { maxDecimals: 2, maxDigits: 8 }));
    }
  };
  const quick = (v, isMax = false) => {
    if (busy) return;
    buzz(5);
    setError('');
    setFocus('amount');
    setWantMax(isMax);
    setText(String(Math.max(0, Math.floor(v * 100) / 100)));
  };
  // The resting side of the book for an order on `forSide`, as limit-field text.
  const passiveText = (forSide) => {
    const p = ticker ? (forSide === 'buy' ? ticker.best_bid_price : ticker.best_ask_price) : 0;
    const start = p > 0 ? p : mark;
    return start > 0 ? roundPrice(start, instrument).toFixed(tickDecimals) : '';
  };
  const pickSide = (v) => {
    if (busy) return;
    setSide(v);
    setWantMax(false);
    setError('');
    // a price this ticket filled in for the other side would cross the book now
    if (type === 'limit' && autoLimit.current) setLimitText(passiveText(v));
  };
  const pickType = (t) => {
    if (busy) return;
    setType(t);
    setWantMax(false);
    setError('');
    if (t === 'limit') {
      // start just inside the book, so the order rests rather than crossing
      if (!limitText) {
        const seeded = passiveText(side);
        if (seeded) {
          autoLimit.current = true;
          setLimitText(seeded);
        }
      }
      setFocus('limit');
    } else setFocus('amount');
  };

  // Is this ticket still the sheet on screen? (It may have been dismissed while the order was in flight.)
  const shown = () => {
    const o = get().sheet;
    return alive.current && !!o && o.type === 'ticket' && o.instrumentName === name;
  };

  const submit = async () => {
    if (sending.current || problem) return;
    sending.current = true;
    setBusy(true);
    setError('');
    const sent = { side, type, amount, price: type === 'limit' ? limitPrice : undefined };
    const reduced = reducing;
    try {
      const res = await placeOrder({ instrumentName: name, ...sent });
      buzz([12, 60, 24]);
      if (shown()) setResult({ res, side: sent.side, reduced });
      else {
        const out = outcomeOf(res);
        toast(summarise(out), { tone: out.filled > 0 || out.resting ? 'good' : 'bad', detail: `${base} ${sent.side === 'buy' ? 'long' : 'short'}` });
      }
    } catch (e) {
      buzz([30, 40, 30]);
      if (shown()) setError(describeError(e));
      else toast('Order not confirmed', { tone: 'bad', detail: describeError(e), ms: 9000 });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const shownText = groupInput(text);
  const sizeCls = shownText.length > 9 ? 'is-sm' : shownText.length > 6 ? 'is-md' : '';
  const verb = long ? 'long' : 'short';
  const usePercent = power != null && minNotional > 0 && power >= minNotional;

  return html`<${Sheet} title=${`${long ? 'Long' : 'Short'} ${base}`} closing=${closing}>
    <${SheetHeader}
      left=${html`<${Badge} base=${base} size=${38} />`}
      title=${`${long ? 'Long' : 'Short'} ${base}`}
      sub=${marketPrice ? `$${fmtPrice(marketPrice, instrument)} · up to ${instrument.max_leverage}×` : `Up to ${instrument.max_leverage}×`}
    />
    <div ref=${fillEl} class=${`sheet-fill ${type === 'limit' ? 'is-limit' : ''}`}>
      <div class="ticket-top">
        <${Segmented}
          label="Direction"
          value=${side}
          onChange=${pickSide}
          options=${[
            { id: 'buy', label: 'Long', tone: 'up' },
            { id: 'sell', label: 'Short', tone: 'down' },
          ]}
        />
        <${Segmented}
          label="Order type"
          value=${type}
          onChange=${pickType}
          options=${[
            { id: 'market', label: 'Market' },
            { id: 'limit', label: 'Limit' },
          ]}
        />
      </div>

      <button type="button" class="amount" style="width:100%" onClick=${() => setFocus('amount')} aria-label=${`Order size ${shownText} dollars. Tap to edit`}>
        <div class=${`amount-value ${sizeCls} ${text ? '' : 'is-empty'}`}>
          <span class="cur">$</span><span class="val">${shownText}</span>${focus === 'amount' ? html`<span class="caret"></span>` : null}
        </div>
        <div class=${`amount-sub ${error ? 'bad' : ''}`} role=${error ? 'alert' : undefined}>
          ${error ? error : amount ? `≈ ${fmtAmount(amount, instrument)} ${base}${reducing ? ' · reduces your position' : ''}` : 'Position size in USDC'}
        </div>
      </button>

      ${type === 'limit'
        ? html`<div style="padding:0 18px 2px">
            <button type="button" class=${`field ${focus === 'limit' ? 'is-on' : ''}`} onClick=${() => setFocus('limit')}>
              <span>Limit price</span>
              <strong>${limitText ? '$' + groupInput(limitText) : DASH}${focus === 'limit' ? html`<span class="caret" style="height:1em;vertical-align:-2px"></span>` : null}</strong>
            </button>
          </div>`
        : null}

      <div class="quick" role="group" aria-label="Quick amounts">
        ${usePercent
          ? FRACTIONS.map((q) => html`<button type="button" key=${q.label} onClick=${() => quick(power * q.f, !!q.max)}>${q.label}</button>`)
          : PRESETS.map((v) => html`<button type="button" key=${v} onClick=${() => quick(v)}>$${v >= 1000 ? v / 1000 + 'K' : v}</button>`)}
      </div>

      <div class="ticket-lines">
        <${Line} label=${connected ? 'Free margin' : 'Margin needed'} hint=${quoted == null && amount && !reducing ? 'Approximate' : undefined}>
          ${connected
            ? html`<${Money} value=${available} />${needed != null && amount ? html` · needs <${Money} value=${needed} />` : null}`
            : needed != null && amount
              ? fmtUsd(needed)
              : DASH}
        <//>
        <${Line} label="Est. fee">${amount ? html`<${Money} value=${fee} decimals=${fee < 1 ? 4 : 2} />` : DASH}<//>
      </div>
    </div>

    <${Keypad} onKey=${onKey} decimals=${focus === 'limit' ? tickDecimals > 0 : true} />

    <div class="sheet-foot">
      ${!connected
        ? html`<${Button} kind="primary" cls="btn-block" onClick=${() => openSheet({ type: 'connect', then: { type: 'ticket', instrumentName: name, side } })}>
            Connect account to trade
          <//>`
        : html`<${SlideToConfirm}
            tone=${long ? 'up' : 'down'}
            label=${problem || `Slide to ${verb} ${base}`}
            disabled=${!!problem}
            busy=${busy}
            onConfirm=${submit}
          />`}
    </div>
  <//>`;
}
