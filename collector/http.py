"""Tiny HTTP layer: stdlib only, polite retries, optional on-disk cache for development."""
import hashlib
import json
import os
import time
import urllib.error
import urllib.request

UA = "listing-radar/1.0 (public market-data collector)"
CACHE_DIR = os.environ.get("LR_CACHE_DIR")  # set to reuse raw responses while iterating
CACHE_TTL = float(os.environ.get("LR_CACHE_TTL", "0"))
_last_call = {}
LOG = []


def _throttle(host, min_gap):
    now = time.time()
    wait = _last_call.get(host, 0) + min_gap - now
    if wait > 0:
        time.sleep(wait)
    _last_call[host] = time.time()


def get_json(url, body=None, min_gap=0.15, retries=4, timeout=45, headers=None):
    """GET (or POST when body is given) and parse JSON. Raises on final failure."""
    key = hashlib.sha1((url + "|" + json.dumps(body, sort_keys=True)).encode()).hexdigest()
    if CACHE_DIR and CACHE_TTL:
        path = os.path.join(CACHE_DIR, key + ".json")
        if os.path.exists(path) and time.time() - os.path.getmtime(path) < CACHE_TTL:
            with open(path) as f:
                return json.load(f)
    host = url.split("/")[2]
    last = None
    for attempt in range(retries):
        _throttle(host, min_gap)
        try:
            data = json.dumps(body).encode() if body is not None else None
            h = {"User-Agent": UA, "Accept": "application/json"}
            if data:
                h["Content-Type"] = "application/json"
            h.update(headers or {})
            req = urllib.request.Request(url, data=data, headers=h)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                out = json.loads(r.read().decode("utf-8"))
            if CACHE_DIR:
                os.makedirs(CACHE_DIR, exist_ok=True)
                with open(os.path.join(CACHE_DIR, key + ".json"), "w") as f:
                    json.dump(out, f)
            return out
        except urllib.error.HTTPError as e:
            last = e
            if e.code in (429, 418) or e.code >= 500:
                retry_after = e.headers.get("Retry-After")
                time.sleep(min(float(retry_after) if retry_after and retry_after.isdigit() else 8 * (attempt + 1), 65))
                continue
            raise
        except Exception as e:  # network hiccup
            last = e
            time.sleep(2 * (attempt + 1))
    raise last
