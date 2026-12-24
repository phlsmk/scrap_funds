# Punt

A one-thumb web app for trading **USDC-margined linear perpetuals** on the
**Deribit test network**. Test funds only: the app has no setting that can point
it at the real exchange.

Punt is its own design (name, colours, type, components). It follows the
conventions of consumer trading apps — big numbers, a scrub-able chart, a
keypad ticket, slide to confirm — without copying any particular product.

## What it does

- **Markets** — every active `*_USDC-PERPETUAL` on the testnet (crypto, stocks,
  commodities, pre-IPO), with search, categories, a watchlist, movers and
  sorting. Prices refresh every few seconds.
- **Market page** — live mark price (streamed over WebSocket, with a polling
  fallback), a line chart you can press and drag across (1H to 1Y), your
  position and open orders in that market, and stats.
- **Trade ticket** — type a dollar size on the keypad, pick Long or Short,
  Market or Limit, and slide to send. Shows the margin Deribit will ask for and
  the estimated fee.
- **Positions** — profit and loss since entry, a rough liquidation level, close
  all or part, and take-profit / stop-loss orders that fire on the mark price.
- **Activity** — your fills with price, fee and realised profit or loss.
- **Account** — balances, margin model, hide-balances switch, disconnect.

Inverse (coin-margined) perpetuals and dated futures are deliberately left out.

## Run it

There is no build step. Serve the folder with any static file server and open
it on a phone-sized screen:

```sh
npm start            # serves http://127.0.0.1:8080
# or: python3 -m http.server 8080
```

It can be hosted as-is on any static host (the repository root is the site),
but give it an origin of its own: the API key is kept in `localStorage`, which
is shared by everything served from the same origin. On GitHub Pages that means
every project site under `<user>.github.io`, so use a custom domain or an
account whose only Pages site is Punt. Add it to a phone's home screen to run
it full screen.

## Connect a testnet account

Browsing markets and charts needs no account. To trade:

1. Sign up at <https://test.deribit.com> (separate from any real Deribit
   account).
2. In the account menu at the top right choose **API**, press **Add new key**
   and pick a Deribit-generated key.
3. Give it **Account: read** and **Trade: read_write**; leave the rest on none.
4. In Punt, tap **Connect account** and paste the Client ID and Client Secret.

USDC perps are backed by test USDC in the account, or by your other test coins
once cross-collateral margin is switched on at Deribit.

The key is kept in this browser's `localStorage` and is sent only to
`test.deribit.com`. Never commit a key to this repository.

## How it is put together

```
index.html              page shell
css/app.css             design tokens and components
js/app.js               tabs, market page layer, sheets
js/lib/api.js           Deribit JSON-RPC client (testnet host is hard-coded)
js/lib/store.js         state, polling loops, router, order actions
js/lib/stream.js        WebSocket ticker with REST fallback
js/lib/format.js        number formatting and step/tick rounding
js/lib/meta.js          market names, categories, generated badges
js/ui/                  icons, buttons, chart, sheets, keypad, slide-to-confirm
js/screens/             markets, market, ticket, position, portfolio, account
js/vendor/preact-htm.js Preact + htm, vendored (see js/vendor/README.md)
fonts/                  Bricolage Grotesque, self-hosted (SIL OFL, see fonts/OFL.txt)
tests/                  unit tests and browser tests against a mock exchange
```

Notes on behaviour that follows Deribit's rules:

- Order `amount` is in base-coin units on the instrument's `min_trade_amount`
  grid; dollar sizes are floored onto it, so an order is never larger than
  what was typed.
- Profit and loss uses `total_profit_loss` (since entry). The liquidation level
  is an estimate computed in the app, because Deribit no longer reports one.
- Take-profit and stop-loss are reduce-only `take_market` / `stop_market`
  orders triggered by the mark price. When a position is gone, the app cancels
  the leftovers it placed.
- If the connection drops while an order is being sent, the app says the
  outcome is unknown instead of guessing.

## Tests

```sh
npm test             # everything
npm run test:unit    # pure logic under node
npm run test:e2e     # browser flows against tests/mock-exchange.cjs (needs Playwright)
```

## Disclaimer

A practice tool. Testnet prices are not real market prices, nothing here is
financial advice, and Punt is not affiliated with Deribit.
