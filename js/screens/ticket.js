// The order ticket: amount in dollars on a keypad, market or limit, slide to send.

import { html, useEffect, useMemo, useRef, useState } from '../vendor/preact-htm.js';
import { baseOf } from '../lib/meta.js';
import { DASH, amountForNotional, decimalsOf, fmtAmount, fmtPrice, fmtUsd, groupInput, parseInput, roundPrice } from '../lib/format.js';
import { buzz, closeSheet, estimateMargins, openSheet, outcomeOf, placeOrder, priceOf, useStore, watchTicker } from '../lib/store.js';
import { describeError } from '../lib/api.js';
import { Badge, Button, Icon, Line, Money, Segmented } from '../ui/kit.js';
import { Keypad, Sheet, SheetHeader, SlideToConfirm, applyKey } from '../ui/sheet.js';

const PRESETS = [25, 100, 500, 1000];
const FRACTIONS = [
  { label: '10%', f: 0.1 },
  { label: '25%', f: 0.25 },
  { label: '50%', f: 0.5 },
  { label: 'Max', f: 0.97 }, // leaves room for fees and a moving price
];

/** Exchange-quoted margin for the order being typed, refreshed as it changes. */
function useMargin(instrumentName, amount, price, enabled) {
  const [margin, setMargin] = useState(null);
  useEffect(() => {
    setMargin(null);
    if (!enabled || !(amount > 0) || !(price > 0)) return undefined;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      estimateMargins(instrumentName, amount, price, { signal: ctrl.signal }).then(
        (m) => !ctrl.signal.aborted && setMargin(m),
        () => {},
      );
    }, 350);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [instrumentName, amount, enabled, enabled ? Math.round(price / (price * 0.002 || 1)) : 0]);
  return margin;
}

