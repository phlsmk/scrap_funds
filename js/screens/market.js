// One market: live price, chart, your position, stats, and the Long / Short bar.

import { html, useEffect, useLayoutEffect, useMemo, useRef, useState } from '../vendor/preact-htm.js';
import { instrumentNameOf, nameOf } from '../lib/meta.js';
import { DASH, fmtAmount, fmtCompact, fmtDateTime, fmtFunding, fmtPct, fmtPrice, fmtUsd, priceDecimals, toneOf } from '../lib/format.js';
import {
  RANGES,
  goBack,
  livePosition,
  loadChart,
  openSheet,
  positionFor,
  setPrefs,
  shallowEqual,
  toggleFavourite,
  useStore,
  watchTicker,
} from '../lib/store.js';
import { describeError } from '../lib/api.js';
import { Badge, Button, Empty, Icon, IconButton, Money, SideTag, Skeleton, Ticking } from '../ui/kit.js';
import { LineChart } from '../ui/chart.js';
import { OrderRow, fmtLiq } from './portfolio.js';

const RANGE_WORDS = { '1H': 'past hour', '1D': 'past day', '1W': 'past week', '1M': 'past month', '1Y': 'past year' };

function useChart(name, rangeId) {
  const [state, setState] = useState({ status: 'loading', data: null, error: null, key: '' });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!name) return undefined;
    const key = name + '|' + rangeId;
    const ctrl = new AbortController();
    let alive = true;
    setState((s) => ({ status: 'loading', data: s.key === key ? s.data : null, error: null, key }));
    const run = () =>
      loadChart(name, rangeId, { signal: ctrl.signal }).then(
        (data) => alive && setState({ status: 'ready', data, error: null, key }),
        (e) => alive && !ctrl.signal.aborted && setState((s) => ({ ...s, status: s.data ? 'ready' : 'error', error: describeError(e) })),
      );
    run();
    // refresh quietly so new candles appear while the screen stays open
    const timer = setInterval(() => !document.hidden && run(), 30000);
    return () => {
      alive = false;
      ctrl.abort();
      clearInterval(timer);
    };
  }, [name, rangeId, nonce]);
  return [state, () => setNonce((n) => n + 1)];
}

function PositionCard({ name }) {
  const pos = useStore((s) => {
    const p = positionFor(s, name);
    return p ? livePosition(s, p) : null;
  }, shallowEqual);
  const instrument = useStore((s) => s.instruments.byName[name]);
  if (!pos) return null;
  return html`<section>
    <div class="section-head"><h2>Your position</h2></div>
    <button type="button" class="card card-press" onClick=${() => openSheet({ type: 'position', instrumentName: name })}>
      <div class="pos-card-head">
        <div class="grow">
          <div class="pos-name"><${SideTag} long=${pos.long} /> ${fmtAmount(pos.absSize, instrument)} ${pos.base}</div>
          <div class="pos-meta"><${Money} value=${pos.notional} /> position</div>
        </div>
        <div class="pos-pnl">
          <strong><${Money} value=${pos.pnl} sign tone /></strong>
          <small class=${'tone-' + toneOf(pos.pnlPct)}>${fmtPct(pos.pnlPct)}</small>
        </div>
      </div>
      <div class="pos-grid">
        <div><small>Entry</small><span>$${fmtPrice(pos.average_price, instrument)}</span></div>
        <div><small>Mark</small><span>$${fmtPrice(pos.mark, instrument)}</span></div>
        <div><small>Est. liq.</small><span>${fmtLiq(pos, instrument)}</span></div>
      </div>
    </button>
  </section>`;
}

function OpenOrders({ name }) {
  const orders = useStore((s) => s.orders.list.filter((o) => o.instrument_name === name), shallowEqual);
  if (!orders.length) return null;
  return html`<section>
    <div class="section-head"><h2>Open orders</h2><span class="count">${orders.length}</span></div>
    <div class="card">${orders.map((o) => html`<${OrderRow} key=${o.order_id} order=${o} />`)}</div>
  </section>`;
}

