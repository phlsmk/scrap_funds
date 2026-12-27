"""Turn raw venue instruments into canonical (asset class, ticker) listings.

The hard part is that tickers collide across asset classes (BB is BounceBit and BlackBerry, SPX is a memecoin and an
index). Class comes from venue metadata where it exists; otherwise from curated symbol sets, then price agreement.
"""
import re
from collections import defaultdict

FIAT = {"USD", "EUR", "GBP", "JPY", "AUD", "CAD", "CHF", "TRY", "BRL", "MXN", "KRW", "NZD", "SGD", "HKD", "CNH",
        "INR", "ZAR", "PLN"}

STABLES = {"USDT", "USDC", "DAI", "FDUSD", "TUSD", "USDP", "PYUSD", "USDE", "USDS", "USD1", "RLUSD", "EURC", "EURT",
           "EURR", "USDG", "USDD", "FRAX", "GUSD", "BUSD", "USDB", "USDH", "FEUSD", "USDR", "AEUR", "EURI", "XUSD",
           "BFUSD", "USDTB", "USD0", "GHO", "CRVUSD", "LUSD", "EURQ", "USDQ", "AUSD", "USDX", "USDF", "USDA", "MUSD",
           "EURCV", "USDCV", "SUSD", "SUSDE", "SUSDS", "USDY", "USYC", "FRXUSD", "USDL", "USDM", "EUROP", "EURS",
           "USDK", "ZUSD", "USDN", "DOLA", "USDJ", "TRYB", "BRZ", "MXNB", "XSGD", "GYEN", "ZCHF", "VCHF", "USDAI",
           "USDU", "USDKG", "RWUSD", "USDHL", "USTBL", "USUAL0", "U", "USDGO", "CUSD", "SUSD", "A7A5", "EURØP", "USAT", "USDT0"}

COMMODITY_ALIAS = {"XAU": "XAU", "GOLD": "XAU", "XAG": "XAG", "SILVER": "XAG", "XPT": "XPT", "PLATINUM": "XPT",
                   "XPD": "XPD", "PALLADIUM": "XPD", "COPPER": "COPPER", "XCU": "COPPER", "HG": "COPPER",
                   "WTI": "WTI", "CL": "WTI", "WTIOIL": "WTI", "USOIL": "WTI", "OIL": "WTI", "CRUDE": "WTI",
                   "BRENT": "BRENT", "BRENTOIL": "BRENT", "BZ": "BRENT", "UKOIL": "BRENT",
                   "NATGAS": "NATGAS", "NG": "NATGAS", "GAS": "NATGAS", "ALUMINIUM": "ALUMINIUM", "URANIUM": "URANIUM",
                   "CORN": "CORN", "WHEAT": "WHEAT", "TTF": "TTF", "SOY": "SOY", "GOLDJM": "XAU", "SILVERJM": "XAG",
                   "PAXG": "PAXG", "XAUT": "XAUT", "XAUM": "XAUM", "KAU": "KAU", "H100": "H100", "NICKEL": "NICKEL",
                   "ZINC": "ZINC", "COCOA": "COCOA", "COFFEE": "COFFEE", "SUGAR": "SUGAR", "COTTON": "COTTON",
                   "LITHIUM": "LITHIUM", "IRON": "IRON"}
# names that only mean a commodity inside a TradFi context (elsewhere GAS is NEO gas, CL could be anything)
COMMODITY_CTX_ONLY = {"GOLD", "SILVER", "OIL", "GAS", "CL", "COPPER", "NG", "HG", "CRUDE", "BZ", "CORN", "WHEAT", "SOY",
                      "H100", "PLATINUM", "PALLADIUM", "URANIUM", "ALUMINIUM", "NICKEL"}
COMMODITY_SAFE = set(COMMODITY_ALIAS) - COMMODITY_CTX_ONLY
INDEX_ALIAS = {"US500": "SP500", "SP500": "SP500", "USA500": "SP500", "SPX500": "SP500",
               "US100": "NAS100", "XYZ100": "NAS100", "USTECH": "NAS100", "USA100": "NAS100", "NAS100": "NAS100",
               "NDX": "NAS100", "JP225": "JP225", "JPN225": "JP225", "SMALL2000": "RUT2000", "US2000": "RUT2000",
               "KR200": "KR200", "TUR30": "TUR30", "US30": "DJ30", "DJ30": "DJ30", "GER40": "DAX40", "DE40": "DAX40",
               "UK100": "FTSE100", "HK50": "HSI50", "VIX": "VIX", "MAG7": "MAG7", "SEMIS": "SEMI-INDEX",
               "SEMI": "SEMI-INDEX", "US10Y": "US10Y", "USBOND": "USBOND", "10Y": "US10Y", "2Y": "US2Y", "30Y": "US30Y"}
