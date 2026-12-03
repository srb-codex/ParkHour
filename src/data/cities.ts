import type { City } from '../types/parking';
import { CITIES_DATA } from './citiesData';
import municipalitiesData from './municipalitiesData.json';

const MUNICIPALITIES = municipalitiesData as City[];

export const CITIES: City[] = [...CITIES_DATA, ...MUNICIPALITIES].sort((a, b) =>
  a.name.localeCompare(b.name, 'es'),
);

/**
 * Strips diacritics and lowercases text for accent-insensitive Spanish search.
 */
export function normalizeText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function getCityById(id: string): City | undefined {
  return CITIES.find((c) => c.id === id);
}

export function searchCities(query: string): City[] {
  const norm = normalizeText(query);
  if (!norm) return CITIES;

  const exactOrPrefix: City[] = [];
  const nameContains: City[] = [];
  const provinceOrAlias: City[] = [];

  for (const city of CITIES) {
    const cname = normalizeText(city.name);
    if (cname.startsWith(norm)) {
      exactOrPrefix.push(city);
    } else if (cname.includes(norm)) {
      nameContains.push(city);
    } else if (
      normalizeText(city.province).includes(norm) ||
      city.aliases?.some((a) => normalizeText(a).includes(norm))
    ) {
      provinceOrAlias.push(city);
    }
  }

  return [...exactOrPrefix, ...nameContains, ...provinceOrAlias];
}
