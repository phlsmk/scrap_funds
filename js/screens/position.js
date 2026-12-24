// Position sheets: details, closing all or part, and take-profit / stop-loss.

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { baseOf } from '../lib/meta.js';
import { decimalsOf, fmtAmount, fmtPct, fmtPrice, groupInput, parseInput, roundPrice, roundToStep, toneOf } from '../lib/format.js';
import {
  buzz,
  cancelOrder,
  closePosition,
  closeSheet,
  get,
  livePosition,
  openMarket,
  openSheet,
  outcomeOf,
  placeTrigger,
  positionFor,
  retryMarkets,
  shallowEqual,
  toast,
  useStore,
  watchTicker,
} from '../lib/store.js';
import { describeError } from '../lib/api.js';
import { Badge, Button, Icon, Line, Money, SideTag } from '../ui/kit.js';
import { Keypad, Sheet, SheetHeader, SlideToConfirm, applyKey } from '../ui/sheet.js';
import { fmtLiq } from './portfolio.js';

function usePosition(name) {
  return useStore((s) => {
    const p = positionFor(s, name);
    return p ? livePosition(s, p) : null;
  }, shallowEqual);
}

/**
 * The position's protective orders, if any. Only orders that can actually
 * reduce this position count: a leftover from a position held the other way
 * is not protection (it stays cancellable under Open orders).
 */
function useTriggers(name, long) {
  return useStore((s) => {
    const out = { tp: null, sl: null };
    const closingSide = long ? 'sell' : 'buy';
    for (const o of s.orders.list) {
      if (o.instrument_name !== name || !o.reduce_only || o.direction !== closingSide) continue;
      if (o.kind === 'tp' && !out.tp) out.tp = o;
      if (o.kind === 'sl' && !out.sl) out.sl = o;
    }
    return out;
  }, shallowEqual);
}

function Gone({ closing }) {
  return html`<${Sheet} title="Position closed" closing=${closing}>
    <div class="result" role="status">
      <div class="result-mark plain"><${Icon} name="check" size=${38} /></div>
      <h2>Position closed</h2>
      <p>This position is no longer open.</p>
    </div>
    <div class="sheet-foot"><${Button} kind="primary" cls="btn-block" onClick=${() => closeSheet()}>Done<//></div>
  <//>`;
}

