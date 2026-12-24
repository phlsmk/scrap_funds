// Home: wallet summary, movers, and the searchable list of USDC perps.

import { html, useMemo, useRef, useState } from '../vendor/preact-htm.js';
import { CATEGORIES, nameOf } from '../lib/meta.js';
import { fmtPrice, fmtUsd } from '../lib/format.js';
import { accountView, livePosition, openMarket, openSheet, retryMarkets, setPrefs, switchTab, useStore } from '../lib/store.js';
import { Badge, Button, Delta, Empty, Icon, Money, Skeleton } from '../ui/kit.js';

const SORTS = [
  { id: 'volume', label: 'Volume' },
  { id: 'gainers', label: 'Gainers' },
  { id: 'losers', label: 'Losers' },
  { id: 'name', label: 'A–Z' },
];

function Wallet() {
  const auth = useStore((s) => s.auth);
  const summary = useStore((s) => s.account.summary);
  const upnl = useStore((s) => s.positions.list.reduce((sum, p) => sum + livePosition(s, p).pnl, 0));
  const count = useStore((s) => s.positions.list.length);

  if (auth.status === 'none') {
    return html`<div class="wallet wallet-cta rise" style="--i:1">
      <h3>Trade perps with test money</h3>
      <p>Connect a free Deribit testnet account to go long or short on any market below. Nothing here is real money.</p>
      <${Button} kind="primary" size="sm" onClick=${() => openSheet({ type: 'connect' })}>Connect account<//>
    </div>`;
  }
  if (auth.status === 'error') {
    return html`<div class="wallet wallet-cta rise" style="--i:1">
      <h3>Reconnect your account</h3>
      <p>${auth.error || 'Deribit did not accept the saved API key.'}</p>
      <${Button} kind="primary" size="sm" onClick=${() => openSheet({ type: 'connect' })}>Update API key<//>
    </div>`;
  }
  return html`<button type="button" class="wallet rise" style="--i:1" onClick=${() => switchTab('portfolio')}>
    <span class="wallet-label">Account value <${Icon} name="chevron" size=${14} /></span>
    <div class="wallet-value">${summary ? html`<${Money} value=${accountView(summary).value} />` : html`<${Skeleton} w=${170} h=${38} r=${10} />`}</div>
    <div class="wallet-sub">
      ${summary
        ? count
          ? html`<${Money} value=${upnl} sign tone /> <span>open P&L · ${count} position${count === 1 ? '' : 's'}</span>`
          : html`<span><${Money} value=${summary.available_funds} /> available to trade</span>`
        : html`<${Skeleton} w=${150} h=${14} />`}
    </div>
  </button>`;
}

function Movers({ rows }) {
  const movers = useMemo(
    () =>
      rows
        .filter((r) => r.change != null && r.volumeUsd > 0 && !r.locked)
        .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
        .slice(0, 8),
    [rows],
  );
  if (!movers.length) return null;
  return html`<section class="rise" style="--i:2">
    <div class="section-head"><h2>On the move</h2></div>
    <div class="scroll-x">
      ${movers.map(
        (r) => html`<button type="button" class="mover" key=${r.base} onClick=${() => openMarket(r.base)}>
          <${Badge} base=${r.base} size=${36} />
          <span class="mover-sym">${r.base}</span>
          <span class="mover-price">$${fmtPrice(r.price, r.instrument)}</span>
          <${Delta} value=${r.change} />
        </button>`,
      )}
    </div>
  </section>`;
}

function MarketRow({ r }) {
  return html`<button type="button" class="row" onClick=${() => openMarket(r.base)}>
    <${Badge} base=${r.base} />
    <span class="row-main">
      <span class="row-title">${r.base} ${r.locked ? html`<span class="tag warn">Paused</span>` : html`<span class="tag">${r.instrument.max_leverage}×</span>`}</span>
      <span class="row-sub">${r.name === r.base ? 'Vol ' + fmtUsd(r.volumeUsd, { compact: true }) : r.name}</span>
    </span>
    <span class="row-end">
      <span class="row-price">$${fmtPrice(r.price, r.instrument)}</span>
      <${Delta} value=${r.change} />
    </span>
  </button>`;
}

function SkeletonRows() {
  return html`<div aria-hidden="true">
    ${[0, 1, 2, 3, 4, 5, 6].map(
      (i) => html`<div class="row" key=${i}>
        <${Skeleton} w=${40} h=${40} r=${20} />
        <span class="row-main"><${Skeleton} w=${70} h=${15} /><br /><${Skeleton} w=${110} h=${12} cls="mt" /></span>
        <span class="row-end"><${Skeleton} w=${72} h=${15} /><${Skeleton} w=${52} h=${18} /></span>
      </div>`,
    )}
  </div>`;
}

