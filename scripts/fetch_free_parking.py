#!/usr/bin/env python3
"""Fetch and filter free disuasorio / park-and-ride & large public surface parkings across Spain via QLever OSM Planet."""

import json
import math
import os
import re
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CITIES_TS = os.path.join(ROOT, "src/data/citiesData.ts")
MUNI_JSON = os.path.join(ROOT, "src/data/municipalitiesData.json")
OUT_JSON = os.path.join(ROOT, "public/free-parking.json")
CACHE_PATH = "/home/sergio/.gemini/antigravity/brain/9552708e-d78f-4af0-8335-f9e6f17baecb/scratch/qlever_free_parking_cache.json"

QLEVER_ENDPOINT = "https://qlever.dev/api/osm-planet"

QUERY_A = """PREFIX osmkey: <https://www.openstreetmap.org/wiki/Key:>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX ogc: <http://www.opengis.net/rdf#>
PREFIX osmrel: <https://www.openstreetmap.org/relation/>
PREFIX osm2rdf: <https://osm2rdf.cs.uni-freiburg.de/rdf#>
SELECT ?osm ?name ?street ?pr ?fee ?access ?ptype ?cap ?area ?wkt WHERE {
  ?osm osmkey:amenity "parking" ;
       ogc:sfIntersects osmrel:1311341 ;
       osmkey:park_ride ?pr ;
       geo:hasGeometry/geo:asWKT ?wkt .
  OPTIONAL { ?osm osmkey:name ?name }
  OPTIONAL { ?osm <https://www.openstreetmap.org/wiki/Key:addr:street> ?street }
  OPTIONAL { ?osm osmkey:fee ?fee }
  OPTIONAL { ?osm osmkey:access ?access }
  OPTIONAL { ?osm osmkey:parking ?ptype }
  OPTIONAL { ?osm osmkey:capacity ?cap }
  OPTIONAL { ?osm osm2rdf:area ?area }
}"""

QUERY_A2 = """PREFIX osmkey: <https://www.openstreetmap.org/wiki/Key:>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX ogc: <http://www.opengis.net/rdf#>
PREFIX osmrel: <https://www.openstreetmap.org/relation/>
PREFIX osm2rdf: <https://osm2rdf.cs.uni-freiburg.de/rdf#>
SELECT ?osm ?name ?street ?pr ?fee ?access ?ptype ?cap ?area ?wkt WHERE {
  {
    SELECT ?osm ?name WHERE {
      ?osm osmkey:amenity "parking" ;
           ogc:sfIntersects osmrel:1311341 ;
           osmkey:name ?name .
      FILTER(CONTAINS(LCASE(?name), "disuasori") || CONTAINS(LCASE(?name), "dissuasiu") || CONTAINS(LCASE(?name), "p+r") || CONTAINS(LCASE(?name), "park & ride") || CONTAINS(LCASE(?name), "park and ride"))
    }
  }
  ?osm geo:hasGeometry/geo:asWKT ?wkt .
  OPTIONAL { ?osm <https://www.openstreetmap.org/wiki/Key:addr:street> ?street }
  OPTIONAL { ?osm osmkey:park_ride ?pr }
  OPTIONAL { ?osm osmkey:fee ?fee }
  OPTIONAL { ?osm osmkey:access ?access }
  OPTIONAL { ?osm osmkey:parking ?ptype }
  OPTIONAL { ?osm osmkey:capacity ?cap }
  OPTIONAL { ?osm osm2rdf:area ?area }
}"""

