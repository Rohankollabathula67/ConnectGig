/**
 * ConnectGig — Location Hook & GPS Tracking Engine (§2.2, §3.8)
 * Manages foreground & background GPS permissions, continuous position watching,
 * and throttled updates to prevent excessive Firestore write billing.
 */

import { useState, useEffect, useRef } from 'react';
import * as Location from 'expo-location';
import { db, IS_FIREBASE_ENABLED } from '../services/firebase';
import { doc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { encodeGeohash, calculateDistance } from '../utils/distance';

export interface LocationCoords {
  latitude: number;
  longitude: number;
}

const DEFAULT_MOCK_LOCATION: LocationCoords = {
  latitude: 12.9716, // Bengaluru Indiranagar default
  longitude: 77.5946,
};

// Minimum interval between Firestore writes: 12 seconds
const DEFAULT_THROTTLE_INTERVAL_MS = 12000;
// Minimum distance movement before writing to Firestore: 15 meters (0.015 km)
const DEFAULT_DISTANCE_FILTER_METERS = 15;

export function useLocation() {
  const [location, setLocation] = useState<LocationCoords | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [hasBackgroundPermission, setHasBackgroundPermission] = useState<boolean>(false);

  const lastSyncTimeRef = useRef<number>(0);
  const lastSyncCoordsRef = useRef<LocationCoords | null>(null);

  const requestLocation = async () => {
    try {
      setLoading(true);
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setErrorMsg('Permission to access location was denied. Using default location.');
        setLocation(DEFAULT_MOCK_LOCATION);
        setLoading(false);
        return;
      }

      const currentLoc = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });

      setLocation({
        latitude: currentLoc.coords.latitude,
        longitude: currentLoc.coords.longitude,
      });
      setErrorMsg(null);
    } catch (e: any) {
      setErrorMsg(e?.message || 'Error fetching location. Using default location.');
      setLocation(DEFAULT_MOCK_LOCATION);
    } finally {
      setLoading(false);
    }
  };

  /**
   * Request background permissions for continuous worker tracking when app is backgrounded
   */
  const requestBackgroundPermission = async (): Promise<boolean> => {
    try {
      const { status: fgStatus } = await Location.getForegroundPermissionsAsync();
      if (fgStatus !== 'granted') {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') return false;
      }

      const { status: bgStatus } = await Location.requestBackgroundPermissionsAsync();
      const granted = bgStatus === 'granted';
      setHasBackgroundPermission(granted);
      return granted;
    } catch (e) {
      console.warn('[useLocation] Background location permission error:', e);
      return false;
    }
  };

  /**
   * Throttled Sync to Firestore:
   * Writes worker coordinates at most once every 12 seconds AND only if movement >= 15m.
   * Prevents runaway Firestore write billing.
   */
  const syncWorkerLocationThrottled = async (
    workerId: string,
    coords: LocationCoords,
    activeRequestId?: string | null
  ) => {
    const now = Date.now();
    const timeElapsed = now - lastSyncTimeRef.current;

    if (lastSyncCoordsRef.current) {
      const distanceMovedKm = calculateDistance(
        lastSyncCoordsRef.current.latitude,
        lastSyncCoordsRef.current.longitude,
        coords.latitude,
        coords.longitude
      );
      const distanceMovedMeters = distanceMovedKm * 1000;

      // Throttle: Skip write if less than 12s AND moved less than 15 meters
      if (timeElapsed < DEFAULT_THROTTLE_INTERVAL_MS && distanceMovedMeters < DEFAULT_DISTANCE_FILTER_METERS) {
        return;
      }
    }

    lastSyncTimeRef.current = now;
    lastSyncCoordsRef.current = coords;

    if (!IS_FIREBASE_ENABLED) return;

    try {
      const geohash = encodeGeohash(coords.latitude, coords.longitude, 7);
      const batchUpdates: Promise<any>[] = [];

      // 1. Update provider document currentLocation
      const providerRef = doc(db, 'providers', workerId);
      batchUpdates.push(
        updateDoc(providerRef, {
          currentLocation: {
            lat: coords.latitude,
            lng: coords.longitude,
            geohash,
          },
          lastLocationUpdate: serverTimestamp(),
        })
      );

      // 2. If an active request is in progress, also update serviceRequest workerLocation
      if (activeRequestId) {
        const requestRef = doc(db, 'serviceRequests', activeRequestId);
        batchUpdates.push(
          updateDoc(requestRef, {
            workerLocation: {
              lat: coords.latitude,
              lng: coords.longitude,
              geohash,
            },
            lastWorkerLocationUpdate: serverTimestamp(),
          })
        );
      }

      await Promise.all(batchUpdates);
    } catch (err) {
      console.error('[useLocation] Failed to sync throttled location to Firestore:', err);
    }
  };

  /**
   * Continuous position watcher with distance-filter and cleanup
   */
  const startWatchingLocation = async (
    onCoordsUpdate: (coords: LocationCoords) => void,
    distanceIntervalMeters: number = DEFAULT_DISTANCE_FILTER_METERS
  ): Promise<() => void> => {
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== 'granted') {
      console.warn('[useLocation] Foreground location permission not granted for watcher.');
      return () => {};
    }

    const subscription = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.Balanced,
        timeInterval: DEFAULT_THROTTLE_INTERVAL_MS,
        distanceInterval: distanceIntervalMeters,
      },
      (loc) => {
        const coords: LocationCoords = {
          latitude: loc.coords.latitude,
          longitude: loc.coords.longitude,
        };
        setLocation(coords);
        onCoordsUpdate(coords);
      }
    );

    return () => {
      subscription.remove();
    };
  };

  useEffect(() => {
    requestLocation();
  }, []);

  return {
    location,
    errorMsg,
    loading,
    refetch: requestLocation,
    hasBackgroundPermission,
    requestBackgroundPermission,
    syncWorkerLocationThrottled,
    startWatchingLocation,
  };
}
