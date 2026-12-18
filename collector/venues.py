"""Venue fetchers. Each returns a list of raw instrument dicts:

  v      venue id
  p      product: spot | perp | future | option
  raw    venue symbol
  t      base ticker as the venue writes it
  hint   asset-class hint from venue metadata (crypto|stock|commodity|fx|stable) or None
  ctx    True when the market lives in a TradFi-only context (e.g. a HIP-3 equities dex)
  q      quote / settlement currency
  vol    24h volume in USD (None when the venue does not publish one)
  oi     open interest in USD (derivatives, when published)
  listed listing time in epoch ms when the venue publishes it, else None
  px     last price in USD (used to tell same-ticker assets apart)
  name   display name when available
  src    'api' (venue's own API) or 'coingecko'
"""
import time

from .http import get_json

FIAT = {"USD", "EUR", "GBP", "JPY", "AUD", "CAD", "CHF", "TRY", "BRL", "ARS", "MXN", "PLN", "SGD", "AED",
        "KRW", "NZD", "ZAR", "UAH", "RON", "CZK", "COP", "IDR", "HKD", "INR", "SEK", "NOK", "DKK", "CNH"}
USD_LIKE = {"USD", "USDT", "USDC", "FDUSD", "TUSD", "USDP", "DAI", "PYUSD", "USDE", "USDS", "USD1", "RLUSD",
            "USDG", "USDD", "BUSD", "USDH", "USDT0", "USDQ", "USDR", "BFUSD", "USDTB", "XUSD", "U", "USDB"}


def f(x, d=0.0):
    try:
        return float(x)
    except (TypeError, ValueError):
        return d


class Rates:
    """USD value of one unit of a quote currency."""

    def __init__(self):
        r = get_json("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,binancecoin,solana,ripple,dogecoin,tron"
                     "&vs_currencies=usd,eur,gbp,try,brl,aud,cad,chf,jpy,pln,sgd,aed,krw,mxn,ars,zar,uah,ron,czk,cop,idr,hkd,nzd,inr,sek,nok,dkk",
                     min_gap=7)
        btc = r["bitcoin"]
        self.usd = {k.upper(): btc["usd"] / v for k, v in btc.items() if v}
        self.usd.update({"BTC": btc["usd"], "XBT": btc["usd"], "ETH": r["ethereum"]["usd"], "BNB": r["binancecoin"]["usd"],
                         "SOL": r["solana"]["usd"], "XRP": r["ripple"]["usd"], "DOGE": r["dogecoin"]["usd"],
                         "TRX": r["tron"]["usd"], "EURC": self.usd.get("EUR", 1.08), "EURR": self.usd.get("EUR", 1.08),
                         "EURI": self.usd.get("EUR", 1.08), "AEUR": self.usd.get("EUR", 1.08), "EURQ": self.usd.get("EUR", 1.08)})

    def __call__(self, ccy):
        c = (ccy or "").upper()
        if c in USD_LIKE:
            return 1.0
        return self.usd.get(c)


def rec(v, p, raw, t, q=None, vol=None, oi=None, listed=None, px=None, hint=None, ctx=False, name=None, src="api", settle=None):
    """q is the quote currency of a spot pair; settle is the currency a derivative is margined and settled in."""
    return dict(v=v, p=p, raw=raw, t=t, q=q, vol=vol, oi=oi, listed=listed, px=px, hint=hint, ctx=ctx, name=name, src=src,
                settle=settle)


# ---------------------------------------------------------------- Binance
def binance(rates):
    out = []
    info = get_json("https://data-api.binance.vision/api/v3/exchangeInfo")
    tick = {x["symbol"]: x for x in get_json("https://data-api.binance.vision/api/v3/ticker/24hr")}
    for s in info["symbols"]:
        if s["status"] != "TRADING":
            continue
        tk = tick.get(s["symbol"], {})
        r = rates(s["quoteAsset"])
        vol = f(tk.get("quoteVolume")) * r if r else None
        px = f(tk.get("lastPrice")) * r if r else None
        out.append(rec("binance", "spot", s["symbol"], s["baseAsset"], s["quoteAsset"], vol, px=px))
    # Futures and options APIs are geo-blocked from US-hosted runners; CoinGecko mirrors the futures tickers.
    out += _cg_derivs("binance", "binance_futures")
    return out


