# Listing Radar

Compares what Coinbase's three venues (Coinbase Spot, Deribit, Coinbase Derivatives Exchange), Kraken, OKX, Binance,
Bybit, Robinhood, Hyperliquid and Lighter list, by
underlying, across spot, perpetuals, dated futures and options, and across crypto, stocks and indices, commodities,
FX and stablecoins. It shows new listings, the largest gaps and how long they have been open, how new listings are
trading, and how much volume each venue misses on underlyings it does not offer. A research layer adds crypto ETFs,
leveraged ETFs, broker access and the major CFD and spread-betting providers.

## Run it

```
python3 -m collector.run            # collect, analyse, write site/data.json and data/ALERT.txt
cd site && python3 -m http.server   # open http://localhost:8000
```

Python 3.10+ standard library only. A run takes about three minutes; the first run spends longer filling the
listing-date cache (`--date-budget N` caps lookups per venue per run, `--skip-dates` skips them). After changing
how listings are counted, run once with `--rebaseline` so the recount is not reported as new listings.

The collector needs outbound HTTPS to: `data-api.binance.vision`, `www.okx.com`, `api.kraken.com`,
`futures.kraken.com`, `api.coinbase.com`, `api.exchange.coinbase.com`, `www.deribit.com`, `api.hyperliquid.xyz`,
`mainnet.zklighter.elliot.ai`, `nummus.robinhood.com`, `api.robinhood.com`, `api.coingecko.com`.

## Layout

| Path | What it is |
|---|---|
| `collector/venues.py` | One fetcher per venue, returning raw instruments with volume, open interest and listing date |
| `collector/normalize.py` | Canonical asset class and ticker (handles 1000PEPE, xStocks suffixes, BB the coin vs BB the stock) |
| `collector/enrich.py` | Listing dates the bulk endpoints omit (first trade or first candle), Robinhood equities and options |
| `collector/analyze.py` | Gaps, missed volume, listing outcomes, run-to-run changes |
| `collector/tradfi.py` | Shapes the research files for the page |
| `collector/run.py` | Orchestrates a run |
| `research/*.json` | Dated desk research with sources: ETFs, CFD providers, venue product matrix |
| `data/ledger.json` | Listing-date cache and the first day each listing was seen |
| `data/history.json` | One summary point per day, for trend lines |
| `data/alerts_log.json`, `data/ALERT.txt` | What changed between runs; the text is what the alert sends |
| `site/index.html`, `site/data.json` | The dashboard: one static page plus one data file |
| `config.json` | Home venues and the products each is judged on, alert volume threshold, new-listing window |

## Where each number comes from

- **OKX, Kraken, Coinbase, Deribit, Hyperliquid, Lighter, Robinhood crypto, Binance spot**: the venue's own public API.
- **Binance futures, Bybit spot and derivatives**: CoinGecko's mirror of those venues' tickers. Both venues refuse
  API calls from US-hosted machines, which is where the collector runs. No listing dates are available this way.
- **Binance and Bybit option underlyings**: the research matrix (their option APIs are blocked for the same reason).
- **Coinbase spot volume**: a USDC pair that is an alias of the USD order book reports the same volume as the USD
  pair; it is counted once, under USD.
- **Robinhood equities**: every stock, ETF or index ticker another venue trades is checked against Robinhood's
  instrument endpoint for tradability and an options chain. Robinhood publishes no volumes.
- **Coinbase is three venues**, each compared on its own: Coinbase Spot (`coinbase`, spot), Deribit (`deribit`,
  perps, futures, options; it also hosts the former Coinbase International perps) and Coinbase Derivatives Exchange
  (`cde`, CFTC-regulated futures and perp-style futures). A market on one does not close a gap on another.
- **Global spot volume and market cap**: CoinGecko, top 1,500 coins by volume.

## Definitions

- **Listed**: a venue lists an underlying in spot if it trades it as the base of a pair, or offers it as the other
  side of its pairs (EUR against USDC, USDC against BTC). The second kind counts as listed without volume, so a
  quote currency never reads as a gap. USDC/EUR and USDT/GBP count as EUR and GBP markets written the other way round.
- **Pair and settlement breakdown**: each listing keeps its spot volume by quote currency and its derivatives volume by
  the currency contracts are margined and settled in (USDT, USDC, the coin itself for inverse contracts, USD on Kraken
  multi-collateral and CDE, the dex's collateral token on Hyperliquid).

- **Gap**: an underlying at least one other tracked venue lists in a product and the chosen venue does not.
- **Gap age**: days since the earliest listing date another venue publishes for that product. Blank when no venue
  listing it publishes a date.
- **Missed volume**: 24h volume other tracked venues did on those underlyings in that product. Its share is against
  the 24h volume of all tracked venues in that product.
- **Outcome of a listing**: compares the venue's share of tracked volume in that market with its median share across
  markets it shares with others, and its rank among its own markets. Hit: 1.5x the usual share or top quartile.
  Solid: 0.75x or top half. Slow: 0.25x or top three quarters. Flop: below that, or under $10k a day.
- **New listing**: dated by the venue where it publishes a date; otherwise by the first run that saw it. The first
  run is a baseline and marks nothing as new.

## Alerts

Each run diffs today's listings against the previous `site/data.json`. `data/ALERT.txt` holds the summary: relevant
new listings (a home venue listed it, a competitor listed something home venues lack, a first-ever underlying, any
non-crypto market, or volume over the threshold), removals, and the current top gaps for each home venue in the
products it is in business to list (Coinbase Spot: spot; Deribit: perps, futures, options; CDE: perps, futures). A venue
that fails to fetch keeps its previous listings, flagged stale, so an outage never reads as a mass delisting.

Two daily Claude scheduled tasks deliver it. The first runs the collector, commits the snapshot to this branch and
republishes the dashboard. The second starts half an hour later in a fresh session, reads the committed
`data/ALERT.txt` and reports it; that task's push and email notifications are the alert. Markets with a listing date
older than `new_listing_max_age_days` are never reported as new, and a thinly traded market that was already counted
stays counted until the venue removes it.

## Known limits

- Tickers are matched by symbol and price. Two different coins sharing a ticker on different venues count as one.
- Binance futures, Bybit and Robinhood publish no listing dates here, so gaps only they could date show no age.
- Robinhood futures, EU perps and tokenized stocks, Coinbase equities and Bybit TradFi are not in any public API;
  they appear in the research matrix only.
- The research layer was compiled from web-search extracts on its stated date. Counts and financial figures are
  indicative; follow the source links before relying on them.