INDEX_SET = set(INDEX_ALIAS)
STOCK_ALIAS = {"BBX": "BB", "SKHX": "SKHYNIX", "SKHY": "SKHYNIX", "SKHYNIXUSD": "SKHYNIX", "SMSN": "SAMSUNG",
               "SAMSUNGUSD": "SAMSUNG", "HYUNDAIUSD": "HYUNDAI", "ANTH": "ANTHROPIC", "ANT": "ANTHROPIC",
               "OAI": "OPENAI", "TCNT": "TENCENT", "CATERPILLAR": "CAT", "KLSH": "KALSHI", "KRAK": "KRAKEN", "BRK.B": "BRKB", "SPCX": "SPACEX", "GLD": "GLD", "MOONSHOT": "MOONSHOT"}
FX_PAIR = re.compile(r"^([A-Z]{3})(USD)$|^(USD)([A-Z]{3})$")
MULT = re.compile(r"^(1000000|1M|100000|10000|1000|k)(?=[A-Z0-9])")
CRYPTO_ALIAS = {"XBT": "BTC", "XDG": "DOGE", "LUNA2": "LUNA", "BCHABC": "BCH", "BCHSV": "BSV", "WBETH": "WBETH",
                "RNDR": "RENDER", "BTTC": "BTT", "SHIB1000": "SHIB", "BASED1": "BASED", "PUMPFUN": "PUMP",
                "RAYDIUM": "RAY"}
LIGHTER_SI = {"si3": "commodity", "si4": "fx", "si5": "stock", "si6": "stock"}
LIGHTER_PREIPO = {"OPENAI", "ANTHROPIC", "SPACEX"}
# markets no venue metadata labels; checked by hand
FORCE = {"FOXCONN": "stock", "HK1888": "stock", "ASE": "stock", "SENSETIME": "stock", "LONGXIA": "stock",
         "NIULAI": "stock", "ANTA": "stock", "TSMC": "stock", "DEEPSEEK": "stock", "BTCD": "crypto", "OTHERS": "crypto", "TOTAL2": "crypto",
         "BTCDOM": "crypto", "COIN50": "crypto"}
CLASSES = ["crypto", "stock", "commodity", "fx", "stable"]
USD_LIKE = {"USDT", "USDC"}
# currencies that only ever appear as the quote side of a pair; wider than FIAT, whose members can also be base tickers
QUOTE_FIAT = FIAT | {"ARS", "IDR", "THB", "AED", "UAH", "COP", "CZK", "RON", "NOK", "SEK", "DKK", "HUF", "VND", "PHP",
                     "NGN", "KZT", "BHD", "SAR", "ILS", "CLP", "PEN", "BGN", "GEL", "QAR", "KWD", "EGP", "PKR", "TWD",
                     "MYR"}


def crypto_ticker(t):
    t = t.upper()
    t = CRYPTO_ALIAS.get(t, t)
    if t.endswith("1000") and len(t) > 6:
        t = t[:-4]
    m = MULT.match(t) if not t.startswith("1INCH") else None
    if not m and t[:1] == "K" and False:
        pass
    if m:
        t = t[m.end():]
    return CRYPTO_ALIAS.get(t, t)


def hl_k(t):
    """Hyperliquid writes thousand-multiples with a lowercase k (kPEPE)."""
    return t[1:] if len(t) > 2 and t[0] == "k" and t[1:].isupper() else t


def fx_ticker(t):
    t = t.upper()
    m = FX_PAIR.match(t)
    if m:
        a = m.group(1) or m.group(4)
        return a if a in FIAT else None
    return t if t in FIAT or t == "DXY" else None


def stock_ticker(t):
    t = t.replace(".", "")
    if t.endswith("STOCK") and len(t) > 5:
        t = t[:-5]
    if len(t) > 2 and t[-1] == "x" and t[:-1].isupper():
        t = t[:-1]
    t = t.upper()
    t = INDEX_ALIAS.get(t, t)
    return STOCK_ALIAS.get(t, t)


def stock_variants(up):
    """Tokenized-stock tickers carry issuer suffixes (TSLAX xStocks, TSLAB bStocks, TSLAON Ondo)."""
    out = [stock_ticker(up)]
    if len(up) > 2 and up[-1] in "XB":
        out.append(stock_ticker(up[:-1]))
    if len(up) > 3 and up.endswith("ON"):
        out.append(stock_ticker(up[:-2]))
    return out


