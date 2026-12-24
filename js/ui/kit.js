// Small shared building blocks: icons, badges, pills, buttons, live numbers.

import { html, useEffect, useRef, useState } from '../vendor/preact-htm.js';
import { badgeOf } from '../lib/meta.js';
import { DASH, fmtPct, fmtUsd, toneOf, usdDecimals } from '../lib/format.js';
import { useStore } from '../lib/store.js';

const ICONS = {
  markets: 'M4 18.5l4.6-5.2 3.4 3L20 7.5M15 7.5h5v5',
  portfolio: 'M4.5 8.5h15a1.5 1.5 0 011.5 1.5v8a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 18V7a2.5 2.5 0 012.5-2.5H17M16.5 14h.01',
  activity: 'M4 12h3.5l2.2-6 4 12 2.3-6H20',
  account: 'M12 12.5a4 4 0 100-8 4 4 0 000 8zM4.5 20c1.2-3.2 4-5 7.5-5s6.3 1.8 7.5 5',
  search: 'M10.5 17a6.5 6.5 0 100-13 6.5 6.5 0 000 13zM20 20l-4.6-4.6',
  back: 'M14.5 5l-7 7 7 7',
  close: 'M6 6l12 12M18 6L6 18',
  chevron: 'M9 5l7 7-7 7',
  down: 'M5 9l7 7 7-7',
  star: 'M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.6L12 16.7l-5.1 2.7 1-5.6-4.1-4 5.7-.8z',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 14.8a2.8 2.8 0 100-5.6 2.8 2.8 0 000 5.6z',
  eyeOff: 'M4 4l16 16M9.9 6A9 9 0 0112 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 01-3 3.7M6.3 7.8A15.800 15.800 0 002.5 12S6 18.500 12 18.500a9 9 0 003.600-.700',
  backspace: 'M9 5.5h10a1.5 1.5 0 011.5 1.5v10a1.5 1.5 0 01-1.5 1.5H9L3 12zM12 9.5l5 5M17 9.5l-5 5',
  check: 'M5 12.5l4.5 4.5L19 7.500',
  alert: 'M12 8v5M12 16.500h.01M10.300 4l-7.500 13a2 2 0 001.700 3h15a2 2 0 001.700-3L13.700 4a2 2 0 00-3.400 0z',
  external: 'M14 4.500h5.500V10M19.500 4.500l-8 8M10 6.500H6A1.500 1.500 0 004.500 8v10A1.500 1.500 0 006 19.500h10a1.500 1.500 0 001.500-1.500v-4',
  info: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 11v5.500M12 7.700h.01',
  bolt: 'M13 3L5 13.500h6L10 21l8.500-11H12.500z',
  plus: 'M12 5v14M5 12h14',
  paste: 'M9 4.500h6v3H9zM15 6h2.500A1.500 1.500 0 0119 7.500v11a1.500 1.500 0 01-1.500 1.500h-11A1.500 1.500 0 015 18.500v-11A1.500 1.500 0 016.500 6H9',
  up: 'M7 17L17 7M9 7h8v8',
  dn: 'M7 7l10 10M17 9v8H9',
  refresh: 'M19.500 12a7.500 7.500 0 11-2.200-5.300M19.500 4.500v4h-4',
  lock: 'M7 10.500V8a5 5 0 0110 0v2.500M6.500 10.500h11A1.500 1.500 0 0119 12v6.500a1.500 1.500 0 01-1.500 1.500h-11A1.500 1.500 0 015 18.500V12a1.500 1.500 0 011.500-1.500z',
  sort: 'M7 5v14M7 19l-3-3M7 19l3-3M17 19V5M17 5l-3 3M17 5l3 3',
  logout: 'M10 4.500H6.500A1.500 1.500 0 005 6v12a1.500 1.500 0 001.500 1.500H10M15 8l4 4-4 4M19 12H9.500',
  target: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 16a4 4 0 100-8 4 4 0 000 8z',
  shield: 'M12 3.500l7 2.500v5.500c0 4.300-2.900 7.400-7 9-4.100-1.600-7-4.700-7-9V6z',
};

export function Icon({ name, size = 22, fill = false, cls = '' }) {
  return html`<svg
    class=${'icon ' + cls}
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill=${fill ? 'currentColor' : 'none'}
    stroke="currentColor"
    stroke-width="1.9"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d=${ICONS[name] || ''} />
  </svg>`;
}

/** Generated monogram badge standing in for a market logo. */
export function Badge({ base, size = 40 }) {
  const b = badgeOf(base);
  const fs = Math.round(size * (b.text.length > 3 ? 0.27 : b.text.length === 3 ? 0.3 : b.text.length === 2 ? 0.36 : 0.44));
  return html`<span
    class="badge"
    aria-hidden="true"
    style=${`width:${size}px;height:${size}px;font-size:${fs}px;background:linear-gradient(${b.angle}deg, ${b.from}, ${b.to})`}
    >${b.text}</span
  >`;
}