QUERY_B = """PREFIX osmkey: <https://www.openstreetmap.org/wiki/Key:>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX ogc: <http://www.opengis.net/rdf#>
PREFIX osmrel: <https://www.openstreetmap.org/relation/>
PREFIX osm2rdf: <https://osm2rdf.cs.uni-freiburg.de/rdf#>
SELECT ?osm ?name ?street ?access ?ptype ?cap ?area ?wkt WHERE {
  ?osm osmkey:amenity "parking" ;
       ogc:sfIntersects osmrel:1311341 ;
       osmkey:fee "no" ;
       geo:hasGeometry/geo:asWKT ?wkt .
  { ?osm osm2rdf:area ?area . FILTER(?area >= 600) }
  UNION
  { ?osm osmkey:capacity ?cap . }
  OPTIONAL { ?osm osmkey:name ?name }
  OPTIONAL { ?osm <https://www.openstreetmap.org/wiki/Key:addr:street> ?street }
  OPTIONAL { ?osm osmkey:access ?access }
  OPTIONAL { ?osm osmkey:parking ?ptype }
  OPTIONAL { ?osm osmkey:capacity ?cap }
  OPTIONAL { ?osm osm2rdf:area ?area }
}"""

PARK_RIDE_VALUES = {"yes", "bus", "train", "metro", "tram", "ferry", "designated"}
BAD_FEE_VALUES = {"yes", "interval", "donation"}
BAD_ACCESS_VALUES = {
    "private", "customers", "no", "residents", "employees", "permit",
    "delivery", "agricultural", "forestry", "military", "students",
    "disabled", "destination",
}
BAD_PARKING_TYPES = {
    "underground", "multi-storey", "street_side", "lane", "rooftop",
    "carports", "sheds", "garage_boxes", "garages", "half_on_kerb",
    "on_kerb", "shoulder",
}

PARK_RIDE_NAME_RE = re.compile(
    r"\b(disuasori\w*|dissuasiu\w*|p\+r|park\s*(?:&|and|\+)?\s*ride)\b",
    re.I,
)
RETAIL_NAME_RE = re.compile(
    r"(mercadona|lidl|aldi|carrefour|alcampo|eroski|consum|ahorramas|bonpreu|esclat|"
    r"hipercor|corte\s*ingl[eé]s|leroy\s*merlin|ikea|decathlon|mediamarkt|bricomart|obramat|"
    r"mcdonald|burger\s*king|kfc|gasolinera|repsol|cepsa|galp|shell|bp\b|"
    r"\bhotel\b|\bhostal\b|\bcamping\b|tanatorio|cementerio|cl[ií]nica|colegio|instituto|"
    r"guarder[ií]a|\bgolf\b|\bresidencia\b|hospital\s+privad|supermercado|hipermercado|"
    r"centro\s+comercial|\bcc\b|outlet|factory)",
    re.I,
)
GENERIC_NAME_RE = re.compile(
    r"^(parking|aparcamiento|aparcament|p[àa]rquing|estacionamiento|zona\s+de\s+aparcamiento|parquing|p\d*)$",
    re.I,
)
COORD_PAIR_RE = re.compile(r"(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)")


def load_cities():
    src = open(CITIES_TS, encoding="utf-8").read()
    pat = re.compile(
        r"^  \{\n    id: '([^']+)',\n    name: '([^']+)',\n"
        r"(?:    [^\n]+\n)*?"
        r"    lat: ([-0-9.]+),\n    lng: ([-0-9.]+),\n    radiusKm: ([0-9.]+),",
        re.M,
    )
    capitals = [
        {
            "id": m.group(1),
            "name": m.group(2),
            "lat": float(m.group(3)),
            "lng": float(m.group(4)),
            "radiusKm": float(m.group(5)),
        }
        for m in pat.finditer(src)
    ]
    assert len(capitals) == 52, f"Expected 52 capitals in citiesData.ts, got {len(capitals)}"
    assert any(c["id"] == "madrid" for c in capitals), "Missing madrid in capitals parser"

    munis_raw = json.load(open(MUNI_JSON, encoding="utf-8"))
    munis = [
        {
            "id": c["id"],
            "name": c["name"],
            "lat": float(c["lat"]),
            "lng": float(c["lng"]),
            "radiusKm": float(c.get("radiusKm", 8)),
        }
        for c in munis_raw
    ]
    all_cities = capitals + munis
    assert len(all_cities) == 368, f"Expected 368 cities total, got {len(all_cities)}"
    return all_cities


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return r * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def run_sparql(label, sparql, cache):
    if label in cache:
        return cache[label]
    t0 = time.time()
    body = urllib.parse.urlencode({"query": sparql}).encode("utf-8")
    req = urllib.request.Request(
        QLEVER_ENDPOINT,
        data=body,
        headers={
            "Accept": "application/sparql-results+json",
            "User-Agent": "ParkHour/1.0 (+offline-free-parking)",
        },
    )
    raw = urllib.request.urlopen(req, timeout=90).read().decode("utf-8", errors="replace")
    data = json.loads(raw)
    bindings = data.get("results", {}).get("bindings", [])
    compact = [
        {k: v.get("value") for k, v in row.items()}
        for row in bindings
    ]
    cache[label] = compact
    os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
    json.dump(cache, open(CACHE_PATH, "w", encoding="utf-8"), ensure_ascii=False)
    print(f"  [qlever {label}] {len(compact)} rows in {time.time() - t0:.2f}s", flush=True)
    return compact