function Result({ result, instrument, side, onDone, closing }) {
  const base = baseOf(instrument.instrument_name);
  const out = outcomeOf(result);
  const long = side === 'buy';
  let mark = long ? 'up' : 'down';
  let icon = 'check';
  let title;
  let body;
  if (out.complete) {
    title = `${long ? 'Long' : 'Short'} ${fmtAmount(out.filled, instrument)} ${base}`;
    body = `Filled at $${fmtPrice(out.avg, instrument)}. Worth ${fmtUsd(out.filled * out.avg)}.`;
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
      <${Button} kind="primary" cls="btn-block" onClick=${onDone}>Done<//>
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

  const [side, setSide] = useState(sheet.side === 'sell' ? 'sell' : 'buy');
  const [type, setType] = useState('market');
  const [text, setText] = useState('');
  const [limitText, setLimitText] = useState('');
  const [focus, setFocus] = useState('amount');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const sending = useRef(false);

  useEffect(() => watchTicker(name), [name]);

  const long = side === 'buy';
  const connected = auth === 'ok' || auth === 'connecting';
  const tickDecimals = instrument ? Math.min(decimalsOf(instrument.tick_size), 10) : 2;

  // The price the order is expected to trade at.
  const touch = ticker ? (long ? ticker.best_ask_price : ticker.best_bid_price) : 0;
  const marketPrice = touch > 0 ? touch : mark;
  const limitPrice = parseInput(limitText);
  const price = type === 'limit' ? (limitPrice > 0 ? limitPrice : null) : marketPrice;

  const notional = parseInput(text);
  const amount = instrument && price ? amountForNotional(notional, price, instrument) : 0;
  const realNotional = amount * (price || 0);
  const minNotional = instrument && price ? instrument.min_trade_amount * price : 0;

  const available = summary ? summary.available_funds : null;
  const power = available != null && instrument ? Math.max(0, available) * instrument.max_leverage : null;
  const margin = useMargin(name, amount, price, connected && !result);
  const needed = margin ? (long ? margin.buy : margin.sell) : instrument && realNotional ? realNotional / instrument.max_leverage : null;
  const fee = instrument ? realNotional * (type === 'limit' ? Math.max(0, instrument.maker_commission) : instrument.taker_commission) : 0;

  const problem = useMemo(() => {
    if (!instrument) return 'Loading market…';
    if (!(notional > 0)) return 'Enter an amount';
    if (type === 'limit' && !(limitPrice > 0)) return 'Enter a limit price';
    if (!price) return 'Waiting for a price…';
    if (!amount) return `Minimum is ${fmtUsd(Math.ceil(minNotional * 100) / 100)}`;
    if (connected && available != null && needed != null && needed > available) return 'Not enough free margin';
    return '';
  }, [instrument, notional, type, limitPrice, price, amount, minNotional, connected, available, needed]);

  if (!instrument) return null;
  if (result) return html`<${Result} result=${result} instrument=${instrument} side=${side} onDone=${closeSheet} closing=${closing} />`;

  const onKey = (k) => {
    setError('');
    if (focus === 'limit') setLimitText((t) => applyKey(t, k, { maxDecimals: tickDecimals, maxDigits: 9 }));
    else setText((t) => applyKey(t, k, { maxDecimals: 2, maxDigits: 8 }));
  };
  const quick = (v) => {
    buzz(5);
    setError('');
    setFocus('amount');
    setText(String(Math.max(0, Math.floor(v * 100) / 100)));
  };
  const pickType = (t) => {
    setType(t);
    setError('');
    if (t === 'limit') {
      if (!limitText && marketPrice) setLimitText(String(roundPrice(marketPrice, instrument)));
      setFocus('limit');
    } else setFocus('amount');
  };

  const submit = async () => {
    if (sending.current || problem) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await placeOrder({ instrumentName: name, side, amount, type, price: type === 'limit' ? limitPrice : undefined });
      buzz([12, 60, 24]);
      setResult(res);
    } catch (e) {
      buzz([30, 40, 30]);
      setError(describeError(e));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const shownText = groupInput(text);
  const sizeCls = shownText.length > 9 ? 'is-sm' : shownText.length > 6 ? 'is-md' : '';
  const verb = long ? 'long' : 'short';

  return html`<${Sheet} title=${`${long ? 'Long' : 'Short'} ${base}`} closing=${closing}>
    <${SheetHeader}
      left=${html`<${Badge} base=${base} size=${38} />`}
      title=${`${long ? 'Long' : 'Short'} ${base}`}
      sub=${marketPrice ? `$${fmtPrice(marketPrice, instrument)} · up to ${instrument.max_leverage}×` : `Up to ${instrument.max_leverage}×`}
    />
    <div class="ticket-top">
      <${Segmented}
        label="Direction"
        value=${side}
        onChange=${(v) => {
          setSide(v);
          setError('');
        }}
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
        ${error ? error : amount ? `≈ ${fmtAmount(amount, instrument)} ${base}` : `Position size in USDC`}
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

    <div class="quick">
      ${power != null && power >= minNotional && minNotional > 0
        ? FRACTIONS.map((q) => html`<button type="button" key=${q.label} onClick=${() => quick(power * q.f)}>${q.label}</button>`)
        : PRESETS.map((v) => html`<button type="button" key=${v} onClick=${() => quick(v)}>$${v >= 1000 ? v / 1000 + 'K' : v}</button>`)}
    </div>

    <div class="ticket-lines">
      <${Line} label=${connected ? 'Free margin' : 'Margin needed'} hint=${!margin && amount ? 'Approximate' : undefined}>
        ${connected
          ? html`<${Money} value=${available} />${needed != null && amount ? html` · needs <${Money} value=${needed} />` : null}`
          : needed != null && amount
            ? fmtUsd(needed)
            : DASH}
      <//>
      <${Line} label="Est. fee">${amount ? fmtUsd(fee, { decimals: fee < 1 ? 4 : 2 }) : DASH}<//>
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