CG_COMMODITY = {"gold", "silver", "platinum", "palladium", "copper", "natural-gas", "aluminium", "nickel", "zinc"}


def _cg_derivs(venue, cg_id):
    d = get_json(f"https://api.coingecko.com/api/v3/derivatives/exchanges/{cg_id}?include_tickers=unexpired", min_gap=7)
    out = []
    for x in d.get("tickers", []):
        rwa = x.get("rwa_id")
        hint = None
        if rwa:
            hint = "commodity" if rwa.endswith("-futures") or rwa in CG_COMMODITY else "stock"
        cv = x.get("converted_volume") or {}
        cl = x.get("converted_last") or {}
        out.append(rec(venue, "perp" if x.get("contract_type") == "perpetual" else "future", x["symbol"], x["base"],
                       x.get("target"), f(cv.get("usd"), None), f(x.get("open_interest_usd"), None), px=f(cl.get("usd"), None),
                       hint=hint, name=(rwa or x.get("coin_id")), src="coingecko",
                       settle=(x.get("target") if x.get("target") not in (None, "", "USD") else x["base"])))
        if not rwa and not x.get("coin_id"):
            out[-1]["uncat"] = True  # CoinGecko has matched the contract to neither a coin nor a real-world asset
    return out


# ---------------------------------------------------------------- Bybit (via CoinGecko; Bybit's API geo-blocks US hosts)
def bybit(rates, spot_pages=9, passes=2):
    out = _cg_derivs("bybit", "bybit")
    # CoinGecko pages the tickers by volume, which moves while the pages are being read: a pair that crosses a page
    # boundary between two requests is skipped and another comes twice. Read the pages twice and keep each pair once.
    got = set()
    for _ in range(passes):
        for page in range(1, spot_pages + 1):
            try:
                d = get_json(f"https://api.coingecko.com/api/v3/exchanges/bybit_spot/tickers?page={page}&order=volume_desc", min_gap=7, retries=5)
            except Exception:
                break
            rows = d.get("tickers", [])
            for x in rows:
                if (x["base"], x["target"]) in got:
                    continue
                got.add((x["base"], x["target"]))
                cid = x.get("coin_id") or ""
                hint = "stock" if cid.endswith("-xstock") or "tokenized-stock" in cid or cid.endswith("-ondo-tokenized") else None
                cv = x.get("converted_volume") or {}
                cl = x.get("converted_last") or {}
                out.append(rec("bybit", "spot", x["base"] + x["target"], x["base"], x["target"], f(cv.get("usd"), None),
                               px=f(cl.get("usd"), None), hint=hint, name=cid, src="coingecko"))
            if len(rows) < 100:
                break
    return out


# ---------------------------------------------------------------- OKX
OKX_CAT = {"1": None, "3": "stock", "4": "commodity", "5": "fx", "6": "stock"}