/** Percent change pill, coloured by direction. */
export function Delta({ value, decimals = 2, plain = false }) {
  if (value == null || !Number.isFinite(value)) return html`<span class="delta flat ${plain ? 'plain' : ''}">${DASH}</span>`;
  const tone = toneOf(value, decimals);
  return html`<span class=${`delta ${tone} ${plain ? 'plain' : ''}`}>${fmtPct(value, { decimals })}</span>`;
}

/** A dollar figure that honours the "hide balances" preference. */
export function Money({ value, sign = false, compact = false, tone = false, decimals }) {
  const hidden = useStore((s) => s.prefs.hideBalances);
  // coloured at the precision it is printed at, so "+$0.0040" is not shown in the flat tone
  const cls = tone ? 'tone-' + toneOf(value, usdDecimals(value ?? 0, decimals)) : '';
  if (hidden) return html`<span class=${'money masked ' + cls}><span class="sr-only">Hidden</span><span aria-hidden="true">••••</span></span>`;
  return html`<span class=${'money ' + cls}>${fmtUsd(value, { sign, compact, decimals })}</span>`;
}

export function Button({ kind = 'primary', size = '', onClick, disabled, busy, children, cls = '', type = 'button', label }) {
  return html`<button
    type=${type}
    class=${`btn btn-${kind} ${size ? 'btn-' + size : ''} ${busy ? 'is-busy' : ''} ${cls}`}
    disabled=${disabled || busy}
    onClick=${onClick}
    aria-label=${label}
  >
    ${busy ? html`<span class="spinner" aria-hidden="true"></span>` : null}<span class="btn-label">${children}</span>
  </button>`;
}

export function IconButton({ icon, label, onClick, active = false, toggle = false, fill = false, cls = '' }) {
  return html`<button
    type="button"
    class=${`icon-btn ${active ? 'is-active' : ''} ${cls}`}
    aria-label=${label}
    aria-pressed=${toggle ? active : undefined}
    onClick=${onClick}
  >
    <${Icon} name=${icon} fill=${fill} key=${fill ? 'fill' : 'line'} />
  </button>`;
}

/** A small set of mutually exclusive choices, shown as toggle buttons. */
export function Segmented({ options, value, onChange, label, cls = '' }) {
  return html`<div class=${'seg ' + cls} role="group" aria-label=${label}>
    ${options.map(
      (o) => html`<button
        type="button"
        key=${o.id}
        aria-pressed=${o.id === value}
        class=${`seg-item ${o.id === value ? 'is-on' : ''} ${o.tone ? 'tone-' + o.tone : ''}`}
        onClick=${() => o.id !== value && onChange(o.id)}
      >
        ${o.label}
      </button>`,
    )}
  </div>`;
}

export function Skeleton({ w = '100%', h = 14, r = 8, cls = '' }) {
  return html`<span class=${'skel ' + cls} style=${`width:${typeof w === 'number' ? w + 'px' : w};height:${h}px;border-radius:${r}px`}></span>`;
}

export function Empty({ icon = 'info', title, body, action }) {
  return html`<div class="empty">
    <div class="empty-icon"><${Icon} name=${icon} size=${26} /></div>
    <h3>${title}</h3>
    ${body ? html`<p>${body}</p>` : null} ${action || null}
  </div>`;
}

/**
 * A number whose digits sit in fixed-width cells, so it does not jitter as it
 * ticks, and which flashes the direction of each change.
 */
export function Ticking({ text, value, cls = '' }) {
  const prev = useRef(value);
  const [flash, setFlash] = useState('');
  const timer = useRef(null);
  useEffect(() => {
    const before = prev.current;
    prev.current = value;
    // a pause in live values (scrubbing the chart, say) ends any flash in progress
    if (before == null || value == null || before === value) {
      if (value == null) {
        clearTimeout(timer.current);
        setFlash('');
      }
      return;
    }
    setFlash(value > before ? 'up' : 'down');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFlash(''), 420);
  }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const chars = String(text).split('');
  return html`<span class=${`ticking ${flash ? 'flash-' + flash : ''} ${cls}`}>
    <span class="sr-only">${text}</span>
    ${chars.map((ch, i) =>
      /\d/.test(ch)
        ? html`<span class="digit" aria-hidden="true" key=${chars.length - i}>${ch}</span>`
        : html`<span class="sep" aria-hidden="true" key=${chars.length - i}>${ch}</span>`,
    )}
  </span>`;
}

/** Label/value line used in detail lists. */
export function Line({ label, children, hint }) {
  return html`<div class="line">
    <span class="line-label">${label}${hint ? html`<small>${hint}</small>` : null}</span>
    <span class="line-value">${children}</span>
  </div>`;
}

export function SideTag({ long }) {
  return html`<span class=${'side-tag ' + (long ? 'up' : 'down')}>${long ? 'Long' : 'Short'}</span>`;
}
