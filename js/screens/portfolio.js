// Portfolio: account value, margin use, open positions and resting orders.

import { html, useState } from '../vendor/preact-htm.js';
import { baseOf } from '../lib/meta.js';
import { DASH, fmtAmount, fmtPct, fmtPrice, roundPrice, toneOf } from '../lib/format.js';
import { accountView, cancelOrder, livePosition, openSheet, setPrefs, shallowEqual, switchTab, toast, useStore } from '../lib/store.js';
import { describeError } from '../lib/api.js';
import { Badge, Button, Empty, Icon, IconButton, Money, SideTag, Skeleton } from '../ui/kit.js';

/** What an order is, in a few words. */
export function describeOrder(o) {
  const buy = o.direction === 'buy';
  if (o.kind === 'tp') return { title: 'Take profit', trigger: true };
  if (o.kind === 'sl') return { title: 'Stop loss', trigger: true };
  if (o.isTrigger) return { title: (buy ? 'Buy' : 'Sell') + ' trigger', trigger: true };
  return { title: (o.reduce_only ? 'Reduce: ' : '') + (buy ? 'Buy limit' : 'Sell limit'), trigger: false };
}

const TRIGGER_WORDS = { mark_price: 'mark', index_price: 'index', last_price: 'last price' };

export function OrderRow({ order, showMarket = false }) {
  const instrument = useStore((s) => s.instruments.byName[order.instrument_name]);
  const [busy, setBusy] = useState(false);
  const d = describeOrder(order);
  const base = baseOf(order.instrument_name);
  const cancel = async () => {
    setBusy(true);
    try {
      await cancelOrder(order.order_id);
      toast(d.title + ' cancelled', { tone: 'good' });
    } catch (e) {
      toast('Could not cancel', { tone: 'bad', detail: describeError(e) });
      setBusy(false);
    }
  };
  const where = d.trigger
    ? `when ${TRIGGER_WORDS[order.trigger] || 'price'} hits $${fmtPrice(order.trigger_price, instrument)}`
    : order.limitPrice != null
      ? `at $${fmtPrice(order.limitPrice, instrument)}`
      : 'at market';
  return html`<div class="order-row">
    ${showMarket ? html`<${Badge} base=${base} size=${36} />` : null}
    <div class="grow">
      <strong>${showMarket ? base + ' · ' : ''}${d.title}</strong>
      <small>${fmtAmount(order.remaining, instrument)} ${base} ${where}</small>
    </div>
    <${Button} kind="ghost" size="sm" busy=${busy} onClick=${cancel} label=${'Cancel ' + d.title}>Cancel<//>
  </div>`;
}

function PositionRow({ p }) {
  const instrument = useStore((s) => s.instruments.byName[p.instrument_name]);
  return html`<button type="button" class="card card-press" onClick=${() => openSheet({ type: 'position', instrumentName: p.instrument_name })}>
    <div class="pos-card-head">
      <${Badge} base=${p.base} />
      <div class="grow">
        <div class="pos-name">${p.base} <${SideTag} long=${p.long} /></div>
        <div class="pos-meta">${fmtAmount(p.absSize, instrument)} ${p.base} · <${Money} value=${p.notional} /></div>
      </div>
      <div class="pos-pnl">
        <strong><${Money} value=${p.pnl} sign tone /></strong>
        <small class=${'tone-' + toneOf(p.pnlPct)}>${fmtPct(p.pnlPct)}</small>
      </div>
    </div>
    <div class="pos-grid">
      <div><small>Entry</small><span>$${fmtPrice(p.average_price, instrument)}</span></div>
      <div><small>Mark</small><span>$${fmtPrice(p.mark, instrument)}</span></div>
      <div><small>Est. liquidation</small><span>${fmtLiq(p, instrument)}</span></div>
    </div>
  </button>`;
}

/** The rough liquidation level of a position, or a dash when none applies. */
export function fmtLiq(p, instrument) {
  if (p.liq == null) return DASH;
  if (p.liq <= 0) return 'None';
  return '$' + fmtPrice(roundPrice(p.liq, instrument), instrument);
}