function TriggerLine({ kind, order, pos, instrument }) {
  const [busy, setBusy] = useState(false);
  const label = kind === 'tp' ? 'Take profit' : 'Stop loss';
  const full = instrument ? roundToStep(pos.absSize, instrument.min_trade_amount, 'floor') : pos.absSize;
  // the position has grown since this was placed: it no longer covers all of it
  const partial = !!order && order.amount < full - 1e-12;

  // After an action that worked, the row stays busy until the refreshed order
  // list replaces the order it acted on: until then the old one is still shown.
  const orderId = order ? order.order_id : null;
  useEffect(() => {
    setBusy(false);
  }, [orderId]);

  const remove = async () => {
    setBusy(true);
    try {
      await cancelOrder(order.order_id);
      toast(label + ' removed', { tone: 'good' });
    } catch (e) {
      toast('Could not remove it', { tone: 'bad', detail: describeError(e) });
      setBusy(false);
    }
  };
  // Place the full-size order first and cancel the old one only once that worked.
  // Both are reduce-only, so the brief overlap cannot open anything.
  const update = async () => {
    setBusy(true);
    try {
      await placeTrigger(pos, kind, order.trigger_price);
    } catch (e) {
      toast('Could not update it', { tone: 'bad', detail: describeError(e) });
      setBusy(false);
      return;
    }
    try {
      await cancelOrder(order.order_id);
      toast(label + ' updated', { tone: 'good', detail: 'It now covers the whole position.' });
    } catch (e) {
      toast(label + ' added, but the old one is still there', { tone: 'bad', detail: describeError(e) });
      setBusy(false);
    }
  };

  let detail;
  if (!order) detail = kind === 'tp' ? 'Lock in a gain automatically' : 'Cap the loss automatically';
  else if (partial) detail = `Covers ${fmtAmount(order.amount, instrument)} of ${fmtAmount(pos.absSize, instrument)} ${pos.base} at $${fmtPrice(order.trigger_price, instrument)}`;
  else detail = `Closes at market when mark hits $${fmtPrice(order.trigger_price, instrument)}`;

  return html`<div class="order-row">
    <div class="grow">
      <strong>${label}${partial ? html` <span class="tag warn">Partial</span>` : null}</strong>
      <small>${detail}</small>
    </div>
    ${order
      ? html`${partial ? html`<${Button} kind="ghost" size="sm" busy=${busy} onClick=${update} label=${'Update ' + label + ' to the full position'}>Update<//>` : null}
          <${Button} kind="ghost" size="sm" busy=${busy && !partial} disabled=${busy} onClick=${remove} label=${'Remove ' + label}>Remove<//>`
      : html`<${Button} kind="ghost" size="sm" onClick=${() => openSheet({ type: 'trigger', instrumentName: pos.instrument_name, kind })} label=${'Add ' + label}>Add<//>`}
  </div>`;
}

export function PositionSheet({ sheet, closing }) {
  const name = sheet.instrumentName;
  const pos = usePosition(name);
  const instrument = useStore((s) => s.instruments.byName[name]);
  const triggers = useTriggers(name, pos ? pos.long : true);
  useEffect(() => watchTicker(name), [name]);
  if (!pos) return html`<${Gone} closing=${closing} />`;
  const base = pos.base;

  return html`<${Sheet} title=${`${base} position`} closing=${closing}>
    <${SheetHeader}
      left=${html`<${Badge} base=${base} size=${38} />`}
      title=${html`${base} <${SideTag} long=${pos.long} />`}
      sub=${html`${fmtAmount(pos.absSize, instrument)} ${base} · <${Money} value=${pos.notional} />`}
    />
    <div class="sheet-body">
      <div class="result" style="padding:6px 0 14px">
        <h2 class=${'num tone-' + toneOf(pos.pnl)} style="font-size:38px;margin:0"><${Money} value=${pos.pnl} sign /></h2>
        <p class=${'num tone-' + toneOf(pos.pnlPct)} style="font-weight:650">${fmtPct(pos.pnlPct)} on margin · ${fmtPct(pos.movePct)} price move</p>
      </div>
      <${Line} label="Entry price">$${fmtPrice(pos.average_price, instrument)}<//>
      <${Line} label="Mark price">$${fmtPrice(pos.mark, instrument)}<//>
      <${Line} label="Est. liquidation" hint="Rough: assumes nothing else in the account moves">${fmtLiq(pos, instrument)}<//>
      <${Line} label="Margin held"><${Money} value=${pos.initial_margin} /><//>
      ${pos.realized_funding ? html`<${Line} label="Funding so far"><${Money} value=${pos.realized_funding} sign tone decimals=${4} /><//>` : null}
      <div style="margin-top:10px">
        <${TriggerLine} kind="tp" order=${triggers.tp} pos=${pos} instrument=${instrument} />
        <${TriggerLine} kind="sl" order=${triggers.sl} pos=${pos} instrument=${instrument} />
      </div>
    </div>
    <div class="sheet-foot row-2">
      <${Button} kind="ghost" onClick=${() => closeSheet(() => openMarket(base))}>View market<//>
      <${Button} kind="primary" onClick=${() => openSheet({ type: 'close', instrumentName: name })}>Close position<//>
    </div>
  <//>`;
}

const PORTIONS = [0.25, 0.5, 0.75, 1];

