// Bottom sheet with drag-to-dismiss, the keypad, slide-to-confirm and toasts.

import { html, useEffect, useLayoutEffect, useRef, useState } from '../vendor/preact-htm.js';
import { buzz, closeSheet, dismissToast, useStore } from '../lib/store.js';
import { Icon } from './kit.js';

const EXIT_MS = 240;

/**
 * Keeps a sheet mounted while it animates out.
 * @param {{render: (sheet: object, closing: boolean) => any}} props
 */
export function SheetHost({ render }) {
  const sheet = useStore((s) => s.sheet);
  const [shown, setShown] = useState(sheet);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (sheet) {
      setShown(sheet);
      setClosing(false);
      return undefined;
    }
    if (!shown) return undefined;
    setClosing(true);
    const t = setTimeout(() => {
      setShown(null);
      setClosing(false);
    }, EXIT_MS);
    return () => clearTimeout(t);
  }, [sheet]);

  // Render the new sheet in the same pass that opens it, so it can take focus
  // from the control that opened it before the page behind goes inert.
  const current = sheet || shown;

  // Lock the page behind an open sheet.
  useEffect(() => {
    document.documentElement.classList.toggle('sheet-open', !!current);
    return () => document.documentElement.classList.remove('sheet-open');
  }, [!!current]);

  if (!current) return null;
  return render(current, closing && !sheet);
}

let openPanels = 0; // sheets mounted right now: a second one is a swap, not an entrance
let opener = null; // the control the first sheet of a chain was opened from

export function Sheet({ title, closing, children, tall = false, cls = '', onClose = closeSheet }) {
  const panel = useRef(null);
  const drag = useRef(null);
  const [offset, setOffset] = useState(0);
  const [swap] = useState(() => openPanels > 0);

  useLayoutEffect(() => {
    openPanels++;
    return () => {
      openPanels--;
    };
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  // Move focus into the dialog, and hand it back to whatever opened the first
  // sheet of the chain once the last one closes.
  useLayoutEffect(() => {
    const a = document.activeElement;
    if (a && a !== document.body && !a.closest('.sheet-layer')) opener = a;
    if (panel.current) panel.current.focus({ preventScroll: true });
    return () => {
      // a sheet that replaces this one mounts in the same pass: decide once that is over
      queueMicrotask(() => {
        if (openPanels > 0) return;
        const el = opener;
        opener = null;
        if (el && el.focus && document.contains(el)) el.focus({ preventScroll: true });
      });
    };
  }, []);

  const onDown = (e) => {
    drag.current = { y: e.clientY, t: performance.now(), id: e.pointerId };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* capture is an optimisation only */
    }
  };
  const onMove = (e) => {
    if (!drag.current) return;
    setOffset(Math.max(0, e.clientY - drag.current.y));
  };
  const onUp = (e) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    const dy = Math.max(0, e.clientY - d.y);
    const v = dy / Math.max(1, performance.now() - d.t);
    if (dy > 110 || (dy > 30 && v > 0.6)) onClose();
    else setOffset(0);
  };
  const onCancel = () => {
    drag.current = null;
    setOffset(0);
  };

  return html`<div class=${`sheet-layer ${closing ? 'is-closing' : ''} ${swap ? 'is-swap' : ''}`}>
    <div class="scrim" onClick=${() => onClose()}></div>
    <section
      ref=${panel}
      class=${`sheet ${tall ? 'sheet-tall' : ''} ${cls}`}
      role="dialog"
      aria-modal="true"
      aria-label=${title}
      tabindex="-1"
      style=${offset ? `transform:translateY(${offset}px);transition:none` : ''}
    >
      <div class="sheet-grab" onPointerDown=${onDown} onPointerMove=${onMove} onPointerUp=${onUp} onPointerCancel=${onCancel}>
        <span class="grabber"></span>
      </div>
      ${children}
    </section>
  </div>`;
}

export function SheetHeader({ title, sub, left, onClose = closeSheet }) {
  return html`<header class="sheet-head">
    ${left || null}
    <div class="sheet-titles">
      <h2>${title}</h2>
      ${sub ? html`<p>${sub}</p>` : null}
    </div>
    <button type="button" class="icon-btn quiet" aria-label="Close" onClick=${() => onClose()}><${Icon} name="close" size=${20} /></button>
  </header>`;
}

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'del'];

/** Apply one keypad key to the text being typed. */
export function applyKey(text, key, { maxDecimals = 2, maxDigits = 9 } = {}) {
  const t = text || '';
  if (key === 'del') return t.slice(0, -1);
  if (key === '.') {
    if (maxDecimals <= 0 || t.includes('.')) return t;
    return (t === '' ? '0' : t) + '.';
  }
  const [int, frac] = t.split('.');
  if (frac !== undefined) return frac.length >= maxDecimals ? t : t + key;
  if (int === '0') return key; // replace a lone leading zero
  if ((int || '').length >= maxDigits) return t;
  return t + key;
}

