"""Listing dates the bulk endpoints do not carry, cached forever in the ledger, plus Robinhood equities."""
import time

from .http import get_json
from .venues import HL


def _pick_raw(a, prefer=None):
    return a["raw"][0] if a["raw"] else None


def _binance(a):
    sym = _pick_raw(a)
    r = get_json(f"https://data-api.binance.vision/api/v3/klines?symbol={sym}&interval=1d&startTime=0&limit=1", min_gap=0.12)
    return int(r[0][0]) if r else 0


def _kraken(a):
    pair = _pick_raw(a, ("USD", "EUR", "USDT"))
    url = f"https://api.kraken.com/0/public/Trades?pair={pair}&since=0&count=1"
    r = get_json(url, min_gap=1.15)
    if r.get("error"):  # tokenized stocks live in their own asset class
        r = get_json(url + "&asset_class=tokenized_asset", min_gap=1.15)
    rows = next(iter(v for k, v in (r.get("result") or {}).items() if k != "last"), [])
    return int(float(rows[0][2]) * 1000) if rows else 0


def _hyperliquid(a):
    coin = a["raw"][0]
    r = get_json(HL, {"type": "candleSnapshot", "req": {"coin": coin, "interval": "1w", "startTime": 0,
                                                       "endTime": int(time.time() * 1000)}}, min_gap=0.55)
    return int(r[0]["t"]) if r else 0


def _coinbase(a):
    pid = _pick_raw(a, ("-USD", "-USDC", "-USDT"))
    r = get_json(f"https://api.exchange.coinbase.com/products/{pid}/trades?after=2&limit=1", min_gap=0.15)
    return int(time.mktime(time.strptime(r[0]["time"][:19], "%Y-%m-%dT%H:%M:%S")) * 1000) if r else 0


LOOKUPS = {("binance", "spot"): _binance, ("kraken", "spot"): _kraken, ("hyperliquid", "perp"): _hyperliquid,
           ("hyperliquid", "spot"): _hyperliquid, ("coinbase", "spot"): _coinbase}


def listing_dates(listings, ledger, budget=250, deadline=None, log=print):
    """Fill a['listed'] from the ledger; look up at most `budget` missing dates per venue-product, biggest first."""
    cache = ledger.setdefault("listed", {})
    todo = {}
    for key, a in listings.items():
        k = "|".join(key)
        if a["listed"]:
            continue
        if cache.get(k):
            a["listed"] = cache[k]
        elif k not in cache and (a["v"], a["p"]) in LOOKUPS and a["src"] == "api" and a["raw"]:
            todo.setdefault((a["v"], a["p"]), []).append((k, a))
    for vp, items in todo.items():
        items.sort(key=lambda x: -(x[1]["vol"] or 0))
        done = fails = 0
        for k, a in items[:budget]:
            if deadline and time.time() > deadline:
                break
            try:
                ts = LOOKUPS[vp](a)
                cache[k] = ts  # 0 = looked up, nothing found
                if ts:
                    a["listed"] = ts
                done += 1
            except Exception as e:
                fails += 1
                if fails > 12:
                    break
        log(f"  listing dates {vp[0]} {vp[1]}: looked up {done}, failed {fails}, still missing {max(0, len(items) - done)}")


def reclassify_equities(listings, cg_by_sym, ledger, today, budget=80, log=print):
    """Binance and Bybit list perps on leveraged single-stock ETFs (DAMD, ANUU) that CoinGecko mirrors with no asset
    label. A ticker CoinGecko maps to no coin, that is no traded coin's symbol and that is a tradable US equity or
    ETF on Robinhood, is a stock market, not a crypto one."""
    cache = ledger.setdefault("rhx", {})
    cand = sorted({k[3] for k, a in listings.items() if k[2] == "crypto" and a["src"] == "coingecko" and not a["name"]
                   and k[3] not in cg_by_sym and len(k[3]) >= 3 and k[3].isalnum()})
    n = 0
    for t in cand:
        c = cache.get(t)
        if c and (c.get("eq") or today - c.get("d", 0) < 14):
            continue
        if n >= budget:
            break
        try:
            r = get_json(f"https://api.robinhood.com/instruments/?symbol={t}", min_gap=0.2).get("results") or []
            hit = next((x for x in r if x.get("tradeable") and x.get("state") == "active" and x.get("type") in ("etp", "stock", "adr")), None)
            cache[t] = {"eq": 1 if hit else 0, "d": today}
            n += 1
        except Exception:
            pass
    moved = 0
    for key in [k for k in listings if k[2] == "crypto" and k[3] in cand and (cache.get(k[3]) or {}).get("eq")]:
        a = listings.pop(key)
        a["cls"] = "stock"
        new = (key[0], key[1], "stock", key[3])
        if new not in listings:
            listings[new] = a
            moved += 1
    if n or moved:
        log(f"  unlabelled tickers: checked {n}, moved {moved} listings to stocks")


def robinhood_equities(listings, ledger, today, budget=600, log=print):
    """Robinhood lists the US equity universe; confirm each stock/ETF ticker other venues trade, and whether it has options."""
    cache = ledger.setdefault("rh", {})
    tickers = sorted({key[3] for key in listings if key[2] == "stock"})
    n = 0
    for t in tickers:
        c = cache.get(t)
        if c and (c.get("tr") or today - c.get("d", 0) < 14):
            continue
        if n >= budget or not t.replace("-", "").isalnum() or "+" in t:
            continue
        try:
            r = get_json(f"https://api.robinhood.com/instruments/?symbol={t}", min_gap=0.2).get("results") or []
            hit = next((x for x in r if x.get("tradeable") and x.get("state") == "active"), None)
            cache[t] = {"tr": 1 if hit else 0, "op": 1 if hit and hit.get("tradable_chain_id") else 0,
                        "n": (hit or {}).get("simple_name") or (hit or {}).get("name"), "ty": (hit or {}).get("type"), "d": today}
            n += 1
        except Exception:
            cache[t] = {"tr": 0, "op": 0, "d": today, "err": 1}
    names = {}
    for t in tickers:
        c = cache.get(t) or {}
        if c.get("tr"):
            for p in ("spot",) + (("option",) if c.get("op") else ()):
                listings[("robinhood", p, "stock", t)] = dict(v="robinhood", p=p, cls="stock", t=t, vol=None, oi=None,
                                                              listed=None, n=1, px=None, raw=[t], src="api", name=c.get("n"))
            if c.get("n"):
                names[t] = c["n"]
    log(f"  robinhood equities: checked {n} new tickers, {sum(1 for t in tickers if (cache.get(t) or {}).get('tr'))} of {len(tickers)} tradable")
    return names
