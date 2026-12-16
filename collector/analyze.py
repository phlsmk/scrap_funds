"""Coverage table, gaps, missed volume, listing outcomes, history and alerts."""
from statistics import median

from .venues import VENUE_LABEL

VENUE_ORDER = ["coinbase", "deribit", "cde", "kraken", "okx", "binance", "bybit", "robinhood", "hyperliquid", "lighter"]
PRODUCTS = ["spot", "perp", "future", "option"]
PCODE = {"spot": "s", "perp": "p", "future": "f", "option": "o"}
SRC = {"api": 0, "coingecko": 1, "research": 2, "stale": 3}
GROUPS = {"coinbase-all": ["coinbase", "deribit", "cde"]}
GROUP_LABEL = {"coinbase-all": "Coinbase, all three combined"}
# what each home venue is in business to list; gaps and alerts are judged against this, venue by venue
HOME_SCOPE = {"coinbase": ["spot"], "deribit": ["perp", "future", "option"], "cde": ["perp", "future"]}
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
                                                   fs=s[0], src=SRC.get(a["src"], 0), raw=a["raw"][0] if a["raw"] else None,
                                                   bd=a.get("bd") or [])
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
    scope = cfg.get("home_scope") or HOME_SCOPE
    home = set(scope)
    min_vol = cfg.get("alert_min_volume_usd", 250000)
    new, gone = [], []
    recent_gone = ledger.setdefault("gone", {})
    for sk in [sk for sk, d in recent_gone.items() if today - d > 30]:
        del recent_gone[sk]
    # the same market filed under another asset class since the last run is a reclassification, not a listing event
    vpt = lambda sk: tuple(sk.split("|")[i] for i in (0, 1, 3))
    prev_vpt, cur_vpt = {vpt(sk) for sk in prev_keys}, {vpt(sk) for sk in cur}

    def renamed(v, p, t, keys):
        """A tokenised stock whose trailing X is dropped once another venue lists the plain ticker (COPX to COP), or back."""
        return f"{v}|{p}|stock|{t}X" in keys or (t.endswith("X") and f"{v}|{p}|stock|{t[:-1]}" in keys)

    for sk in sorted(cur - prev_keys):
        v, p, cls, t = sk.split("|")
        if v not in ok_venues or vpt(sk) in prev_vpt:
            continue
        if v == "robinhood" and cls == "stock":
            continue  # Robinhood equities are looked up when another venue lists the ticker; that is not a Robinhood listing
        if cls == "stock" and renamed(v, p, t, prev_keys):
            continue
        a = assets[f"{cls}:{t}"]
        pc = PCODE[p]
        c = a["L"][v][pc]
        if p == "spot" and c["src"] == 1 and today - recent_gone.get(sk, -99) <= 14:
            continue  # back within two weeks of a removal the CoinGecko mirror reported: it was never gone
        if c["ld"] and today - c["ld"] > cfg.get("new_listing_max_age_days", 14):
            continue  # an old market that only now trades enough to count is not a new listing
        others = [o for o in a["L"] if o != v and pc in a["L"][o]]
        else_vol = sum((a["L"][o][pc]["vol"] or 0) for o in others)
        anywhere_else = [o for o in a["L"] if o != v]
        # home venues whose remit covers this product and that do not have the market
        gap_for = [h for h in scope if p in scope[h] and h != v and pc not in a["L"].get(h, {})]
        why = []
        if v in home:
            why.append("home venue listed it" + (" (closes a gap)" if others else " (first among tracked venues)"))
        if gap_for:
            why.append("gap for " + ", ".join(VENUE_LABEL[h] for h in gap_for))
        have = [h for h in scope if p in scope[h] and h != v and pc in a["L"].get(h, {})]
        if have:
            why.append("already on " + ", ".join(VENUE_LABEL[h] for h in have))
        if not others:
            why.append("first tracked venue with this product")
        if not anywhere_else:
            why.append("new underlying across all tracked venues")
        if cls != "crypto":
            why.append(f"{cls} market")
        # a market that trades next to nothing (permissionless spot deploys, mostly) is logged but not worth an alert
        tiny = c["vol"] is not None and c["vol"] < cfg.get("alert_floor_usd", 50000)
        relevant = bool(v in home or ((not anywhere_else or cls != "crypto") and not tiny) or else_vol >= min_vol
                        or (c["vol"] or 0) >= min_vol)
        new.append(dict(k=a["k"], t=t, c=cls, v=v, p=p, vol=c["vol"], else_vol=else_vol, others=others, why=why, gap_for=gap_for,
                        relevant=relevant, score=(c["vol"] or 0) + else_vol + (5e7 if v in home else 0) + (1e7 if not anywhere_else else 0)))
    for sk in sorted(prev_keys - cur):
        v, p, cls, t = sk.split("|")
        if v not in ok_venues:
            continue  # venue failed to fetch; absence means nothing
        if vpt(sk) in cur_vpt or (cls == "stock" and (v == "robinhood" or renamed(v, p, t, cur))):
            ledger.get("seen", {}).pop(sk, None)  # reclassified, renamed, or a Robinhood lookup that is no longer made
            continue
        gone.append(dict(k=f"{cls}:{t}", t=t, c=cls, v=v, p=p))
        recent_gone[sk] = today
        ledger.get("seen", {}).pop(sk, None)
    new.sort(key=lambda r: -r["score"])
    return dict(new=new, gone=gone, bootstrap=False)
