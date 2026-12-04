#!/usr/bin/env python3
"""Pure-Python fast OSM PBF parking extractor (zero external dependencies: struct + zlib)."""
import json, math, os, struct, sys, time, zlib
from collections import Counter

def read_varint(buf, pos):
    res = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        res |= (b & 0x7F) << shift
        if not (b & 0x80):
            return res, pos
        shift += 7

def unzigzag(n):
    return (n >> 1) ^ -(n & 1)

def iter_packed_varints(buf):
    pos = 0
    n = len(buf)
    while pos < n:
        v, pos = read_varint(buf, pos)
        yield v

def iter_packed_svarints(buf):
    pos = 0
    n = len(buf)
    while pos < n:
        v, pos = read_varint(buf, pos)
        yield (v >> 1) ^ -(v & 1)

def parse_fields(buf):
    pos = 0
    n = len(buf)
    while pos < n:
        tag, pos = read_varint(buf, pos)
        fnum = tag >> 3
        wtype = tag & 7
        if wtype == 0:
            v, pos = read_varint(buf, pos)
            yield fnum, 0, v
        elif wtype == 2:
            ln, pos = read_varint(buf, pos)
            yield fnum, 2, buf[pos:pos + ln]
            pos += ln
        elif wtype == 5:
            yield fnum, 5, buf[pos:pos + 4]
            pos += 4
        elif wtype == 1:
            yield fnum, 1, buf[pos:pos + 8]
            pos += 8
        else:
            break

def iter_pbf_blobs(path):
    with open(path, "rb") as f:
        while True:
            hdr_len_bytes = f.read(4)
            if len(hdr_len_bytes) < 4:
                break
            hdr_len = struct.unpack(">I", hdr_len_bytes)[0]
            hdr = f.read(hdr_len)
            btype = ""
            dsize = 0
            for fnum, wt, val in parse_fields(hdr):
                if fnum == 1 and wt == 2:
                    btype = val.decode("utf-8", errors="ignore")
                elif fnum == 3 and wt == 0:
                    dsize = val
            blob = f.read(dsize)
            if btype != "OSMData":
                continue
            yield blob

def decompress_blob(blob):
    raw = None
    zdata = None
    for fnum, wt, val in parse_fields(blob):
        if fnum == 1 and wt == 2:
            raw = val
        elif fnum == 3 and wt == 2:
            zdata = val
    if raw is not None:
        return raw
    if zdata is not None:
        return zlib.decompress(zdata)
    return b""

def parse_string_table(buf):
    strs = []
    for fnum, wt, val in parse_fields(buf):
        if fnum == 1 and wt == 2:
            strs.append(val.decode("utf-8", errors="replace"))
    return strs

def is_regulated_parking(tags):
    """Return (zone_color, note) if tags indicate verified regulated street/surface parking, else None."""
    # Exclude private/underground/multi-storey/bicycle/motorcycle-only
    if tags.get("access") in ("private", "no", "customers"):
        return None
    if tags.get("parking") in ("underground", "multi-storey", "rooftop", "sheds", "carports", "garage_boxes"):
        return None

    # Check highway parking:* tags (modern + legacy OSM parking:lane scheme)
    hw = tags.get("highway")
    if hw:
        fee_yes = False
        color = None
        zone_txt = ""
        for k, v in tags.items():
            kl = k.lower()
            vl = v.lower()
            if ("parking:" in kl) and (":fee" in kl) and vl in ("yes", "interval", "conditional"):
                fee_yes = True
            if ("parking:" in kl) and (":restriction" in kl or ":zone" in kl or ":colour" in kl or ":color" in kl or ":condition" in kl):
                if any(w in vl for w in ("ticket", "disc", "residents", "azul", "blue", "verde", "green", "naranja", "orange", "rojo", "red", "ora", "ser", "ota", "blava", "verda", "taronja")):
                    fee_yes = True
                zone_txt += " " + vl
        if not fee_yes:
            return None
        # Determine tariff color from tags
        all_txt = zone_txt + " " + " ".join(f"{k}={v}" for k, v in tags.items() if "parking" in k or "zone" in k or "colour" in k).lower()
        if any(w in all_txt for w in ("verde", "verda", "green", "residents", "residentes")):
            if any(w in all_txt for w in ("azul", "blava", "blue")):
                color = "blue"
            else:
                color = "green"
        elif any(w in all_txt for w in ("naranja", "taronja", "orange")):
            color = "orange"
        elif any(w in all_txt for w in ("rojo", "roja", "vermell", "red", "alta_rot")):
            color = "red"
        elif any(w in all_txt for w in ("magenta", "morado", "purple")):
            color = "purple"
        elif any(w in all_txt for w in ("azul", "blava", "blue", "ticket")):
            color = "blue"
        elif "disc" in all_txt:
            color = "free_limited"
        else:
            color = "blue"
        return color, tags.get("name", "")

    # Check amenity=parking on street_side / lane / surface with explicit fee=yes or ORA/SER/Zona Azul name
    if tags.get("amenity") == "parking":
        ptype = tags.get("parking", "")
        fee = tags.get("fee", "").lower()
        name = tags.get("name", "")
        op = tags.get("operator", "")
        comb = f"{name} {op} {tags.get('zone','')} {tags.get('parking:zone','')} {tags.get('colour','')}".lower()
        is_ora_named = any(w in comb for w in ("zona azul", "zona blava", "zona verde", "zona verda", "zona naranja", "zona taronja", "ora", "ota", "ser ", "sare", "estacionamiento regulado", "aparcament regulat", "telpark", "eysa", "dornier"))
        if ptype in ("street_side", "lane") and (fee == "yes" or is_ora_named):
            if any(w in comb for w in ("verde", "verda", "green", "resident")):
                return "green", name
            if any(w in comb for w in ("naranja", "taronja", "orange")):
                return "orange", name
            if any(w in comb for w in ("rojo", "roja", "red")):
                return "red", name
            return "blue", name
    return None

