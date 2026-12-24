// Account tab, activity tab, and the sheet that links a Deribit testnet API key.

import { html, useEffect, useState } from '../vendor/preact-htm.js';
import { baseOf } from '../lib/meta.js';
import { HOST, describeError } from '../lib/api.js';
import { fmtAmount, fmtClock, fmtDayHeading, fmtPrice } from '../lib/format.js';
import { accountView, closeSheet, connect, disconnect, get, loadTrades, refreshTrades, openSheet, retryAuth, setPrefs, toast, useStore } from '../lib/store.js';
import { Badge, Button, Empty, Icon, Line, Money, Skeleton } from '../ui/kit.js';
import { Sheet, SheetHeader } from '../ui/sheet.js';
import { ConnectPrompt } from './portfolio.js';

const API_PAGE = HOST + '/account/BTC/api';
const SITE = HOST + '/';

// ------------------------------------------------------------------ connect

function KeyField({ label, value, onInput, placeholder, secret = false, name }) {
  const paste = async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) onInput(t.trim());
    } catch {
      toast('Paste is blocked here', { detail: 'Press and hold the field, then choose Paste.' });
    }
  };
  return html`<label class="input">
    <span>${label}</span>
    <div class="input-box">
      <input
        type=${secret ? 'password' : 'text'}
        name=${name}
        value=${value}
        placeholder=${placeholder}
        aria-label=${label}
        autocomplete="off"
        autocapitalize="off"
        autocorrect="off"
        spellcheck=${false}
        onInput=${(e) => onInput(e.target.value)}
      />
      <button type="button" class="paste" aria-label=${'Paste ' + label} onClick=${paste}><${Icon} name="paste" size=${16} /> Paste</button>
    </div>
  </label>`;
}

export function ConnectSheet({ sheet, closing }) {
  const existing = useStore((s) => s.auth.clientId);
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e) => {
    if (e) e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await connect(id, secret);
      if (!res.canTrade) {
        toast('Connected, read-only', { detail: 'This key cannot place orders. Create one with Trade: read_write to trade.', ms: 6000 });
      } else if (!res.kept) {
        toast('Connected for this visit', { detail: 'This browser will not remember the key after you close the tab.', ms: 6000 });
      } else {
        toast('Account connected', { tone: 'good' });
      }
      // act only if this sheet is still the one on screen
      const open = get().sheet;
      if (!open || open.type !== 'connect') return;
      if (open.then) openSheet(open.then);
      else closeSheet();
    } catch (err) {
      const text = err && err.code === 'missing' ? 'Enter both the Client ID and the Client Secret.' : describeError(err);
      const open = get().sheet;
      if (open && open.type === 'connect') setError(text);
      else toast('Could not connect', { tone: 'bad', detail: text });
      setBusy(false);
    }
  };

  return html`<${Sheet} title="Connect Deribit testnet" closing=${closing} tall>
    <${SheetHeader} title="Connect Deribit testnet" sub="Test funds only. A few minutes, once." />
    <form class="sheet-body" onSubmit=${submit}>
      <ol class="steps">
        <li>
          <strong>Make a free test account.</strong> Sign up at
          ${' '}<a href=${SITE} target="_blank" rel="noopener noreferrer">test.deribit.com</a>. It is separate from any real Deribit account.
        </li>
        <li>
          <strong>Create an API key.</strong> In the account menu at the top right choose
          ${' '}<a href=${API_PAGE} target="_blank" rel="noopener noreferrer">API</a>, press Add new key and pick a Deribit-generated key.
        </li>
        <li><strong>Set two permissions.</strong> Account: <strong>read</strong> and Trade: <strong>read_write</strong>. Leave the rest on none.</li>
        <li><strong>Paste the two values below.</strong> Deribit shows the Client Secret only once.</li>
      </ol>
      <${KeyField} label="Client ID" name="client-id" value=${id} onInput=${setId} placeholder=${existing ? 'Replace ' + existing : 'e.g. aB3dE5fG'} />
      <${KeyField} label="Client Secret" name="client-secret" value=${secret} onInput=${setSecret} placeholder="Long string of letters and numbers" secret />
      ${error ? html`<div class="note bad" role="alert"><${Icon} name="alert" size=${18} /><span>${error}</span></div>` : null}
      <div class="note quiet" style="margin-top:10px">
        <${Icon} name="shield" size=${18} />
        <span>Your key is kept in this browser only and is sent to test.deribit.com and nowhere else. Punt cannot reach the real exchange.</span>
      </div>
      <button type="submit" hidden></button>
    </form>
    <div class="sheet-foot">
      <${Button} kind="primary" cls="btn-block" busy=${busy} disabled=${!id.trim() || !secret.trim()} onClick=${submit}>Connect<//>
    </div>
  <//>`;
}

