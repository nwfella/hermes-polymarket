#!/usr/bin/env python3
"""
Polymarket Opportunity Scanner — CLI version for cron jobs.
Scans daily crypto markets for scalp and asymmetric opportunities.

Usage:
    python3 scanner.py                    # Full scan, print results
    python3 scanner.py --brief            # Compact table format
    python3 scanner.py --top 3            # Show only top 3 plays
"""

import json
import sys
import os
import urllib.request
import urllib.parse
import re
from datetime import datetime, timezone, timedelta
from time import sleep

GAMMA = "https://gamma-api.polymarket.com"
CLOB = "https://clob.polymarket.com"
CG = "https://api.coingecko.com/api/v3"

SEARCH_TERMS = ["bitcoin above", "ethereum above", "solana dip", "solana reach"]
CRYPTO_IDS = {"btc": "bitcoin", "eth": "ethereum", "sol": "solana"}


def _et_offset_hours(utc_dt):
    """US Eastern UTC offset in hours, DST-aware (no tzdata dependency).

    Hardcoding -4 was wrong for ~5 months of the year: in December it labelled
    the clock an hour ahead and, near midnight, picked the wrong 'today' slug.
    DST runs from the 2nd Sunday of March 07:00Z to the 1st Sunday of Nov 06:00Z.
    """
    y = utc_dt.year

    def nth_sunday(year, month, n):
        first = datetime(year, month, 1, tzinfo=timezone.utc)
        first_sun = 1 + (6 - first.weekday()) % 7
        return first_sun + 7 * (n - 1)

    mar = datetime(y, 3, nth_sunday(y, 3, 2), 7, tzinfo=timezone.utc)
    nov = datetime(y, 11, nth_sunday(y, 11, 1), 6, tzinfo=timezone.utc)
    return -4 if mar <= utc_dt < nov else -5


def et_now():
    """Current time in US Eastern, as a UTC-based aware datetime."""
    u = datetime.now(timezone.utc)
    return u + timedelta(hours=_et_offset_hours(u))


