'use strict';

const EARTH_RADIUS_METERS = 6371000;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in meters between two lat/lng points.
 */
function haversineDistanceMeters(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

function isValidCoordinate(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Coarse ~2km grid cell identifier for surge-zone tracking.
 */
function getGeoCell(lat, lng, precision = 0.02) {
  const cellLat = Math.floor(lat / precision) * precision;
  const cellLng = Math.floor(lng / precision) * precision;
  return `${cellLat.toFixed(2)}_${cellLng.toFixed(2)}`;
}

/**
 * Checks whether a candidate new order is route-compatible for batch dispatch
 * alongside an existing active order assigned to the same rider.
 */
function isBatchCompatible(existingOrder, candidateOrder, maxPickupMeters, maxDropoffMeters) {
  if (!existingOrder || !candidateOrder) return false;
  if (
    !existingOrder.pickupLocation ||
    !existingOrder.deliveryAddress ||
    !candidateOrder.pickupLocation ||
    !candidateOrder.deliveryAddress
  ) {
    return false;
  }

  const pickupDist = haversineDistanceMeters(
    existingOrder.pickupLocation.lat,
    existingOrder.pickupLocation.lng,
    candidateOrder.pickupLocation.lat,
    candidateOrder.pickupLocation.lng
  );
  if (pickupDist > maxPickupMeters) return false;

  const dropoffDist = haversineDistanceMeters(
    existingOrder.deliveryAddress.lat,
    existingOrder.deliveryAddress.lng,
    candidateOrder.deliveryAddress.lat,
    candidateOrder.deliveryAddress.lng
  );
  if (dropoffDist > maxDropoffMeters) return false;

  return true;
}

/**
 * Add deterministic-bounded random offset near a center coordinate.
 */
function offsetCoordinate(lat, lng, maxRadiusMeters = 500) {
  const radiusInDegrees = maxRadiusMeters / 111320;
  const u = Math.random();
  const v = Math.random();
  const w = radiusInDegrees * Math.sqrt(u);
  const t = 2 * Math.PI * v;
  const deltaLat = w * Math.sin(t);
  const cosLat = Math.cos(toRadians(lat)) || 1;
  const deltaLng = (w * Math.cos(t)) / cosLat;
  return {
    lat: Number((lat + deltaLat).toFixed(6)),
    lng: Number((lng + deltaLng).toFixed(6)),
  };
}

module.exports = {
  haversineDistanceMeters,
  isValidCoordinate,
  getGeoCell,
  isBatchCompatible,
  offsetCoordinate,
};