// ----------------------------------------------------------------- activity

function TradeRow({ t }) {
  const instrument = useStore((s) => s.instruments.byName[t.instrument_name]);
  const base = baseOf(t.instrument_name);
  const buy = t.direction === 'buy';
  const pnl = t.profit_loss;
  const hasPnl = typeof pnl === 'number' && pnl !== 0;
  return html`<div class="row" role="listitem">
    <span class=${'fill-icon ' + (buy ? 'up' : 'down')}><${Icon} name=${buy ? 'up' : 'dn'} size=${20} /></span>
    <span class="row-main">
      <span class="row-title">${buy ? 'Bought' : 'Sold'} ${base} ${t.liquidation ? html`<span class="tag warn">Liquidation</span>` : null}</span>
      <span class="row-sub wrap num">${fmtAmount(t.amount, instrument)} ${base} at $${fmtPrice(t.price, instrument)} · ${fmtClock(t.timestamp)}</span>
    </span>
    <span class="row-end">
      <span class="row-price">${hasPnl ? html`<${Money} value=${pnl} sign tone />` : html`<${Money} value=${t.amount * t.price} />`}</span>
      <small>${hasPnl ? 'realised' : 'size'}${t.fee ? html` · fee <${Money} value=${t.fee} decimals=${Math.abs(t.fee) < 1 ? 4 : 2} />` : null}</small>
    </span>
  </div>`;
}

