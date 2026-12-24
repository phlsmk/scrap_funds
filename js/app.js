// App shell: tab screens, the market page that slides over them, sheets and toasts.

import { html, render, useEffect, useState } from './vendor/preact-htm.js';
import { boot, currentTab, switchTab, useStore } from './lib/store.js';
import { Icon } from './ui/kit.js';
import { SheetHost, Toasts } from './ui/sheet.js';
import { MarketsScreen } from './screens/markets.js';
import { MarketScreen } from './screens/market.js';
import { PortfolioScreen } from './screens/portfolio.js';
import { AccountScreen, ActivityScreen, ConnectSheet } from './screens/account.js';
import { TicketSheet } from './screens/ticket.js';
import { CloseSheet, PositionSheet, TriggerSheet } from './screens/position.js';

const TABS = [
  { id: 'markets', label: 'Markets', icon: 'markets' },
  { id: 'portfolio', label: 'Portfolio', icon: 'portfolio' },
  { id: 'activity', label: 'Activity', icon: 'activity' },
  { id: 'account', label: 'Account', icon: 'account' },
];

const SHEETS = {
  ticket: TicketSheet,
  connect: ConnectSheet,
  position: PositionSheet,
  close: CloseSheet,
  trigger: TriggerSheet,
};

function TabBar({ tab }) {
  const open = useStore((s) => s.positions.list.length);
  return html`<nav class="tabbar" aria-label="Sections">
    ${TABS.map(
      (t) => html`<button type="button" key=${t.id} class=${`tab ${tab === t.id ? 'is-on' : ''}`} aria-current=${tab === t.id ? 'page' : undefined} onClick=${() => switchTab(t.id)}>
        <${Icon} name=${t.icon} size=${23} />
        <span>${t.label}</span>
        ${t.id === 'portfolio' && open ? html`<span class="tab-dot" aria-label=${open + (open === 1 ? ' open position' : ' open positions')}>${open}</span>` : null}
      </button>`,
    )}
  </nav>`;
}

/** Keeps the market page mounted while it animates away. */
function MarketLayer() {
  const route = useStore((s) => s.route);
  const sheetOpen = useStore((s) => !!s.sheet);
  const base = route.name === 'market' ? route.params.base : null;
  const [shown, setShown] = useState(base);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (base) {
      setShown(base);
      setLeaving(false);
      return undefined;
    }
    if (!shown) return undefined;
    setLeaving(true);
    const t = setTimeout(() => {
      setShown(null);
      setLeaving(false);
    }, 200);
    return () => clearTimeout(t);
  }, [base]);
  const current = base || shown;
  if (!current) return null;
  return html`<${MarketScreen} key=${current} base=${current} leaving=${leaving && !base} inert=${sheetOpen} />`;
}

function App() {
  const route = useStore((s) => s.route);
  const online = useStore((s) => s.online);
  const sheetOpen = useStore((s) => !!s.sheet);
  const tab = currentTab();
  // whatever is covered by the market page or a sheet is out of reach of keyboard and screen reader
  const covered = route.name === 'market' || sheetOpen;
  return html`
    <div inert=${covered}>
      <${MarketsScreen} hidden=${tab !== 'markets'} />
      <${PortfolioScreen} hidden=${tab !== 'portfolio'} />
      <${ActivityScreen} hidden=${tab !== 'activity'} />
      <${AccountScreen} hidden=${tab !== 'account'} />
      <${TabBar} tab=${tab} />
    </div>
    ${online ? null : html`<div class="offline" role="status">You are offline</div>`}
    <${MarketLayer} />
    <${SheetHost}
      render=${(sheet, closing) => {
        const C = SHEETS[sheet.type];
        return C ? html`<${C} key=${sheet.type + ':' + (sheet.instrumentName || '') + ':' + (sheet.kind || '')} sheet=${sheet} closing=${closing} />` : null;
      }}
    />
    <${Toasts} />
  `;
}

boot();
const root = document.getElementById('app');
render(html`<${App} />`, root);

// Entrance animations play once: without this they would replay on every tab switch.
root.addEventListener('animationend', (e) => {
  if (e.animationName === 'rise') e.target.classList.remove('rise');
});
