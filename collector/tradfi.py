"""Shape the researched TradFi layer (ETFs, CFD providers, venue product matrix) for the dashboard.

These files are a dated desk-research snapshot, not a live feed. Each record keeps its sources.
"""
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load(name):
    with open(os.path.join(ROOT, "research", name)) as f:
        return json.load(f)


def _clip(s, n=360):
    s = (s or "").strip()
    return s if len(s) <= n else s[: n - 1].rsplit(" ", 1)[0] + "…"


def build():
    e, c, m = _load("etfs.json"), _load("cfd.json"), _load("venue_matrix.json")
    spot = [dict(u=x["underlying"], name=x.get("name"), tickers=x.get("tickers") or [], issuers=len(x.get("issuers") or []),
                 launch=x.get("first_launch"), aum=x.get("combined_aum_usd"), adv=x.get("top_fund_adv_usd"),
                 asof=x.get("aum_as_of"), note=_clip(x.get("notes")), src=(x.get("sources") or [])[:3])
            for x in e["spot_by_underlying"]]
    lev = [dict(tk=x["ticker"], issuer=x.get("issuer"), u=x["underlying"], ut=x.get("underlying_type"), lev=x.get("leverage"),
                st=x.get("strategy"), launch=x.get("launch"), aum=x.get("aum_usd"), region=x.get("region"),
                note=_clip(x.get("notes"), 220), src=(x.get("sources") or [])[:2])
           for x in e["leveraged_inverse"]]
    eu = [dict(u=x["underlying"], issuers=x.get("issuers") or [], lev=bool(x.get("leveraged_available")), note=_clip(x.get("notes"), 220))
          for x in e["eu_etp_underlyings"]]
    brokers = [dict(b=x["broker"], us_spot=x.get("us_spot_etfs"), us_lev=x.get("us_leveraged_etfs"),
                    single=x.get("single_stock_leveraged"), eu=x.get("eu_etps"), note=_clip(x.get("notes"), 300),
                    src=(x.get("sources") or [])[:2]) for x in e["broker_availability"]]
    prov = []
    for p in c["providers"]:
        fin = p.get("financials") or {}
        split = {k: v for k, v in (fin.get("asset_class_split") or {}).items() if v is not None}
        prov.append(dict(name=p["name"], hq=p.get("hq"), listed=p.get("listed"), crypto_n=p.get("crypto_cfd_count"),
                         coins=p.get("crypto_underlyings") or [], crypto_idx=p.get("crypto_indices") or [],
                         spot=p.get("spot_crypto"), spot_note=_clip(p.get("spot_crypto_note"), 260),
                         index_n=p.get("index_cfd_count"), indices=p.get("index_markets") or [],
                         weekend=p.get("weekend_markets") or [], sb=p.get("spread_betting"),
                         regions=_clip(p.get("retail_crypto_cfd_regions"), 220), lev=p.get("max_retail_crypto_leverage"),
                         period=_clip(fin.get("period"), 90), revenue=_clip(fin.get("revenue_local"), 170),
                         clients=fin.get("active_clients"), split=split, split_basis=_clip(fin.get("split_basis"), 120),
                         crypto_note=_clip(fin.get("crypto_commentary"), 420), note=_clip(p.get("notes"), 260),
                         src=(p.get("sources") or [])[:4]))
    cells = [dict(v=x["venue"], ac=x["asset_class"], p=x["product"], seg=x.get("segment"), st=x.get("status"),
                  launch=x.get("launch"), n=x.get("count"), regions=_clip(x.get("regions"), 160), mech=_clip(x.get("mechanism"), 200),
                  ex=(x.get("examples") or [])[:8], note=_clip(x.get("note"), 280), conf=x.get("confidence"),
                  src=(x.get("sources") or [])[:2]) for x in m["cells"]]
    # wrapper flags per crypto ticker: US spot ETF, leveraged/inverse ETF, EU ETP, number of CFD providers quoting it
    flags = {}
    for x in spot:
        if x["tickers"] and x["u"] not in ("MULTI", "STAKING"):
            flags.setdefault(x["u"], {})["e"] = 1
    for x in lev:
        if x["ut"] == "crypto":
            flags.setdefault(x["u"], {})["l"] = 1
    for x in eu:
        if x["u"].isalnum() and x["u"] not in ("MULTI",):
            flags.setdefault(x["u"], {})["u"] = 1
    for p in prov:
        for coin in p["coins"]:
            f = flags.setdefault(coin, {})
            f["c"] = f.get("c", 0) + 1
    return dict(
        as_of=e.get("as_of"),
        method="Desk research from web-search extracts on %s; provider pages and filings were not opened in full, so treat "
               "counts and financial figures as indicative and follow the source links before relying on them." % e.get("as_of"),
        etf=dict(spot=spot, lev=lev, eu=eu, brokers=brokers, facts=e.get("headline_facts", [])[:12]),
        cfd=dict(providers=prov, regulatory=c.get("regulatory", []), events=c.get("convergence_events", []),
                 facts=c.get("headline_facts", [])[:12]),
        matrix=dict(cells=cells, timeline=m.get("timeline", []), facts=m.get("headline_facts", [])[:12]),
    ), flags


def curated_listings():
    """Option underlyings for venues whose option APIs are geo-blocked from the collector, taken from the research matrix."""
    m = _load("venue_matrix.json")
    out = []
    for x in m["cells"]:
        if x["venue"] in ("binance", "bybit") and x["product"] == "options" and x["asset_class"] == "crypto" and x.get("status") == "live":
            for t in x.get("examples") or []:
                out.append(dict(v=x["venue"], p="option", raw=t, t=t, q="USD", vol=None, oi=None, listed=None, px=None,
                                hint=None, ctx=False, name=None, src="research"))
    return out
