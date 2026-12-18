/**
 * ConnectGig — Distance & Geohash Spatial Utilities
 * Provides:
 *  - Format distance for UI display (km)
 *  - Haversine distance calculations
 *  - Geohash encoding & query bounding boxes for Firestore proximity searches
 */

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

export function formatDistance(value: number, fromUnit: 'mi' | 'km' = 'km'): string {
  const kmValue = fromUnit === 'mi' ? value * 1.60934 : value;
  return `${kmValue.toFixed(1)} km`;
}

/**
 * Calculates Haversine distance between two coordinates in kilometers.
 */
export function calculateDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371; // Earth's radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Encodes latitude & longitude into a geohash string.
 */
export function encodeGeohash(latitude: number, longitude: number, precision: number = 7): string {
  let latMin = -90.0;
  let latMax = 90.0;
  let lonMin = -180.0;
  let lonMax = 180.0;

  let geohash = '';
  let bits = 0;
  let bitCount = 0;
  let isEven = true;

  while (geohash.length < precision) {
    if (isEven) {
      const mid = (lonMin + lonMax) / 2;
      if (longitude >= mid) {
        bits = (bits << 1) | 1;
        lonMin = mid;
      } else {
        bits = bits << 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (latitude >= mid) {
        bits = (bits << 1) | 1;
        latMin = mid;
      } else {
        bits = bits << 1;
        latMax = mid;
      }
    }

    isEven = !isEven;
    bitCount++;

    if (bitCount === 5) {
      geohash += BASE32[bits];
      bits = 0;
      bitCount = 0;
    }
  }

  return geohash;
}

/**
 * Returns geohash bounding box queries for a given center and radius (in meters).
 * Follows geofire-common precision bounding specifications.
 */
export function geohashQueryBounds(
  center: [number, number],
  radiusInMeters: number
): [string, string][] {
  const [lat, lng] = center;

  // Approximate meters per degree latitude / longitude
  const latDegrees = radiusInMeters / 111320;
  const lngDegrees = radiusInMeters / (111320 * Math.cos((lat * Math.PI) / 180));

  const minLat = Math.max(-90, lat - latDegrees);
  const maxLat = Math.min(90, lat + latDegrees);
  const minLng = Math.max(-180, lng - lngDegrees);
  const maxLng = Math.min(180, lng + lngDegrees);

  // Determine appropriate geohash character length based on radius
  let precision = 5; // ~5km x 5km
  if (radiusInMeters <= 1000) precision = 7; // ~150m
  else if (radiusInMeters <= 5000) precision = 6; // ~1.2km
  else if (radiusInMeters <= 20000) precision = 5; // ~5km
  else precision = 4; // ~40km

  const hashSW = encodeGeohash(minLat, minLng, precision);
  const hashNE = encodeGeohash(maxLat, maxLng, precision);

  if (hashSW === hashNE) {
    return [[hashSW, hashSW + '~']];
  }

  // Common bounding ranges
  const minPrefix = hashSW.slice(0, precision - 1);
  const maxPrefix = hashNE.slice(0, precision - 1);

  if (minPrefix === maxPrefix) {
    return [[minPrefix, minPrefix + '~']];
  }

  return [
    [hashSW, hashSW + '~'],
    [hashNE, hashNE + '~'],
  ];
}