def extract_pbf(pbf_path):
    t0 = time.time()
    ways = []
    needed_nodes = set()
    block_count = 0
    way_blocks_parsed = 0
    dense_blocks_total = 0

    # Pass 1: find all matching parking ways
    for blob in iter_pbf_blobs(pbf_path):
        block_count += 1
        data = decompress_blob(blob)
        st_buf = None
        groups = []
        for fnum, wt, val in parse_fields(data):
            if fnum == 1 and wt == 2:
                st_buf = val
            elif fnum == 2 and wt == 2:
                groups.append(val)
        if not st_buf or not groups:
            continue
        # Fast pre-check before decoding string table!
        if (b"parking" not in st_buf) and (b"zona" not in st_buf.lower()) and (b"fee" not in st_buf):
            continue
        # Check if any group has ways (field 3)
        has_way = False
        for g in groups:
            for gf, gwt, _ in parse_fields(g):
                if gf == 3 and gwt == 2:
                    has_way = True
                    break
            if has_way:
                break
        if not has_way:
            continue
        way_blocks_parsed += 1
        st = parse_string_table(st_buf)
        for g in groups:
            for gf, gwt, gval in parse_fields(g):
                if gf != 3 or gwt != 2:
                    continue
                wid = 0
                keys_buf = None
                vals_buf = None
                refs_buf = None
                for wf, wwt, wval in parse_fields(gval):
                    if wf == 1 and wwt == 0:
                        wid = wval
                    elif wf == 2 and wwt == 2:
                        keys_buf = wval
                    elif wf == 3 and wwt == 2:
                        vals_buf = wval
                    elif wf == 8 and wwt == 2:
                        refs_buf = wval
                if not keys_buf or not vals_buf or not refs_buf:
                    continue
                tags = {}
                for ki, vi in zip(iter_packed_varints(keys_buf), iter_packed_varints(vals_buf)):
                    tags[st[ki]] = st[vi]
                res = is_regulated_parking(tags)
                if res is not None:
                    color, name = res
                    refs = []
                    cur = 0
                    for d in iter_packed_svarints(refs_buf):
                        cur += d
                        refs.append(cur)
                        needed_nodes.add(cur)
                    if len(refs) >= 2:
                        ways.append((wid, color, name, refs, tags.get("amenity") == "parking"))

    print(f"Pass 1 done in {time.time()-t0:.1f}s: blocks={block_count} way_blocks={way_blocks_parsed} matched_ways={len(ways)} needed_nodes={len(needed_nodes)}", flush=True)

    # Pass 2: resolve coordinates ONLY for needed_nodes
    t1 = time.time()
    node_coords = {}
    if needed_nodes:
        min_id = min(needed_nodes)
        max_id = max(needed_nodes)
        for blob in iter_pbf_blobs(pbf_path):
            data = decompress_blob(blob)
            gran = 100
            lat_off = 0
            lon_off = 0
            groups = []
            for fnum, wt, val in parse_fields(data):
                if fnum == 2 and wt == 2:
                    groups.append(val)
                elif fnum == 17 and wt == 0:
                    gran = val
                elif fnum == 19 and wt == 0:
                    lat_off = val
                elif fnum == 20 and wt == 0:
                    lon_off = val
            for g in groups:
                for gf, gwt, gval in parse_fields(g):
                    if gf != 2 or gwt != 2:
                        continue
                    dense_blocks_total += 1
                    ids_b = lats_b = lons_b = None
                    for df, dwt, dval in parse_fields(gval):
                        if df == 1 and dwt == 2:
                            ids_b = dval
                        elif df == 8 and dwt == 2:
                            lats_b = dval
                        elif df == 9 and dwt == 2:
                            lons_b = dval
                    if not (ids_b and lats_b and lons_b):
                        continue
                    cid = clat = clon = 0
                    for di, dla, dlo in zip(iter_packed_svarints(ids_b), iter_packed_svarints(lats_b), iter_packed_svarints(lons_b)):
                        cid += di
                        clat += dla
                        clon += dlo
                        if cid in needed_nodes:
                            lat = 1e-9 * (lat_off + gran * clat)
                            lng = 1e-9 * (lon_off + gran * clon)
                            node_coords[cid] = (round(lng, 5), round(lat, 5))
                    if len(node_coords) >= len(needed_nodes):
                        break
            if len(node_coords) >= len(needed_nodes):
                break
    print(f"Pass 2 done in {time.time()-t1:.1f}s: resolved {len(node_coords)}/{len(needed_nodes)} nodes (dense_blocks={dense_blocks_total})", flush=True)
    return ways, node_coords

if __name__ == "__main__":
    pbf = sys.argv[1]
    out_json = sys.argv[2]
    ways, node_coords = extract_pbf(pbf)
    features = []
    for wid, color, name, refs, is_area in ways:
        coords = [list(node_coords[r]) for r in refs if r in node_coords]
        if len(coords) < 2:
            continue
        geom_type = "Polygon" if (is_area and len(coords) >= 4 and coords[0] == coords[-1]) else "LineString"
        geom = {"type": geom_type, "coordinates": [coords] if geom_type == "Polygon" else coords}
        props = {"zoneId": color}
        if name:
            props["name"] = name
        features.append({"type": "Feature", "properties": props, "geometry": geom})
    with open(out_json, "w") as f:
        json.dump({"type": "FeatureCollection", "features": features}, f, separators=(",", ":"), ensure_ascii=False)
    print(f"Wrote {len(features)} features to {out_json}")
