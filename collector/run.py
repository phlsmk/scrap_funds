"""Collect -> normalize -> enrich -> analyze -> write site/data.json, state and alerts.

Usage: python3 -m collector.run [--date-budget N] [--max-minutes M] [--skip-dates]
"""
import argparse
import datetime
import json
import os
import sys
import time

from . import analyze, enrich, normalize, tradfi, venues
from .http import get_json

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
SITE = os.path.join(ROOT, "site")


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def dump(path, obj, **kw):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, separators=(",", ":"), **kw)
    os.replace(tmp, path)


def r3(x):
    """Round to 4 significant figures; keeps data.json small without changing what the page shows."""
    if x is None:
        return None
    if x == 0:
        return 0
    return float(f"{x:.4g}") if abs(x) < 1e15 else x


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date-budget", type=int, default=150)
    ap.add_argument("--max-minutes", type=float, default=12)
    ap.add_argument("--skip-dates", action="store_true")
    ap.add_argument("--rebaseline", action="store_true",
                    help="after a change in how listings are counted: record today's listings without reporting them as new")
    args = ap.parse_args()
    t0 = time.time()
    now = datetime.datetime.now(datetime.timezone.utc)
    today = int(now.timestamp() // 86400)
    cfg = load(os.path.join(ROOT, "config.json"), {})
    ledger = load(os.path.join(DATA, "ledger.json"), {})
    prev = load(os.path.join(SITE, "data.json"), None)  # yesterday's published snapshot is the comparison base
    inv = {v: k for k, v in analyze.PCODE.items()}
    prev_listings = {}
    for a in (prev or {}).get("assets", []):
        for v, l in a["L"].items():
            for pc, c in l.items():
                prev_listings[(v, inv[pc], a["c"], a["t"])] = c

    print("collecting…")
    rates = venues.Rates()
    raw, status = [], {}
    for name, fn in venues.VENUES.items():
        t1 = time.time()
        try:
            rows = fn(rates)
            if not rows:
                raise RuntimeError("empty response")
            status[name] = dict(ok=True, n=len(rows), secs=round(time.time() - t1, 1))
        except Exception as e:
            rows = []
            status[name] = dict(ok=False, n=0, error=str(e)[:200], stale_from=(prev or {}).get("date"))
        raw += rows
        print(f"  {name}: {status[name]}")
    raw += tradfi.curated_listings()
    ok_venues = {v for v, s in status.items() if s["ok"]}

    cg = []
    for pg in range(1, 7):
        try:
            cg += get_json(f"https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=volume_desc&per_page=250&page={pg}",
                           min_gap=7, retries=6)
        except Exception as e:
            print("  coingecko markets page", pg, "failed:", str(e)[:120])
            break
    glob = dict(spot=sum((c.get("total_volume") or 0) for c in cg) or None, deriv=None, deriv_n=None)
    try:
        dx = get_json("https://api.coingecko.com/api/v3/derivatives/exchanges?per_page=100", min_gap=7, retries=5)
        glob["deriv"] = sum(float(x.get("trade_volume_24h_btc") or 0) for x in dx) * rates("BTC")
        glob["deriv_n"] = len(dx)
    except Exception as e:
        print("  coingecko derivatives exchanges failed:", str(e)[:120])
    slim_cg = [dict(symbol=c.get("symbol"), name=c.get("name"), current_price=c.get("current_price"), market_cap=c.get("market_cap"),
                    total_volume=c.get("total_volume")) for c in cg]

    listings, cg_by_sym = normalize.build(raw, slim_cg)
    # markets with no real trading are not counted as listings, but one already counted stays until the venue removes it,
    # so a quiet day never reads as a delisting and a busy day never reads as a new listing
    for key in [k for k, a in listings.items() if a.get("thin") and k not in prev_listings]:
        del listings[key]
    # a venue that failed to fetch keeps yesterday's listings, flagged stale, so nothing reads as delisted
    for key, c in prev_listings.items():
        if key[0] not in ok_venues and key[0] in status and key not in listings:
            listings[key] = dict(v=key[0], p=key[1], cls=key[2], t=key[3], vol=c[0], oi=c[1], listed=(c[2] * 86400000) if c[2] else None,
                                 n=1, px=None, raw=[], src="stale", name=None)
    # a spot venue read through CoinGecko's paged mirror can lose a pair for one run; such a market has to be missing
    # on two runs in a row before it counts as removed
    miss = ledger.setdefault("miss", {})
    now_vpt = {(k[0], k[1], k[3]) for k in listings}  # a market now filed under another asset class is not missing
    for key, c in prev_listings.items():
        sk = "|".join(key)
        if (key not in listings and key[0] in ok_venues and key[1] == "spot" and c[4] == 1 and sk not in miss
                and (key[0], key[1], key[3]) not in now_vpt):
            miss[sk] = today
            listings[key] = dict(v=key[0], p=key[1], cls=key[2], t=key[3], vol=c[0], oi=c[1], listed=(c[2] * 86400000) if c[2] else None,
                                 n=1, px=None, raw=[], src="coingecko", name="carried", bd=c[9] if len(c) > 9 else [])
        elif key in listings or key[0] in ok_venues:
            miss.pop(sk, None)
    print(f"normalized {len(raw)} instruments into {len(listings)} venue/product/asset listings")
    if not args.skip_dates:
        enrich.listing_dates(listings, ledger, budget=args.date_budget, deadline=t0 + args.max_minutes * 60)
    if "robinhood" in ok_venues:
        enrich.reclassify_equities(listings, cg_by_sym, ledger, today)
    names = enrich.robinhood_equities(listings, ledger, today) if "robinhood" in ok_venues else {}

    prev_keys = {"|".join(k) for k in prev_listings} if prev_listings else None
    if args.rebaseline and prev_keys is not None:
        seen = ledger.setdefault("seen", {})
        for k in listings:
            sk = "|".join(k)
            if sk not in prev_keys:
                seen.setdefault(sk, [ledger.get("baseline", today), today])
        prev_keys = {"|".join(k) for k in listings}
    assets = analyze.build_assets(listings, cg_by_sym, names, ledger, today, ok_venues)
    base = ledger["baseline"]
    for a in assets.values():
        for l in a["L"].values():
            for c in l.values():
                c["boot"] = c["fs"] <= base
    stats = analyze.score_listings(assets)
    summary, total = analyze.summarize(assets, stats)
    changes = analyze.detect_changes(prev_keys, listings, ok_venues, assets, today, ledger, cfg)
    window = cfg.get("new_listing_window_days", 120)
    scope = cfg.get("home_scope") or analyze.HOME_SCOPE

    tf, flags = tradfi.build()
    date = now.strftime("%Y-%m-%d")

    # ---- history (one point per day)
    hist = load(os.path.join(DATA, "history.json"), [])
    hist = [h for h in hist if h["d"] != date]
    hist.append(dict(d=date, s={p: {pc: [x["n"], r3(x["own"]), r3(x["missed"]), x["missed_n"], r3(x["missed_share"])]
                                    for pc, x in s.items()} for p, s in summary.items()}))
    hist = hist[-400:]

    # ---- alerts
    alert = dict(date=date, generated=now.isoformat(timespec="seconds"), bootstrap=changes["bootstrap"],
                 new=[{k: (r3(v) if isinstance(v, float) else v) for k, v in r.items() if k != "score"} for r in changes["new"]],
                 gone=changes["gone"], failed=[v for v, s in status.items() if not s["ok"]])
    log = load(os.path.join(DATA, "alerts_log.json"), [])
    if alert["new"] or alert["gone"] or alert["failed"] or not log:
        log.append(alert)
    log = log[-90:]

    # ---- site payload
    out_assets = []
    for a in assets.values():
        L = {}
        for v, l in a["L"].items():
            L[v] = {pc: [r3(c["vol"]), r3(c["oi"]), c["ld"], c["fs"], c["src"], r3(c.get("sh")), r3(c.get("rk")), c.get("lab", -1),
                         1 if c.get("boot") else 0,
                         # pair / settlement breakdown: [label, kind, 24h volume, markets]; see normalize.build
                         [[b[0], b[1], r3(b[2]), b[3]] for b in c.get("bd", [])[:8]]] for pc, c in l.items()}
        row = dict(k=a["k"], c=a["c"], t=a["t"], L=L)
        if a["n"]:
            row["n"] = a["n"]
        if a["mc"]:
            row["mc"] = r3(a["mc"])
        if a["gv"]:
            row["gv"] = r3(a["gv"])
        if a["c"] == "crypto" and a["t"] in flags:
            row["x"] = flags[a["t"]]
        out_assets.append(row)
    out_assets.sort(key=lambda r: -sum((c[0] or 0) for l in r["L"].values() for c in l.values()))
    have = {a["t"] for a in assets.values()}
    offgrid = [dict(s=c["symbol"].upper(), n=c.get("name"), v=r3(c.get("total_volume")), mc=r3(c.get("market_cap")))
               for c in sorted(slim_cg, key=lambda c: -(c.get("total_volume") or 0))
               if c.get("symbol") and c["symbol"].upper() not in have and normalize.crypto_ticker(c["symbol"]) not in have][:40]
    payload = dict(
        generated=now.isoformat(timespec="seconds"), date=date, today=today, baseline=base, window=window,
        venues=[dict(id=v, label=venues.VENUE_LABEL[v], **status.get(v, {})) for v in analyze.VENUE_ORDER],
        groups=analyze.GROUPS, glabels=analyze.GROUP_LABEL, home=list(scope), home_scope={h: [analyze.PCODE[p] for p in ps] for h, ps in scope.items()},
        stats={v: {pc: {k: r3(x) if isinstance(x, float) else x for k, x in st.items()} for pc, st in s.items()} for v, s in stats.items()},
        total={pc: r3(x) for pc, x in total.items()},
        summary={p: {pc: dict(n=x["n"], own=r3(x["own"]), missed=r3(x["missed"]), missed_n=x["missed_n"], missed_share=r3(x["missed_share"]),
                              capturable=r3(x["capturable"])) for pc, x in s.items()} for p, s in summary.items()},
        glob={k: (r3(v) if isinstance(v, float) else v) for k, v in glob.items()}, offgrid=offgrid,
        assets=out_assets, history=hist, alerts=log[-30:], tradfi=tf,
        sources=dict(
            api="Venue public REST APIs (OKX, Kraken, Coinbase spot and CDE futures, Deribit, Hyperliquid, Lighter, Robinhood, Binance spot)",
            coingecko="Binance futures, Bybit spot and derivatives via CoinGecko, because those venue APIs refuse US-hosted clients",
            research="Binance and Bybit option underlyings, ETFs, CFD providers and the product matrix from dated desk research",
            volume="24h USD volume as each venue reports it; Robinhood publishes none. Global spot volume per coin from CoinGecko."),
    )
    dump(os.path.join(SITE, "data.json"), payload)
    dump(os.path.join(DATA, "ledger.json"), ledger)
    dump(os.path.join(DATA, "history.json"), hist)
    dump(os.path.join(DATA, "alerts_log.json"), log)
    dump(os.path.join(DATA, "alert_latest.json"), alert, indent=None)

    # ---- human-readable alert text (what the scheduled run reports)
    lines = [f"Listing Radar — {date}"]
    lab = venues.VENUE_LABEL
    fmt = lambda x: "n/a" if x is None else (f"${x/1e9:.1f}bn" if x >= 1e9 else f"${x/1e6:.1f}m" if x >= 1e6 else f"${x/1e3:.0f}k")
    if alert["bootstrap"]:
        lines.append("Baseline run: nothing to compare against yet.")
    rel = [r for r in alert["new"] if r["relevant"]]
    if rel:
        lines.append(f"\nNEW LISTINGS ({len(rel)} relevant of {len(alert['new'])}):")
        for r in rel[:25]:
            lines.append(f"- {lab[r['v']]} {r['p']} {r['t']} [{r['c']}] vol {fmt(r['vol'])}; elsewhere {fmt(r['else_vol'])} on {len(r['others'])} venues; {'; '.join(r['why'])}")
    elif not alert["bootstrap"]:
        lines.append("\nNo relevant new listings since the previous run.")
    if alert["gone"]:
        lines.append(f"\nDELISTED / REMOVED ({len(alert['gone'])}): " + ", ".join(f"{lab[g['v']]} {g['p']} {g['t']}" for g in alert["gone"][:30]))
    pnames = {"spot": "spot", "perp": "perps", "future": "futures", "option": "options"}
    for h, prods in scope.items():  # each home venue on its own, only for the products it is in business to list
        s = summary.get(h)
        if not s:
            continue
        lines.append(f"\nGAPS — {lab[h]}:")
        for p in prods:
            pc, pname = analyze.PCODE[p], pnames[p]
            x = s[pc]
            share = f"{x['missed_share']*100:.1f}%" if x["missed_share"] is not None else "n/a"
            tops = ", ".join(f"{t['k'].split(':')[1]} {fmt(t['vol'])}" for t in x["top"][:5])
            if not x["missed"]:
                names = ", ".join(t["k"].split(":")[1] for t in x["top"][:5])
                lines.append(f"- {pname}: {x['missed_n']} underlyings missing (no volume published for them). Includes: {names}")
                continue
            lines.append(f"- {pname}: {x['missed_n']} underlyings missing, {fmt(x['missed'])}/24h traded elsewhere ({share} of tracked {pname} volume). Top: {tops}")
    if alert["failed"]:
        lines.append("\nFETCH FAILURES: " + ", ".join(alert["failed"]) + " (previous data reused)")
    text = "\n".join(lines)
    with open(os.path.join(DATA, "ALERT.txt"), "w") as f:
        f.write(text + "\n")
    print("\n" + text)
    print(f"\nwrote site/data.json ({os.path.getsize(os.path.join(SITE, 'data.json'))//1024} KB) in {time.time()-t0:.0f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
