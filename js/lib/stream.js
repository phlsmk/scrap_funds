// Live prices for the market on screen.
//
// One shared WebSocket carries `ticker.<instrument>.100ms` subscriptions. If
// the socket cannot be opened, a subscription is refused, or it goes quiet,
// the instrument is polled over REST instead, so prices keep moving either way.

import { WS_URL, pub } from './api.js';

// The REST ticker allows about one request a second per IP, shared by every
// tab, so the fallback makes one call at a time and stays well under that.
const POLL_GAP_MS = 2500;
const QUIET_MS = 4000; // a streamed instrument silent this long gets polled
const HEARTBEAT_S = 30;
const DEAD_MS = (HEARTBEAT_S * 2 + 5) * 1000;

const subs = new Map(); // instrument name -> { onTicker, lastAt }
let ws = null;
let wsOpen = false;
let retry = 0;
let retryTimer = null;
let msgId = 1;
let onLive = () => {};
let live = false;
let watchdog = null;
let lastMessageAt = 0;
let pending = new Set(); // channels to subscribe in the next batch
let flushTimer = null;

function setLive(v) {
  if (v === live) return;
  live = v;
  try {
    onLive(v);
  } catch {
    /* listener errors are not ours to handle */
  }
}

function wsSend(method, params) {
  if (ws && wsOpen) ws.send(JSON.stringify({ jsonrpc: '2.0', id: msgId++, method, params }));
}

const channelOf = (name) => `ticker.${name}.100ms`;
const nameOfChannel = (channel) => (typeof channel === 'string' && channel.startsWith('ticker.') ? channel.split('.')[1] : null);

// Subscriptions asked for in the same moment go out as one request.
function queueSubscribe(name) {
  pending.add(channelOf(name));
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const channels = [...pending].filter((c) => subs.has(nameOfChannel(c)));
    pending = new Set();
    if (channels.length) wsSend('public/subscribe', { channels });
  }, 20);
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
    lastMessageAt = Date.now();
    wsSend('public/set_heartbeat', { interval: HEARTBEAT_S });
    for (const name of subs.keys()) queueSubscribe(name);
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
      // the server checks we are still here; anything but a reply gets us dropped
      if (msg.params && msg.params.type === 'test_request') wsSend('public/test', {});
      return;
    }
    if (msg.method !== 'subscription' || !msg.params) return;
    const name = nameOfChannel(msg.params.channel);
    const sub = name ? subs.get(name) : null;
    const t = msg.params.data;
    if (!sub || !t || t.instrument_name !== name) return;
    sub.lastAt = Date.now();
    retry = 0; // prices are flowing: the next reconnect can be quick again
    setLive(true);
    sub.onTicker(t);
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
  const delay = Math.min(60000, 1500 * 2 ** Math.min(retry++, 6));
  retryTimer = setTimeout(connect, delay);
}

function closeSocket() {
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

// ---------------------------------------------------------------- polling

let pollTimer = null;
let pollBusy = false;
let pollFailures = 0;
let pollTurn = 0;
let pollLimited = false; // the exchange told us to slow down

function schedulePoll(delay) {
  clearTimeout(pollTimer);
  pollTimer = subs.size ? setTimeout(pollOnce, delay) : null;
}

// One request at a time, taking instruments in turn.
async function pollOnce() {
  pollTimer = null;
  if (pollBusy || !subs.size) return;
  const hidden = typeof document !== 'undefined' && document.hidden;
  const now = Date.now();
  const due = [...subs.entries()].filter(([, sub]) => now - sub.lastAt > QUIET_MS);
  if (hidden || !due.length) {
    schedulePoll(1000);
    return;
  }
  const [name, sub] = due[pollTurn++ % due.length];
  pollBusy = true;
  let wait = POLL_GAP_MS;
  try {
    const t = await pub('ticker', { instrument_name: name });
    pollFailures = 0;
    pollLimited = false;
    if (subs.get(name) === sub) sub.onTicker(t);
  } catch (e) {
    // back off, and back off hard when the exchange says we are asking too often
    pollFailures++;
    pollLimited = !!(e && e.isRateLimit);
    wait = Math.min(60000, (e && e.isRateLimit ? 10000 : POLL_GAP_MS) * 2 ** Math.min(pollFailures, 4));
  }
  pollBusy = false;
  schedulePoll(wait);
}

function startWatchdog() {
  if (watchdog) return;
  watchdog = setInterval(() => {
    // a socket that stays silent past two heartbeats is dead: rebuild it
    if (ws && wsOpen && Date.now() - lastMessageAt > DEAD_MS) {
      closeSocket();
      scheduleReconnect();
    }
    let streaming = false;
    for (const sub of subs.values()) if (Date.now() - sub.lastAt < QUIET_MS * 2) streaming = true;
    if (!streaming || !wsOpen) setLive(false);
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
  const sub = { onTicker, lastAt: 0 };
  subs.set(name, sub);
  startWatchdog();
  if (!pollTimer && !pollBusy) schedulePoll(0);
  if (ws && wsOpen) queueSubscribe(name);
  else connect();
  return () => {
    if (subs.get(name) !== sub) return;
    subs.delete(name);
    if (ws && wsOpen) wsSend('public/unsubscribe', { channels: [channelOf(name)] });
    if (!subs.size) {
      clearTimeout(retryTimer);
      clearTimeout(pollTimer);
      pollTimer = null;
      clearInterval(watchdog);
      watchdog = null;
      closeSocket();
    }
  };
}

// Back online: do not sit out a backoff that was caused by having no network.
function resume() {
  if (!subs.size) return;
  if (!ws) {
    retry = 0;
    clearTimeout(retryTimer);
    connect();
  }
  if (!pollLimited && !pollBusy) {
    pollFailures = 0;
    schedulePoll(0);
  }
}

if (typeof addEventListener !== 'undefined') addEventListener('online', resume);

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !subs.size) return;
    if (!ws) {
      retry = 0;
      clearTimeout(retryTimer);
      connect();
    }
    if (!pollTimer && !pollBusy) schedulePoll(0);
  });
}