def classify(r, crypto_px, stock_px, stock_set):
    """Return (class, canonical ticker)."""
    t, hint, ctx = r["t"], r["hint"], r["ctx"]
    if r["v"] == "lighter" and r["p"] == "perp":
        hint = hint or LIGHTER_SI.get(r.get("name") or "")
        # Lighter's pre-IPO perps sit in a mixed category, and their prices drift too far from other venues' to match
        if hint is None and stock_ticker(t) in LIGHTER_PREIPO:
            hint = "stock"
    if r["v"] == "hyperliquid":
        t = hl_k(t)
    up = t.upper()
    px = r["px"]

    def near(ref, tol=0.12):
        return bool(ref and px and abs(px / ref - 1) < tol)

    if up in FORCE and hint is None:
        return FORCE[up], (stock_ticker(up) if FORCE[up] == "stock" else up)
    if hint == "stock":
        if up in COMMODITY_SAFE and up not in ("GLD",):
            return "commodity", COMMODITY_ALIAS[up]
        st = stock_ticker(t)
        if len(st) > 2 and st[-1] == "X" and st[:-1] in stock_set and (not px or not stock_px.get(st[:-1]) or near(stock_px[st[:-1]], 0.15)):
            st = st[:-1]
        return "stock", st
    if hint == "commodity":
        return "commodity", COMMODITY_ALIAS.get(up, up)
    if hint == "fx":
        return "fx", fx_ticker(up) or up
    if hint == "stable":
        return "stable", up
    if up in STABLES:
        return "stable", up
    # a derivative its venue (or the CoinGecko mirror) has not categorised, on a ticker other venues trade as a stock
    # and no coin uses
    if r.get("uncat") and stock_ticker(up) in stock_set and crypto_ticker(up) not in crypto_px:
        return "stock", stock_ticker(up)
    if up in FIAT:
        if up == "USD":  # USD/CHF style pairs: the exposure is the other currency
            q = (r.get("q") or "").upper()
            return ("fx", q) if q in FIAT and q != "USD" else ("fx", None)
        return "fx", up
    if FX_PAIR.match(up) and fx_ticker(up) and (ctx or r["p"] != "spot"):
        return "fx", fx_ticker(up)
    if up in ("PAXG", "XAUT", "XAUM", "KAU"):
        return "commodity", up
    ct = crypto_ticker(up)
    cref = crypto_px.get(ct)
    if ctx:  # HIP-3 builder dexs: TradFi unless it is plainly a crypto market
        if up in COMMODITY_ALIAS:
            return "commodity", COMMODITY_ALIAS[up]
        if fx_ticker(up):
            return "fx", fx_ticker(up)
        if up in INDEX_SET:
            return "stock", INDEX_ALIAS[up]
        st = stock_ticker(up)
        if st not in stock_set and near(cref, 0.05):
            return "crypto", ct
        return "stock", st
    if up in COMMODITY_SAFE and not near(cref):
        return "commodity", COMMODITY_ALIAS[up]
    if up in INDEX_SET and up not in ("VIX",):
        return "stock", INDEX_ALIAS[up]
    for st in stock_variants(up):
        if st in stock_set and px and near(stock_px.get(st), 0.08):
            # same ticker, same price as a labelled equity market elsewhere
            if st == stock_ticker(up) and near(cref, 0.02) and not near(stock_px.get(st), 0.02):
                continue
            return "stock", st
    return "crypto", ct


