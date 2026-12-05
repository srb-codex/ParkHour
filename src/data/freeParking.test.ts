import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CITIES } from './cities';
import {
  findNearestFreeParking,
  formatDistanceMeters,
  haversineMeters,
  parseFreeParkingIndex,
  type FreeParkingTuple,
} from './freeParking';

const FREE_PARKING_PATH = path.resolve(process.cwd(), 'public/free-parking.json');

describe('Offline free parking dataset & helpers', () => {
  it('exists, parses cleanly, matches valid cities within reasonable bounds, and covers >= 150 cities', () => {
    expect(fs.existsSync(FREE_PARKING_PATH)).toBe(true);
    const raw = JSON.parse(
      fs.readFileSync(FREE_PARKING_PATH, 'utf-8'),
    ) as Record<string, FreeParkingTuple[]>;

    const parsed = parseFreeParkingIndex(raw);
    const cityById = new Map(CITIES.map((c) => [c.id, c]));
    const cityIds = Object.keys(parsed);

    expect(cityIds.length).toBeGreaterThanOrEqual(150);

    for (const [cityId, spots] of Object.entries(parsed)) {
      const city = cityById.get(cityId);
      expect(city, `Unknown cityId "${cityId}" in free-parking.json`).toBeDefined();
      if (!city) continue;

      expect(spots.length).toBeGreaterThan(0);
      const maxMeters = Math.max(city.radiusKm * 2, 20) * 1000;

      for (const spot of spots) {
        expect(spot.name.trim().length).toBeGreaterThan(0);
        expect(Number.isFinite(spot.lat)).toBe(true);
        expect(Number.isFinite(spot.lng)).toBe(true);
        const dist = haversineMeters(city.lat, city.lng, spot.lat, spot.lng);
        expect(
          dist,
          `Spot "${spot.name}" in ${cityId} is ${(dist / 1000).toFixed(1)} km away`,
        ).toBeLessThan(maxMeters);
      }

      const tuples = raw[cityId];
      for (const tuple of tuples) {
        expect([0, 1]).toContain(tuple[3]);
      }
    }
  });

  it('finds nearest free parking and formats distances cleanly', () => {
    const nearest = findNearestFreeParking(40.4168, -3.7038, [
      { name: 'Lejano', lat: 40.45, lng: -3.72, isParkRide: true },
      { name: 'Cercano', lat: 40.419, lng: -3.705, isParkRide: false },
    ]);

    expect(nearest).not.toBeNull();
    expect(nearest?.spot.name).toBe('Cercano');
    expect(nearest?.distanceMeters).toBeLessThan(500);
    expect(formatDistanceMeters(340)).toBe('340 m');
    expect(formatDistanceMeters(1420)).toBe('1,4 km');
    expect(formatDistanceMeters(1480)).toBe('1,5 km');
  });
});
