import { useCallback, useState } from 'react';
import { CITIES } from '../data/cities';
import { defaultLocationResolver } from '../engine/geo';
import type { LocationResolution } from '../types/parking';

export interface GeolocationState {
  loading: boolean;
  error: string | null;
  coords: { lat: number; lng: number; accuracy?: number } | null;
  resolution: LocationResolution | null;
  locate: () => void;
  clearError: () => void;
}

export function useGeolocation(
  onResolved?: (resolution: LocationResolution) => void,
): GeolocationState {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [coords, setCoords] = useState<{
    lat: number;
    lng: number;
    accuracy?: number;
  } | null>(null);
  const [resolution, setResolution] = useState<LocationResolution | null>(null);

  const locate = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setError('Tu navegador no soporta geolocalización.');
      return;
    }

    setLoading(true);
    setError(null);

    const handleSuccess = (position: GeolocationPosition) => {
      const { latitude, longitude, accuracy } = position.coords;
      setCoords({
        lat: latitude,
        lng: longitude,
        accuracy:
          Number.isFinite(accuracy) && accuracy > 0
            ? Math.round(accuracy)
            : undefined,
      });
      const resolved = defaultLocationResolver.resolve(
        latitude,
        longitude,
        CITIES,
      );
      setLoading(false);
      if (resolved) {
        setResolution(resolved);
        onResolved?.(resolved);
      } else {
        setError('No se pudo determinar una ciudad cercana.');
      }
    };

    const handleFinalError = (err: GeolocationPositionError) => {
      setLoading(false);
      switch (err.code) {
        case err.PERMISSION_DENIED:
          setError(
            'Permiso de ubicación denegado. Puedes activarlo en Ajustes o elegir tu ciudad manualmente.',
          );
          break;
        case err.POSITION_UNAVAILABLE:
          setError('Ubicación GPS no disponible en este momento.');
          break;
        case err.TIMEOUT:
          setError('Tiempo de espera agotado al obtener el GPS.');
          break;
        default:
          setError('Error al obtener tu ubicación.');
      }
    };

    navigator.geolocation.getCurrentPosition(
      handleSuccess,
      (err) => {
        if (err.code === err.TIMEOUT || err.code === err.POSITION_UNAVAILABLE) {
          navigator.geolocation.getCurrentPosition(
            handleSuccess,
            handleFinalError,
            {
              enableHighAccuracy: false,
              timeout: 10_000,
              maximumAge: 60_000,
            },
          );
          return;
        }
        handleFinalError(err);
      },
      {
        enableHighAccuracy: true,
        timeout: 10_000,
        maximumAge: 15_000,
      },
    );
  }, [onResolved]);

  const clearError = useCallback(() => setError(null), []);

  return { loading, error, coords, resolution, locate, clearError };
}