def build(raw, cg_coins):
    """raw: list of instrument dicts. cg_coins: CoinGecko market rows. Returns dict key -> listing aggregate."""
    # reference prices: highest-volume CoinGecko coin per symbol
    crypto_px, cg_by_sym = {}, {}
    for c in sorted(cg_coins, key=lambda c: -(c.get("total_volume") or 0)):
        s = (c.get("symbol") or "").upper()
        if s and s not in cg_by_sym:
            cg_by_sym[s] = c
            if c.get("current_price"):
                crypto_px[s] = c["current_price"]
    # CoinGecko sometimes matches a coin's contract to a company with the same ticker (COMP perps to Compass, not
    # Compound). When no venue's own API calls the ticker a stock and at least two of them list it, unlabelled, at the
    # same price, the mirror's stock label is dropped.
    api_stock = {stock_ticker(r["t"]) for r in raw if r["src"] != "coingecko" and r["hint"] == "stock"}
    api_plain = {}
    for r in raw:
        if r["src"] == "api" and r["hint"] is None and r["px"] and not r["ctx"]:
            api_plain.setdefault(r["t"].upper(), {}).setdefault(r["v"], r["px"])
    for r in raw:
        if r["src"] == "coingecko" and r["hint"] == "stock" and r["px"] and stock_ticker(r["t"]) not in api_stock:
            same = [v for v, p in api_plain.get(r["t"].upper(), {}).items() if abs(r["px"] / p - 1) < 0.03]
            if len(same) >= 2:
                r["hint"] = None
    # stock references from venues that label asset class themselves
    stock_px_all = defaultdict(list)
    for r in raw:
        if r["hint"] == "stock" and r["px"]:
            stock_px_all[stock_ticker(r["t"])].append(r["px"])
    stock_px = {k: sorted(v)[len(v) // 2] for k, v in stock_px_all.items()}
    stock_set = set(stock_px) | {stock_ticker(r["t"]) for r in raw if r["hint"] == "stock"}

    listings = {}

    def get(r, cls, tk):
        key = (r["v"], r["p"], cls, tk)
        a = listings.get(key)
        if not a:
            a = listings[key] = dict(v=r["v"], p=r["p"], cls=cls, t=tk, vol=None, oi=None, listed=None, n=0, px=None,
                                     raw=[], src=r["src"], name=None, thin=True, bd={})
        a["thin"] = a["thin"] and bool(r.get("thin"))
        return a

    def bucket(a, label, kind, vol):
        b = a["bd"].setdefault((label, kind), [None, 0])
        b[1] += 1
        if vol is not None:
            b[0] = (b[0] or 0) + vol

    for r in raw:
        q = (r.get("q") or "").upper()
        spot = r["p"] == "spot"
        # USDC/EUR or USDT/GBP is a euro or sterling market written the other way round
        inverted = spot and r["hint"] is None and r["t"].upper() in USD_LIKE and q in QUOTE_FIAT and q != "USD"
        cls, tk = ("fx", q) if inverted else classify(r, crypto_px, stock_px, stock_set)
        if tk:
            a = get(r, cls, tk)
            a["n"] += 1
            if r["vol"] is not None:
                a["vol"] = (a["vol"] or 0) + r["vol"]
            if r["oi"] is not None:
                a["oi"] = (a["oi"] or 0) + r["oi"]
            if r["listed"] and (a["listed"] is None or r["listed"] < a["listed"]):
                a["listed"] = r["listed"]
            if not r["listed"]:
                a["undated"] = True
            if r["px"] and a["px"] is None and r["p"] != "option" and not inverted:
                a["px"] = r["px"]
            a["raw"].append((r["vol"] or 0, r["raw"]))
            if r.get("name") and not a["name"] and r["src"] == "coingecko":
                a["name"] = r["name"]
            if spot:
                # kind 0: this asset quoted in `label`; kind 2: `label` quoted in this asset (inverted pair);
                # kind 3: quoted in `label` on an order book shared with another quote, volume counted there
                bucket(a, r["t"].upper() if inverted else (q or "?"), 2 if inverted else 3 if r.get("alias") else 0, r["vol"])
            elif r.get("settle"):
                bucket(a, r["settle"].upper(), 0, r["vol"])
        # A currency a venue only offers as the other side of its pairs (EUR against USDC, USDC against BTC) is still
        # on that venue. Record it as listed, without volume, so it does not read as a gap.
        if spot:
            other = [q] if not inverted else [r["t"].upper()]
            for o in other:
                if o == tk or o == "USD":
                    continue
                ocls = "stable" if o in STABLES else "fx" if o in QUOTE_FIAT else None
                if ocls:
                    bucket(get(r, ocls, o), "", 1, None)
    for a in listings.values():
        # most-traded market first: date lookups and deep links use it
        a["raw"] = [x[1] for x in sorted(a["raw"], key=lambda x: -x[0])[:3]]
        if a.pop("undated", False):
            # one undated market (Coinbase's BTC-USD carries a placeholder) means the earliest dated one is not the
            # listing date; leave it blank so the first-trade lookup in enrich.py can fill it
            a["listed"] = None
        bd = sorted(a["bd"].items(), key=lambda kv: (kv[0][1] == 1, -(kv[1][0] or 0), kv[0][0]))
        a["bd"] = [[lab, kind, vol, n] for (lab, kind), (vol, n) in bd]
    return listings, cg_by_sym