def parse_wkt_centroid(wkt):
    if not wkt:
        return None
    pts = COORD_PAIR_RE.findall(wkt)
    if not pts:
        return None
    # Drop closing duplicate vertex on rings if > 3 points
    if len(pts) > 3 and pts[0] == pts[-1]:
        pts = pts[:-1]
    lons = [float(p[0]) for p in pts]
    lats = [float(p[1]) for p in pts]
    return sum(lats) / len(lats), sum(lons) / len(lons)


def parse_capacity(cap_raw):
    if not cap_raw:
        return None
    m = re.search(r"\d+", str(cap_raw))
    return int(m.group()) if m else None


def normalize_name(raw_name, street_raw, is_park_ride):
    name = re.sub(r"\s+", " ", (raw_name or "").strip())
    meaningful = bool(name) and not GENERIC_NAME_RE.match(name)
    if meaningful:
        if len(name) > 72:
            name = name[:69].rstrip() + "..."
        return name, True
    base = "Aparcamiento disuasorio" if is_park_ride else "Aparcamiento gratuito"
    street = re.sub(r"\s+", " ", (street_raw or "").strip())
    if street and len(street) <= 36:
        return f"{base} · {street}", False
    return base, False


def filter_rows(rows_a, rows_b):
    merged = {}
    for row in rows_a:
        osm_id = row.get("osm")
        if not osm_id:
            continue
        cur = merged.setdefault(osm_id, {})
        for k, v in row.items():
            if v is not None and not cur.get(k):
                cur[k] = v
    for row in rows_b:
        osm_id = row.get("osm")
        if not osm_id:
            continue
        cur = merged.setdefault(osm_id, {})
        cur.setdefault("fee", "no")
        for k, v in row.items():
            if v is not None and not cur.get(k):
                cur[k] = v

    candidates = []
    for row in merged.values():
        centroid = parse_wkt_centroid(row.get("wkt"))
        if not centroid:
            continue
        lat, lon = centroid

        fee = (row.get("fee") or "").strip().lower()
        access = (row.get("access") or "").strip().lower()
        ptype = (row.get("ptype") or "").strip().lower()
        park_ride = (row.get("pr") or "").strip().lower()
        raw_name = row.get("name") or ""

        if fee in BAD_FEE_VALUES or access in BAD_ACCESS_VALUES:
            continue

        is_pr_tag = park_ride in PARK_RIDE_VALUES
        is_pr_name = bool(PARK_RIDE_NAME_RE.search(raw_name))
        is_park_ride = is_pr_tag or is_pr_name

        cap = parse_capacity(row.get("cap"))
        area_val = float(row["area"]) if row.get("area") else 0.0

        if is_park_ride:
            if ptype in {"street_side", "lane", "underground", "multi-storey"} and fee == "yes":
                continue
            if RETAIL_NAME_RE.search(raw_name):
                continue
            eff_cap = cap if cap is not None else max(int(area_val / 30), 40)
        else:
            if fee != "no":
                continue
            if access and access not in {"yes", "public", "permissive"}:
                continue
            if ptype in BAD_PARKING_TYPES or (ptype and ptype != "surface"):
                continue
            if RETAIL_NAME_RE.search(raw_name):
                continue
            if cap is not None:
                if cap < 20:
                    continue
                eff_cap = cap
            else:
                if area_val < 600.0:
                    continue
                eff_cap = max(int(area_val / 30), 25)

        name, has_meaningful_name = normalize_name(raw_name, row.get("street"), is_park_ride)
        candidates.append({
            "name": name,
            "has_name": has_meaningful_name,
            "lat": round(lat, 5),
            "lng": round(lon, 5),
            "is_pr": 1 if is_park_ride else 0,
            "eff_cap": eff_cap,
        })
    return candidates