export function ConnectPrompt({ title = 'Connect to start trading', body }) {
  return html`<${Empty}
    icon="bolt"
    title=${title}
    body=${body || 'Link a free Deribit testnet account with an API key. It takes about two minutes and uses test funds only.'}
    action=${html`<${Button} kind="primary" size="sm" onClick=${() => openSheet({ type: 'connect' })}>Connect account<//>`}
  />`;
}

export function PortfolioScreen({ hidden }) {
  const auth = useStore((s) => s.auth);
  const account = useStore((s) => s.account);
  const positions = useStore((s) => s.positions.list.map((p) => livePosition(s, p)), (a, b) => a.length === b.length && a.every((p, i) => shallowEqual(p, b[i])));
  const orders = useStore((s) => s.orders.list);
  const hidden$ = useStore((s) => s.prefs.hideBalances);
  const scopeError = useStore((s) => s.scopeError);
  const s = account.summary;

  const upnl = positions.reduce((sum, p) => sum + p.pnl, 0);
  const acct = accountView(s);
  const used = acct ? acct.used : 0;
  const health = acct ? acct.health : 0;

  let body;
  if (auth.status === 'none') {
    body = html`<${ConnectPrompt} />`;
  } else if (auth.status === 'error') {
    body = html`<${ConnectPrompt} title="Reconnect your account" body=${auth.error} />`;
  } else {
    body = html`
      <div class="wallet rise" style="--i:1">
        <span class="wallet-label">Account value</span>
        <div class="wallet-value">${s ? html`<${Money} value=${acct.value} />` : html`<${Skeleton} w=${180} h=${38} r=${10} />`}</div>
        <div class="wallet-sub">
          ${s ? html`<${Money} value=${upnl} sign tone /> <span>open P&L</span>` : html`<${Skeleton} w=${130} h=${14} />`}
        </div>
        <div class=${`meter ${health > 0.8 ? 'bad' : used > 0.7 ? 'warn' : ''}`} role="img" aria-label=${`Margin in use ${Math.round(used * 100)} percent`}>
          <i style=${`width:${Math.round(used * 100)}%`}></i>
        </div>
        <div class="meter-legend">
          <span>${s ? html`Margin in use ${Math.round(used * 100)}%` : ''}</span>
          <span>${s ? html`<${Money} value=${acct.free} /> free` : ''}</span>
        </div>
      </div>

      ${scopeError ? html`<div class="banner note" style="margin-top:12px"><${Icon} name="alert" size=${18} /><span>${scopeError}</span></div>` : null}
      ${account.error && !s ? html`<div class="banner note bad" style="margin-top:12px"><${Icon} name="alert" size=${18} /><span>${account.error}</span></div>` : null}
      ${s && !acct.funded
        ? html`<div class="banner note" style="margin-top:12px">
            <${Icon} name="info" size=${18} />
            <span>
              Nothing to trade with yet. USDC perps are backed by test USDC in this account, or by your other test coins once cross-collateral margin is switched on at Deribit.
            </span>
          </div>`
        : null}

      <section class="rise" style="--i:2">
        <div class="section-head"><h2>Positions</h2><span class="count">${positions.length || ''}</span></div>
        ${positions.length
          ? positions.map((p) => html`<${PositionRow} key=${p.instrument_name} p=${p} />`)
          : html`<${Empty}
              icon="markets"
              title="No open positions"
              body="Pick a market and go long or short. Your positions show up here."
              action=${html`<${Button} kind="ghost" size="sm" onClick=${() => switchTab('markets')}>Browse markets<//>`}
            />`}
      </section>

      ${orders.length
        ? html`<section class="rise" style="--i:3">
            <div class="section-head"><h2>Open orders</h2><span class="count">${orders.length}</span></div>
            <div class="card">${orders.map((o) => html`<${OrderRow} key=${o.order_id} order=${o} showMarket />`)}</div>
          </section>`
        : null}
    `;
  }

  return html`<main class="screen" hidden=${hidden} aria-hidden=${hidden}>
    <header class="top">
      <h1 class="screen-title" style="padding:0">Portfolio</h1>
      <span class="spacer"></span>
      ${auth.status !== 'none'
        ? html`<${IconButton}
            icon=${hidden$ ? 'eyeOff' : 'eye'}
            label=${hidden$ ? 'Show balances' : 'Hide balances'}
            key=${hidden$ ? 'h' : 's'}
            onClick=${() => setPrefs({ hideBalances: !hidden$ })}
          />`
        : null}
    </header>
    ${body}
  </main>`;
}