export function MarketsScreen({ hidden }) {
  const instruments = useStore((s) => s.instruments);
  const summaries = useStore((s) => s.summaries.byName);
  const favourites = useStore((s) => s.prefs.favourites);
  const sort = useStore((s) => s.prefs.sort);
  const [query, setQuery] = useState('');
  const [cat, setCat] = useState('all');
  const searchEl = useRef(null);

  const rows = useMemo(() => {
    const out = [];
    for (const name of instruments.names) {
      const instrument = instruments.byName[name];
      const row = summaries[name];
      out.push({
        base: instrument.base,
        name: nameOf(instrument.base),
        instrument,
        category: instrument.category,
        locked: instrument.state !== 'open',
        price: row ? row.mark_price : null,
        change: row ? row.price_change : null,
        volumeUsd: row ? row.volume_usd || 0 : 0,
      });
    }
    return out;
  }, [instruments, summaries]);

  const counts = useMemo(() => {
    const c = { all: rows.length, fav: 0 };
    for (const r of rows) {
      c[r.category] = (c[r.category] || 0) + 1;
      if (favourites.includes(r.base)) c.fav++;
    }
    return c;
  }, [rows, favourites]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = rows;
    if (q) list = list.filter((r) => r.base.toLowerCase().includes(q) || r.name.toLowerCase().includes(q));
    else if (cat === 'fav') list = list.filter((r) => favourites.includes(r.base));
    else if (cat !== 'all') list = list.filter((r) => r.category === cat);
    const by = {
      volume: (a, b) => b.volumeUsd - a.volumeUsd || a.base.localeCompare(b.base),
      gainers: (a, b) => (b.change ?? -Infinity) - (a.change ?? -Infinity) || b.volumeUsd - a.volumeUsd,
      losers: (a, b) => (a.change ?? Infinity) - (b.change ?? Infinity) || b.volumeUsd - a.volumeUsd,
      name: (a, b) => a.base.localeCompare(b.base),
    };
    return [...list].sort(by[sort] || by.volume);
  }, [rows, query, cat, favourites, sort]);

  const nextSort = () => {
    const i = SORTS.findIndex((s) => s.id === sort);
    setPrefs({ sort: SORTS[(i + 1) % SORTS.length].id });
  };
  const sortLabel = (SORTS.find((s) => s.id === sort) || SORTS[0]).label;
  const loading = instruments.status === 'loading' && !rows.length;
  const failed = instruments.status === 'error' && !rows.length;

  return html`<main class="screen" hidden=${hidden} aria-hidden=${hidden}>
    <header class="top">
      <span class="brand" aria-label="Punt">punt<i></i></span>
      <span class="net-pill" title="Deribit test network: test funds only">Testnet</span>
      <span class="spacer"></span>
    </header>

    <${Wallet} />
    ${!query ? html`<${Movers} rows=${rows} />` : null}

    <section class="rise" style="--i:3">
      <div class="section-head"><h2>Markets</h2><span class="count">${rows.length || ''}</span></div>
      <label class="search">
        <${Icon} name="search" size=${19} />
        <input
          ref=${searchEl}
          aria-label="Search markets"
          type="search"
          inputmode="search"
          enterkeyhint="search"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck=${false}
          placeholder="Search ${rows.length || ''} markets"
          value=${query}
          onInput=${(e) => setQuery(e.target.value)}
        />
        ${query
          ? html`<button type="button" class="icon-btn quiet" aria-label="Clear search" onClick=${() => {
                setQuery('');
                if (searchEl.current) searchEl.current.focus();
              }}><${Icon} name="close" size=${16} /></button>`
          : null}
      </label>

      ${!query
        ? html`<div class="chips" role="group" aria-label="Market category">
            ${CATEGORIES.filter((c) => c.id === 'all' || c.id === 'fav' || counts[c.id]).map(
              (c) => html`<button type="button" key=${c.id} aria-pressed=${cat === c.id} class=${`chip ${cat === c.id ? 'is-on' : ''}`} onClick=${() => setCat(c.id)}>
                ${c.label}
              </button>`,
            )}
          </div>`
        : null}

      <div class="list-head">
        <span>${query ? `${visible.length} result${visible.length === 1 ? '' : 's'}` : 'Market'}</span>
        <button type="button" class="sort-btn" onClick=${nextSort} aria-label=${'Sorted by ' + sortLabel + '. Change sort order'}>
          <${Icon} name="sort" size=${14} /> ${sortLabel}
        </button>
      </div>

      ${loading ? html`<${SkeletonRows} />` : null}
      ${failed
        ? html`<${Empty}
            icon="alert"
            title="Markets did not load"
            body=${instruments.error}
            action=${html`<${Button} kind="ghost" size="sm" onClick=${retryMarkets}>Try again<//>`}
          />`
        : null}
      ${!loading && !failed && !visible.length
        ? query
          ? html`<${Empty} icon="search" title="No match" body=${`Nothing listed matches “${query.trim()}”.`} />`
          : cat === 'fav'
            ? html`<${Empty} icon="star" title="Your watchlist is empty" body="Open a market and tap the star to keep it here." />`
            : html`<${Empty} icon="info" title="Nothing here yet" />`
        : null}
      <div role="list">${visible.map((r) => html`<div role="listitem" key=${r.base}><${MarketRow} r=${r} /></div>`)}</div>
    </section>
  </main>`;
}