def assign_to_cities(candidates, cities):
    by_city = {c["id"]: [] for c in cities}
    for cand in candidates:
        best_city = None
        best_dist = 1e9
        clat, clng = cand["lat"], cand["lng"]
        for c in cities:
            if abs(c["lat"] - clat) > 0.2 or abs(c["lng"] - clng) > 0.25:
                continue
            d = haversine_km(clat, clng, c["lat"], c["lng"])
            if d < best_dist:
                best_dist = d
                best_city = c
        if not best_city:
            continue
        max_km = min(max(best_city["radiusKm"], 4.0), 12.0)
        if best_dist > max_km:
            continue
        cand_copy = dict(cand)
        cand_copy["dist_km"] = best_dist
        by_city[best_city["id"]].append(cand_copy)

    city_lookup = {c["id"]: c for c in cities}
    result = {}
    total_spots = 0
    total_pr = 0

    for cid, items in by_city.items():
        if not items:
            continue
        c = city_lookup[cid]
        cap_limit = 35 if c["radiusKm"] >= 12 else (20 if c["radiusKm"] >= 8 else 15)

        items.sort(
            key=lambda x: (
                x["is_pr"],
                1 if x["has_name"] else 0,
                min(x["eff_cap"], 500) / (1.0 + x["dist_km"] * 0.45),
            ),
            reverse=True,
        )

        kept = []
        for item in items:
            if any(haversine_km(item["lat"], item["lng"], k["lat"], k["lng"]) < 0.08 for k in kept):
                continue
            kept.append(item)
            if len(kept) >= cap_limit:
                break

        if kept:
            result[cid] = [
                [k["name"], k["lat"], k["lng"], k["is_pr"]]
                for k in kept
            ]
            total_spots += len(kept)
            total_pr += sum(k["is_pr"] for k in kept)

    return result, total_spots, total_pr


def main():
    cities = load_cities()
    cache = {}
    if os.path.exists(CACHE_PATH):
        try:
            cache = json.load(open(CACHE_PATH, encoding="utf-8"))
        except Exception:
            cache = {}

    rows_a = run_sparql("query_a_park_ride", QUERY_A, cache)
    rows_a2 = run_sparql("query_a2_disuasorio_names", QUERY_A2, cache)
    rows_b = run_sparql("query_b_fee_no_surface", QUERY_B, cache)

    candidates = filter_rows(rows_a + rows_a2, rows_b)
    result, total_spots, total_pr = assign_to_cities(candidates, cities)

    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(result, f, separators=(",", ":"), ensure_ascii=False)

    size_kb = os.path.getsize(OUT_JSON) / 1024.0
    print(
        f"\nSaved {OUT_JSON}: {len(result)}/{len(cities)} cities, "
        f"{total_spots} spots ({total_pr} explicit P+R / disuasorios), {size_kb:.1f} KB"
    )
    for sample_id in ["madrid", "barcelona", "valencia", "sevilla", "girona", "vic", "bilbao", "zaragoza"]:
        spots = result.get(sample_id, [])
        pr_n = sum(1 for s in spots if s[3] == 1)
        print(f"  {sample_id:12s}: {len(spots):2d} spots ({pr_n} P+R) -> {[s[0] for s in spots[:3]]}")


if __name__ == "__main__":
    main()
