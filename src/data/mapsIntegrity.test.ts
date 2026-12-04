import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CITIES } from './cities';

const MAPS_DIR = path.resolve(process.cwd(), 'public/maps');

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function collectSampleCoords(geometry: GeoJSON.Geometry): [number, number][] {
  const pts: [number, number][] = [];
  const pushRing = (coords: GeoJSON.Position[]) => {
    if (coords.length === 0) return;
    pts.push([coords[0][0], coords[0][1]]);
    if (coords.length > 1) {
      const mid = coords[Math.floor(coords.length / 2)];
      pts.push([mid[0], mid[1]]);
    }
  };

  if (geometry.type === 'Point') {
    pts.push([geometry.coordinates[0], geometry.coordinates[1]]);
  } else if (geometry.type === 'LineString') {
    pushRing(geometry.coordinates);
  } else if (geometry.type === 'MultiLineString' || geometry.type === 'Polygon') {
    for (const part of geometry.coordinates) pushRing(part);
  } else if (geometry.type === 'MultiPolygon') {
    for (const poly of geometry.coordinates) {
      for (const ring of poly) pushRing(ring);
    }
  }
  return pts;
}

describe('Interactive GeoJSON maps integrity', () => {
  const mappedCities = CITIES.filter((c) => c.hasMap);

  it('every city with hasMap: true has a valid non-empty GeoJSON with matching zoneIds and coordinates', () => {
    expect(mappedCities.length).toBeGreaterThanOrEqual(14);

    for (const city of mappedCities) {
      const filePath = path.join(MAPS_DIR, `${city.id}.geojson`);
      expect(fs.existsSync(filePath), `Missing map file for ${city.id}`).toBe(true);

      const raw = fs.readFileSync(filePath, 'utf-8');
      const geo = JSON.parse(raw) as GeoJSON.FeatureCollection;
      expect(geo.type, `Invalid GeoJSON type for ${city.id}`).toBe('FeatureCollection');
      expect(geo.features.length, `Empty features for ${city.id}`).toBeGreaterThan(0);

      const validZoneIds = new Set(city.zones.map((z) => z.id));
      const maxKm = Math.max(city.radiusKm * 3.5, 30);

      for (const feat of geo.features) {
        const zoneId = feat.properties?.zoneId as string | undefined;
        expect(
          zoneId && validZoneIds.has(zoneId),
          `${city.id}: feature zoneId "${zoneId}" is not in city.zones (${Array.from(validZoneIds).join(', ')})`,
        ).toBe(true);

        const samples = collectSampleCoords(feat.geometry);
        expect(samples.length, `${city.id}: feature without coordinates`).toBeGreaterThan(0);

        for (const [lng, lat] of samples) {
          expect(lng, `${city.id}: invalid lng ${lng}`).toBeGreaterThan(-19);
          expect(lng, `${city.id}: invalid lng ${lng}`).toBeLessThan(5);
          expect(lat, `${city.id}: invalid lat ${lat}`).toBeGreaterThan(27);
          expect(lat, `${city.id}: invalid lat ${lat}`).toBeLessThan(44.5);

          const dist = haversineKm(city.lat, city.lng, lat, lng);
          expect(
            dist,
            `${city.id}: coordinate [${lng}, ${lat}] is ${dist.toFixed(1)}km from city center (max ${maxKm}km)`,
          ).toBeLessThan(maxKm);
        }
      }
    }
  }, 30_000);

  it('every GeoJSON file in public/maps/ is wired to a city with hasMap: true', () => {
    const files = fs.readdirSync(MAPS_DIR).filter((f) => f.endsWith('.geojson'));
    const mappedIds = new Set(mappedCities.map((c) => c.id));
    for (const file of files) {
      const id = file.replace(/\.geojson$/, '');
      expect(mappedIds.has(id), `Orphan map file ${file} is not marked hasMap: true`).toBe(true);
    }
  });
});
