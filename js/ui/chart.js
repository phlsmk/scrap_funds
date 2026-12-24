// Line chart with press-and-drag scrubbing, drawn as SVG.

import { html, useEffect, useLayoutEffect, useMemo, useRef, useState } from '../vendor/preact-htm.js';

const PAD_TOP = 14;
const PAD_BOTTOM = 14;

function usableWidth(el) {
  return el ? Math.max(0, Math.round(el.getBoundingClientRect().width)) : 0;
}

/**
 * @param {{points: {t:number,c:number}[], height?: number, tone?: string, baseline?: number|null,
 *          live?: boolean, onScrub?: (p: {t:number,c:number}|null) => void}} props
 */
export function LineChart({ points, height = 220, tone = 'up', baseline = null, live = false, onScrub }) {
  const wrap = useRef(null);
  const [width, setWidth] = useState(0);
  const [scrub, setScrub] = useState(null); // index into points

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return undefined;
    setWidth(usableWidth(el));
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => setWidth(usableWidth(el)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const geo = useMemo(() => {
    const n = points.length;
    if (!width || n < 2) return null;
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of points) {
      if (p.c < lo) lo = p.c;
      if (p.c > hi) hi = p.c;
    }
    if (baseline != null && Number.isFinite(baseline)) {
      lo = Math.min(lo, baseline);
      hi = Math.max(hi, baseline);
    }
    if (hi === lo) {
      // a flat series still needs room above and below the line
      const pad = Math.abs(hi) * 0.001 || 1;
      hi += pad;
      lo -= pad;
    }
    const t0 = points[0].t;
    const t1 = points[n - 1].t;
    const right = 10; // room for the live dot
    const xOf = (t) => (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * (width - right));
    const yOf = (c) => PAD_TOP + (1 - (c - lo) / (hi - lo)) * (height - PAD_TOP - PAD_BOTTOM);
    const xs = new Array(n);
    const ys = new Array(n);
    let d = '';
    for (let i = 0; i < n; i++) {
      xs[i] = xOf(points[i].t);
      ys[i] = yOf(points[i].c);
      d += (i ? 'L' : 'M') + xs[i].toFixed(1) + ' ' + ys[i].toFixed(1);
    }
    const area = d + `L${xs[n - 1].toFixed(1)} ${height}L${xs[0].toFixed(1)} ${height}Z`;
    return { xs, ys, d, area, baseY: baseline != null ? yOf(baseline) : null };
  }, [points, width, height, baseline]);

  // Scrubbing: horizontal drags scrub, vertical drags still scroll the page.
  const indexAt = (clientX) => {
    if (!geo || !wrap.current) return null;
    const rect = wrap.current.getBoundingClientRect();
    const x = clientX - rect.left;
    let lo = 0;
    let hi = geo.xs.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (geo.xs[mid] < x) lo = mid;
      else hi = mid;
    }
    return Math.abs(geo.xs[lo] - x) <= Math.abs(geo.xs[hi] - x) ? lo : hi;
  };

  // A mouse scrubs at once. A finger scrubs after a short hold or a sideways
  // move, so starting a page scroll on the chart does not flash an old price.
  const drag = useRef(false);
  const pending = useRef(null);
  const emit = (i) => {
    setScrub(i);
    if (onScrub) onScrub(i == null ? null : points[i]);
  };
  const settle = () => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  };
  const begin = (clientX) => {
    settle();
    drag.current = true;
    emit(indexAt(clientX));
  };
  const onDown = (e) => {
    if (!geo) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* capture is an optimisation only */
    }
    if (e.pointerType === 'mouse') {
      begin(e.clientX);
      return;
    }
    settle();
    const p = { x0: e.clientX, y0: e.clientY, x: e.clientX, timer: 0 };
    p.timer = setTimeout(() => pending.current === p && begin(p.x), 140);
    pending.current = p;
  };
  const onMove = (e) => {
    if (drag.current) {
      emit(indexAt(e.clientX));
      return;
    }
    const p = pending.current;
    if (!p) return;
    p.x = e.clientX;
    const dx = Math.abs(e.clientX - p.x0);
    const dy = Math.abs(e.clientY - p.y0);
    if (dy > 8 && dy > dx) settle(); // a vertical move is a scroll
    else if (dx > 8) begin(e.clientX);
  };
  const onUp = () => {
    settle();
    if (!drag.current) return;
    drag.current = false;
    emit(null);
  };
  useEffect(() => settle, []);

  // If the data changes under a scrub (range switch), let go of it.
  useEffect(() => {
    if (scrub != null && scrub >= points.length) emit(null);
  }, [points]);
  useEffect(() => () => onScrub && onScrub(null), []);

  const n = points.length;
  const si = scrub != null && scrub < n ? scrub : null;
  const id = useMemo(() => 'g' + Math.random().toString(36).slice(2, 8), []);

  return html`<div
    ref=${wrap}
    class=${`chart tone-${tone} ${si != null ? 'is-scrubbing' : ''}`}
    style=${`height:${height}px`}
    onPointerDown=${onDown}
    onPointerMove=${onMove}
    onPointerUp=${onUp}
    onPointerCancel=${onUp}
    onlostpointercapture=${onUp}
    role="img"
    aria-label="Price chart"
  >
    ${geo
      ? html`<svg width=${width} height=${height} viewBox=${`0 0 ${width} ${height}`}>
          <defs>
            <linearGradient id=${id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stop-color="currentColor" stop-opacity="0.26" />
              <stop offset="1" stop-color="currentColor" stop-opacity="0" />
            </linearGradient>
          </defs>
          ${geo.baseY != null
            ? html`<line class="chart-base" x1="0" x2=${width} y1=${geo.baseY} y2=${geo.baseY} />`
            : null}
          <path class="chart-area" d=${geo.area} fill=${`url(#${id})`} />
          <path class="chart-line" d=${geo.d} />
          ${si == null
            ? html`<g>
                ${live ? html`<circle class="chart-pulse" cx=${geo.xs[n - 1]} cy=${geo.ys[n - 1]} r="5" />` : null}
                <circle class="chart-dot" cx=${geo.xs[n - 1]} cy=${geo.ys[n - 1]} r="4" />
              </g>`
            : html`<g>
                <line class="chart-cross" x1=${geo.xs[si]} x2=${geo.xs[si]} y1="0" y2=${height} />
                <circle class="chart-dot is-scrub" cx=${geo.xs[si]} cy=${geo.ys[si]} r="5.5" />
              </g>`}
        </svg>`
      : null}
  </div>`;
}

/** Tiny decorative trend line for cards. */
export function Spark({ values, width = 72, height = 28, tone = 'up' }) {
  if (!values || values.length < 2) return html`<span class="spark" style=${`width:${width}px;height:${height}px`}></span>`;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const span = hi - lo || 1;
  const d = values
    .map((v, i) => `${i ? 'L' : 'M'}${((i / (values.length - 1)) * width).toFixed(1)} ${(2 + (1 - (v - lo) / span) * (height - 4)).toFixed(1)}`)
    .join('');
  return html`<svg class=${`spark tone-${tone}`} width=${width} height=${height} viewBox=${`0 0 ${width} ${height}`} aria-hidden="true">
    <path d=${d} />
  </svg>`;
}