export function Keypad({ onKey, decimals = true }) {
  // Holding backspace keeps deleting.
  const hold = useRef(null);
  const stop = () => {
    clearTimeout(hold.current);
    clearInterval(hold.current);
    hold.current = null;
  };
  useEffect(() => stop, []);

  // A physical keyboard types into the keypad too.
  const live = useRef(null);
  live.current = { onKey, decimals };
  useEffect(() => {
    const onDown = (e) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target;
      if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return;
      const k = /^[0-9]$/.test(e.key) ? e.key : e.key === '.' || e.key === ',' ? '.' : e.key === 'Backspace' ? 'del' : null;
      if (!k || (k === '.' && !live.current.decimals)) return;
      e.preventDefault();
      live.current.onKey(k);
    };
    addEventListener('keydown', onDown);
    return () => removeEventListener('keydown', onDown);
  }, []);

  const press = (k) => {
    buzz(4);
    onKey(k);
  };
  const down = (k) => (e) => {
    e.preventDefault();
    press(k);
    if (k !== 'del') return;
    stop();
    hold.current = setTimeout(() => {
      hold.current = setInterval(() => live.current.onKey('del'), 70);
    }, 380);
  };
  return html`<div class="keypad" onPointerUp=${stop} onPointerLeave=${stop} onPointerCancel=${stop}>
    ${KEYS.map((k) => {
      const off = k === '.' && !decimals;
      return html`<button
        type="button"
        key=${k}
        class=${`key ${k === 'del' ? 'key-del' : ''}`}
        disabled=${off}
        aria-label=${k === 'del' ? 'Delete' : k === '.' ? 'Decimal point' : k}
        onPointerDown=${down(k)}
        onClick=${(e) => {
          // keyboard and assistive activation arrive as a click with no pointer
          if (e.detail === 0) press(k);
        }}
      >
        ${k === 'del' ? html`<${Icon} name="backspace" size=${24} />` : k}
      </button>`;
    })}
  </div>`;
}

/**
 * Drag the thumb to the end and let go to confirm. People who cannot drag
 * (keyboard, screen reader, switch control) activate the thumb instead.
 */
export function SlideToConfirm({ label, tone = 'up', onConfirm, disabled = false, busy = false }) {
  const track = useRef(null);
  const drag = useRef(null);
  const [x, setX] = useState(0);
  const [done, setDone] = useState(false);
  const THUMB = 56;

  useEffect(() => {
    if (!busy && done) {
      setDone(false);
      setX(0);
    }
  }, [busy]);

  // If the order stops being valid mid-drag, let go of the thumb and send nothing.
  useEffect(() => {
    if (disabled && !done) {
      drag.current = null;
      setX(0);
    }
  }, [disabled]);

  const maxX = () => (track.current ? track.current.getBoundingClientRect().width - THUMB - 8 : 0);
  const fire = () => {
    if (disabled || busy || done) return;
    setDone(true);
    setX(maxX());
    buzz([10, 40, 18]);
    onConfirm();
  };
  const onDown = (e) => {
    if (disabled || busy || done) return;
    drag.current = { startX: e.clientX - x };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* capture is an optimisation only */
    }
  };
  const onMove = (e) => {
    if (!drag.current) return;
    setX(Math.max(0, Math.min(maxX(), e.clientX - drag.current.startX)));
  };
  // Only a deliberate release at the end confirms.
  const onUp = () => {
    if (!drag.current) return;
    drag.current = null;
    if (x >= maxX() * 0.9 && !disabled && !busy && !done) fire();
    else setX(0);
  };
  // A gesture the system took over (edge swipe, incoming call) confirms nothing.
  const onCancel = () => {
    if (!drag.current) return;
    drag.current = null;
    setX(0);
  };
  const pct = maxX() > 0 ? x / maxX() : 0;

  return html`<div
    ref=${track}
    class=${`slide tone-${tone} ${disabled ? 'is-disabled' : ''} ${busy || done ? 'is-busy' : ''} ${drag.current ? 'is-dragging' : ''}`}
  >
    <div class="slide-fill" style=${`width:${x + THUMB + 8}px`}></div>
    <span class="slide-label" style=${`opacity:${Math.max(0, 1 - pct * 1.6)}`}>${label}</span>
    <button
      type="button"
      class="slide-thumb"
      style=${`transform:translateX(${x}px)`}
      disabled=${disabled || busy}
      aria-label=${label}
      onPointerDown=${onDown}
      onPointerMove=${onMove}
      onPointerUp=${onUp}
      onPointerCancel=${onCancel}
      onlostpointercapture=${onCancel}
      onKeyDown=${(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          fire();
        }
      }}
      onClick=${(e) => {
        // assistive activation arrives as a click with no pointer behind it
        if (e.detail === 0) fire();
      }}
    >
      ${busy || done ? html`<span class="spinner" aria-hidden="true"></span>` : html`<${Icon} name="chevron" size=${24} />`}
    </button>
  </div>`;
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return html`<div class="toasts" role="status" aria-live="polite">
    ${toasts.map(
      (t) => html`<button type="button" key=${t.id} class=${`toast tone-${t.tone}`} onClick=${() => dismissToast(t.id)}>
        <span class="toast-icon"><${Icon} name=${t.tone === 'bad' ? 'alert' : t.tone === 'good' ? 'check' : 'info'} size=${18} /></span>
        <span class="toast-text"><strong>${t.message}</strong>${t.detail ? html`<small>${t.detail}</small>` : null}</span>
      </button>`,
    )}
  </div>`;
}
