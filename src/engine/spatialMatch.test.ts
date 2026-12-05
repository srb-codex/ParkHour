import { describe, expect, it } from 'vitest';
import {
  distancePointToSegmentMeters,
  matchPositionToGeoJson,
  pointInPolygon,
} from './spatialMatch';

const SAMPLE_SQUARE: GeoJSON.Position[][] = [
  [
    [-3.7, 40.4],
    [-3.698, 40.4],
    [-3.698, 40.402],
    [-3.7, 40.402],
    [-3.7, 40.4],
  ],
];

const SAMPLE_WITH_HOLE: GeoJSON.Position[][] = [
  SAMPLE_SQUARE[0],
  [
    [-3.6994, 40.4006],
    [-3.6986, 40.4006],
    [-3.6986, 40.4014],
    [-3.6994, 40.4014],
    [-3.6994, 40.4006],
  ],
];

describe('spatialMatch engine', () => {
  it('detects point strictly inside a Polygon', () => {
    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { zoneId: 'green', name: 'Sector Centro' },
          geometry: { type: 'Polygon', coordinates: SAMPLE_SQUARE },
        },
      ],
    };

    const res = matchPositionToGeoJson(40.401, -3.699, fc);
    expect(res).not.toBeNull();
    expect(res?.relation).toBe('inside');
    expect(res?.distanceMeters).toBe(0);
    expect(res?.zoneId).toBe('green');
    expect(res?.featureName).toBe('Sector Centro');
  });

  it('respects interior polygon holes', () => {
    expect(pointInPolygon(-3.699, 40.401, SAMPLE_WITH_HOLE)).toBe(false);
    expect(pointInPolygon(-3.6998, 40.4002, SAMPLE_WITH_HOLE)).toBe(true);
  });

  it('matches point near a LineString across on_street, nearby, and outside distances', () => {
    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { zoneId: 'blue', name: 'Calle Mayor' },
          geometry: {
            type: 'LineString',
            coordinates: [
              [-3.7, 40.4],
              [-3.698, 40.4],
            ],
          },
        },
      ],
    };

    // ~11 m north of Calle Mayor (0.0001 deg lat)
    const onStreet = matchPositionToGeoJson(40.4001, -3.699, fc);
    expect(onStreet?.relation).toBe('on_street');
    expect(onStreet?.distanceMeters).toBeLessThanOrEqual(15);
    expect(onStreet?.zoneId).toBe('blue');
    expect(onStreet?.featureName).toBe('Calle Mayor');

    // ~89 m north (0.0008 deg lat)
    const nearby = matchPositionToGeoJson(40.4008, -3.699, fc);
    expect(nearby?.relation).toBe('nearby');
    expect(nearby?.distanceMeters).toBeGreaterThan(70);
    expect(nearby?.distanceMeters).toBeLessThan(110);

    // ~1.11 km north (0.01 deg lat)
    const outside = matchPositionToGeoJson(40.41, -3.699, fc);
    expect(outside?.relation).toBe('outside');
    expect(outside?.distanceMeters).toBeGreaterThan(900);
  });

  it('handles MultiPolygon and MultiLineString geometries', () => {
    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { zoneId: 'orange', name: 'Aparcamiento Sur' },
          geometry: { type: 'MultiPolygon', coordinates: [SAMPLE_SQUARE] },
        },
        {
          type: 'Feature',
          properties: { zoneId: 'blue', name: 'Paseo Norte' },
          geometry: {
            type: 'MultiLineString',
            coordinates: [
              [
                [-3.71, 40.41],
                [-3.705, 40.41],
              ],
            ],
          },
        },
      ],
    };

    const inMultiPoly = matchPositionToGeoJson(40.401, -3.699, fc);
    expect(inMultiPoly?.relation).toBe('inside');
    expect(inMultiPoly?.zoneId).toBe('orange');

    const onMultiLine = matchPositionToGeoJson(40.41005, -3.707, fc);
    expect(onMultiLine?.relation).toBe('on_street');
    expect(onMultiLine?.zoneId).toBe('blue');
    expect(onMultiLine?.featureName).toBe('Paseo Norte');
  });

  it('supports custom resolveFeatureMeta and filters skipped features', () => {
    const fc: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { Color: 'Gris', Bateria_Linea: 'Linea' },
          geometry: {
            type: 'LineString',
            coordinates: [
              [-3.7, 40.4],
              [-3.698, 40.4],
            ],
          },
        },
        {
          type: 'Feature',
          properties: { Color: 'Verde', Res_NumPlazas: 8 },
          geometry: {
            type: 'LineString',
            coordinates: [
              [-3.7, 40.4005],
              [-3.698, 40.4005],
            ],
          },
        },
      ],
    };

    const hit = matchPositionToGeoJson(40.40055, -3.699, fc, {
      resolveFeatureMeta: (f) => {
        const c = (f.properties as Record<string, string>)?.Color;
        if (c === 'Gris') return null;
        return { zoneId: 'green', name: 'Zona Verde (8 plazas)' };
      },
    });
    expect(hit?.relation).toBe('on_street');
    expect(hit?.zoneId).toBe('green');
    expect(hit?.featureName).toBe('Zona Verde (8 plazas)');
  });

  it('returns null for empty FeatureCollection and projects segment distances accurately', () => {
    expect(
      matchPositionToGeoJson(40.4, -3.7, {
        type: 'FeatureCollection',
        features: [],
      }),
    ).toBeNull();

    const seg = distancePointToSegmentMeters(
      40.4,
      -3.7,
      [-3.7, 40.4],
      [-3.699, 40.4],
    );
    expect(seg.distanceMeters).toBeCloseTo(0, 5);
  });
});