export function CloseSheet({ sheet, closing }) {
  const name = sheet.instrumentName;
  const pos = usePosition(name);
  const instrument = useStore((s) => s.instruments.byName[name]);
  const [portion, setPortion] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(null); // { res, portion }
  const sending = useRef(false);
  const alive = useRef(true); // false once this sheet is unmounted
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  useEffect(() => watchTicker(name), [name]);

  if (done) {
    const out = outcomeOf(done.res);
    const ok = out.filled > 0;
    return html`<${Sheet} title="Close result" closing=${closing}>
      <div class="result" role="status">
        <div class=${'result-mark ' + (ok ? 'plain' : 'warn')}><${Icon} name=${ok ? 'check' : 'alert'} size=${38} /></div>
        <h2>${ok ? (done.portion >= 1 && out.complete ? 'Position closed' : 'Position reduced') : 'Nothing filled'}</h2>
        <p>
          ${ok
            ? html`Closed ${fmtAmount(out.filled, instrument)} ${baseOf(name)} at $${fmtPrice(out.avg, instrument)}. Realised
                ${' '}<strong><${Money} value=${out.pnl} sign tone /></strong> before fees.`
            : 'There was no one to trade with on the testnet book. Try again or close a smaller part.'}
        </p>
      </div>
      <div class="sheet-foot"><${Button} kind="primary" cls="btn-block" onClick=${() => closeSheet()}>Done<//></div>
    <//>`;
  }
  if (!pos) return html`<${Gone} closing=${closing} />`;

  // Without market details only a full close is possible (it needs no step size).
  const step = instrument ? instrument.min_trade_amount : 0;
  const full = portion >= 1 || !step;
  const amount = full ? pos.absSize : roundToStep(pos.absSize * portion, step, 'floor');
  const tooSmall = step ? !(amount >= step) : false;
  const estPnl = pos.absSize > 0 ? pos.pnl * (amount / pos.absSize) : 0;

  const shown = () => {
    const o = get().sheet;
    return alive.current && !!o && o.type === 'close' && o.instrumentName === name;
  };
  const submit = async () => {
    if (sending.current || tooSmall) return;
    sending.current = true;
    setBusy(true);
    setError('');
    const sent = full ? 1 : portion;
    try {
      const res = await closePosition(pos, sent);
      buzz([12, 60, 24]);
      if (shown()) setDone({ res, portion: sent });
      else {
        const out = outcomeOf(res);
        toast(out.filled > 0 ? (sent >= 1 && out.complete ? 'Position closed' : 'Position reduced') : 'Nothing filled', {
          tone: out.filled > 0 ? 'good' : 'bad',
          detail: pos.base,
        });
      }
    } catch (e) {
      buzz([30, 40, 30]);
      if (shown()) setError(describeError(e));
      else toast('Close not confirmed', { tone: 'bad', detail: describeError(e), ms: 9000 });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return html`<${Sheet} title=${`Close ${pos.base}`} closing=${closing}>
    <${SheetHeader} left=${html`<${Badge} base=${pos.base} size=${38} />`} title=${`Close ${pos.base}`} sub=${`${pos.long ? 'Long' : 'Short'} ${fmtAmount(pos.absSize, instrument)} ${pos.base}`} />
    <div class="quick" role="group" aria-label="How much to close">
      ${PORTIONS.map(
        (p) => html`<button
          type="button"
          key=${p}
          aria-pressed=${(full ? 1 : portion) === p}
          disabled=${busy || (!step && p !== 1)}
          class=${(full ? 1 : portion) === p ? 'is-on' : ''}
          onClick=${() => {
            buzz(5);
            setPortion(p);
            setError('');
          }}
        >
          ${p === 1 ? 'All' : p * 100 + '%'}
        </button>`,
      )}
    </div>
    <div class="sheet-body" style="margin-top:6px">
      <${Line} label="Closing">${fmtAmount(amount, instrument)} ${pos.base} · <${Money} value=${amount * (pos.mark || 0)} /><//>
      <${Line} label="At about" hint="Market order">$${fmtPrice(pos.mark, instrument)}<//>
      <${Line} label="Est. profit or loss"><${Money} value=${estPnl} sign tone /><//>
      ${error ? html`<div class="note bad" role="alert" style="margin-top:8px"><${Icon} name="alert" size=${18} /><span>${error}</span></div>` : null}
    </div>
    <div class="sheet-foot">
      <${SlideToConfirm}
        tone="plain"
        label=${tooSmall ? 'Too small to close on its own' : full ? `Slide to close ${pos.base}` : `Slide to close ${portion * 100}%`}
        disabled=${tooSmall}
        busy=${busy}
        onConfirm=${submit}
      />
    </div>
  <//>`;
}

const NUDGES = [1, 2, 5, 10];

export function TriggerSheet({ sheet, closing }) {
  const name = sheet.instrumentName;
  const kind = sheet.kind === 'sl' ? 'sl' : 'tp';
  const pos = usePosition(name);
  const instrument = useStore((s) => s.instruments.byName[name]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true); // false once this sheet is unmounted
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  useEffect(() => watchTicker(name), [name]);

  const back = () => openSheet({ type: 'position', instrumentName: name });
  if (!pos) return html`<${Gone} closing=${closing} />`;
  const label = kind === 'tp' ? 'Take profit' : 'Stop loss';
  if (!instrument) {
    return html`<${Sheet} title=${label} closing=${closing}>
      <${SheetHeader} title=${`${label} · ${pos.base}`} onClose=${back} />
      <div class="result">
        <p>Market details are still loading, and a trigger price needs them.</p>
      </div>
      <div class="sheet-foot row-2">
        <${Button} kind="ghost" onClick=${back}>Back<//>
        <${Button} kind="primary" onClick=${retryMarkets}>Try again<//>
      </div>
    <//>`;
  }

  const decimals = Math.min(decimalsOf(instrument.tick_size), 10);
  // validate and preview the same on-tick price the order will carry
  const price = roundPrice(parseInput(text), instrument);
  // A take-profit sits on the winning side of the mark, a stop-loss on the losing side.
  const above = (kind === 'tp') === pos.long;
  const mark = pos.mark || 0;
  const wrongSide = price > 0 && mark > 0 && (above ? price <= mark : price >= mark);
  const pnlAt = price > 0 ? (price - pos.average_price) * pos.absSize * (pos.long ? 1 : -1) : null;
  const problem = !(price > 0) ? 'Enter a trigger price' : wrongSide ? `Must be ${above ? 'above' : 'below'} the mark price` : '';

  const onScreen = () => {
    const open = get().sheet;
    return alive.current && !!open && open.type === 'trigger' && open.instrumentName === name && (open.kind === 'sl' ? 'sl' : 'tp') === kind;
  };
  const nudge = (pct) => {
    if (busy) return;
    buzz(5);
    setError('');
    const raw = mark * (1 + ((above ? 1 : -1) * pct) / 100);
    setText(roundPrice(raw, instrument, above ? 'ceil' : 'floor').toFixed(decimals));
  };
  const submit = async () => {
    if (problem || busy) return;
    setBusy(true);
    setError('');
    try {
      await placeTrigger(pos, kind, price);
      buzz([12, 60, 24]);
      toast(label + ' set', { tone: 'good', detail: `${pos.base} closes when mark hits $${fmtPrice(price, instrument)}` });
      // return to the position only if this sheet is still the one on screen
      if (onScreen()) back();
    } catch (e) {
      if (onScreen()) setError(describeError(e));
      else toast(label + ' not confirmed', { tone: 'bad', detail: describeError(e), ms: 9000 });
      setBusy(false);
    }
  };

  return html`<${Sheet} title=${label} closing=${closing}>
    <${SheetHeader}
      left=${html`<${Badge} base=${pos.base} size=${38} />`}
      title=${`${label} · ${pos.base}`}
      sub=${`Mark $${fmtPrice(mark, instrument)} · entry $${fmtPrice(pos.average_price, instrument)}`}
      onClose=${back}
    />
    <div class="sheet-fill">
      <div class="amount">
        <div class=${`amount-value ${text.length > 8 ? 'is-sm' : 'is-md'} ${text ? '' : 'is-empty'}`}>
          <span class="cur">$</span><span class="val">${groupInput(text)}</span><span class="caret"></span>
        </div>
        <div class=${`amount-sub ${error || wrongSide ? 'bad' : ''}`} role=${error ? 'alert' : undefined}>
          ${error
            ? error
            : wrongSide
              ? problem
              : pnlAt != null
                ? html`Closes the position for about <strong><${Money} value=${pnlAt} sign tone /></strong>`
                : `Closes your whole position at market when the mark price gets ${above ? 'up' : 'down'} to this level`}
        </div>
      </div>
      <div class="quick" role="group" aria-label="Distance from the mark price">
        ${NUDGES.map((n) => html`<button type="button" key=${n} onClick=${() => nudge(n)}>${above ? '+' : '−'}${n}%</button>`)}
      </div>
    </div>
    <${Keypad}
      decimals=${decimals > 0}
      onKey=${(k) => {
        if (busy) return;
        setError('');
        setText((t) => applyKey(t, k, { maxDecimals: decimals, maxDigits: 9 }));
      }}
    />
    <div class="sheet-foot">
      <${Button} kind="primary" cls="btn-block" disabled=${!!problem} busy=${busy} onClick=${submit}>${problem || `Set ${label.toLowerCase()}`}<//>
    </div>
  <//>`;
}
