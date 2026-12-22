'use strict';

const { env } = require('../config/env');
const { haversineDistanceMeters, isValidCoordinate } = require('../utils/geoUtils');

const ROAD_DETOUR_FACTOR = 1.3;
const PICKUP_HANDOFF_BUFFER_MIN = 2;

const ETA_ESTIMATE_NOTE =
  'ETA is an estimate based on straight-line distance with a road-detour factor and average city speed. It is not a guaranteed arrival time.';

/**
 * Estimates delivery ETA in minutes from rider position, pickup coordinates,
 * dropoff coordinates, and current order status.
 */
function calculateEta({ order, riderLocation, speedKmh = env.AVERAGE_SPEED_KMH }) {
  if (!order) {
    return null;
  }

  if (order.status === 'DELIVERED') {
    return {
      etaMinutes: 0,
      distanceKm: 0,
      phase: 'DELIVERED',
      isEstimate: true,
      note: 'Order has been delivered.',
    };
  }

  if (order.status === 'CANCELLED') {
    return null;
  }

  const effectiveSpeedMpm = Math.max(speedKmh, 5) * (1000 / 60);
  const pickup = order.pickupLocation;
  const dropoff = order.deliveryAddress;

  const hasPickup = pickup && isValidCoordinate(pickup.lat, pickup.lng);
  const hasDropoff = dropoff && isValidCoordinate(dropoff.lat, dropoff.lng);
  const hasRider = riderLocation && isValidCoordinate(riderLocation.lat, riderLocation.lng);

  if (!hasDropoff) {
    return null;
  }

  let totalMeters = 0;
  let phase = 'PREPARING';

  if (order.status === 'PICKED_UP') {
    phase = 'EN_ROUTE_TO_CUSTOMER';
    if (hasRider) {
      totalMeters = haversineDistanceMeters(
        riderLocation.lat,
        riderLocation.lng,
        dropoff.lat,
        dropoff.lng
      );
    } else if (hasPickup) {
      totalMeters = haversineDistanceMeters(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
    } else {
      return null;
    }
    const roadMeters = totalMeters * ROAD_DETOUR_FACTOR;
    const minutes = Math.max(1, Math.ceil(roadMeters / effectiveSpeedMpm));
    return {
      etaMinutes: minutes,
      distanceKm: Number((roadMeters / 1000).toFixed(2)),
      phase,
      isEstimate: true,
      note: ETA_ESTIMATE_NOTE,
    };
  }

  if (order.status === 'READY' && hasRider && hasPickup) {
    phase = 'RIDER_TO_RESTAURANT_AND_CUSTOMER';
    const toRestaurant = haversineDistanceMeters(
      riderLocation.lat,
      riderLocation.lng,
      pickup.lat,
      pickup.lng
    );
    const toCustomer = haversineDistanceMeters(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
    totalMeters = (toRestaurant + toCustomer) * ROAD_DETOUR_FACTOR;
    const minutes = Math.max(
      2,
      Math.ceil(totalMeters / effectiveSpeedMpm) + PICKUP_HANDOFF_BUFFER_MIN
    );
    return {
      etaMinutes: minutes,
      distanceKm: Number((totalMeters / 1000).toFixed(2)),
      phase,
      isEstimate: true,
      note: ETA_ESTIMATE_NOTE,
    };
  }

  // PLACED / ACCEPTED / READY without rider assigned yet
  if (hasPickup) {
    phase = order.status === 'READY' ? 'AWAITING_RIDER' : 'PREPARING';
    const toCustomer = haversineDistanceMeters(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
    totalMeters = toCustomer * ROAD_DETOUR_FACTOR;
    const travelMin = Math.ceil(totalMeters / effectiveSpeedMpm);
    const prepBufferMin = order.status === 'READY' ? 5 : 15;
    return {
      etaMinutes: Math.max(5, travelMin + prepBufferMin),
      distanceKm: Number((totalMeters / 1000).toFixed(2)),
      phase,
      isEstimate: true,
      note: ETA_ESTIMATE_NOTE,
    };
  }

  return null;
}

module.exports = { calculateEta, ETA_ESTIMATE_NOTE };
