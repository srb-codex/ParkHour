import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  ExternalLink,
  LocateFixed,
  Map as MapIcon,
  Navigation,
  ZoomIn,
} from 'lucide-react';
import { formatMinutesRemaining } from '../engine/scheduleEngine';
import { matchPositionToGeoJson } from '../engine/spatialMatch';
import {
  findNearestFreeParking,
  formatDistanceMeters,
  loadFreeParkingIndex,
} from '../data/freeParking';
import type {
  City,
  FreeParkingSpot,
  MapSourceType,
  ParkingZone,
  TimeRange,
  ZoneColor,
  ZoneStatus,
} from '../types/parking';

interface ZoneEvaluation {
  zone: ParkingZone;
  status: ZoneStatus;
}

interface CityMapProps {
  city: City;
  zoneEvaluations: ZoneEvaluation[];
  userCoords: { lat: number; lng: number; accuracy?: number } | null;
  onLocate: () => void;
  locating: boolean;
}

interface GeoJsonFeatureProps {
  name?: string;
  shortLabel?: string;
  sectorNote?: string;
  legendLabel?: string;
  zoneId?: string;
}

interface ArcGisBandProps {
  Color?: string;
  color?: string;
  Bateria_Linea?: string;
  Res_NumPlazas?: number;
  [key: string]: unknown;
}

interface SectorItem {
  name: string;
  shortLabel: string;
  colorHex: string;
}

interface LegendTariffItem {
  id: string;
  zoneId: string;
  label: string;
  stroke: string;
  fill: string;
}

interface BoundFeature {
  layer: L.Layer;
  props: GeoJsonFeatureProps;
  isLine: boolean;
}

const MAP_SOURCE_STYLES: Record<
  MapSourceType,
  { badgeClass: string; defaultLabel: string }
> = {
  official_gis: {
    badgeClass:
      'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300',
    defaultLabel: 'Datos abiertos oficiales',
  },
  official_plan_digitized: {
    badgeClass:
      'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900/60 dark:bg-blue-950/50 dark:text-blue-300',
    defaultLabel: 'Plano oficial digitalizado',
  },
  official_street_list: {
    badgeClass:
      'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-900/60 dark:bg-indigo-950/50 dark:text-indigo-300',
    defaultLabel: 'Callejero oficial (CartoCiudad)',
  },
  osm: {
    badgeClass:
      'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-300',
    defaultLabel: 'OpenStreetMap',
  },
};

/**
 * Standardized tariff color palette across all cities:
 * Map colors ALWAYS represent the parking tariff type, never arbitrary sector colors.
 */
const TARIFF_COLOR_HEX: Record<ZoneColor, { stroke: string; fill: string }> = {
  blue: { stroke: '#1d4ed8', fill: '#3b82f6' },
  green: { stroke: '#047857', fill: '#10b981' },
  orange: { stroke: '#c2410c', fill: '#f97316' },
  red: { stroke: '#be123c', fill: '#f43f5e' },
  purple: { stroke: '#7e22ce', fill: '#a855f7' },
  free_limited: { stroke: '#0369a1', fill: '#38bdf8' },
};

function mapStreetColorToZone(rawColor?: string): {
  zoneId: string;
  color: ZoneColor;
  label: string;
} | null {
  const norm = (rawColor || '').trim().toLowerCase();
  if (!norm || norm === 'gris' || norm === 'blanco' || norm === 'amarillo') {
    return null;
  }
  if (norm.includes('verde')) {
    return { zoneId: 'green', color: 'green', label: 'Zona Verde' };
  }
  if (norm.includes('azul')) {
    return { zoneId: 'blue', color: 'blue', label: 'Zona Azul' };
  }
  if (norm.includes('alta rot')) {
    return { zoneId: 'red', color: 'red', label: 'Alta Rotación' };
  }
  if (norm.includes('naranja')) {
    return { zoneId: 'orange', color: 'orange', label: 'Ámbito Disuasorio (Naranja)' };
  }
  if (norm.includes('rojo')) {
    return { zoneId: 'red', color: 'red', label: 'Ámbito Hospitalario (Rojo)' };
  }
  return { zoneId: 'blue', color: 'blue', label: rawColor || 'Zona regulada' };
}

function getRawBandColor(p: ArcGisBandProps, colorField: string): string | undefined {
  const val = p[colorField] ?? p.Color ?? p.color;
  return typeof val === 'string' ? val : undefined;
}