def okx(rates):
    out = []
    base = "https://www.okx.com/api/v5"
    for it, prod in (("SPOT", "spot"), ("SWAP", "perp"), ("FUTURES", "future")):
        ins = get_json(f"{base}/public/instruments?instType={it}")["data"]
        tick = {x["instId"]: x for x in get_json(f"{base}/market/tickers?instType={it}")["data"]}
        for s in ins:
            if s.get("state") not in ("live", "preopen"):
                continue
            tk = tick.get(s["instId"], {})
            last = f(tk.get("last"))
            if it == "SPOT":
                b, q = s["baseCcy"], s["quoteCcy"]
                r = rates(q)
                vol = f(tk.get("volCcy24h")) * r if r else None
                px = last * r if r else None
            else:
                fam = (s.get("instFamily") or s.get("uly") or s["instId"]).replace("_UM", "")
                b, q = fam.split("-")[0], s.get("settleCcy") or fam.split("-")[1]
                # volCcy24h on derivatives is in base-coin units
                vol = f(tk.get("volCcy24h")) * last if last else None
                px = last or None
            hint = OKX_CAT.get(s.get("instCategory"))
            if hint == "stock" and it == "SPOT" and b.startswith("X") and len(b) > 2:
                b = b[1:]  # tokenized-stock spot tickers carry an X prefix
            out.append(rec("okx", prod, s["instId"], b, q, vol, listed=int(s["listTime"]) if s.get("listTime") else None,
                           px=px, hint=hint, settle=None if it == "SPOT" else q))
            if it != "SPOT" and not s.get("instCategory"):
                out[-1]["uncat"] = True  # pre-open contracts are published before OKX fills in their category
    try:
        ulys = get_json(f"{base}/public/underlying?instType=OPTION")["data"][0]
    except Exception:
        ulys = []
    spot_px = {r["t"]: r["px"] for r in out if r["p"] == "spot" and r["q"] == "USDT" and r["px"]}
    for u in ulys:
        b = u.split("-")[0]
        try:
            tk = get_json(f"{base}/market/tickers?instType=OPTION&instFamily={u}")["data"]
            ins = get_json(f"{base}/public/instruments?instType=OPTION&instFamily={u}")["data"]
        except Exception:
            tk, ins = [], []
        px = spot_px.get(b)
        # option volCcy24h is in base-coin units; notional uses the underlying price
        vol = sum(f(x.get("volCcy24h")) for x in tk) * px if px else None
        hint = "commodity" if b in ("XAU", "XAG") else None
        out.append(rec("okx", "option", u, b, "USD", vol, px=px, hint=hint,
                       listed=None, settle=b))
    return out


# ---------------------------------------------------------------- Kraken
KR_CAT = {"xStocks": "stock", "Equities": "stock", "Pre-IPO": "stock", "Indices": "stock", "Commodities": "commodity",
          "Forex": "fx"}


def _kr_asset(a):
    a = {"XXBT": "BTC", "XBT": "BTC", "XXDG": "DOGE", "XDG": "DOGE", "XETH": "ETH", "XXRP": "XRP", "XLTC": "LTC",
         "XXLM": "XLM", "XETC": "ETC", "XXMR": "XMR", "XZEC": "ZEC", "XREP": "REP", "XMLN": "MLN",
         "ZUSD": "USD", "ZEUR": "EUR", "ZGBP": "GBP", "ZJPY": "JPY", "ZCAD": "CAD", "ZAUD": "AUD"}.get(a, a)
    return a


def kraken(rates):
    out = []
    for cls in (None, "tokenized_asset"):
        suffix = f"?aclass_base={cls}" if cls else ""
        pairs = get_json("https://api.kraken.com/0/public/AssetPairs" + suffix).get("result") or {}
        tick = get_json("https://api.kraken.com/0/public/Ticker" + (f"?asset_class={cls}" if cls else "")).get("result") or {}
        for k, s in pairs.items():
            if s.get("status") not in ("online", "post_only", "limit_only"):
                continue
            ws = s.get("wsname") or ""
            b, q = (ws.split("/") + [""])[:2] if "/" in ws else (_kr_asset(s["base"]), _kr_asset(s["quote"]))
            b, q = _kr_asset(b), _kr_asset(q)
            hint = None
            if cls:
                if b.endswith("SPV"):
                    continue  # SPV share class mirrors the xStock line
                hint = "stock"
                b = b[:-1] if b.endswith("x") else b
                b = b.replace(".", "")
            tk = tick.get(k, {})
            r = rates(q)
            vwap, v24, last = f((tk.get("p") or [0, 0])[1]), f((tk.get("v") or [0, 0])[1]), f((tk.get("c") or [0])[0])
            out.append(rec("kraken", "spot", k, b, q, v24 * vwap * r if r else None, px=last * r if r else None, hint=hint))
    ins = get_json("https://futures.kraken.com/derivatives/api/v3/instruments")["instruments"]
    tick = {x["symbol"]: x for x in get_json("https://futures.kraken.com/derivatives/api/v3/tickers")["tickers"]}
    for s in ins:
        if not s.get("tradeable"):
            continue
        sym = s["symbol"]
        tk = tick.get(sym, {})
        b = _kr_asset(s.get("base") or (tk.get("pair") or "").split(":")[0] or sym)
        cat = s.get("category")
        hint = KR_CAT.get(cat)
        if cat == "Stablecoin":
            hint = "commodity" if b in ("PAXG", "XAUT") else "stable"
        if hint == "stock" and b.endswith("x"):
            b = b[:-1]
        prod = "perp" if sym.startswith(("PF_", "PI_")) else "future"
        listed = None
        if s.get("openingDate"):
            listed = int(time.mktime(time.strptime(s["openingDate"][:19], "%Y-%m-%dT%H:%M:%S")) * 1000)
        mark = f(tk.get("markPrice"))
        out.append(rec("kraken", prod, sym, b, s.get("quote") or "USD", f(tk.get("volumeQuote"), None),
                       f(tk.get("openInterest")) * mark if mark else None, listed, mark or None, hint, name=cat,
                       settle=b if sym.startswith(("PI_", "FI_")) else "USD"))
    return out