def _get(url: str, timeout: int = 15) -> dict | list:
    req = urllib.request.Request(url, headers={"User-Agent": "hermes-scanner/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode())


def fmt_pct(v):
    return f"{float(v) * 100:.1f}%"


def fmt_doll(v):
    return f"${float(v):.2f}"


def fmt_num(v):
    if v >= 1_000_000:
        return f"${v / 1_000_000:.1f}M"
    if v >= 1_000:
        return f"${v / 1_000:.1f}K"
    return f"${v:.0f}"


def get_spot_prices():
    """Fetch BTC, ETH, SOL prices from CoinGecko."""
    data = _get(f"{CG}/simple/price?ids=bitcoin,ethereum,solana&vs_currencies=usd&include_24hr_change=true")
    return {
        "btc": {"usd": data["bitcoin"]["usd"], "change": data["bitcoin"].get("usd_24h_change", 0)},
        "eth": {"usd": data["ethereum"]["usd"], "change": data["ethereum"].get("usd_24h_change", 0)},
        "sol": {"usd": data["solana"]["usd"], "change": data["solana"].get("usd_24h_change", 0)},
    }


def search_events():
    """Search Gamma API for crypto daily events."""
    events = []

    # Dynamic same-day terms: relevance search often misses the current
    # day's event (e.g. "Bitcoin above ___ on August 31?") in top-10 results.
    try:
        today_et = et_now()
        mday = f"{today_et.strftime('%B').lower()} {today_et.day}"
        for asset in ("bitcoin", "ethereum", "solana"):
            try:
                data = _get(f"{GAMMA}/public-search?q={urllib.parse.quote(f'{asset} above {mday}')}&limit=10")
                for evt in data.get("events", []):
                    if "above" not in (evt.get("title", "") or "").lower():
                        continue
                    active = [m for m in evt.get("markets", []) if not m.get("closed")]
                    if active:
                        events.append({"title": evt["title"], "slug": evt.get("slug", ""), "markets": active})
            except Exception as e:
                print(f"  [warn] Search failed for today-term '{asset}': {e}", file=sys.stderr)
    except Exception:
        pass  # never let the date-term loop break the scan

    for term in SEARCH_TERMS:
        try:
            data = _get(f"{GAMMA}/public-search?q={urllib.parse.quote(term)}&limit=10")
            for evt in data.get("events", []):
                active = [m for m in evt.get("markets", []) if not m.get("closed")]
                if active:
                    events.append({"title": evt["title"], "slug": evt.get("slug", ""), "markets": active})
        except Exception as e:
            print(f"  [warn] Search failed for '{term}': {e}", file=sys.stderr)

    # Same-day daily "above" ladders have a deterministic slug
    # (`bitcoin-above-on-september-17-2026`). public-search misses them
    # whenever today's date is not in the top-10 relevance hits, and their
    # near-certain side is YES (strike below spot), so they need explicit
    # discovery — see analyze_market() "💰 SCALP-YES".
    try:
        et_now_dt = et_now()
        for offset in (0, 1):
            d = et_now_dt + timedelta(days=offset)
            for asset in ("bitcoin", "ethereum", "solana"):
                slug = f"{asset}-above-on-{d.strftime('%B').lower()}-{d.day}-{d.year}"
                try:
                    ev = _get(f"{GAMMA}/events?slug={slug}", timeout=10)
                except Exception:
                    continue
                if not isinstance(ev, list):
                    continue
                for e in ev:
                    active = [m for m in e.get("markets", []) if not m.get("closed")]
                    if active:
                        events.append({"title": e.get("title", ""), "slug": e.get("slug", ""),
                                       "markets": active, "kind": "daily-ladder"})
    except Exception:
        pass  # never let ladder discovery break the scan
    return events


def parse_market_field(val):
    if isinstance(val, str):
        try:
            return json.loads(val)
        except (json.JSONDecodeError, TypeError):
            return val
    return val


# Barrier markets ("dip to $X" / "reach $X") resolve on the WHOLE window since the
# market's own creation, not on spot at expiry. A barrier that has already been
# approached is not a safe scalp however far spot currently is from it, so the
# realized window range must be checked -- spot-vs-barrier alone overstates safety.
# Cached per (asset, creation-day): the scan sees many rungs of the same month.
_WINDOW_CACHE = {}


def realized_window(sym: str, created_iso: str):
    """(min_low, max_high) of daily klines since the market's creation, or (None, None)."""
    try:
        c_ms = int(datetime.fromisoformat(created_iso.replace("Z", "+00:00")).timestamp() * 1000)
    except Exception:
        return None, None
    key = (sym, c_ms // 86_400_000)
    if key in _WINDOW_CACHE:
        return _WINDOW_CACHE[key]
    lo = hi = None
    start = c_ms
    for _ in range(4):
        try:
            kl = _get(f"https://api.binance.com/api/v3/klines?symbol={sym}"
                      f"&interval=1d&startTime={start}&limit=400", timeout=15)
        except Exception:
            _WINDOW_CACHE[key] = (None, None)
            return None, None
        if not kl:
            break
        for c in kl:
            l, h = float(c[3]), float(c[2])
            lo = l if lo is None else min(lo, l)
            hi = h if hi is None else max(hi, h)
        if len(kl) < 400:
            break
        start = kl[-1][0] + 86_400_000
    _WINDOW_CACHE[key] = (lo, hi)
    return lo, hi


def analyze_market(m, prices):
    """Analyze a market and classify as scalp, asymmetric, or contrarian."""
    outcomes = parse_market_field(m.get("outcomes", "[]"))
    price_strs = parse_market_field(m.get("outcomePrices", "[]"))
    if not isinstance(price_strs, list) or len(price_strs) < 2:
        return None

    yes_p = float(price_strs[0])
    no_p = float(price_strs[1])
    question = (m.get("question", "") or "").lower()

    # Detect asset and threshold
    asset = None
    threshold = 0
    direction = None

    for name, key in [("bitcoin", "btc"), ("ethereum", "eth"), ("solana", "sol")]:
        if name in question:
            asset = key
            break

    import re
    price_match = re.search(r'\$([0-9,]+)', question)
    if price_match:
        threshold = float(price_match.group(1).replace(",", ""))

    if "above" in question:
        direction = "above"
    elif "dip to" in question or "below" in question:
        direction = "dip"

    # Safety analysis
    spot_price = prices[asset]["usd"] if asset and asset in prices else None
    move_needed = None
    safety_color = "#555"
    safety_label = "—"
    is_safe = False

    if spot_price and threshold > 0 and direction:
        if direction == "above":
            move_needed = ((threshold - spot_price) / spot_price) * 100
            if move_needed > 0:
                is_safe = move_needed > 5
                safety_label = f"BTC needs +{move_needed:.1f}%" if asset == "btc" else f"Needs +{move_needed:.1f}%"
                safety_color = "#4ade80" if move_needed > 5 else "#facc15"
            else:
                # Strike already below spot: this is a same-day "above" ladder
                # rung and the near-certain side is YES, not No.
                buffer_pct = ((spot_price - threshold) / spot_price) * 100
                is_safe = buffer_pct > 2
                safety_label = f"{asset.upper()} buffer +{buffer_pct:.2f}% to fail"
                safety_color = "#4ade80" if buffer_pct > 2 else "#facc15"
        elif direction == "dip":
            move_needed = ((spot_price - threshold) / spot_price) * 100
            if move_needed > 0:
                is_safe = move_needed > 10
                safety_label = f"SOL needs -{move_needed:.1f}%" if asset == "sol" else f"Needs -{move_needed:.1f}%"
                safety_color = "#4ade80" if move_needed > 10 else "#facc15"
            else:
                safety_label = "⚠️ Already below threshold"
                safety_color = "#ef4444"

    # Barrier markets resolve on the whole window since their own creation, so a
    # barrier that has already been approached is a coin flip even when spot is far
    # from it. Downgrade safety and say why, instead of reporting a false green.
    window_low = window_high = None
    if asset and direction in ("dip", "reach") and threshold > 0 and m.get("createdAt"):
        sym = {"btc": "BTCUSDT", "eth": "ETHUSDT", "sol": "SOLUSDT"}[asset]
        window_low, window_high = realized_window(sym, m["createdAt"])
        ref = window_low if direction == "dip" else window_high
        if ref:
            if direction == "dip" and ref <= threshold:
                is_safe = False
                safety_color = "#ef4444"
                safety_label = f"⛔ window low ${ref:,.2f} already at/below the barrier"
            elif direction == "reach" and ref >= threshold:
                is_safe = False
                safety_color = "#ef4444"
                safety_label = f"⛔ window high ${ref:,.2f} already at/above the barrier"
            else:
                gap = ((ref - threshold) / threshold * 100) if direction == "dip" \
                    else ((threshold - ref) / ref * 100)
                if gap < 3:
                    # Near miss: the market is pricing a real tail, not free money.
                    is_safe = False
                    safety_color = "#facc15"
                    safety_label += (f" ⚠️ window low ${ref:,.2f}, only {gap:.1f}% above barrier"
                                     if direction == "dip"
                                     else f" ⚠️ window high ${ref:,.2f}, only {gap:.1f}% below barrier")
                else:
                    safety_label += (f" (window low ${ref:,.2f})" if direction == "dip"
                                     else f" (window high ${ref:,.2f})")

    # Classify
    if no_p >= 0.95:
        play_type = "💰 SCALP"
    elif yes_p >= 0.90 and direction == "above" and spot_price and 0 < threshold < spot_price:
        # Same-day "Will X be above $K on <date>?" rung with K below spot:
        # the near-certain side is YES. A no_p-based classifier drops these,
        # which hides the single best scalp family on the board.
        play_type = "💰 SCALP-YES"
    elif yes_p <= 0.05:
        play_type = "🎰 ASYMMETRIC"
    elif yes_p <= 0.15:
        play_type = "🎯 EDGE BET"
    else:
        play_type = "📊 NEUTRAL"

    # Parse tokens (fall back to markets?slug= lookup if search response lacks clobTokenIds)
    tokens = parse_market_field(m.get("clobTokenIds", "[]"))
    if not (isinstance(tokens, list) and len(tokens) >= 2):
        try:
            slug = m.get("slug")
            if slug:
                lm = _get(f"{GAMMA}/markets?slug={slug}", timeout=10)
                if isinstance(lm, list) and lm:
                    tokens = parse_market_field(lm[0].get("clobTokenIds", "[]"))
                elif isinstance(lm, dict) and lm.get("clobTokenIds"):
                    tokens = parse_market_field(lm.get("clobTokenIds"))
        except Exception:
            pass
    no_token = tokens[1] if isinstance(tokens, list) and len(tokens) >= 2 else None
    yes_token = tokens[0] if isinstance(tokens, list) and len(tokens) >= 2 else None
    trade_token = yes_token if play_type == "💰 SCALP-YES" else no_token

    # Resolution date (month-agnostic: "August 3-9" / "on August 9" / "August 10")
    MONTHS = {"january": "Jan", "february": "Feb", "march": "Mar", "april": "Apr",
              "may": "May", "june": "Jun", "july": "Jul", "august": "Aug",
              "september": "Sep", "october": "Oct", "november": "Nov", "december": "Dec"}
    resolve_match = re.findall(r'(january|february|march|april|may|june|july|august|september|october|november|december) (\d+)(?:-(\d+))?', question, re.IGNORECASE)
    if resolve_match:
        month, d1, d2 = resolve_match[0]
        resolve_str = f"{MONTHS[month.lower()]} {int(d1)}"
        if d2:
            resolve_str += f"-{int(d2)}"
    else:
        resolve_str = "—"

    # Machine-readable resolution date, so callers can sort today's ladders
    # ahead of weekly/monthly rungs instead of trusting the string above.
    end_date = str(m.get("endDateIso") or m.get("endDate") or "")[:10]

    # Score
    score = 0
    if play_type == "💰 SCALP":
        score = min(move_needed or 0, 50) * (1 - no_p) * 100
    elif play_type == "💰 SCALP-YES":
        buffer_pct = ((spot_price - threshold) / spot_price) * 100
        score = min(buffer_pct, 50) * (1 - yes_p) * 100
    elif "ASYMMETRIC" in play_type or "EDGE" in play_type:
        score = min(100, (1 / yes_p) * (1.5 if is_safe else 0.5))

    return {
        "question": m.get("question", "?"),
        "slug": m.get("slug", ""),
        "volume": float(m.get("volume", 0)),
        "yes_p": yes_p, "no_p": no_p,
        "play_type": play_type,
        "asset": asset, "threshold": threshold,
        "spot_price": spot_price if spot_price else None,
        "safety_label": safety_label,
        "is_safe": is_safe,
        "no_token": no_token,
        "yes_token": yes_token,
        "trade_token": trade_token,
        "resolve_str": resolve_str,
        "end_date": end_date,
        "score": score,
        "outcomes": outcomes,
    }


def fetch_orderbook(token_id):
    """Fetch orderbook and return best ask info."""
    if not token_id:
        return None
    for attempt in range(2):
        try:
            book = _get(f"{CLOB}/book?token_id={token_id}", timeout=10)
            asks = sorted(book.get("asks", []), key=lambda x: float(x.get("price", 0)))
            if not asks:
                return None
            best = asks[0]
            price = float(best["price"])
            size = float(best["size"])
            return {
                "ask_price": price,
                "ask_size": size,
                "total_cost": price * size,
                "return_pct": (1 - price) * 100,
            }
        except Exception as e:
            if attempt == 0:
                sleep(1.5)
                continue
            print(f"  [warn] book fetch failed for token {token_id[:12]}…: {e}", file=sys.stderr)
            return None
    return None


def main():
    brief = "--brief" in sys.argv
    top_n = None
    if "--top" in sys.argv:
        idx = sys.argv.index("--top")
        if idx + 1 < len(sys.argv):
            top_n = int(sys.argv[idx + 1])

    # 1. Spot prices
    try:
        prices = get_spot_prices()
    except Exception as e:
        print(f"❌ Failed to fetch spot prices: {e}")
        sys.exit(1)

    now = datetime.now(timezone.utc)
    # Polymarket daily markets resolve at noon ET; show both UTC and ET.
    et = et_now()
    header = f"🔍 Polymarket Scanner · {now.strftime('%B %d, %Y at %I:%M %p')} UTC / {et.strftime('%I:%M %p')} ET"
    print("=" * (len(header) + 2))
    print(f" {header} ")
    print("=" * (len(header) + 2))
    print()

    # Spot ticker
    if not brief:
        print(f"  BTC: ${prices['btc']['usd']:,.0f} ({prices['btc']['change']:+.2f}%)")
        print(f"  ETH: ${prices['eth']['usd']:,.0f} ({prices['eth']['change']:+.2f}%)")
        print(f"  SOL: ${prices['sol']['usd']:,.2f} ({prices['sol']['change']:+.2f}%)")
        print()

    # 2. Search events
    events = search_events()

    # 3. Analyze
    candidates = []
    seen = set()
    for evt in events:
        for m in evt["markets"]:
            slug = m.get("slug", "")
            if slug in seen:
                continue
            seen.add(slug)
            a = analyze_market(m, prices)
            if a and (a["no_p"] >= 0.85 or a["yes_p"] <= 0.15 or a["play_type"] == "💰 SCALP-YES"):
                candidates.append(a)

    if not candidates:
        print("  No obvious opportunities found right now.\n")
        return

    # 4. Fetch orderbooks for top scalp candidates (by score, not search order)
    scalp_cands = [c for c in candidates
                   if c["play_type"] in ("💰 SCALP", "💰 SCALP-YES") and c.get("trade_token")]
    scalp_cands.sort(key=lambda x: x["score"], reverse=True)
    # The top scorers by score, PLUS the earliest-resolving near-certain Yes
    # rungs: the SCALP-YES bucket ranks by resolution date, so those need a
    # book even when their buffer x uncertainty score is near zero.
    early_yes = sorted(
        [c for c in scalp_cands if c["play_type"] == "💰 SCALP-YES" and c["yes_p"] >= 0.90],
        key=lambda c: c.get("end_date") or "9999-12-31")[:6]
    todo = list(scalp_cands[:12])
    todo += [c for c in early_yes if c not in todo]
    for c in todo:
        book = fetch_orderbook(c.get("trade_token") or c["no_token"])
        if book:
            c["book"] = book
            # Calculate safety margin from safety_label
            move = 5  # default safe margin
            try:
                m = re.search(r'([\d.]+)', c["safety_label"])
                if m:
                    move = float(m.group(1))
            except:
                pass
            c["score"] = move * book["return_pct"]
            # Depth matters: a 10% return you can only fill for $40 is not a
            # scalp. Scale by fillable notional — full credit from $300 up,
            # a floor of 25% below that so thin rungs cannot crowd the table.
            depth = min(1.0, max(0.0, book["total_cost"] / 300.0))
            c["score"] *= (0.25 + 0.75 * depth)
    # Rungs with a real ask ladder outrank rungs whose book is one-sided (no asks)
    scalp_cands.sort(key=lambda c: (0 if c.get("book") else 1, -c["score"]))

    # 5. Sort
    candidates.sort(key=lambda x: x["score"], reverse=True)

    # Separate
    def rank(rows, n=5):
        # Tradable rungs (real ask ladder) first, then by score
        return sorted(rows, key=lambda c: (0 if c.get("book") else 1, -c["score"]))[:n]

    scalp_rows = [c for c in candidates if c["play_type"] == "💰 SCALP"]
    # A scalp you can only fill for $40 is not a scalp: prefer rungs with real
    # depth when any exist, and fall back to everything if none do.
    deep = [c for c in scalp_rows if (c.get("book") or {}).get("total_cost", 0) >= 150]
    scalps = rank(deep or scalp_rows)[:5]
    # This bucket is not "same-day" by construction: any "above $K" rung already
    # under spot qualifies, including weekly/monthly ones. The buffer x
    # uncertainty score punished the most certain rungs (a 99.9% Yes scores
    # ~0), so select on certainty >= 90% and rank by resolution date, then
    # return — today's ladder leads the table.
    near_yes = [c for c in candidates
                if c["play_type"] == "💰 SCALP-YES" and c["yes_p"] >= 0.90]
    near_yes.sort(key=lambda c: (c.get("end_date") or "9999-12-31",
                                 0 if c.get("book") else 1,
                                 -(c["book"]["return_pct"] if c.get("book") else 0.0)))
    scalps_yes = near_yes[:6]
    edges = [c for c in candidates if c["play_type"] not in ("💰 SCALP", "💰 SCALP-YES")][:5]
    rest = [c for c in candidates if c not in scalps and c not in scalps_yes and c not in edges][:3]

    def print_scalps(rows, title, side):
        if not rows:
            return
        print(title)
        if brief:
            print(f"{'Market':<55} {'Resolves':<10} {side + '%':<8} {'Return':<8} {'Cost':<10} {'Safety'}")
            print("-" * 110)
            for c in rows:
                q = c["question"][:50] + ".." if len(c["question"]) > 50 else c["question"]
                p = c["yes_p"] if side == "Yes" else c["no_p"]
                ret = f"{c['book']['return_pct']:.2f}%" if c.get("book") else "—"
                cost = f"${c['book']['total_cost']:.2f}" if c.get("book") else "—"
                safe = f"{'🟢' if c['is_safe'] else '🟡'}"
                print(f"{q:<55} {c['resolve_str']:<10} {p*100:<7.1f}% {ret:<8} {cost:<10} {safe} {c['safety_label']}")
        else:
            for c in rows:
                p = c["yes_p"] if side == "Yes" else c["no_p"]
                print(f"\n  {'─' * 60}")
                print(f"  {c['question']}")
                print(f"  Resolves: {c['resolve_str']}  |  {side}: {p*100:.1f}%  |  Vol: {fmt_num(c['volume'])}")
                if c.get("book"):
                    print(f"  Best ask: {c['book']['ask_price']*100:.1f}¢  |  Size: {c['book']['ask_size']:.2f}  |  Return: {c['book']['return_pct']:.2f}%  |  Cost: ${c['book']['total_cost']:.2f}")
                print(f"  Safety: {'🟢' if c['is_safe'] else '🟡'} {c['safety_label']}")

    # --- SCALPS ---
    print_scalps(scalps, "💰 SCALP PLAYS (Buy No, hold to resolution)", "No")
    if scalps_yes:
        print()
        print_scalps(scalps_yes,
                     "💰 NEAR-CERTAIN YES SCALPS (Buy Yes: 'above $K' rung already under spot)", "Yes")

    # --- EDGES ---
    if edges:
        print(f"\n\n🎯 ASYMMETRIC PLAYS (Buy Yes, small cost × huge upside)")
        if brief:
            print(f"{'Market':<55} {'Resolves':<10} {'Yes%':<8} {'Upside':<8} {'Vol':<10} {'Safety'}")
            print("-" * 110)
            for c in edges:
                q = c["question"][:50] + ".." if len(c["question"]) > 50 else c["question"]
                upside = f"{1/c['yes_p']:.1f}x" if c['yes_p'] > 0 else "∞"
                safe = f"{'🟢' if c['is_safe'] else '🟡'}"
                print(f"{q:<55} {c['resolve_str']:<10} {c['yes_p']*100:<7.1f}% {upside:<8} {fmt_num(c['volume']):<10} {safe} {c['safety_label']}")
        else:
            for c in edges:
                upside = f"{1/c['yes_p']:.1f}x" if c['yes_p'] > 0 else "∞×"
                print(f"\n  {'─' * 60}")
                print(f"  {c['question']}")
                print(f"  Resolves: {c['resolve_str']}  |  Yes: {c['yes_p']*100:.2f}¢  |  Upside: {upside}  |  Vol: {fmt_num(c['volume'])}")
                print(f"  Safety: {'🟢' if c['is_safe'] else '🟡'} {c['safety_label']}")

    print()
    print("─" * 60)
    print(f"  Analyzed {len(candidates)} markets · Always check orderbook before trading")
    print()


if __name__ == "__main__":
    main()
