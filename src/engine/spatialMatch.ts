const METERS_PER_DEG_LAT = 111_320;

export type SpatialRelation = 'inside' | 'on_street' | 'nearby' | 'outside';

export interface SpatialMatchResult {
  relation: SpatialRelation;
  distanceMeters: number;
  zoneId?: string;
  featureName?: string;
  nearestLatLng?: [number, number];
}

export interface SpatialMatchOptions {
  onStreetThresholdMeters?: number;
  polygonEdgeThresholdMeters?: number;
  nearbyThresholdMeters?: number;
  resolveFeatureMeta?: (
    feature: GeoJSON.Feature,
  ) => { zoneId?: string; name?: string } | null;
}

/**
 * Standard ray-casting point-in-ring check on WGS84 coordinates.
 */
export function pointInRing(
  lng: number,
  lat: number,
  ring: GeoJSON.Position[],
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];

    const intersects =
      yi > lat !== yj > lat &&
      lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/**
 * Checks whether (lng, lat) lies inside outer ring and outside any interior holes.
 */
export function pointInPolygon(
  lng: number,
  lat: number,
  rings: GeoJSON.Position[][],
): boolean {
  if (rings.length === 0 || !pointInRing(lng, lat, rings[0])) {
    return false;
  }
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(lng, lat, rings[i])) {
      return false;
    }
  }
  return true;
}

/**
 * Computes shortest Euclidean distance in meters (local equirectangular projection)
 * from (lat, lng) to GeoJSON segment [a, b], returning distance and nearest [lat, lng].
 */
export function distancePointToSegmentMeters(
  lat: number,
  lng: number,
  a: GeoJSON.Position,
  b: GeoJSON.Position,
): { distanceMeters: number; nearestLatLng: [number, number] } {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const metersPerDegLng = METERS_PER_DEG_LAT * cosLat;

  const ax = (a[0] - lng) * metersPerDegLng;
  const ay = (a[1] - lat) * METERS_PER_DEG_LAT;
  const bx = (b[0] - lng) * metersPerDegLng;
  const by = (b[1] - lat) * METERS_PER_DEG_LAT;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;

  let t = 0;
  if (lenSq > 0) {
    t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
  }

  const nearX = ax + t * dx;
  const nearY = ay + t * dy;

  return {
    distanceMeters: Math.hypot(nearX, nearY),
    nearestLatLng: [
      a[1] + t * (b[1] - a[1]),
      a[0] + t * (b[0] - a[0]),
    ],
  };
}

function closestOnCoords(
  lat: number,
  lng: number,
  coords: GeoJSON.Position[],
): { distanceMeters: number; nearestLatLng: [number, number] } | null {
  if (coords.length === 0) return null;
  if (coords.length === 1) {
    return distancePointToSegmentMeters(lat, lng, coords[0], coords[0]);
  }
  let bestDist = Infinity;
  let bestNearest: [number, number] = [coords[0][1], coords[0][0]];
  for (let i = 0; i < coords.length - 1; i++) {
    const res = distancePointToSegmentMeters(lat, lng, coords[i], coords[i + 1]);
    if (res.distanceMeters < bestDist) {
      bestDist = res.distanceMeters;
      bestNearest = res.nearestLatLng;
    }
  }
  return { distanceMeters: bestDist, nearestLatLng: bestNearest };
}

/**
 * Matches a GPS coordinate against a GeoJSON FeatureCollection completely offline:
 * returns `'inside'` if within a polygon, `'on_street'` within threshold,
 * `'nearby'` within nearby threshold, or `'outside'` otherwise.
 */
export function matchPositionToGeoJson(
  lat: number,
  lng: number,
  collection: GeoJSON.FeatureCollection,
  options: SpatialMatchOptions = {},
): SpatialMatchResult | null {
  if (!collection.features || collection.features.length === 0) {
    return null;
  }

  const onStreetThreshold = options.onStreetThresholdMeters ?? 35;
  const polygonEdgeThreshold = options.polygonEdgeThresholdMeters ?? 25;
  const nearbyThreshold = options.nearbyThresholdMeters ?? 250;

  let bestDist = Infinity;
  let bestIsPolygon = false;
  let bestMeta: { zoneId?: string; name?: string } = {};
  let bestNearest: [number, number] | undefined;

  const recordCandidate = (
    dist: number,
    isPolygon: boolean,
    meta: { zoneId?: string; name?: string },
    nearest: [number, number],
  ) => {
    if (dist < bestDist) {
      bestDist = dist;
      bestIsPolygon = isPolygon;
      bestMeta = meta;
      bestNearest = nearest;
    }
  };

  for (const feature of collection.features) {
    if (!feature.geometry) continue;

    let meta: { zoneId?: string; name?: string } | null;
    if (options.resolveFeatureMeta) {
      meta = options.resolveFeatureMeta(feature);
      if (meta === null) continue;
    } else {
      const props = (feature.properties ?? {}) as Record<string, unknown>;
      meta = {
        zoneId: typeof props.zoneId === 'string' ? props.zoneId : undefined,
        name: typeof props.name === 'string' ? props.name : undefined,
      };
    }

    const geom = feature.geometry;
    if (geom.type === 'Polygon') {
      if (pointInPolygon(lng, lat, geom.coordinates)) {
        return {
          relation: 'inside',
          distanceMeters: 0,
          zoneId: meta.zoneId,
          featureName: meta.name,
          nearestLatLng: [lat, lng],
        };
      }
      if (geom.coordinates.length > 0) {
        const edge = closestOnCoords(lat, lng, geom.coordinates[0]);
        if (edge) {
          recordCandidate(edge.distanceMeters, true, meta, edge.nearestLatLng);
        }
      }
    } else if (geom.type === 'MultiPolygon') {
      for (const rings of geom.coordinates) {
        if (pointInPolygon(lng, lat, rings)) {
          return {
            relation: 'inside',
            distanceMeters: 0,
            zoneId: meta.zoneId,
            featureName: meta.name,
            nearestLatLng: [lat, lng],
          };
        }
        if (rings.length > 0) {
          const edge = closestOnCoords(lat, lng, rings[0]);
          if (edge) {
            recordCandidate(edge.distanceMeters, true, meta, edge.nearestLatLng);
          }
        }
      }
    } else if (geom.type === 'LineString') {
      const hit = closestOnCoords(lat, lng, geom.coordinates);
      if (hit) {
        recordCandidate(hit.distanceMeters, false, meta, hit.nearestLatLng);
      }
    } else if (geom.type === 'MultiLineString') {
      for (const line of geom.coordinates) {
        const hit = closestOnCoords(lat, lng, line);
        if (hit) {
          recordCandidate(hit.distanceMeters, false, meta, hit.nearestLatLng);
        }
      }
    } else if (geom.type === 'Point') {
      const hit = distancePointToSegmentMeters(
        lat,
        lng,
        geom.coordinates,
        geom.coordinates,
      );
      recordCandidate(hit.distanceMeters, false, meta, hit.nearestLatLng);
    }
  }

  if (!Number.isFinite(bestDist)) {
    return null;
  }

  const streetCutoff = bestIsPolygon
    ? polygonEdgeThreshold
    : onStreetThreshold;
  let relation: SpatialRelation;
  if (bestDist <= streetCutoff) {
    relation = 'on_street';
  } else if (bestDist <= nearbyThreshold) {
    relation = 'nearby';
  } else {
    relation = 'outside';
  }

  return {
    relation,
    distanceMeters: Math.round(bestDist),
    zoneId: bestMeta.zoneId,
    featureName: bestMeta.name,
    nearestLatLng: bestNearest,
  };
}
