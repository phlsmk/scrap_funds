// Position sheets: details, closing all or part, and take-profit / stop-loss.

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { baseOf } from '../lib/meta.js';
import { DASH, decimalsOf, fmtAmount, fmtPct, fmtPrice, fmtUsd, groupInput, parseInput, roundPrice, roundToStep, toneOf } from '../lib/format.js';
import {
  buzz,
  cancelOrder,
  closePosition,
  closeSheet,
  livePosition,
  openMarket,
  outcomeOf,
  openSheet,
  placeTrigger,
  positionFor,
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

/** The position's protective orders, if any. */
function useTriggers(name) {
  return useStore((s) => {
    const out = { tp: null, sl: null };
    for (const o of s.orders.list) {
      if (o.instrument_name !== name || !o.reduce_only) continue;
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
    <div class="sheet-foot"><${Button} kind="primary" cls="btn-block" onClick=${closeSheet}>Done<//></div>
  <//>`;
}

function TriggerLine({ kind, order, pos, instrument }) {
  const [busy, setBusy] = useState(false);
  const label = kind === 'tp' ? 'Take profit' : 'Stop loss';
  const remove = async () => {
    setBusy(true);
    try {
      await cancelOrder(order.order_id);
      toast(label + ' removed', { tone: 'good' });
    } catch (e) {
      toast('Could not remove it', { tone: 'bad', detail: describeError(e) });
    }
    setBusy(false);
  };
  return html`<div class="order-row">
    <div class="grow">
      <strong>${label}</strong>
      <small>${order ? `Closes at market when mark hits $${fmtPrice(order.trigger_price, instrument)}` : kind === 'tp' ? 'Lock in a gain automatically' : 'Cap the loss automatically'}</small>
    </div>
    ${order
      ? html`<${Button} kind="ghost" size="sm" busy=${busy} onClick=${remove} label=${'Remove ' + label}>Remove<//>`
      : html`<${Button} kind="ghost" size="sm" onClick=${() => openSheet({ type: 'trigger', instrumentName: pos.instrument_name, kind })} label=${'Add ' + label}>Add<//>`}
  </div>`;
}

export function PositionSheet({ sheet, closing }) {
  const name = sheet.instrumentName;
  const pos = usePosition(name);
  const instrument = useStore((s) => s.instruments.byName[name]);
  const triggers = useTriggers(name);
  useEffect(() => watchTicker(name), [name]);
  if (!pos || !instrument) return html`<${Gone} closing=${closing} />`;
  const base = pos.base;

  return html`<${Sheet} title=${`${base} position`} closing=${closing}>
    <${SheetHeader}
      left=${html`<${Badge} base=${base} size=${38} />`}
      title=${html`${base} <${SideTag} long=${pos.long} />`}
      sub=${`${fmtAmount(pos.absSize, instrument)} ${base} · ${fmtUsd(pos.notional)}`}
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
      <${Button}
        kind="ghost"
        onClick=${() => {
          closeSheet();
          setTimeout(() => openMarket(base), 30);
        }}
      >
        View market
      <//>
      <${Button} kind="primary" onClick=${() => openSheet({ type: 'close', instrumentName: name })}>Close<//>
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
  const [done, setDone] = useState(null);
  const sending = useRef(false);
  useEffect(() => watchTicker(name), [name]);

  if (done) {
    const out = outcomeOf(done);
    const ok = out.filled > 0;
    return html`<${Sheet} title="Close result" closing=${closing}>
      <div class="result" role="status">
        <div class=${'result-mark ' + (ok ? 'plain' : 'warn')}><${Icon} name=${ok ? 'check' : 'alert'} size=${38} /></div>
        <h2>${ok ? (portion >= 1 && out.complete ? 'Position closed' : 'Position reduced') : 'Nothing filled'}</h2>
        <p>
          ${ok
            ? html`Closed ${fmtAmount(out.filled, instrument)} ${baseOf(name)} at $${fmtPrice(out.avg, instrument)}. Realised
                ${' '}<strong class=${'tone-' + toneOf(out.pnl)}>${fmtUsd(out.pnl, { sign: true })}</strong> before fees.`
            : 'There was no one to trade with on the testnet book. Try again or close a smaller part.'}
        </p>
      </div>
      <div class="sheet-foot"><${Button} kind="primary" cls="btn-block" onClick=${closeSheet}>Done<//></div>
    <//>`;
  }
  if (!pos || !instrument) return html`<${Gone} closing=${closing} />`;

  const amount = portion >= 1 ? pos.absSize : roundToStep(pos.absSize * portion, instrument.min_trade_amount, 'floor');
  const tooSmall = !(amount >= instrument.min_trade_amount);
  const estPnl = pos.absSize > 0 ? pos.pnl * (amount / pos.absSize) : 0;

  const submit = async () => {
    if (sending.current || tooSmall) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await closePosition(pos, portion);
      buzz([12, 60, 24]);
      setDone(res);
    } catch (e) {
      buzz([30, 40, 30]);
      setError(describeError(e));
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
          aria-pressed=${portion === p}
          style=${portion === p ? 'background:var(--cream);color:var(--ink-0)' : ''}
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
      <${Line} label="Closing">${fmtAmount(amount, instrument)} ${pos.base} · ${fmtUsd(amount * (pos.mark || 0))}<//>
      <${Line} label="At about" hint="Market order">$${fmtPrice(pos.mark, instrument)}<//>
      <${Line} label="Est. profit or loss"><${Money} value=${estPnl} sign tone /><//>
      ${error ? html`<div class="note bad" role="alert" style="margin-top:8px"><${Icon} name="alert" size=${18} /><span>${error}</span></div>` : null}
    </div>
    <div class="sheet-foot">
      <${SlideToConfirm}
        tone="plain"
        label=${tooSmall ? 'Too small to close on its own' : portion >= 1 ? `Slide to close ${pos.base}` : `Slide to close ${portion * 100}%`}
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
  useEffect(() => watchTicker(name), [name]);
  if (!pos || !instrument) return html`<${Gone} closing=${closing} />`;

  const label = kind === 'tp' ? 'Take profit' : 'Stop loss';
  const decimals = Math.min(decimalsOf(instrument.tick_size), 10);
  const price = parseInput(text);
  // A take-profit sits on the winning side of the mark, a stop-loss on the losing side.
  const above = (kind === 'tp') === pos.long;
  const mark = pos.mark || 0;
  const wrongSide = price > 0 && mark > 0 && (above ? price <= mark : price >= mark);
  const pnlAt = price > 0 ? (price - pos.average_price) * pos.absSize * (pos.long ? 1 : -1) : null;
  const problem = !(price > 0) ? 'Enter a trigger price' : wrongSide ? `Must be ${above ? 'above' : 'below'} the mark price` : '';

  const nudge = (pct) => {
    buzz(5);
    setError('');
    const raw = mark * (1 + ((above ? 1 : -1) * pct) / 100);
    setText(String(roundPrice(raw, instrument, above ? 'ceil' : 'floor')));
  };
  const submit = async () => {
    if (problem || busy) return;
    setBusy(true);
    setError('');
    try {
      await placeTrigger(pos, kind, price);
      buzz([12, 60, 24]);
      toast(label + ' set', { tone: 'good', detail: `${pos.base} closes when mark hits $${fmtPrice(roundPrice(price, instrument), instrument)}` });
      openSheet({ type: 'position', instrumentName: name });
    } catch (e) {
      setError(describeError(e));
      setBusy(false);
    }
  };

  return html`<${Sheet} title=${label} closing=${closing}>
    <${SheetHeader}
      left=${html`<${Badge} base=${pos.base} size=${38} />`}
      title=${`${label} · ${pos.base}`}
      sub=${`Mark $${fmtPrice(mark, instrument)} · entry $${fmtPrice(pos.average_price, instrument)}`}
      onClose=${() => openSheet({ type: 'position', instrumentName: name })}
    />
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
              ? html`Closes the position for about <strong class=${'tone-' + toneOf(pnlAt)}>${fmtUsd(pnlAt, { sign: true })}</strong>`
              : `Closes your whole position at market when the mark price gets ${above ? 'up' : 'down'} to this level`}
      </div>
    </div>
    <div class="quick">
      ${NUDGES.map((n) => html`<button type="button" key=${n} onClick=${() => nudge(n)}>${above ? '+' : '−'}${n}%</button>`)}
    </div>
    <${Keypad}
      decimals=${decimals > 0}
      onKey=${(k) => {
        setError('');
        setText((t) => applyKey(t, k, { maxDecimals: decimals, maxDigits: 9 }));
      }}
    />
    <div class="sheet-foot">
      <${Button} kind="primary" cls="btn-block" disabled=${!!problem} busy=${busy} onClick=${submit}>${problem || `Set ${label.toLowerCase()}`}<//>
    </div>
  <//>`;
}
