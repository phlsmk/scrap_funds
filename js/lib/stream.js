// Live prices for the market on screen.
//
// One shared WebSocket carries `ticker.<instrument>.100ms` subscriptions. If
// the socket cannot be opened or goes quiet, each subscription falls back to
// polling the REST ticker, so prices keep moving either way.

import { WS_URL, pub } from './api.js';

const POLL_MS = 1500;
const STALE_MS = 8000;

const subs = new Map(); // instrument name -> { onTicker, timer, lastAt }
let ws = null;
let wsOpen = false;
let retry = 0;
let retryTimer = null;
let msgId = 1;
let onLive = () => {};
let watchdog = null;
let lastMessageAt = 0;

function setLive(v) {
  try {
    onLive(v);
  } catch {
    /* listener errors are not ours to handle */
  }
}

function wsSend(method, params) {
  if (ws && wsOpen) ws.send(JSON.stringify({ jsonrpc: '2.0', id: msgId++, method, params }));
}

function channelOf(name) {
  return `ticker.${name}.100ms`;
}

function connect() {
  if (ws || !subs.size || typeof WebSocket === 'undefined') return;
  let socket;
  try {
    socket = new WebSocket(WS_URL);
  } catch {
    scheduleReconnect();
    return;
  }
  ws = socket;
  socket.onopen = () => {
    if (ws !== socket) return;
    wsOpen = true;
    retry = 0;
    lastMessageAt = Date.now();
    wsSend('public/set_heartbeat', { interval: 15 });
    if (subs.size) wsSend('public/subscribe', { channels: [...subs.keys()].map(channelOf) });
  };
  socket.onmessage = (ev) => {
    if (ws !== socket) return;
    lastMessageAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.method === 'heartbeat') {
      if (msg.params && msg.params.type === 'test_request') wsSend('public/test', {});
      return;
    }
    if (msg.method === 'subscription' && msg.params && msg.params.data) {
      const t = msg.params.data;
      const sub = subs.get(t.instrument_name);
      if (sub) {
        sub.lastAt = Date.now();
        setLive(true);
        sub.onTicker(t);
      }
    }
  };
  const drop = () => {
    if (ws !== socket) return;
    ws = null;
    wsOpen = false;
    setLive(false);
    scheduleReconnect();
  };
  socket.onclose = drop;
  socket.onerror = () => {
    try {
      socket.close();
    } catch {
      /* already closed */
    }
    drop();
  };
}

function scheduleReconnect() {
  clearTimeout(retryTimer);
  if (!subs.size) return;
  const delay = Math.min(30000, 1000 * 2 ** Math.min(retry++, 5));
  retryTimer = setTimeout(connect, delay);
}

function disconnect() {
  clearTimeout(retryTimer);
  clearInterval(watchdog);
  watchdog = null;
  const socket = ws;
  ws = null;
  wsOpen = false;
  if (socket) {
    try {
      socket.close();
    } catch {
      /* already closed */
    }
  }
  setLive(false);
}

// Polls a subscription's ticker whenever the stream has not delivered recently.
function startPolling(name, sub) {
  const tick = async () => {
    if (!subs.has(name)) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (!hidden && Date.now() - sub.lastAt > POLL_MS * 1.5) {
      try {
        const t = await pub('ticker', { instrument_name: name });
        if (subs.get(name) === sub) sub.onTicker(t);
      } catch {
        /* the next tick tries again */
      }
    }
    if (subs.get(name) === sub) sub.timer = setTimeout(tick, POLL_MS);
  };
  tick();
}

function startWatchdog() {
  if (watchdog) return;
  watchdog = setInterval(() => {
    // a socket that stays silent is treated as dead and rebuilt
    if (ws && wsOpen && Date.now() - lastMessageAt > STALE_MS * 3) {
      const socket = ws;
      ws = null;
      wsOpen = false;
      setLive(false);
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      scheduleReconnect();
    }
    let anyLive = false;
    for (const sub of subs.values()) if (Date.now() - sub.lastAt < STALE_MS) anyLive = true;
    if (!anyLive || !wsOpen) setLive(false);
  }, 4000);
}

/**
 * Follow one instrument's ticker.
 * @param {(ticker: object) => void} onTicker
 * @param {(live: boolean) => void} onLiveChange called when streaming starts or stops
 * @returns {() => void} stop following
 */
export function openTicker(name, onTicker, onLiveChange) {
  if (onLiveChange) onLive = onLiveChange;
  const sub = { onTicker, timer: null, lastAt: 0 };
  subs.set(name, sub);
  startPolling(name, sub);
  startWatchdog();
  if (ws && wsOpen) wsSend('public/subscribe', { channels: [channelOf(name)] });
  else connect();
  return () => {
    if (subs.get(name) !== sub) return;
    clearTimeout(sub.timer);
    subs.delete(name);
    if (ws && wsOpen) wsSend('public/unsubscribe', { channels: [channelOf(name)] });
    if (!subs.size) disconnect();
  };
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && subs.size && !ws) {
      retry = 0;
      connect();
    }
  });
}
