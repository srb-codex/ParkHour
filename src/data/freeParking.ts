import type { FreeParkingSpot } from '../types/parking';

export type FreeParkingTuple = [string, number, number, 0 | 1];

let cachedIndexPromise: Promise<Record<string, FreeParkingSpot[]>> | null = null;

export function parseFreeParkingIndex(
  raw: Record<string, FreeParkingTuple[]>,
): Record<string, FreeParkingSpot[]> {
  const parsed: Record<string, FreeParkingSpot[]> = {};
  for (const [cityId, entries] of Object.entries(raw)) {
    if (!Array.isArray(entries)) continue;
    parsed[cityId] = entries.map(([name, lat, lng, isParkRide]) => ({
      name,
      lat,
      lng,
      isParkRide: isParkRide === 1,
    }));
  }
  return parsed;
}

export function loadFreeParkingIndex(): Promise<
  Record<string, FreeParkingSpot[]>
> {
  if (!cachedIndexPromise) {
    cachedIndexPromise = fetch(`${import.meta.env.BASE_URL}free-parking.json`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<Record<string, FreeParkingTuple[]>>;
      })
      .then(parseFreeParkingIndex)
      .catch(() => ({}));
  }
  return cachedIndexPromise;
}

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const r = 6_371_000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) ** 2 +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return r * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function findNearestFreeParking(
  lat: number,
  lng: number,
  spots: FreeParkingSpot[],
): { spot: FreeParkingSpot; distanceMeters: number } | null {
  let best: { spot: FreeParkingSpot; distanceMeters: number } | null = null;
  for (const spot of spots) {
    const distanceMeters = Math.round(
      haversineMeters(lat, lng, spot.lat, spot.lng),
    );
    if (!best || distanceMeters < best.distanceMeters) {
      best = { spot, distanceMeters };
    }
  }
  return best;
}

export function formatDistanceMeters(meters: number): string {
  if (meters < 1000) {
    return `${Math.round(meters)} m`;
  }
  return `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
}
