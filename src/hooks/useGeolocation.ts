import { useCallback, useEffect, useRef, useState } from 'react';
import type { GpsPosition } from '../types/models';

export type GpsStatus =
  | 'idle'
  | 'consent_required'
  | 'acquiring'
  | 'connected'
  | 'denied'
  | 'error'
  | 'unsupported';

interface UseGeolocationResult {
  position: GpsPosition | null;
  status: GpsStatus;
  errorMessage: string | null;
  requestPosition: () => void;
  requestPositionAsync: () => Promise<GpsPosition | null>;
  stopTracking: () => void;
}

function toGpsPosition(pos: GeolocationPosition): GpsPosition {
  return {
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
    speed: pos.coords.speed,
    heading: pos.coords.heading,
    timestamp: pos.timestamp,
  };
}

export function useGeolocation(enabled: boolean): UseGeolocationResult {
  const [position, setPosition] = useState<GpsPosition | null>(null);
  const [status, setStatus] = useState<GpsStatus>(enabled ? 'acquiring' : 'consent_required');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const watchIdRef = useRef<number | null>(null);
  const fallbackAttemptedRef = useRef<boolean>(false);

  const stopTracking = useCallback(() => {
    if (watchIdRef.current !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
  }, []);

  const applySuccess = useCallback((pos: GeolocationPosition): GpsPosition => {
    const mapped = toGpsPosition(pos);
    setPosition(mapped);
    setStatus('connected');
    setErrorMessage(null);
    return mapped;
  }, []);

  const startWatchWithAccuracy = useCallback(
    (highAccuracy: boolean) => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        setStatus('unsupported');
        setErrorMessage('Geolocation is not supported by this browser.');
        return;
      }

      stopTracking();

      const onError = (err: GeolocationPositionError) => {
        if (err.code === err.PERMISSION_DENIED) {
          setStatus('denied');
          setErrorMessage(
            'Location permission denied. Allow location access in your browser site settings, then tap Retry.'
          );
          return;
        }
        // On desktop / indoor phones high-accuracy GPS frequently times out; retry once with standard accuracy.
        if (highAccuracy && !fallbackAttemptedRef.current) {
          fallbackAttemptedRef.current = true;
          startWatchWithAccuracy(false);
          return;
        }
        if (err.code === err.TIMEOUT) {
          setStatus('error');
          setErrorMessage('GPS signal timed out. Move to an open area or check device location services.');
        } else {
          setStatus('error');
          setErrorMessage('Unable to determine your current GPS position.');
        }
      };

      watchIdRef.current = navigator.geolocation.watchPosition(applySuccess, onError, {
        enableHighAccuracy: highAccuracy,
        maximumAge: highAccuracy ? 10000 : 60000,
        timeout: highAccuracy ? 10000 : 20000,
      });
    },
    [applySuccess, stopTracking]
  );

  const startTracking = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setStatus('unsupported');
      setErrorMessage('Geolocation is not supported by this browser.');
      return;
    }
    fallbackAttemptedRef.current = false;
    setStatus('acquiring');
    setErrorMessage(null);

    // Quick initial fix (allows cached/network position so UI lights up promptly)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        applySuccess(pos);
      },
      () => {
        // Let the watchPosition handler manage errors & fallback
      },
      { enableHighAccuracy: false, maximumAge: 60000, timeout: 8000 }
    );

    startWatchWithAccuracy(true);
  }, [applySuccess, startWatchWithAccuracy]);

  const requestPositionAsync = useCallback((): Promise<GpsPosition | null> => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setStatus('unsupported');
      setErrorMessage('Geolocation is not supported by this browser.');
      return Promise.resolve(null);
    }

    startTracking();

    return new Promise((resolve) => {
      let settled = false;
      const done = (val: GpsPosition | null) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const attempt = (highAccuracy: boolean) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => done(applySuccess(pos)),
          (err) => {
            if (err.code === err.PERMISSION_DENIED) {
              setStatus('denied');
              setErrorMessage(
                'Location permission denied. Allow location access in your browser site settings, then tap Retry.'
              );
              done(null);
              return;
            }
            if (highAccuracy) {
              attempt(false);
            } else {
              setStatus('error');
              setErrorMessage('Unable to get a GPS fix right now. Check that device location is turned on.');
              done(null);
            }
          },
          {
            enableHighAccuracy: highAccuracy,
            maximumAge: highAccuracy ? 10000 : 60000,
            timeout: highAccuracy ? 8000 : 12000,
          }
        );
      };

      attempt(true);
    });
  }, [applySuccess, startTracking]);

  useEffect(() => {
    if (!enabled) {
      stopTracking();
      setStatus('consent_required');
      setErrorMessage(null);
      return;
    }
    startTracking();
    return stopTracking;
  }, [enabled, startTracking, stopTracking]);

  return {
    position,
    status,
    errorMessage,
    requestPosition: startTracking,
    requestPositionAsync,
    stopTracking,
  };
}
