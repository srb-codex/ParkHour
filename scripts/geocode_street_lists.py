#!/usr/bin/env python3
"""Geocode curated official municipal street lists into verified GeoJSONs via IGN CartoCiudad."""
import json, math, os, re, sys, time, unicodedata, urllib.parse, urllib.request

CACHE_PATH = "/home/sergio/.gemini/antigravity/brain/9552708e-d78f-4af0-8335-f9e6f17baecb/scratch/cartociudad_cache.json"

def norm_txt(s):
    s = unicodedata.normalize("NFD", str(s or "")).encode("ascii", "ignore").decode("ascii").lower()
    return re.sub(r"[^a-z0-9]+", " ", s).strip()

def haversine_km(lat1, lng1, lat2, lng2):
    R = 6371.0
    dlat = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    a = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlng / 2) ** 2
    return R * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))

def parse_wkt_lines(wkt):
    lines = []
    if not wkt:
        return lines
    if wkt.startswith("MULTILINESTRING"):
        inner = wkt[len("MULTILINESTRING"):].strip()[1:-1]
        parts = re.findall(r"\(([^()]+)\)", inner)
    elif wkt.startswith("LINESTRING"):
        parts = [wkt[wkt.find("(") + 1 : wkt.rfind(")")]]
    else:
        return []
    for p in parts:
        pts = []
        for tok in p.split(","):
            xs = tok.strip().split()
            if len(xs) >= 2:
                pts.append([round(float(xs[0]), 5), round(float(xs[1]), 5)])
        if len(pts) >= 2:
            lines.append(pts)
    return lines

def clean_street_query(s):
    s = s.strip()
    s = re.sub(r"\(.*?\)", "", s)
    s = re.sub(r",.*$", "", s)
    s = re.sub(r"\b(?:n[º°]\s*(?:pares|impares)|en su totalidad)\b", "", s, flags=re.I)
    s = re.sub(r"^C/\s*", "Calle ", s, flags=re.I)
    s = re.sub(r"^Avda\.?\s*,?\s*", "Avenida ", s, flags=re.I)
    s = re.sub(r"^Av\.?\s+", "Avenida ", s, flags=re.I)
    s = re.sub(r"^Pza\.?\s*", "Plaza ", s, flags=re.I)
    s = re.sub(r"^P[º°]\.?\s*", "Paseo ", s, flags=re.I)
    s = re.sub(r"^Trva\.?\s*", "Travesía ", s, flags=re.I)
    s = re.sub(r"^Dr\.?\s+", "Doctor ", s, flags=re.I)
    s = re.sub(r"\s+", " ", s).strip(" .,-—")
    return s

def load_cache():
    if os.path.exists(CACHE_PATH):
        try:
            return json.load(open(CACHE_PATH))
        except Exception:
            return {}
    return {}

def save_cache(cache):
    os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
    with open(CACHE_PATH, "w") as f:
        json.dump(cache, f, ensure_ascii=False)

def query_cartociudad(street, muni, cache):
    key = f"{street}||{muni}"
    if key in cache:
        return cache[key]
    q = f"{street}, {muni}"
    url = "https://www.cartociudad.es/geocoder/api/geocoder/findJsonp?" + urllib.parse.urlencode({
        "q": q, "limit": "6"
    })
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "ParkHour/1.0"})
        raw = urllib.request.urlopen(req, timeout=12).read().decode("utf-8", errors="replace").strip()
        if raw.startswith("callback(") and raw.endswith(")"):
            raw = raw[9:-1]
        data = json.loads(raw)
        if not isinstance(data, list):
            data = [data] if isinstance(data, dict) else []
        cache[key] = data
        time.sleep(0.05)
        return data
    except Exception:
        return []

def geocode_city(city_id, cfg, cache, out_dir="public/maps"):
    muni_name = cfg["muni"]
    muni_norm = norm_txt(muni_name)
    clat, clng = cfg["lat"], cfg["lng"]
    max_km = max(cfg.get("radiusKm", 8) * 1.6, 8.0)

    features = []
    seen_geom = set()
    matched = 0
    total = len(cfg["streets"])

    for item in cfg["streets"]:
        raw_name = item["name"]
        zid = item["zoneId"]
        qname = clean_street_query(raw_name)
        if not qname:
            continue
        # Try with street prefix if none
        candidates = [qname]
        if not re.match(r"^(Calle|Avenida|Plaza|Paseo|Traves|Ronda|Camino|Carretera|Carrera|Glorieta|Cuesta|Callej|V[ií]a|Parque|Bulevar|Rambla)\b", qname, re.I):
            candidates.append("Calle " + qname)

        hits = []
        for cand in candidates:
            res = query_cartociudad(cand, muni_name, cache)
            for r in res:
                if not isinstance(r, dict) or not r.get("geom"):
                    continue
                rmuni = norm_txt(r.get("muni", ""))
                # Check muni name overlap or close proximity
                lines = parse_wkt_lines(r["geom"])
                if not lines:
                    continue
                pt0 = lines[0][0]
                d = haversine_km(clat, clng, pt0[1], pt0[0])
                if d > max_km:
                    continue
                if rmuni and muni_norm not in rmuni and rmuni not in muni_norm:
                    # allow only if very close (< 3km)
                    if d > 3.0:
                        continue
                # Verify name token similarity so CartoCiudad doesn't return random fallback street!
                raddr = norm_txt(r.get("address", ""))
                qtokens = [t for t in norm_txt(qname).split() if len(t) >= 3 and t not in ("calle", "avenida", "plaza", "paseo", "travesia", "del", "las", "los", "san", "santa")]
                if qtokens and raddr and not any(t in raddr for t in qtokens):
                    continue
                hits.append((r.get("address") or qname, lines))
            if hits:
                break

        if hits:
            matched += 1
            addr_lbl, lines = hits[0]
            for line in lines:
                sig = (zid, tuple(line[0]), tuple(line[-1]), len(line))
                if sig in seen_geom:
                    continue
                seen_geom.add(sig)
                features.append({
                    "type": "Feature",
                    "properties": {
                        "zoneId": zid,
                        "name": qname,
                    },
                    "geometry": {
                        "type": "LineString",
                        "coordinates": line,
                    },
                })

    rate = (matched / total * 100.0) if total else 0.0
    print(f"{city_id:32s}: matched {matched:3d}/{total:3d} ({rate:5.1f}%) -> {len(features):3d} lines", flush=True)
    if features and matched >= min(3, total):
        os.makedirs(out_dir, exist_ok=True)
        out_path = os.path.join(out_dir, f"{city_id}.geojson")
        with open(out_path, "w") as f:
            json.dump({"type": "FeatureCollection", "features": features}, f, separators=(",", ":"), ensure_ascii=False)
        return True, matched, total, len(features)
    return False, matched, total, 0

if __name__ == "__main__":
    spec_path = sys.argv[1]
    specs = json.load(open(spec_path))
    cache = load_cache()
    ok_cities = []
    for cid, cfg in specs.items():
        ok, m, t, nf = geocode_city(cid, cfg, cache)
        if ok:
            ok_cities.append((cid, m, t, nf))
        save_cache(cache)
    print(f"\nGeocoded {len(ok_cities)}/{len(specs)} cities cleanly!")
