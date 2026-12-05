"""Coverage table, gaps, missed volume, listing outcomes, history and alerts."""
from statistics import median

VENUE_ORDER = ["coinbase", "deribit", "kraken", "okx", "binance", "bybit", "robinhood", "hyperliquid", "lighter"]
PRODUCTS = ["spot", "perp", "future", "option"]
PCODE = {"spot": "s", "perp": "p", "future": "f", "option": "o"}
SRC = {"api": 0, "coingecko": 1, "research": 2, "stale": 3}
GROUPS = {"coinbase+deribit": ["coinbase", "deribit"]}
DAY = 86400000


def perspectives():
    out = {g: vs for g, vs in GROUPS.items()}
    out.update({v: [v] for v in VENUE_ORDER})
    return out


def build_assets(listings, cg_by_sym, names, ledger, today, ok_venues):
    """One row per canonical asset with every venue/product listing attached. Updates the first-seen ledger."""
    seen = ledger.setdefault("seen", {})
    ledger.setdefault("baseline", today)
    assets = {}
    for key, a in listings.items():
        v, p, cls, t = key
        k = f"{cls}:{t}"
        row = assets.get(k)
        if not row:
            cg = cg_by_sym.get(t) if cls in ("crypto", "stable", "commodity") else None
            row = assets[k] = dict(k=k, c=cls, t=t, n=None, mc=None, gv=None, L={})
            if cg:
                row["n"], row["mc"], row["gv"] = cg.get("name"), cg.get("market_cap"), cg.get("total_volume")
            if cls == "stock" and names.get(t):
                row["n"] = names[t]
        sk = "|".join(key)
        s = seen.get(sk)
        if not s:
            s = seen[sk] = [today, today]
        elif v in ok_venues:
            s[1] = today
        row["L"].setdefault(v, {})[PCODE[p]] = dict(vol=a["vol"], oi=a["oi"], ld=(a["listed"] // DAY) if a["listed"] else None,
                                                   fs=s[0], src=SRC.get(a["src"], 0), raw=a["raw"][0] if a["raw"] else None)
    return assets


def score_listings(assets):
    """Share of tracked volume, rank within the venue, and an outcome label for every listing."""
    stats = {}
    shares, vols = {}, {}
    for a in assets.values():
        for pc in "spfo":
            cells = [(v, l[pc]) for v, l in a["L"].items() if pc in l]
            tot = sum((c["vol"] or 0) for _, c in cells)
            priced = [v for v, c in cells if c["vol"] is not None]
            for v, c in cells:
                c["sh"] = (c["vol"] / tot) if tot and c["vol"] is not None else None
                if c["vol"] is not None:
                    vols.setdefault((v, pc), []).append(c["vol"])
                    if len(priced) >= 2 and tot > 0:
                        shares.setdefault((v, pc), []).append(c["sh"])
    for (v, pc), arr in vols.items():
        arr.sort()
        stats.setdefault(v, {})[pc] = dict(n=len(arr), vol=sum(arr), med=median(arr),
                                           bench=median(shares.get((v, pc), [0])) if shares.get((v, pc)) else None)
    for a in assets.values():
        for v, l in a["L"].items():
            for pc, c in l.items():
                st = stats.get(v, {}).get(pc)
                if c["vol"] is None or not st:
                    c["rk"], c["lab"] = None, -1
                    stats.setdefault(v, {}).setdefault(pc, dict(n=0, vol=0, med=None, bench=None))
                    continue
                arr = vols[(v, pc)]
                # percentile rank by volume among the venue's markets of this product
                lo, hi = 0, len(arr)
                while lo < hi:
                    mid = (lo + hi) // 2
                    if arr[mid] < c["vol"]:
                        lo = mid + 1
                    else:
                        hi = mid
                c["rk"] = lo / max(1, len(arr) - 1) if len(arr) > 1 else 1.0
                bench = st["bench"]
                rel = (c["sh"] / bench) if bench and c["sh"] is not None and c["sh"] < 0.999 else None
                if c["vol"] < 10000:
                    lab = 0
                elif (rel is not None and rel >= 1.5) or c["rk"] >= 0.75:
                    lab = 3
                elif (rel is not None and rel >= 0.75) or c["rk"] >= 0.5:
                    lab = 2
                elif (rel is not None and rel >= 0.25) or c["rk"] >= 0.25:
                    lab = 1
                else:
                    lab = 0
                c["lab"] = lab
    # venues without published volume still need listing counts
    for a in assets.values():
        for v, l in a["L"].items():
            for pc, c in l.items():
                if c["vol"] is None:
                    stats[v][pc]["n"] = stats[v][pc].get("n", 0) + 1
    return stats


def gap_rows(assets, vset, pc, classes=None):
    """Assets other tracked venues list in product pc that none of vset does."""
    rows = []
    for a in assets.values():
        if classes and a["c"] not in classes:
            continue
        if any(pc in a["L"].get(v, {}) for v in vset):
            continue
        others = [(v, l[pc]) for v, l in a["L"].items() if v not in vset and pc in l]
        if not others:
            continue
        dated = [c["ld"] for _, c in others if c["ld"]]
        rows.append(dict(k=a["k"], c=a["c"], t=a["t"], n=a["n"], vol=sum((c["vol"] or 0) for _, c in others),
                         who=[v for v, _ in others], since=min(dated) if dated else None,
                         fs=min(c["fs"] for _, c in others),
                         has_other=[p for p in "spfo" if p != pc and any(p in a["L"].get(v, {}) for v in vset)]))
    rows.sort(key=lambda r: -r["vol"])
    return rows


def summarize(assets, stats):
    """Per perspective and product: listing count, own volume, missed volume and what share of tracked volume that is."""
    total = {pc: sum((c["vol"] or 0) for a in assets.values() for l in a["L"].values() for p, c in l.items() if p == pc)
             for pc in "spfo"}
    out = {}
    for name, vset in perspectives().items():
        out[name] = {}
        for pc in "spfo":
            rows = gap_rows(assets, vset, pc)
            own = sum((a["L"][v][pc]["vol"] or 0) for a in assets.values() for v in vset if pc in a["L"].get(v, {}))
            n_own = sum(1 for a in assets.values() if any(pc in a["L"].get(v, {}) for v in vset))
            bench = max([stats.get(v, {}).get(pc, {}).get("bench") or 0 for v in vset] or [0])
            missed = sum(r["vol"] for r in rows)
            out[name][pc] = dict(n=n_own, own=own, missed=missed, missed_n=len(rows),
                                 missed_share=(missed / total[pc]) if total[pc] else None,
                                 capturable=missed * bench if bench else None,
                                 top=[dict(k=r["k"], vol=r["vol"], since=r["since"], who=r["who"]) for r in rows[:8]])
    return out, total


def detect_changes(prev_keys, listings, ok_venues, assets, today, ledger, cfg):
    """Listings that appeared or disappeared since the previous run, ranked for alerting."""
    if prev_keys is None:
        return dict(new=[], gone=[], bootstrap=True)
    cur = {"|".join(k) for k in listings}
    home = set(cfg.get("home", []))
    min_vol = cfg.get("alert_min_volume_usd", 250000)
    new, gone = [], []
    for sk in sorted(cur - prev_keys):
        v, p, cls, t = sk.split("|")
        if v not in ok_venues:
            continue
        a = assets[f"{cls}:{t}"]
        pc = PCODE[p]
        c = a["L"][v][pc]
        others = [o for o in a["L"] if o != v and pc in a["L"][o]]
        else_vol = sum((a["L"][o][pc]["vol"] or 0) for o in others)
        anywhere_else = [o for o in a["L"] if o != v]
        home_has = any(pc in a["L"].get(h, {}) for h in home)
        why = []
        if v in home:
            why.append("home venue listed it" + (" (closes a gap)" if others else " (first among tracked venues)"))
        elif not home_has:
            why.append("competitor listing your home venues lack")
        if not others:
            why.append("first tracked venue with this product")
        if not anywhere_else:
            why.append("new underlying across all tracked venues")
        if cls != "crypto":
            why.append(f"{cls} market")
        relevant = bool(v in home or not anywhere_else or cls != "crypto" or else_vol >= min_vol or (c["vol"] or 0) >= min_vol)
        new.append(dict(k=a["k"], t=t, c=cls, v=v, p=p, vol=c["vol"], else_vol=else_vol, others=others, why=why,
                        relevant=relevant, score=(c["vol"] or 0) + else_vol + (5e7 if v in home else 0) + (1e7 if not anywhere_else else 0)))
    for sk in sorted(prev_keys - cur):
        v, p, cls, t = sk.split("|")
        if v not in ok_venues:
            continue  # venue failed to fetch; absence means nothing
        gone.append(dict(k=f"{cls}:{t}", t=t, c=cls, v=v, p=p))
        ledger.get("seen", {}).pop(sk, None)
    new.sort(key=lambda r: -r["score"])
    return dict(new=new, gone=gone, bootstrap=False)


def recent_listings(assets, today, window):
    """Listings whose venue-published date (or our first observation after the baseline run) falls inside the window."""
    out = []
    for a in assets.values():
        for v, l in a["L"].items():
            for pc, c in l.items():
                day, basis = (c["ld"], "venue") if c["ld"] else (c["fs"], "observed")
                if day is None or today - day > window or today - day < 0:
                    continue
                if basis == "observed" and c.get("boot"):
                    continue
                others = [o for o in a["L"] if o != v and pc in a["L"][o]]
                earlier = [o for o in others if a["L"][o][pc]["ld"] and a["L"][o][pc]["ld"] < day]
                undated = [o for o in others if not a["L"][o][pc]["ld"]]
                out.append(dict(k=a["k"], v=v, p=pc, day=day, basis=basis, vol=c["vol"], sh=c.get("sh"), lab=c.get("lab", -1),
                                first=not earlier and not undated, others=len(others)))
    out.sort(key=lambda r: (-r["day"], -(r["vol"] or 0)))
    return out