# ---------------------------------------------------------------- Coinbase (US spot + CFTC-regulated futures)
CB_ROOT = {"CDEGLD": ("XAU", "commodity"), "CDESIL": ("XAG", "commodity"), "CDEOIL": ("WTI", "commodity"),
           "CDEPT": ("XPT", "commodity"), "CDECU": ("COPPER", "commodity"), "CDENGS": ("NATGAS", "commodity"),
           "CDETEK": ("NAS100", "stock"), "CDEUS5": ("SP500", "stock"), "CDEAI": ("AI-INDEX", "stock"),
           "CDECHN": ("CHINA-INDEX", "stock"), "CDEDEF": ("DEFENSE-INDEX", "stock"), "CDEMC": ("MAG7+CRYPTO", "stock")}
CB_TYPE = {"FUTURES_ASSET_TYPE_METALS": "commodity", "FUTURES_ASSET_TYPE_ENERGY": "commodity",
           "FUTURES_ASSET_TYPE_STOCKS": "stock", "FUTURES_ASSET_TYPE_CRYPTO": None}


def _iso_ms(s):
    if not s or s.startswith("2023-01-01"):
        return None  # placeholder date carried by products that predate the Advanced Trade API
    try:
        return int(time.mktime(time.strptime(s[:19], "%Y-%m-%dT%H:%M:%S")) * 1000)
    except Exception:
        return None


def coinbase(rates):
    out = []
    base = "https://api.coinbase.com/api/v3/brokerage/market/products"
    for s in get_json(base + "?product_type=SPOT&limit=2000")["products"]:
        if s.get("status") != "online" or s.get("is_disabled") or s.get("view_only") or s.get("trading_disabled"):
            continue
        q = s["quote_currency_id"]
        r = rates(q)
        # BTC-USDC is the BTC-USD order book under another name and reports the same volume; count it once
        alias = bool(s.get("alias"))
        out.append(rec("coinbase", "spot", s["product_id"], s["base_currency_id"], q,
                       None if alias else (f(s.get("approximate_quote_24h_volume")) * r if r else None),
                       listed=_iso_ms(s["new_at"]) if s.get("new_at") else None,
                       px=f(s.get("price")) * r if r else None, name=s.get("base_name")))
        out[-1]["alias"] = alias
    return out


def cde(rates):
    """Coinbase Derivatives Exchange (CFTC-regulated futures and perp-style futures), a separate venue from Coinbase spot."""
    out = []
    base = "https://api.coinbase.com/api/v3/brokerage/market/products"
    for s in get_json(base + "?product_type=FUTURE&limit=2000")["products"]:
        d = s.get("future_product_details") or {}
        if s.get("product_venue") != "FCM" or s.get("is_disabled") or s.get("trading_disabled"):
            continue
        root = d.get("contract_root_unit") or ""
        t, hint = CB_ROOT.get(root, (root, CB_TYPE.get(d.get("futures_asset_type"))))
        if root not in CB_ROOT and hint and root.startswith("CDE") and len(root) > 3:
            t = root[3:]  # non-crypto roots carry the exchange prefix: CDEMU is the Micron contract
        perp = "perp" in (d.get("group_description") or "").lower() or "perp" in (s.get("display_name") or "").lower()
        out.append(rec("cde", "perp" if perp else "future", s["product_id"], t, "USD",
                       f(s.get("approximate_quote_24h_volume"), None),
                       listed=_iso_ms(s["new_at"]) if s.get("new_at") else None, px=None, hint=hint,
                       name=d.get("group_description"), settle="USD"))
    return out