function buildBandLabel(p: ArcGisBandProps, fallback: string): string {
  const detailParts: string[] = [];
  if (p.Res_NumPlazas) {
    detailParts.push(
      `${p.Res_NumPlazas} ${p.Res_NumPlazas === 1 ? 'plaza' : 'plazas'}`,
    );
  }
  if (p.Bateria_Linea) {
    detailParts.push(`en ${p.Bateria_Linea.toLowerCase()}`);
  }
  return detailParts.length > 0 ? detailParts.join(' ') : fallback;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatPopupRanges(ranges: TimeRange[]): string {
  if (ranges.length === 0) return 'Gratis';
  if (
    ranges.length === 1 &&
    ranges[0].start === '00:00' &&
    ranges[0].end === '24:00'
  ) {
    return '24 horas';
  }
  return ranges.map((r) => `${r.start}–${r.end}`).join(' y ');
}

function formatDurationMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function getZoneStatusPresentation(zone: ParkingZone, status: ZoneStatus) {
  const isPaidNow = status.isActive && zone.type === 'paid';
  const isLimitedNow = status.isActive && zone.type === 'free_limited';
  const isFreeNow = !status.isActive;

  if (isPaidNow) {
    return {
      isPaidNow,
      isLimitedNow,
      isFreeNow,
      label: 'DE PAGO AHORA',
      popupBg: '#ffe4e6',
      popupColor: '#be123c',
      nextVerb: 'De pago hasta',
    };
  }
  if (isLimitedNow) {
    return {
      isPaidNow,
      isLimitedNow,
      isFreeNow,
      label: 'GRATIS CON LÍMITE',
      popupBg: '#fef3c7',
      popupColor: '#b45309',
      nextVerb: 'Control hasta',
    };
  }
  return {
    isPaidNow,
    isLimitedNow,
    isFreeNow,
    label: 'GRATIS AHORA',
    popupBg: '#d1fae5',
    popupColor: '#047857',
    nextVerb: 'Gratis hasta',
  };
}

function buildPopupHtml(
  props: GeoJsonFeatureProps,
  zoneEval: ZoneEvaluation | undefined,
): string {
  const sectorTitle = props.name ? escapeHtml(props.name) : '';

  if (!zoneEval) {
    return `<div style="font-family:system-ui,sans-serif;min-width:160px">
      <strong style="font-size:13px">${sectorTitle || 'Zona regulada'}</strong>
    </div>`;
  }

  const { zone, status } = zoneEval;
  const heading = sectorTitle
    ? `${escapeHtml(zone.name)} · ${sectorTitle}`
    : escapeHtml(zone.name);
  const pres = getZoneStatusPresentation(zone, status);

  let nextLine = '';
  if (status.nextChange) {
    const rem = formatMinutesRemaining(status.nextChange.minutesUntil);
    const remPrefix = pres.isFreeNow ? 'en ' : 'quedan ';
    nextLine = `<div style="margin-top:6px;font-size:12px;color:#334155">
      ${pres.nextVerb} <strong>${escapeHtml(status.nextChange.dayLabel)} ${escapeHtml(status.nextChange.localTime)}</strong> (${remPrefix}${escapeHtml(rem)})
    </div>`;
  }

  const todaySchedule = formatPopupRanges(status.todayRanges);
  const scheduleLine = `<div style="margin-top:4px;font-size:11px;color:#475569">
    Horario hoy: <strong>${escapeHtml(todaySchedule)}</strong>
  </div>`;

  const reasonLine = status.reason
    ? `<div style="margin-top:3px;font-size:11px;color:#64748b">${escapeHtml(status.reason)}</div>`
    : '';

  const maxLine = zone.maxDurationMinutes
    ? `<div style="margin-top:3px;font-size:11px;color:#475569">
        Tiempo máximo: <strong>${formatDurationMinutes(zone.maxDurationMinutes)}</strong>
      </div>`
    : '';

  const noteLine = props.sectorNote
    ? `<div style="margin-top:4px;font-size:11px;color:#64748b">${escapeHtml(props.sectorNote)}</div>`
    : '';

  return `<div style="font-family:system-ui,-apple-system,sans-serif;min-width:205px;line-height:1.35">
    <div style="font-weight:700;font-size:13px;color:#0f172a;margin-bottom:5px">${heading}</div>
    <span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;background:${pres.popupBg};color:${pres.popupColor}">
      ${pres.label}
    </span>
    ${nextLine}
    ${scheduleLine}
    ${maxLine}
    ${reasonLine}
    ${noteLine}
  </div>`;
}

function buildFreeParkingPopupHtml(spot: FreeParkingSpot): string {
  const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${spot.lat},${spot.lng}`;
  return `<div style="font-family:system-ui,-apple-system,sans-serif;min-width:175px;line-height:1.35">
    <div style="font-weight:700;font-size:13px;color:#0f172a;margin-bottom:6px">${escapeHtml(spot.name)}</div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
      <span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;background:#d1fae5;color:#047857">
        GRATUITO
      </span>
      <a href="${directionsUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;padding:4px 10px;border-radius:8px;font-size:11px;font-weight:600;background:#059669;color:#ffffff;text-decoration:none">
        Cómo llegar
      </a>
    </div>
  </div>`;
}

export function CityMap({
  city,
  zoneEvaluations,
  userCoords,
  onLocate,
  locating,
}: CityMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const geoLayerRef = useRef<L.GeoJSON | null>(null);
  const streetLayerRef = useRef<L.GeoJSON | null>(null);
  const freeParkingLayerRef = useRef<L.LayerGroup | null>(null);
  const freeMarkerMapRef = useRef<Map<string, L.Marker>>(new Map());
  const pendingFreePopupRef = useRef<string | null>(null);
  const userMarkerRef = useRef<L.CircleMarker | null>(null);
  const userAccuracyCircleRef = useRef<L.Circle | null>(null);
  const featureLayersRef = useRef<Map<string, L.Layer>>(new Map());
  const boundFeaturesRef = useRef<BoundFeature[]>([]);
  const boundStreetFeaturesRef = useRef<BoundFeature[]>([]);
  const latestEvaluationsRef = useRef<ZoneEvaluation[]>(zoneEvaluations);
  latestEvaluationsRef.current = zoneEvaluations;
  const pendingCenterRef = useRef(false);

  const [loadingMap, setLoadingMap] = useState(false);
  const [loadingStreets, setLoadingStreets] = useState(false);
  const [streetModeActive, setStreetModeActive] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);
  const [sectors, setSectors] = useState<SectorItem[]>([]);
  const [legendTariffs, setLegendTariffs] = useState<LegendTariffItem[]>([]);
  const [streetLegendTariffs, setStreetLegendTariffs] = useState<
    LegendTariffItem[]
  >([]);
  const [loadedGeoJson, setLoadedGeoJson] =
    useState<GeoJSON.FeatureCollection | null>(null);
  const [streetGeoJson, setStreetGeoJson] =
    useState<GeoJSON.FeatureCollection | null>(null);
  const [activeTariffId, setActiveTariffId] = useState<string | null>(null);
  const [freeSpots, setFreeSpots] = useState<FreeParkingSpot[]>([]);
  const [showFreeParking, setShowFreeParking] = useState(true);

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [city.lat, city.lng],
      zoom: 14,
      zoomControl: true,
      preferCanvas: true,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap',
    }).addTo(map);

    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load GeoJSON overlay & fit bounds ONLY when switching city (never resets user zoom on clock ticks!)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (geoLayerRef.current) {
      geoLayerRef.current.remove();
      geoLayerRef.current = null;
    }
    if (streetLayerRef.current) {
      streetLayerRef.current.remove();
      streetLayerRef.current = null;
    }
    featureLayersRef.current.clear();
    boundFeaturesRef.current = [];
    boundStreetFeaturesRef.current = [];
    setSectors([]);
    setLegendTariffs([]);
    setStreetLegendTariffs([]);
    setLoadedGeoJson(null);
    setStreetGeoJson(null);
    setStreetModeActive(false);
    setActiveTariffId(null);
    setMapError(null);

    if (!city.hasMap) {
      map.setView([city.lat, city.lng], 13);
      return;
    }

    let cancelled = false;
    setLoadingMap(true);

    const resolveZoneEval = (zoneId?: string): ZoneEvaluation | undefined => {
      const evals = latestEvaluationsRef.current;
      return evals.find((z) => z.zone.id === zoneId) ?? evals[0];
    };

    const url = `${import.meta.env.BASE_URL}maps/${city.id}.geojson`;
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((geojson: GeoJSON.FeatureCollection) => {
        if (cancelled || !mapRef.current) return;

        const items: SectorItem[] = [];
        const boundList: BoundFeature[] = [];
        const tariffMap = new Map<string, LegendTariffItem>();

        const layer = L.geoJSON(geojson, {
          style: (feature) => {
            const p = (feature?.properties ?? {}) as GeoJsonFeatureProps;
            const zoneEval = resolveZoneEval(p.zoneId);
            const palette =
              TARIFF_COLOR_HEX[zoneEval?.zone.color ?? 'blue'] ??
              TARIFF_COLOR_HEX.blue;

            const isLine =
              feature?.geometry?.type === 'LineString' ||
              feature?.geometry?.type === 'MultiLineString';

            return {
              color: isLine ? palette.fill : palette.stroke,
              weight: isLine ? 4 : 2.25,
              opacity: 0.9,
              fillColor: palette.fill,
              fillOpacity: 0.18,
              lineCap: 'round',
            };
          },
          onEachFeature: (feature, featureLayer) => {
            const p = (feature.properties ?? {}) as GeoJsonFeatureProps;
            const zoneEval = resolveZoneEval(p.zoneId);
            const palette =
              TARIFF_COLOR_HEX[zoneEval?.zone.color ?? 'blue'] ??
              TARIFF_COLOR_HEX.blue;

            const resolvedZoneId = zoneEval?.zone.id || p.zoneId || 'blue';
            const tariffKey = p.legendLabel || resolvedZoneId;
            if (!tariffMap.has(tariffKey)) {
              tariffMap.set(tariffKey, {
                id: tariffKey,
                zoneId: resolvedZoneId,
                label: p.legendLabel || zoneEval?.zone.name || 'Zona regulada',
                stroke: palette.stroke,
                fill: palette.fill,
              });
            }

            const isLine =
              feature.geometry?.type === 'LineString' ||
              feature.geometry?.type === 'MultiLineString';

            featureLayer.bindPopup(buildPopupHtml(p, zoneEval));
            boundList.push({
              layer: featureLayer,
              props: { ...p, zoneId: resolvedZoneId },
              isLine,
            });

            if (p.name) {
              items.push({
                name: p.name,
                shortLabel: p.shortLabel || p.name,
                colorHex: palette.fill,
              });
              featureLayersRef.current.set(p.name, featureLayer);
            }
          },
        }).addTo(mapRef.current);

        geoLayerRef.current = layer;
        boundFeaturesRef.current = boundList;
        setLoadedGeoJson(geojson);
        setSectors(items);
        setLegendTariffs(Array.from(tariffMap.values()));

        const bounds = layer.getBounds();
        if (bounds.isValid()) {
          mapRef.current.fitBounds(bounds, { padding: [20, 20] });
        } else {
          mapRef.current.setView([city.lat, city.lng], 14);
        }
        setLoadingMap(false);
      })
      .catch(() => {
        if (cancelled) return;
        setMapError('No se pudo cargar la capa de zonas para esta ciudad.');
        setLoadingMap(false);
        mapRef.current?.setView([city.lat, city.lng], 13);
      });

    return () => {
      cancelled = true;
    };
  }, [city]);

  // Live street-level colored bands when zoomed in (e.g., Madrid SER Bandas de Aparcamiento)
  useEffect(() => {
    const map = mapRef.current;
    const cfg = city.streetLayer;
    if (!map || !cfg) return;

    let debounceTimer: number | undefined;
    let controller: AbortController | null = null;

    const clearStreetLayer = () => {
      if (streetLayerRef.current) {
        streetLayerRef.current.remove();
        streetLayerRef.current = null;
      }
      boundStreetFeaturesRef.current = [];
      setStreetLegendTariffs([]);
      setStreetGeoJson(null);
      setStreetModeActive(false);
      setActiveTariffId(null);
      setLoadingStreets(false);
    };

    const loadVisibleStreets = () => {
      const zoom = map.getZoom();
      if (zoom < cfg.minZoom) {
        controller?.abort();
        clearStreetLayer();
        return;
      }

      if (!navigator.onLine) {
        return;
      }

      controller?.abort();
      controller = new AbortController();
      setLoadingStreets(true);
      setStreetModeActive(true);

      const colorField = cfg.colorField || 'Color';
      const b = map.getBounds();
      const params = new URLSearchParams({
        where: '1=1',
        geometry: `${b.getWest()},${b.getSouth()},${b.getEast()},${b.getNorth()}`,
        geometryType: 'esriGeometryEnvelope',
        spatialRel: 'esriSpatialRelIntersects',
        inSR: '4326',
        outSR: '4326',
        outFields: cfg.outFields || 'Color,Bateria_Linea,Res_NumPlazas',
        resultRecordCount: '1500',
        f: 'geojson',
      });

      fetch(`${cfg.url}/query?${params.toString()}`, {
        signal: controller.signal,
      })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then((geojson: GeoJSON.FeatureCollection) => {
          if (!mapRef.current) return;

          if (streetLayerRef.current) {
            streetLayerRef.current.remove();
            streetLayerRef.current = null;
          }

          const boundStreets: BoundFeature[] = [];
          const streetTariffMap = new Map<string, LegendTariffItem>();
          const evals = latestEvaluationsRef.current;

          const layer = L.geoJSON(geojson, {
            filter: (feature) => {
              const p = (feature.properties ?? {}) as ArcGisBandProps;
              return mapStreetColorToZone(getRawBandColor(p, colorField)) !== null;
            },
            style: (feature) => {
              const p = (feature?.properties ?? {}) as ArcGisBandProps;
              const mapped = mapStreetColorToZone(
                getRawBandColor(p, colorField),
              );
              const palette =
                TARIFF_COLOR_HEX[mapped?.color ?? 'blue'] ??
                TARIFF_COLOR_HEX.blue;

              return {
                color: palette.fill,
                weight: zoom >= 17 ? 6 : 4.5,
                opacity: 0.92,
                lineCap: 'round',
              };
            },
            onEachFeature: (feature, featureLayer) => {
              const p = (feature.properties ?? {}) as ArcGisBandProps;
              const mapped = mapStreetColorToZone(
                getRawBandColor(p, colorField),
              );
              if (!mapped) return;

              const zoneEval =
                evals.find((z) => z.zone.id === mapped.zoneId) ?? evals[0];
              const palette = TARIFF_COLOR_HEX[mapped.color];

              if (!streetTariffMap.has(mapped.label)) {
                streetTariffMap.set(mapped.label, {
                  id: mapped.label,
                  zoneId: mapped.zoneId,
                  label: mapped.label,
                  stroke: palette.stroke,
                  fill: palette.fill,
                });
              }

              const popupProps: GeoJsonFeatureProps = {
                name: buildBandLabel(p, mapped.label),
                zoneId: mapped.zoneId,
              };

              featureLayer.bindPopup(buildPopupHtml(popupProps, zoneEval));
              boundStreets.push({
                layer: featureLayer,
                props: popupProps,
                isLine: true,
              });
            },
          }).addTo(mapRef.current);

          streetLayerRef.current = layer;
          boundStreetFeaturesRef.current = boundStreets;
          setStreetGeoJson(geojson);
          setStreetLegendTariffs(Array.from(streetTariffMap.values()));
          setLoadingStreets(false);
        })
        .catch((err) => {
          if (err?.name === 'AbortError') return;
          setLoadingStreets(false);
        });
    };

    const scheduleLoad = () => {
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(loadVisibleStreets, 300);
    };

    map.on('moveend', scheduleLoad);
    map.on('zoomend', scheduleLoad);

    return () => {
      window.clearTimeout(debounceTimer);
      controller?.abort();
      map.off('moveend', scheduleLoad);
      map.off('zoomend', scheduleLoad);
    };
  }, [city]);

  // Apply interactive tariff filter & street mode softening without re-fetching GeoJSON
  useEffect(() => {
    const applyLayerHighlight = (
      items: BoundFeature[],
      baseFillOpacity: number,
      baseOpacity: number,
      baseLineWeight: number,
    ) => {
      for (const { layer, props, isLine } of items) {
        if (!('setStyle' in layer) || typeof layer.setStyle !== 'function') {
          continue;
        }
        const matchesFilter =
          !activeTariffId || props.zoneId === activeTariffId;
        (layer as L.Path).setStyle({
          opacity: matchesFilter ? baseOpacity : 0.14,
          fillOpacity: matchesFilter ? baseFillOpacity : 0.02,
          weight: isLine
            ? activeTariffId && matchesFilter
              ? baseLineWeight + 1.5
              : baseLineWeight
            : activeTariffId && matchesFilter
              ? 2.75
              : 2.25,
        });
      }
    };

    if (streetModeActive) {
      applyLayerHighlight(boundFeaturesRef.current, 0.03, 0.35, 3);
      applyLayerHighlight(boundStreetFeaturesRef.current, 0.25, 0.92, 5);
    } else {
      applyLayerHighlight(boundFeaturesRef.current, 0.18, 0.9, 4);
    }
  }, [activeTariffId, streetModeActive, loadedGeoJson, streetGeoJson]);

  // Refresh popup contents in-place when clock/status ticks (preserves zoom & pan!)
  useEffect(() => {
    for (const { layer, props } of boundFeaturesRef.current) {
      const zoneEval =
        zoneEvaluations.find((z) => z.zone.id === props.zoneId) ??
        zoneEvaluations[0];
      layer.setPopupContent(buildPopupHtml(props, zoneEval));
    }
    for (const { layer, props } of boundStreetFeaturesRef.current) {
      const zoneEval =
        zoneEvaluations.find((z) => z.zone.id === props.zoneId) ??
        zoneEvaluations[0];
      layer.setPopupContent(buildPopupHtml(props, zoneEval));
    }
  }, [zoneEvaluations]);

  // Load offline free disuasorio parkings for the active city (works for all 368 cities)
  useEffect(() => {
    let cancelled = false;
    setFreeSpots([]);
    loadFreeParkingIndex().then((index) => {
      if (!cancelled) {
        setFreeSpots(index[city.id] ?? []);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [city.id]);

  // Render/toggle disuasorio "P" markers without altering user zoom or pan
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (freeParkingLayerRef.current) {
      freeParkingLayerRef.current.remove();
      freeParkingLayerRef.current = null;
    }
    freeMarkerMapRef.current.clear();

    if (!showFreeParking || freeSpots.length === 0) return;

    const icon = L.divIcon({
      className: '',
      html: '<div style="width:26px;height:26px;border-radius:9999px;background:#059669;border:2px solid #ffffff;box-shadow:0 2px 6px rgba(15,23,42,0.35);display:flex;align-items:center;justify-content:center;color:#ffffff;font-weight:800;font-size:13px;font-family:system-ui,-apple-system,sans-serif;line-height:1">P</div>',
      iconSize: [26, 26],
      iconAnchor: [13, 13],
      popupAnchor: [0, -14],
    });

    const markers: L.Marker[] = [];
    for (const spot of freeSpots) {
      const marker = L.marker([spot.lat, spot.lng], {
        icon,
        title: spot.name,
      }).bindPopup(buildFreeParkingPopupHtml(spot));
      const key = `${spot.lat},${spot.lng}`;
      freeMarkerMapRef.current.set(key, marker);
      markers.push(marker);
    }

    const group = L.layerGroup(markers).addTo(map);
    freeParkingLayerRef.current = group;

    if (pendingFreePopupRef.current) {
      const targetMarker = freeMarkerMapRef.current.get(
        pendingFreePopupRef.current,
      );
      pendingFreePopupRef.current = null;
      targetMarker?.openPopup();
    }
  }, [freeSpots, showFreeParking]);

  // Compute live GPS spatial match ("¿Estoy en zona azul ahora?") offline
  const gpsMatch = useMemo(() => {
    if (!userCoords || !city.hasMap) return null;

    if (streetModeActive && streetGeoJson && city.streetLayer) {
      const colorField = city.streetLayer.colorField || 'Color';
      const streetMatch = matchPositionToGeoJson(
        userCoords.lat,
        userCoords.lng,
        streetGeoJson,
        {
          resolveFeatureMeta: (f) => {
            const p = (f.properties ?? {}) as ArcGisBandProps;
            const mapped = mapStreetColorToZone(
              getRawBandColor(p, colorField),
            );
            if (!mapped) return null;
            return {
              zoneId: mapped.zoneId,
              name: buildBandLabel(p, mapped.label),
            };
          },
        },
      );
      if (
        streetMatch &&
        (streetMatch.relation === 'inside' ||
          streetMatch.relation === 'on_street')
      ) {
        return streetMatch;
      }
    }

    if (loadedGeoJson) {
      return matchPositionToGeoJson(
        userCoords.lat,
        userCoords.lng,
        loadedGeoJson,
      );
    }

    return null;
  }, [
    userCoords,
    city.hasMap,
    city.streetLayer,
    streetModeActive,
    streetGeoJson,
    loadedGeoJson,
  ]);

  const gpsZoneEval = useMemo(() => {
    if (!gpsMatch) return undefined;
    return (
      zoneEvaluations.find((z) => z.zone.id === gpsMatch.zoneId) ??
      zoneEvaluations[0]
    );
  }, [gpsMatch, zoneEvaluations]);

  // Update user GPS marker, accuracy circle, and auto-center if triggered from the map button
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (userMarkerRef.current) {
      userMarkerRef.current.remove();
      userMarkerRef.current = null;
    }
    if (userAccuracyCircleRef.current) {
      userAccuracyCircleRef.current.remove();
      userAccuracyCircleRef.current = null;
    }

    if (userCoords) {
      if (userCoords.accuracy && userCoords.accuracy <= 250) {
        userAccuracyCircleRef.current = L.circle(
          [userCoords.lat, userCoords.lng],
          {
            radius: Math.min(userCoords.accuracy, 120),
            color: '#2563eb',
            weight: 1,
            fillColor: '#3b82f6',
            fillOpacity: 0.12,
            interactive: false,
          },
        ).addTo(map);
      }

      let gpsPopupHtml = '<strong>Tu ubicación</strong>';
      if (gpsMatch && gpsZoneEval) {
        const pres = getZoneStatusPresentation(
          gpsZoneEval.zone,
          gpsZoneEval.status,
        );
        if (gpsMatch.relation === 'inside' || gpsMatch.relation === 'on_street') {
          gpsPopupHtml = `<div style="font-family:system-ui,sans-serif;line-height:1.35">
            <strong>Tu ubicación</strong><br/>
            <span>${escapeHtml(gpsZoneEval.zone.name)}${
              gpsMatch.featureName ? ` · ${escapeHtml(gpsMatch.featureName)}` : ''
            }</span><br/>
            <span style="display:inline-block;margin-top:4px;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:700;background:${pres.popupBg};color:${pres.popupColor}">
              ${pres.label}
            </span>
          </div>`;
        } else {
          gpsPopupHtml = `<div style="font-family:system-ui,sans-serif;line-height:1.35">
            <strong>Tu ubicación</strong><br/>
            <span style="color:#475569;font-size:12px">Zona regulada más cercana a ${
              gpsMatch.distanceMeters < 1000
                ? `${gpsMatch.distanceMeters} m`
                : `${(gpsMatch.distanceMeters / 1000).toFixed(1)} km`
            }</span>
          </div>`;
        }
      }

      userMarkerRef.current = L.circleMarker([userCoords.lat, userCoords.lng], {
        radius: 8,
        color: '#ffffff',
        weight: 3,
        fillColor: '#2563eb',
        fillOpacity: 1,
      })
        .bindPopup(gpsPopupHtml)
        .addTo(map);

      if (pendingCenterRef.current) {
        pendingCenterRef.current = false;
        map.setView([userCoords.lat, userCoords.lng], 16, { animate: true });
      }
    }
  }, [userCoords, gpsMatch, gpsZoneEval]);

  const handleFocusZone = (name: string) => {
    const map = mapRef.current;
    const layer = featureLayersRef.current.get(name);
    if (!map || !layer) return;

    if ('getBounds' in layer && typeof layer.getBounds === 'function') {
      const bounds = (layer as L.Polygon).getBounds();
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 16 });
      layer.openPopup(bounds.getCenter());
    }
  };

  const handleFocusCoords = (latLng: [number, number]) => {
    mapRef.current?.setView(latLng, 17, { animate: true });
  };

  const nearestFree = useMemo(() => {
    if (!userCoords || freeSpots.length === 0) return null;
    return findNearestFreeParking(userCoords.lat, userCoords.lng, freeSpots);
  }, [userCoords, freeSpots]);

  const handleFocusFreeSpot = (spot: FreeParkingSpot) => {
    const key = `${spot.lat},${spot.lng}`;
    mapRef.current?.setView([spot.lat, spot.lng], 16, { animate: true });
    if (!showFreeParking) {
      pendingFreePopupRef.current = key;
      setShowFreeParking(true);
    } else {
      freeMarkerMapRef.current.get(key)?.openPopup();
    }
  };

  const showSeparateNearestFreeBar = Boolean(
    userCoords &&
      nearestFree &&
      !(
        gpsMatch &&
        (gpsMatch.relation === 'inside' || gpsMatch.relation === 'on_street') &&
        gpsZoneEval &&
        getZoneStatusPresentation(gpsZoneEval.zone, gpsZoneEval.status).isPaidNow
      ),
  );

  const handleCenterUser = () => {
    pendingCenterRef.current = true;
    if (userCoords && mapRef.current) {
      mapRef.current.setView([userCoords.lat, userCoords.lng], 16, {
        animate: true,
      });
    }
    onLocate();
  };

  const activeLegend =
    streetModeActive && streetLegendTariffs.length > 0
      ? streetLegendTariffs
      : legendTariffs;

  const canFilterByTariff = activeLegend.length >= 2;

  return (
    <div className="space-y-3">
      {/* Info notice if city has no GeoJSON layer yet */}
      {!city.hasMap && (
        <div className="rounded-2xl border border-slate-200 bg-white p-3 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
          <div className="flex items-start gap-2">
            <MapIcon className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
            <div className="space-y-1">
              <p>
                Todavía no tenemos las zonas pintadas de{' '}
                <strong>{city.name}</strong> en el mapa interactivo.
              </p>
              {city.sourceUrl && (
                <a
                  href={city.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  Consultar plano oficial de {city.name}
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Live GPS Zone Detection Card ("¿Estoy en zona azul ahora?") */}
      {city.hasMap && userCoords && gpsMatch && (
        <GpsZoneStatusBanner
          cityName={city.name}
          accuracy={userCoords.accuracy}
          match={gpsMatch}
          zoneEval={gpsZoneEval}
          onFocusNearest={
            gpsMatch.nearestLatLng
              ? () => handleFocusCoords(gpsMatch.nearestLatLng!)
              : undefined
          }
          nearestFree={nearestFree}
          onFocusNearestFree={
            nearestFree
              ? () => handleFocusFreeSpot(nearestFree.spot)
              : undefined
          }
        />
      )}

      {/* Nearest Free Disuasorio Quick Action (all 368 cities when GPS active) */}
      {showSeparateNearestFreeBar && nearestFree && (
        <div className="flex items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/85 px-3 py-2 text-xs text-emerald-950 shadow-xs dark:border-emerald-900/60 dark:bg-emerald-950/35 dark:text-emerald-100">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-[11px] font-extrabold text-white"
              aria-hidden="true"
            >
              P
            </span>
            <span className="truncate">
              Disuasorio más cercano (
              <strong>{formatDistanceMeters(nearestFree.distanceMeters)}</strong>
              ) · {nearestFree.spot.name}
            </span>
          </div>
          <button
            type="button"
            onClick={() => handleFocusFreeSpot(nearestFree.spot)}
            className="shrink-0 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 active:scale-95"
          >
            Ver
          </button>
        </div>
      )}

      {mapError && (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-200">
          {mapError}
        </div>
      )}

      {/* Map Container */}
      <div className="relative isolate z-0 overflow-hidden rounded-2xl border border-slate-200/80 bg-slate-200 shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div
          ref={containerRef}
          className="h-[58dvh] min-h-[360px] w-full z-0"
          aria-label={`Mapa de zonas de aparcamiento en ${city.name}`}
        />

        {/* Zoom-in hint pill for cities with street-level band layers */}
        {city.streetLayer && !streetModeActive && !loadingMap && (
          <div className="pointer-events-none absolute top-3 right-3 z-[400] inline-flex items-center gap-1.5 rounded-full bg-slate-900/85 px-3 py-1.5 text-[11px] font-medium text-white shadow-md">
            <ZoomIn className="h-3.5 w-3.5 text-sky-400" />
            Acerca el zoom para ver calles por color
          </div>
        )}

        {loadingStreets && (
          <div className="pointer-events-none absolute top-3 right-3 z-[400] rounded-full bg-blue-600/95 px-3 py-1.5 text-[11px] font-medium text-white shadow-md">
            Cargando calles...
          </div>
        )}

        {/* Floating GPS button */}
        <button
          type="button"
          onClick={handleCenterUser}
          disabled={locating}
          className="absolute right-3 bottom-6 z-[400] flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 bg-white/95 text-slate-700 shadow-md backdrop-blur active:scale-95 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200"
          aria-label="Centrar en mi ubicación GPS"
          title="Comprobar mi ubicación GPS"
        >
          <LocateFixed
            className={`h-5 w-5 ${locating ? 'animate-pulse text-blue-600' : ''}`}
          />
        </button>

        {loadingMap && (
          <div className="pointer-events-none absolute inset-0 z-[400] flex items-center justify-center bg-slate-900/20 backdrop-blur-[1px]">
            <span className="rounded-full bg-white px-3 py-1.5 text-xs font-medium text-slate-700 shadow dark:bg-slate-900 dark:text-slate-200">
              Cargando zonas...
            </span>
          </div>
        )}
      </div>

      {/* Tariff Legend + Interactive Filter + Disuasorios Toggle + Interactive Sectors */}
      {(activeLegend.length > 0 || sectors.length > 0 || freeSpots.length > 0) && (
        <div className="space-y-3 rounded-2xl border border-slate-200/80 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
          {/* Tariff color key + Disuasorios toggle + Map Source Origin Badge */}
          {(activeLegend.length > 0 || freeSpots.length > 0) && (
            <div>
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  {activeLegend.length === 0
                    ? 'Aparcamientos gratuitos'
                    : streetModeActive
                      ? 'Calles visibles por color'
                      : canFilterByTariff
                        ? 'Tipos de tarifa (toca para filtrar)'
                        : 'Tipos de tarifa'}
                </p>
                {(() => {
                  if (activeLegend.length === 0) {
                    return (
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${MAP_SOURCE_STYLES.osm.badgeClass}`}
                      >
                        Origen: OpenStreetMap
                      </span>
                    );
                  }
                  const srcType: MapSourceType =
                    city.mapSource?.type ?? 'official_gis';
                  const style = MAP_SOURCE_STYLES[srcType];
                  const label = city.mapSource?.label || style.defaultLabel;
                  return (
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${style.badgeClass}`}
                    >
                      Origen: {label}
                    </span>
                  );
                })()}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {activeLegend.map((t) => {
                  const isSelected = activeTariffId === t.zoneId;
                  const swatch = (
                    <span
                      className="h-3 w-3 shrink-0 rounded-sm border"
                      style={{
                        backgroundColor: streetModeActive
                          ? t.fill
                          : `${t.fill}40`,
                        borderColor: t.stroke,
                      }}
                    />
                  );

                  if (!canFilterByTariff) {
                    return (
                      <span
                        key={t.id}
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-200"
                      >
                        {swatch}
                        {t.label}
                      </span>
                    );
                  }

                  return (
                    <button
                      key={t.id}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() =>
                        setActiveTariffId((prev) =>
                          prev === t.zoneId ? null : t.zoneId,
                        )
                      }
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium transition-all active:scale-95 ${
                        isSelected
                          ? 'border-blue-500 bg-blue-50 text-blue-800 ring-1 ring-blue-500/40 dark:border-blue-400 dark:bg-blue-950/60 dark:text-blue-200'
                          : activeTariffId
                            ? 'border-slate-200 bg-slate-50 text-slate-400 dark:border-slate-800 dark:bg-slate-800/40 dark:text-slate-500'
                            : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                      }`}
                    >
                      {swatch}
                      {t.label}
                    </button>
                  );
                })}
                {activeTariffId && (
                  <button
                    type="button"
                    onClick={() => setActiveTariffId(null)}
                    className="text-xs font-semibold text-blue-600 hover:underline dark:text-blue-400"
                  >
                    Ver todas
                  </button>
                )}
                {freeSpots.length > 0 && (
                  <button
                    type="button"
                    aria-pressed={showFreeParking}
                    onClick={() => setShowFreeParking((prev) => !prev)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium transition-all active:scale-95 ${
                      showFreeParking
                        ? 'border-emerald-500 bg-emerald-50 text-emerald-800 ring-1 ring-emerald-500/30 dark:border-emerald-500 dark:bg-emerald-950/50 dark:text-emerald-200'
                        : 'border-slate-200 bg-slate-50 text-slate-500 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400'
                    }`}
                  >
                    <span
                      className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-[9px] font-extrabold text-white ${
                        showFreeParking ? 'bg-emerald-600' : 'bg-slate-400'
                      }`}
                      aria-hidden="true"
                    >
                      P
                    </span>
                    Disuasorios ({freeSpots.length})
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Sector quick focus chips (only when <= 20 sectors to avoid clutter) */}
          {sectors.length > 0 && sectors.length <= 20 ? (
            <div className="border-t border-slate-100 pt-2.5 dark:border-slate-800">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Sectores ({sectors.length}) — toca para enfocar
              </p>
              <div className="flex flex-wrap gap-1.5">
                {sectors.map((item, idx) => (
                  <button
                    key={`${item.name}-${idx}`}
                    type="button"
                    onClick={() => handleFocusZone(item.name)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 active:scale-95 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  >
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: item.colorHex }}
                    />
                    {item.name}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <p className="border-t border-slate-100 pt-2.5 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
              {streetModeActive
                ? 'Toca cualquier calle pintada para ver plazas, estado y horario en tiempo real.'
                : 'Toca cualquier zona o calle del mapa para ver su estado y horario en tiempo real.'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

interface GpsZoneStatusBannerProps {
  cityName: string;
  accuracy?: number;
  match: NonNullable<ReturnType<typeof matchPositionToGeoJson>>;
  zoneEval?: ZoneEvaluation;
  onFocusNearest?: () => void;
  nearestFree?: { spot: FreeParkingSpot; distanceMeters: number } | null;
  onFocusNearestFree?: () => void;
}

function GpsZoneStatusBanner({
  cityName,
  accuracy,
  match,
  zoneEval,
  onFocusNearest,
  nearestFree,
  onFocusNearestFree,
}: GpsZoneStatusBannerProps) {
  const accuracyLabel = accuracy ? ` · ±${accuracy} m` : '';

  if (
    (match.relation === 'inside' || match.relation === 'on_street') &&
    zoneEval
  ) {
    const { zone, status } = zoneEval;
    const pres = getZoneStatusPresentation(zone, status);
    const palette = TARIFF_COLOR_HEX[zone.color] ?? TARIFF_COLOR_HEX.blue;

    const cardClasses = pres.isPaidNow
      ? 'border-rose-200 bg-rose-50/90 text-rose-950 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-100'
      : pres.isLimitedNow
        ? 'border-amber-200 bg-amber-50/90 text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-100'
        : 'border-emerald-200 bg-emerald-50/90 text-emerald-950 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-100';

    const badgeClasses = pres.isPaidNow
      ? 'bg-rose-600 text-white'
      : pres.isLimitedNow
        ? 'bg-amber-600 text-white'
        : 'bg-emerald-600 text-white';

    const proximityLabel =
      match.relation === 'inside'
        ? 'Estás dentro de esta zona'
        : `En esta calle (~${match.distanceMeters} m)`;

    return (
      <div className={`rounded-2xl border p-3 text-xs shadow-xs ${cardClasses}`}>
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2 min-w-0">
            <span
              className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: palette.fill }}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="font-semibold leading-snug">
                {zone.name}
                {match.featureName ? ` · ${match.featureName}` : ''}
              </p>
              <p className="text-[11px] opacity-80">
                {proximityLabel}
                {accuracyLabel}
              </p>
            </div>
          </div>

          <span
            className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-bold tracking-wide ${badgeClasses}`}
          >
            {pres.label}
          </span>
        </div>

        {(status.nextChange || zone.maxDurationMinutes) && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-4.5 text-[11px] opacity-90">
            {status.nextChange && (
              <span>
                {pres.nextVerb}{' '}
                <strong>
                  {status.nextChange.dayLabel} {status.nextChange.localTime}
                </strong>{' '}
                ({pres.isFreeNow ? 'en ' : 'quedan '}
                {formatMinutesRemaining(status.nextChange.minutesUntil)})
              </span>
            )}
            {zone.maxDurationMinutes && (
              <span>
                Máx.{' '}
                <strong>{formatDurationMinutes(zone.maxDurationMinutes)}</strong>
              </span>
            )}
          </div>
        )}
        {pres.isPaidNow && nearestFree && onFocusNearestFree && (
          <div className="mt-2 flex items-center justify-between gap-2 border-t border-rose-200/80 pt-2 dark:border-rose-800/60">
            <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-emerald-800 dark:text-emerald-300">
              <span
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-[9px] font-extrabold text-white"
                aria-hidden="true"
              >
                P
              </span>
              <span className="truncate font-medium">
                Disuasorio gratuito a{' '}
                {formatDistanceMeters(nearestFree.distanceMeters)} ·{' '}
                {nearestFree.spot.name}
              </span>
            </div>
            <button
              type="button"
              onClick={onFocusNearestFree}
              className="shrink-0 rounded-lg bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-700 active:scale-95"
            >
              Ver
            </button>
          </div>
        )}
      </div>
    );
  }

  if (match.relation === 'nearby' && zoneEval) {
    const pres = getZoneStatusPresentation(zoneEval.zone, zoneEval.status);
    return (
      <div className="flex items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white p-3 text-xs text-slate-700 shadow-xs dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200">
        <div className="flex items-start gap-2 min-w-0">
          <Navigation className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
          <div className="min-w-0">
            <p className="font-medium">
              Sin regulación exacta en tu punto{accuracyLabel}
            </p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Más cercana a <strong>{match.distanceMeters} m</strong>:{' '}
              {zoneEval.zone.name}
              {match.featureName ? ` · ${match.featureName}` : ''} ({pres.label.toLowerCase()})
            </p>
          </div>
        </div>
        {onFocusNearest && (
          <button
            type="button"
            onClick={onFocusNearest}
            className="shrink-0 rounded-lg bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-100 active:scale-95 dark:bg-blue-950/60 dark:text-blue-300"
          >
            Enfocar
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-400">
      <LocateFixed className="h-3.5 w-3.5 shrink-0 text-slate-400" />
      <span>
        Tu ubicación está fuera de las zonas pintadas de {cityName} (más cercana
        a {(match.distanceMeters / 1000).toFixed(1)} km{accuracyLabel}).
      </span>
    </div>
  );
}
