'use strict';

const { env } = require('../config/env');

const DELAY_CATEGORIES = {
  RESTAURANT_PREPARATION_DELAY: 'RESTAURANT_PREPARATION_DELAY',
  RIDER_ASSIGNMENT_DELAY: 'RIDER_ASSIGNMENT_DELAY',
  RIDER_AVAILABILITY_ISSUE: 'RIDER_AVAILABILITY_ISSUE',
  TRAFFIC_OR_ROUTE_DELAY: 'TRAFFIC_OR_ROUTE_DELAY',
  PAYMENT_VERIFICATION_DELAY: 'PAYMENT_VERIFICATION_DELAY',
  TECHNICAL_ISSUE: 'TECHNICAL_ISSUE',
  NO_DELAY: 'NO_DELAY',
};

function minutesBetween(start, end = new Date()) {
  if (!start) return null;
  const s = new Date(start).getTime();
  const e = new Date(end).getTime();
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.max(0, Math.round((e - s) / 60000));
}

/**
 * Deterministic operational delay classifier.
 * Uses strictly retrieved facts (order timestamps, dispatch state, rider ping age, restaurant prep average).
 * Never invents evidence or claims live traffic data access.
 */
function classifyOrderDelay({ order, restaurant, riderLiveLocation, nearbyOnlineCount = null, eta }) {
  const now = new Date();
  const evidence = [];

  if (!order) {
    return {
      category: DELAY_CATEGORIES.TECHNICAL_ISSUE,
      reason: 'Order record was unavailable for delay analysis.',
      evidence: ['Order document not found.'],
      confidence: 0.4,
      disclaimer: 'No external traffic feed is integrated.',
    };
  }

  if (order.status === 'DELIVERED') {
    return {
      category: DELAY_CATEGORIES.NO_DELAY,
      reason: 'Order has already been delivered.',
      evidence: [`status=DELIVERED`, `deliveredAt=${order.deliveredAt || 'unavailable'}`],
      confidence: 0.99,
      disclaimer: 'No external traffic feed is integrated.',
    };
  }

  if (order.status === 'CANCELLED') {
    return {
      category: DELAY_CATEGORIES.NO_DELAY,
      reason: `Order was cancelled (${order.cancellationReason || 'no reason recorded'}).`,
      evidence: [`status=CANCELLED`, `cancelledByRole=${order.cancelledByRole || 'unknown'}`],
      confidence: 0.95,
      disclaimer: 'No external traffic feed is integrated.',
    };
  }

  // 1. Payment verification delay
  const ageSincePlacedMin = minutesBetween(order.createdAt, now);
  if (order.status === 'PLACED' && order.paymentStatus !== 'PAID') {
    evidence.push(`status=PLACED`, `paymentStatus=${order.paymentStatus}`);
    if (ageSincePlacedMin !== null) {
      evidence.push(`minutesSinceOrderPlaced=${ageSincePlacedMin}`);
    }
    if (ageSincePlacedMin !== null && ageSincePlacedMin >= 3) {
      return {
        category: DELAY_CATEGORIES.PAYMENT_VERIFICATION_DELAY,
        reason: `Order has not progressed past PLACED because payment status is ${order.paymentStatus} after ${ageSincePlacedMin} minute(s).`,
        evidence,
        confidence: 0.9,
        disclaimer: 'No external traffic feed is integrated.',
      };
    }
    return {
      category: DELAY_CATEGORIES.NO_DELAY,
      reason: `Order was placed recently (${ageSincePlacedMin ?? 0} min ago) and is awaiting payment confirmation.`,
      evidence,
      confidence: 0.8,
      disclaimer: 'No external traffic feed is integrated.',
    };
  }

  // 2. Restaurant preparation delay
  const avgPrep = restaurant?.averagePrepTimeMinutes || 15;
  if (order.status === 'ACCEPTED') {
    const prepElapsedMin = minutesBetween(order.acceptedByRestaurantAt || order.createdAt, now);
    evidence.push(
      `status=ACCEPTED`,
      `prepElapsedMinutes=${prepElapsedMin ?? 'unavailable'}`,
      `restaurantAveragePrepMinutes=${avgPrep}`
    );
    if (prepElapsedMin !== null && prepElapsedMin > avgPrep + 5) {
      return {
        category: DELAY_CATEGORIES.RESTAURANT_PREPARATION_DELAY,
        reason: `Food preparation has taken ${prepElapsedMin} minutes, exceeding the restaurant's average prep time of ${avgPrep} minutes.`,
        evidence,
        confidence: 0.88,
        disclaimer: 'No external traffic feed is integrated.',
      };
    }
    return {
      category: DELAY_CATEGORIES.NO_DELAY,
      reason: `Restaurant is currently preparing the order (${prepElapsedMin ?? 0} min elapsed vs ${avgPrep} min average prep time).`,
      evidence,
      confidence: 0.8,
      disclaimer: 'No external traffic feed is integrated.',
    };
  }

  // 3. Rider availability / dispatch assignment delay
  if (order.status === 'READY' && !order.riderId) {
    const waitingForRiderMin = minutesBetween(order.readyAt || order.dispatchStartedAt, now);
    evidence.push(
      `status=READY`,
      `riderId=null`,
      `dispatchStatus=${order.dispatchStatus}`,
      `dispatchAttempts=${order.dispatchAttempts || 0}`,
      `rejectedRiderCount=${(order.rejectedRiderIds || []).length}`,
      `minutesSinceReady=${waitingForRiderMin ?? 'unavailable'}`
    );
    if (nearbyOnlineCount !== null) {
      evidence.push(`nearbyOnlineRiders=${nearbyOnlineCount}`);
    }

    if (order.dispatchStatus === 'EXHAUSTED' || nearbyOnlineCount === 0) {
      return {
        category: DELAY_CATEGORIES.RIDER_AVAILABILITY_ISSUE,
        reason:
          'No eligible online riders with available capacity are currently available near the restaurant.',
        evidence,
        confidence: 0.9,
        disclaimer: 'No external traffic feed is integrated.',
      };
    }

    if (waitingForRiderMin !== null && waitingForRiderMin >= 2) {
      return {
        category: DELAY_CATEGORIES.RIDER_ASSIGNMENT_DELAY,
        reason: `Order has been READY for ${waitingForRiderMin} minute(s) and rider assignment is still in progress (${order.dispatchAttempts || 0} dispatch attempt(s)).`,
        evidence,
        confidence: 0.82,
        disclaimer: 'No external traffic feed is integrated.',
      };
    }

    return {
      category: DELAY_CATEGORIES.NO_DELAY,
      reason: 'Order is READY and dispatch is actively offering it to nearby riders.',
      evidence,
      confidence: 0.78,
      disclaimer: 'No external traffic feed is integrated.',
    };
  }

  // 4. Rider assigned or picked up: check stale GPS or possible route delay
  if (order.riderId && (order.status === 'READY' || order.status === 'PICKED_UP')) {
    if (!riderLiveLocation || !riderLiveLocation.isOnline) {
      evidence.push(
        `status=${order.status}`,
        `riderId=${order.riderId}`,
        `riderLocationAvailable=${Boolean(riderLiveLocation)}`,
        `riderOnline=${Boolean(riderLiveLocation?.isOnline)}`,
        `riderLastSeenAgeSeconds=${riderLiveLocation?.ageSeconds ?? 'unavailable'}`
      );
      return {
        category: DELAY_CATEGORIES.TECHNICAL_ISSUE,
        reason:
          'A rider is assigned, but their live GPS signal is currently unavailable or stale (exceeding offline threshold).',
        evidence,
        confidence: 0.75,
        disclaimer: 'Stale GPS may indicate connectivity issues. No external traffic feed is integrated.',
      };
    }

    const transitMin =
      order.status === 'PICKED_UP'
        ? minutesBetween(order.pickedUpAt, now)
        : minutesBetween(order.assignedAt, now);
    const estEta = eta?.etaMinutes ?? order.estimatedEtaMinutes;
    evidence.push(
      `status=${order.status}`,
      `elapsedSincePhaseStartMinutes=${transitMin ?? 'unavailable'}`,
      `estimatedEtaMinutes=${estEta ?? 'unavailable'}`,
      `riderLastSeenAgeSeconds=${riderLiveLocation.ageSeconds}`
    );

    if (
      order.status === 'PICKED_UP' &&
      transitMin !== null &&
      estEta !== null &&
      transitMin > Math.max(estEta + 10, 25)
    ) {
      return {
        category: DELAY_CATEGORIES.TRAFFIC_OR_ROUTE_DELAY,
        reason: `Transit time (${transitMin} min) is significantly longer than the distance-based estimate. Possible route or traffic delay, though no live traffic feed is integrated to confirm.`,
        evidence,
        confidence: 0.55,
        disclaimer: 'No live traffic data source is integrated; traffic delay is inferred solely from elapsed time versus distance-based ETA.',
      };
    }

    return {
      category: DELAY_CATEGORIES.NO_DELAY,
      reason:
        order.status === 'PICKED_UP'
          ? 'Rider has picked up the order and live location updates are active.'
          : 'Rider is assigned and live location updates are active for pickup.',
      evidence,
      confidence: 0.82,
      disclaimer: `Speed estimate assumes ${env.AVERAGE_SPEED_KMH} km/h average city speed; no external traffic feed is integrated.`,
    };
  }

  return {
    category: DELAY_CATEGORIES.NO_DELAY,
    reason: `Order is in state ${order.status} with no detected operational delay.`,
    evidence: [`status=${order.status}`],
    confidence: 0.7,
    disclaimer: 'No external traffic feed is integrated.',
  };
}

module.exports = { classifyOrderDelay, DELAY_CATEGORIES };