# ---------------------------------------------------------------- Deribit (Coinbase-owned; hosts the former Coinbase International perps)
DRB_TYPE = {"crypto": None, "equity": "stock", "equity_etf": "stock", "preipo": "stock", "commodity": "commodity",
            "crypto_index": None, "fx": "fx", "equity_index": "stock"}


def deribit(rates):
    out = []
    base = "https://www.deribit.com/api/v2/public"
    ins = get_json(f"{base}/get_instruments?currency=any&expired=false")["result"]
    meta = {i["instrument_name"]: i for i in ins}
    currencies = sorted({i.get("settlement_currency") or i.get("quote_currency") for i in ins if i.get("is_active")} |
                        {i.get("quote_currency") for i in ins if i["kind"] == "spot"} | {"BTC", "ETH", "USDC", "USDT"})
    summ = {}
    for cur in currencies:
        if not cur:
            continue
        for kind in ("future", "option", "spot"):
            try:
                for x in get_json(f"{base}/get_book_summary_by_currency?currency={cur}&kind={kind}")["result"]:
                    summ[x["instrument_name"]] = x
            except Exception:
                pass
    for name, i in meta.items():
        if not i.get("is_active") or i["kind"] not in ("future", "option", "spot"):
            continue
        s = summ.get(name, {})
        b = i["base_currency"]
        hint = DRB_TYPE.get(i.get("underlying_type"))
        if i["kind"] == "option":
            prod = "option"
            vol = f(s.get("volume")) * f(s.get("underlying_price")) or f(s.get("volume_notional"))
            oi = f(s.get("open_interest")) * f(s.get("underlying_price"))
            px = f(s.get("underlying_price")) or None
        else:
            prod = "spot" if i["kind"] == "spot" else ("perp" if i.get("settlement_period") == "perpetual" else "future")
            vol = f(s.get("volume_usd"), None)
            px = f(s.get("mark_price") or s.get("last")) or None
            if i.get("quote_currency") in ("BTC", "ETH") and px and rates(i["quote_currency"]):
                px *= rates(i["quote_currency"])
            # inverse contracts quote OI in USD, linear ones in base units
            raw_oi = f(s.get("open_interest"))
            oi = raw_oi if i.get("instrument_type") == "reversed" else (raw_oi * px if px else None)
            if prod == "spot":
                oi = None
        out.append(rec("deribit", prod, name, b, i.get("quote_currency") or i.get("settlement_currency"), vol, oi,
                       i.get("creation_timestamp"), px, hint, name=i.get("underlying_type"),
                       settle=None if prod == "spot" else (i.get("settlement_currency") or i.get("quote_currency"))))
    return out


# ---------------------------------------------------------------- Hyperliquid (core perps, HIP-3 builder dexs, spot)
HL = "https://api.hyperliquid.xyz/info"