export function MarketScreen({ base, leaving, inert = false }) {
  const name = instrumentNameOf(base);
  const instrument = useStore((s) => s.instruments.byName[name]);
  const instrumentsStatus = useStore((s) => s.instruments.status);
  const ticker = useStore((s) => s.tickers[name]);
  const row = useStore((s) => s.summaries.byName[name]);
  const live = useStore((s) => s.live);
  const fav = useStore((s) => s.prefs.favourites.includes(base));
  const rangeId = useStore((s) => s.prefs.range);
  const [scrub, setScrub] = useState(null);
  const [chart, retryChart] = useChart(instrument ? name : null, rangeId);

  useEffect(() => (instrument ? watchTicker(name) : undefined), [name, !!instrument]);

  const price = ticker && ticker.mark_price != null ? ticker.mark_price : row ? row.mark_price : null;
  const stats = (ticker && ticker.stats) || null;
  const locked = instrument ? (ticker ? ticker.state : instrument.state) !== 'open' : false;

  // Take focus when the page slides in, and give it back to the row that opened it.
  const pageEl = useRef(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const el = pageEl.current;
    // the scroller rather than the page, so that the arrow, Page and Space keys scroll it
    const target = el && (el.querySelector('.page-scroll') || el);
    if (target) target.focus({ preventScroll: true });
    return () => {
      const a = document.activeElement;
      const lost = !a || a === document.body || (el && el.contains(a));
      if (lost && previous && previous.focus && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, []);

  // Opened from a link, the page is on screen before its market is known: pass the focus on once the scroller exists.
  const known = !!instrument;
  useLayoutEffect(() => {
    const el = pageEl.current;
    const scroller = known && el && document.activeElement === el ? el.querySelector('.page-scroll') : null;
    if (scroller) scroller.focus({ preventScroll: true });
  }, [known]);

  // Candles are built from trades, so the live end of the line uses the last
  // traded price too. (The headline is the mark price, which positions settle on.)
  const lastTrade = ticker && ticker.last_price > 0 ? ticker.last_price : row && row.last > 0 ? row.last : null;
  const points = useMemo(() => {
    const pts = chart.data ? chart.data.points : [];
    if (!pts.length) return pts;
    const last = pts[pts.length - 1];
    const now = Math.max(Date.now(), last.t + 1);
    return [...pts, { t: now, c: lastTrade ?? last.c }];
  }, [chart.data, lastTrade]);

  const open = points.length ? points[0].c : null;
  const shown = scrub ? scrub.c : price;
  const basis = scrub ? scrub.c : points.length ? points[points.length - 1].c : null;
  const change = basis != null && open != null ? basis - open : null;
  const changePct = change != null && open ? (change / open) * 100 : null;
  const tone = toneOf(changePct);

  if (!instrument) {
    return html`<div ref=${pageEl} tabindex="-1" inert=${inert} class=${`page ${leaving ? 'is-leaving' : ''}`}>
      <header class="nav">
        <${IconButton} icon="back" label="Back" onClick=${goBack} />
        <div class="nav-title"><strong>${base}</strong></div>
        <span style="width:44px"></span>
      </header>
      ${instrumentsStatus === 'loading'
        ? html`<div class="hero"><${Skeleton} w=${200} h=${44} r=${12} /></div>`
        : html`<${Empty}
            icon="search"
            title="Market not found"
            body=${`${base} is not listed as a USDC perpetual on the Deribit testnet right now.`}
            action=${html`<${Button} kind="ghost" size="sm" onClick=${goBack}>Back to markets<//>`}
          />`}
    </div>`;
  }

  const priceText = shown != null ? '$' + fmtPrice(shown, instrument) : DASH;
  const title = nameOf(base);
  const trade = (side) => openSheet({ type: 'ticket', instrumentName: name, side });

  return html`<div ref=${pageEl} tabindex="-1" inert=${inert} class=${`page ${leaving ? 'is-leaving' : ''}`}>
    <header class="nav">
      <${IconButton} icon="back" label="Back" onClick=${goBack} />
      <div class="nav-title">
        <${Badge} base=${base} size=${30} />
        <div style="min-width:0">
          <strong>${base}</strong>
          ${title !== base ? html`<small>${title}</small>` : null}
        </div>
      </div>
      <${IconButton}
        icon="star"
        label="Watchlist"
        toggle
        active=${fav}
        fill=${fav}
        onClick=${() => toggleFavourite(base)}
      />
    </header>

    <div class="page-scroll" tabindex="-1">
      <div class="hero">
        <div class=${`hero-price ${priceText.length > 11 ? 'is-long' : ''}`}>
          ${shown != null ? html`<${Ticking} text=${priceText} value=${scrub ? null : shown} />` : html`<${Skeleton} w=${190} h=${42} r=${12} />`}
        </div>
        <div class="hero-sub">
          ${scrub
            ? html`<span class=${'tone-' + tone}>${fmtPct(changePct)}</span><span class="when">${fmtDateTime(scrub.t)}</span>`
            : html`${change != null
                  ? html`<span class=${'tone-' + tone}>${fmtUsd(change, { sign: true, decimals: Math.max(2, priceDecimals(change, instrument)) })} (${fmtPct(changePct)})</span>`
                  : null}
                <span class="when">${change != null ? RANGE_WORDS[rangeId] || '' : 'Mark price'}</span>
                <span class=${`live-dot ${live ? 'is-live' : ''}`} title=${live ? 'Streaming live' : 'Updating every couple of seconds'}></span>`}
        </div>
      </div>

      <div class="chart-wrap">
        <${LineChart} points=${points} tone=${tone === 'flat' ? 'up' : tone} baseline=${open} live=${!scrub} onScrub=${setScrub} />
        ${points.length < 2
          ? html`<div class="chart-state">
              ${chart.status === 'loading'
                ? html`<span class="spinner"></span>`
                : chart.status === 'error'
                  ? html`<div>
                      <div>${chart.error}</div>
                      <${Button} kind="ghost" size="sm" onClick=${retryChart}>Retry<//>
                    </div>`
                  : html`<span>No trades in the ${RANGE_WORDS[rangeId] || 'period'}. Try a longer range.</span>`}
            </div>`
          : null}
      </div>

      <div class="ranges" role="group" aria-label="Chart range">
        ${RANGES.map(
          (r) => html`<button type="button" key=${r.id} aria-pressed=${r.id === rangeId} class=${`range ${r.id === rangeId ? 'is-on' : ''}`} onClick=${() => setPrefs({ range: r.id })}>
            ${r.label}
          </button>`,
        )}
      </div>

      ${locked
        ? html`<div class="banner note" style="margin-top:10px">
            <${Icon} name="lock" size=${18} />
            <span>Trading in ${base} is paused on the Deribit testnet right now. You can still watch the price.</span>
          </div>`
        : null}

      <${PositionCard} name=${name} />
      <${OpenOrders} name=${name} />

      <section>
        <div class="section-head"><h2>Stats</h2></div>
        <div class="stats">
          <div class="stat"><small>Mark price</small><strong>${price != null ? '$' + fmtPrice(price, instrument) : DASH}</strong></div>
          <div class="stat"><small>Index price</small><strong>${ticker ? '$' + fmtPrice(ticker.index_price, instrument) : DASH}</strong></div>
          <div class="stat"><small>24h high</small><strong>${stats && stats.high != null ? '$' + fmtPrice(stats.high, instrument) : DASH}</strong></div>
          <div class="stat"><small>24h low</small><strong>${stats && stats.low != null ? '$' + fmtPrice(stats.low, instrument) : DASH}</strong></div>
          <div class="stat"><small>24h volume</small><strong>${fmtUsd(stats ? stats.volume_usd : row ? row.volume_usd : null, { compact: true })}</strong></div>
          <div class="stat">
            <small>Open interest</small>
            <strong>${ticker && price != null ? fmtUsd(ticker.open_interest * price, { compact: true }) : row && price != null ? fmtUsd(row.open_interest * price, { compact: true }) : DASH}</strong>
          </div>
          <div class="stat">
            <small>Funding / 8h</small>
            <strong class=${'tone-' + toneOf((ticker ? ticker.funding_8h : row ? row.funding_8h : 0) * 100, 4)}>${fmtFunding(ticker ? ticker.funding_8h : row ? row.funding_8h : null)}</strong>
          </div>
          <div class="stat"><small>Max leverage</small><strong>${instrument.max_leverage}×</strong></div>
        </div>
        <p class="about">
          ${name} is a USDC-margined linear perpetual on the Deribit test network. Smallest order ${fmtAmount(instrument.min_trade_amount, instrument)} ${base}
          ${price != null ? ` (about ${fmtUsd(instrument.min_trade_amount * price)})` : ''}. Fees ${fmtPct(instrument.maker_commission * 100, { sign: false, decimals: 3 })} maker,
          ${' '}${fmtPct(instrument.taker_commission * 100, { sign: false, decimals: 3 })} taker. Volume ${fmtCompact(stats ? stats.volume : row ? row.volume : null)} ${base} in 24h.
        </p>
      </section>
    </div>

    <footer class="cta">
      ${locked
        ? html`<${Button} kind="ghost" disabled>Trading paused<//>`
        : html`<${Button} kind="short" onClick=${() => trade('sell')}>Short<//>
            <${Button} kind="long" onClick=${() => trade('buy')}>Long<//>`}
    </footer>
  </div>`;
}
