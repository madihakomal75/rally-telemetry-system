// src/utils/interpolation.ts

export interface Coordinates {
  latitude: number;
  longitude: number;
}

/**
 * Linearly interpolates between two geographic points based on a progress factor (t from 0 to 1)
 */
export const interpolatePosition = (
  start: Coordinates,
  end: Coordinates,
  progress: number
): Coordinates => {
  const clampedProgress = Math.max(0, Math.min(1, progress));
  
  const latitude = start.latitude + (end.latitude - start.latitude) * clampedProgress;
  const longitude = start.longitude + (end.longitude - start.longitude) * clampedProgress;

  return { latitude, longitude };
};

/**
 * Calculates dead reckoning position estimate based on last known speed (km/h), heading, and elapsed time.
 */
export const calculateDeadReckoning = (
  lastKnown: Coordinates,
  speedKmh: number,
  headingDeg: number,
  elapsedSeconds: number
): Coordinates => {
  if (speedKmh <= 0 || elapsedSeconds <= 0) return lastKnown;

  // Convert speed to meters per second
  const speedMps = (speedKmh * 1000) / 3600;
  const distanceMeters = speedMps * elapsedSeconds;

  // Convert heading to radians
  const headingRad = (headingDeg * Math.PI) / 180;

  // Earth's radius in meters
  const R = 6371000;

  const lat1 = (lastKnown.latitude * Math.PI) / 180;
  const lon1 = (lastKnown.longitude * Math.PI) / 180;

  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(distanceMeters / R) +
    Math.cos(lat1) * Math.sin(distanceMeters / R) * Math.cos(headingRad)
  );

  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(headingRad) * Math.sin(distanceMeters / R) * Math.cos(lat1),
      Math.cos(distanceMeters / R) - Math.sin(lat1) * Math.sin(lat2)
    );

  return {
    latitude: (lat2 * 180) / Math.PI,
    longitude: (lon2 * 180) / Math.PI,
  };
};

export {};