export function ActivityScreen({ hidden }) {
  const auth = useStore((s) => s.auth.status);
  const trades = useStore((s) => s.trades);

  // Load when the tab is shown, and again whenever the app comes back to the front.
  useEffect(() => {
    if (hidden || auth !== 'ok') return undefined;
    refreshTrades();
    const onShow = () => !document.hidden && refreshTrades();
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, [hidden, auth]);

  let body;
  if (auth === 'none' || auth === 'error') {
    body = html`<${ConnectPrompt} title="Your trades will show up here" />`;
  } else if (trades.status === 'error' && !trades.list.length) {
    body = html`<${Empty} icon="alert" title="Activity did not load" body=${trades.error} action=${html`<${Button} kind="ghost" size="sm" onClick=${() => loadTrades()}>Try again<//>`} />`;
  } else if (!trades.list.length && (trades.status === 'loading' || trades.status === 'idle')) {
    body = html`<div aria-hidden="true">
      ${[0, 1, 2, 3].map(
        (i) => html`<div class="row" key=${i}>
          <${Skeleton} w=${40} h=${40} r=${20} />
          <span class="row-main"><${Skeleton} w=${100} h=${15} /><br /><${Skeleton} w=${160} h=${12} /></span>
          <span class="row-end"><${Skeleton} w=${64} h=${15} /></span>
        </div>`,
      )}
    </div>`;
  } else if (!trades.list.length) {
    body = html`<${Empty} icon="activity" title="No trades yet" body="Every fill on a USDC perp lands here with its price, fee and realised profit or loss." />`;
  } else {
    const groups = [];
    for (const t of trades.list) {
      const heading = fmtDayHeading(t.timestamp);
      const last = groups[groups.length - 1];
      if (last && last.heading === heading) last.items.push(t);
      else groups.push({ heading, items: [t] });
    }
    body = html`${groups.map(
        (g) => html`<section key=${g.heading}>
          <div class="activity-day">${g.heading}</div>
          <div role="list">${g.items.map((t) => html`<${TradeRow} key=${t.trade_id} t=${t} />`)}</div>
        </section>`,
      )}
      ${trades.hasMore
        ? html`<div style="padding:16px 18px"><${Button} kind="ghost" cls="btn-block" busy=${trades.status === 'loading'} onClick=${() => loadTrades({ more: true })}>Load older trades<//></div>`
        : null}`;
  }

  return html`<main class="screen" hidden=${hidden} aria-hidden=${hidden}>
    <header class="top"><h1 class="screen-title" style="padding:0">Activity</h1></header>
    ${body}
  </main>`;
}

// ------------------------------------------------------------------ account

const MODELS = {
  segregated_sm: 'Standard, per currency',
  segregated_pm: 'Portfolio, per currency',
  cross_sm: 'Standard, cross collateral',
  cross_pm: 'Portfolio, cross collateral',
};

function mask(id) {
  if (!id) return '';
  return id.length <= 4 ? id : id.slice(0, 4) + '••••';
}

export function AccountScreen({ hidden }) {
  const auth = useStore((s) => s.auth);
  const s = useStore((st) => st.account.summary);
  const hideBalances = useStore((st) => st.prefs.hideBalances);
  const acct = accountView(s);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (hidden) setConfirming(false);
  }, [hidden]);

  const connected = auth.status !== 'none';
  return html`<main class="screen" hidden=${hidden} aria-hidden=${hidden}>
    <header class="top"><h1 class="screen-title" style="padding:0">Account</h1></header>

    ${!connected
      ? html`<${ConnectPrompt} />`
      : html`<div class="card rise" style="--i:1">
            <div class="pos-card-head">
              <${Badge} base=${(s && s.username ? s.username : 'ME').slice(0, 2).toUpperCase()} size=${44} />
              <div class="grow">
                <div class="pos-name">${s && s.username ? s.username : 'Deribit testnet'}</div>
                <div class="pos-meta">
                  ${auth.status === 'ok' ? 'Connected' : auth.status === 'error' ? 'Not connected' : 'Connecting…'} · key ${mask(auth.clientId)}
                </div>
              </div>
              <span class=${`live-dot ${auth.status === 'ok' ? 'is-live' : ''}`}></span>
            </div>
            ${auth.status === 'error'
              ? html`<div class="note bad" style="margin-top:12px"><${Icon} name="alert" size=${18} /><span>${auth.error}</span></div>
                  <div class="sheet-foot row-2" style="padding:12px 0 0">
                    <${Button} kind="ghost" size="sm" onClick=${retryAuth}>Try again<//>
                    <${Button} kind="primary" size="sm" onClick=${() => openSheet({ type: 'connect' })}>Update key<//>
                  </div>`
              : null}
          </div>

          <div class="card rise" style="--i:2">
            <${Line} label="Account value" hint=${acct && acct.cross ? 'All collateral, in USD' : undefined}>${acct ? html`<${Money} value=${acct.value} />` : html`<${Skeleton} w=${80} />`}<//>
            <${Line} label="Cash balance" hint="USDC">${acct ? html`<${Money} value=${acct.cash} />` : html`<${Skeleton} w=${80} />`}<//>
            <${Line} label="Free margin">${acct ? html`<${Money} value=${acct.free} />` : html`<${Skeleton} w=${80} />`}<//>
            <${Line} label="Margin in use">${acct ? html`<${Money} value=${acct.initialMargin} />` : html`<${Skeleton} w=${80} />`}<//>
            <${Line} label="Maintenance margin" hint="Positions are liquidated if the margin balance falls to this">
              ${acct ? html`<${Money} value=${acct.maintenanceMargin} />` : html`<${Skeleton} w=${80} />`}
            <//>
            ${acct && acct.model ? html`<${Line} label="Margin model">${MODELS[acct.model] || acct.model.replace(/_/g, ' ')}<//>` : null}
          </div>`}

    <div class="card rise" style="--i:3;margin-top:12px">
      <button type="button" class="order-row" style="width:100%;text-align:left" role="switch" aria-checked=${hideBalances} onClick=${() => setPrefs({ hideBalances: !hideBalances })}>
        <div class="grow"><strong>Hide balances</strong><small>Mask dollar amounts on screen</small></div>
        <span class=${`tag ${hideBalances ? 'warn' : ''}`}>${hideBalances ? 'On' : 'Off'}</span>
      </button>
      <a class="order-row" style="text-decoration:none" href=${SITE} target="_blank" rel="noopener noreferrer">
        <div class="grow"><strong>Open Deribit testnet</strong><small>Add test funds or change margin settings there</small></div>
        <${Icon} name="external" size=${18} cls="tone-flat" />
      </a>
      <a class="order-row" style="text-decoration:none" href=${API_PAGE} target="_blank" rel="noopener noreferrer">
        <div class="grow"><strong>Manage API keys</strong><small>On test.deribit.com</small></div>
        <${Icon} name="external" size=${18} cls="tone-flat" />
      </a>
    </div>

    ${connected
      ? html`<div style="padding:16px 18px 0">
          ${confirming
            ? html`<div class="sheet-foot row-2" style="padding:0">
                <${Button} kind="ghost" onClick=${() => setConfirming(false)}>Keep connected<//>
                <${Button}
                  kind="danger"
                  onClick=${() => {
                    disconnect();
                    setConfirming(false);
                    toast('Disconnected', { detail: 'The API key was removed from this browser.' });
                  }}
                >
                  Remove key
                <//>
              </div>`
            : html`<${Button} kind="ghost" cls="btn-block" onClick=${() => setConfirming(true)}><${Icon} name="logout" size=${18} /> Disconnect<//>`}
        </div>`
      : null}

    <p class="about" style="padding-top:22px">
      Punt talks only to the Deribit test network, where balances are play money and prices are not real market prices. It is a practice tool, not financial advice, and it is not affiliated with Deribit.
    </p>
  </main>`;
}
