#!/usr/bin/env python3
"""Normalize and optimize GeoJSON files in public/maps/ (5-decimal precision, allowed props, optional RDP)."""
import json, math, os, sys

ALLOWED_PROPS = {"zoneId", "name", "shortLabel", "sectorNote", "legendLabel"}

def round_coords(coords, decimals=5):
    if not isinstance(coords, list) or not coords:
        return coords
    if isinstance(coords[0], (int, float)):
        return [round(coords[0], decimals), round(coords[1], decimals)]
    return [round_coords(c, decimals) for c in coords]

def rdp_ll(pts, eps_deg=0.000012):
    if len(pts) <= 2:
        return pts
    x1, y1 = pts[0]
    x2, y2 = pts[-1]
    dx, dy = x2 - x1, y2 - y1
    norm = math.hypot(dx, dy)
    max_d = -1.0
    idx = 0
    for i in range(1, len(pts) - 1):
        px, py = pts[i]
        d = math.hypot(px - x1, py - y1) if norm < 1e-12 else abs(dy * px - dx * py + x2 * y1 - y2 * x1) / norm
        if d > max_d:
            max_d = d
            idx = i
    if max_d > eps_deg:
        left = rdp_ll(pts[:idx + 1], eps_deg)
        right = rdp_ll(pts[idx:], eps_deg)
        return left[:-1] + right
    return [pts[0], pts[-1]]

def simplify_geom(geom, eps_deg=0.000012):
    t = geom.get("type")
    c = geom.get("coordinates")
    if t == "LineString":
        c = rdp_ll(c, eps_deg)
    elif t == "MultiLineString":
        c = [rdp_ll(line, eps_deg) for line in c if len(line) >= 2]
    elif t == "Polygon":
        new_rings = []
        for ring in c:
            if len(ring) >= 4:
                s = rdp_ll(ring, eps_deg)
                if len(s) >= 4:
                    if s[0] != s[-1]:
                        s.append(s[0])
                    new_rings.append(s)
                else:
                    new_rings.append(ring)
        c = new_rings
    elif t == "MultiPolygon":
        new_polys = []
        for poly in c:
            new_rings = []
            for ring in poly:
                if len(ring) >= 4:
                    s = rdp_ll(ring, eps_deg)
                    if len(s) >= 4:
                        if s[0] != s[-1]:
                            s.append(s[0])
                        new_rings.append(s)
                    else:
                        new_rings.append(ring)
            if new_rings:
                new_polys.append(new_rings)
        c = new_polys
    return {"type": t, "coordinates": round_coords(c, 5)}

def normalize_file(path, eps_deg=0.000012):
    before = os.path.getsize(path)
    with open(path) as f:
        data = json.load(f)
    clean_features = []
    for feat in data.get("features", []):
        props = {k: v for k, v in (feat.get("properties") or {}).items() if k in ALLOWED_PROPS and v is not None}
        geom = simplify_geom(feat["geometry"], eps_deg)
        if not geom.get("coordinates"):
            continue
        clean_features.append({"type": "Feature", "properties": props, "geometry": geom})
    out = {"type": "FeatureCollection", "features": clean_features}
    with open(path, "w") as f:
        json.dump(out, f, separators=(",", ":"), ensure_ascii=False)
    after = os.path.getsize(path)
    return before, after, len(clean_features)

if __name__ == "__main__":
    targets = sys.argv[1:]
    if not targets:
        maps_dir = os.path.join(os.getcwd(), "public/maps")
        targets = sorted(os.path.join(maps_dir, f) for f in os.listdir(maps_dir) if f.endswith(".geojson"))
    for p in targets:
        b, a, n = normalize_file(p)
        print(f"{os.path.basename(p):34s} {n:5d} feats  {b/1024:7.1f} KB -> {a/1024:7.1f} KB")