def hyperliquid(rates):
    out = []
    spot_meta, spot_ctxs = get_json(HL, {"type": "spotMetaAndAssetCtxs"})
    tok_name = {t["index"]: t["name"] for t in spot_meta["tokens"]}
    dexs = [None] + [d["name"] for d in get_json(HL, {"type": "perpDexs"}) if d]
    for dx in dexs:
        body = {"type": "metaAndAssetCtxs"}
        if dx:
            body["dex"] = dx
        try:
            meta, ctxs = get_json(HL, body, min_gap=0.4)
        except Exception:
            continue
        for a, c in zip(meta["universe"], ctxs):
            if a.get("isDelisted"):
                continue
            t = a["name"].split(":")[-1]
            px = f(c.get("markPx")) or None
            out.append(rec("hyperliquid", "perp", a["name"], t, "USD", f(c.get("dayNtlVlm"), None),
                           f(c.get("openInterest")) * px if px else None, px=px, ctx=bool(dx),
                           name=("HIP-3 " + dx) if dx else "core", settle=tok_name.get(meta.get("collateralToken", 0), "USDC")))
    meta, ctxs = spot_meta, spot_ctxs
    tok = {t["index"]: t for t in meta["tokens"]}
    cx = {c.get("coin"): c for c in ctxs}
    for u in meta["universe"]:
        c = cx.get(u["name"], {})
        b, q = tok[u["tokens"][0]], tok[u["tokens"][1]]
        vol = f(c.get("dayNtlVlm"))
        thin = vol < 1000  # permissionless spot deploys with no trading; run.py only keeps ones already on the books
        full = b.get("fullName") or ""
        t, hint = b["name"], None
        if full.startswith("Unit ") and t.startswith("U"):
            t = t[1:]
            if t == "UUSPX":
                t = "SPX"
        elif full.startswith("EQX Tokenized "):
            t, hint = full.split()[-1], "stock"
        elif t.endswith("0") and t[:-1] in ("USDT", "AVAX", "CFX", "XPL", "LINK", "ENA"):
            t = t[:-1]
        out.append(rec("hyperliquid", "spot", u["name"], t, q["name"], vol, px=f(c.get("markPx")) or None, hint=hint,
                       name=full or None))
        out[-1]["thin"] = thin
    return out


# ---------------------------------------------------------------- Lighter
def lighter(rates):
    out = []
    d = get_json("https://mainnet.zklighter.elliot.ai/api/v1/orderBookDetails")
    for s in d.get("order_book_details", []):
        if s.get("status") != "active":
            continue
        px = f(s.get("mark_price") or s.get("last_trade_price")) or None
        out.append(rec("lighter", "perp", s["symbol"], s["symbol"], "USDC", f(s.get("daily_quote_token_volume"), None),
                       f(s.get("open_interest_usd"), None), int(s["created_at"]) if s.get("created_at") else None, px,
                       name="si%s" % s.get("strategy_index"), settle="USDC"))
    for s in d.get("spot_order_book_details", []):
        if s.get("status") != "active":
            continue
        b, q = s["symbol"].split("/")
        hint = None
        if b.startswith("rh") and b[2:].isupper():
            b, hint = b[2:], "stock"  # Robinhood-issued stock tokens
        out.append(rec("lighter", "spot", s["symbol"], b.upper() if b != "weETH" else "WEETH", q,
                       f(s.get("daily_quote_token_volume"), None),
                       listed=int(s["created_at"]) if s.get("created_at") else None,
                       px=f(s.get("last_trade_price")) or None, hint=hint))
    return out


# ---------------------------------------------------------------- Robinhood (crypto pairs; equities resolved per ticker in enrich.py)
def robinhood(rates):
    out = []
    url = "https://nummus.robinhood.com/currency_pairs/"
    while url:
        d = get_json(url)
        for s in d.get("results", []):
            if s.get("tradability") != "tradable":
                continue
            a = s["asset_currency"]
            out.append(rec("robinhood", "spot", s.get("symbol") or s.get("display_symbol"), a["code"],
                           s.get("quote_currency", {}).get("code", "USD"), None, name=a.get("name")))
        url = d.get("next")
    return out


VENUES = {"binance": binance, "bybit": bybit, "okx": okx, "kraken": kraken, "coinbase": coinbase, "cde": cde, "deribit": deribit,
          "hyperliquid": hyperliquid, "lighter": lighter, "robinhood": robinhood}
VENUE_LABEL = {"coinbase": "Coinbase Spot", "cde": "Coinbase CDE", "deribit": "Deribit", "kraken": "Kraken", "okx": "OKX", "binance": "Binance",
               "bybit": "Bybit", "robinhood": "Robinhood", "hyperliquid": "Hyperliquid", "lighter": "Lighter"}
