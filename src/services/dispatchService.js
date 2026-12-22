'use strict';

const mongoose = require('mongoose');
const { Order } = require('../models/Order');
const { Rider } = require('../models/Rider');
const { RiderOffer } = require('../models/RiderOffer');
const { withOptionalTransaction } = require('../config/database');
const { getRedisClient, REDIS_KEYS } = require('../config/redis');
const { env } = require('../config/env');
const { findNearbyOnlineRiders, syncRiderActiveOrder, getRiderLiveLocation } = require('./riderLocationService');
const { calculateEta } = require('./etaService');
const { publishOrderEvent } = require('./trackingService');
const { addDispatchJob, addOfferExpiryJob } = require('../queues/dispatchQueue');
const { getGeoCell, isBatchCompatible } = require('../utils/geoUtils');
const { ConflictError, ForbiddenError, NotFoundError } = require('../utils/errors');
const { logger } = require('../utils/logger');

/**
 * Tracks surge demand in Redis for a ~2km grid cell around the restaurant.
 */
async function updateSurgeZoneDemand(order, delta) {
  try {
    if (!order.pickupLocation) return 0;
    const cell = order.surgeZone || getGeoCell(order.pickupLocation.lat, order.pickupLocation.lng);
    const redis = getRedisClient();
    const setKey = REDIS_KEYS.surgeOrderSet(cell);
    if (delta > 0) {
      await redis.sadd(setKey, String(order._id));
      await redis.expire(setKey, 3600);
    } else {
      await redis.srem(setKey, String(order._id));
    }
    const count = await redis.scard(setKey);
    return count;
  } catch (err) {
    logger.debug('Surge zone update failed', { error: err.message });
    return 0;
  }
}

async function computeDispatchPriority(order) {
  let pendingInCell = 0;
  if (order.pickupLocation) {
    try {
      const cell = order.surgeZone || getGeoCell(order.pickupLocation.lat, order.pickupLocation.lng);
      const redis = getRedisClient();
      pendingInCell = await redis.scard(REDIS_KEYS.surgeOrderSet(cell));
    } catch (_err) {
      pendingInCell = 0;
    }
  }
  const waitMs = order.readyAt ? Date.now() - new Date(order.readyAt).getTime() : 0;
  const waitBoost = Math.min(3, Math.floor(waitMs / 60000));
  const surgeBoost = pendingInCell >= env.SURGE_PENDING_THRESHOLD ? 2 : 0;
  // Lower number = higher priority in BullMQ (1..10)
  return Math.max(1, 6 - waitBoost - surgeBoost);
}

async function enqueueOrderDispatch(order, { attemptNumber = 1, delayMs = 0, dedupeSuffix = '' } = {}) {
  const orderId = typeof order === 'object' ? order._id : order;
  let priority = 5;
  if (typeof order === 'object' && order.pickupLocation) {
    await updateSurgeZoneDemand(order, 1);
    priority = await computeDispatchPriority(order);
  }
  return addDispatchJob({
    orderId: String(orderId),
    attemptNumber,
    priority,
    delayMs,
    dedupeSuffix,
  });
}

/**
 * Ranks eligible riders near the order's pickup location.
 * Handles:
 * - Offline / stale GPS exclusion (enforced in findNearbyOnlineRiders)
 * - Rejected riders exclusion
 * - Capacity enforcement (activeOrderCount < maxCapacity)
 * - Pending-offer saturation avoidance (prefers riders with free unoffered capacity)
 * - Bonus: Batch dispatch route compatibility scoring
 */
async function findAndRankEligibleRiders(order, radiusMeters) {
  const nearby = await findNearbyOnlineRiders({
    lat: order.pickupLocation.lat,
    lng: order.pickupLocation.lng,
    radiusMeters,
    count: 60,
  });

  if (nearby.length === 0) {
    return [];
  }

  const rejectedSet = new Set((order.rejectedRiderIds || []).map((id) => String(id)));
  const filteredNearby = nearby.filter((r) => !rejectedSet.has(r.riderId));
  if (filteredNearby.length === 0) {
    return [];
  }

  const candidateIds = filteredNearby
    .map((r) => r.riderId)
    .filter((id) => mongoose.Types.ObjectId.isValid(id));

  if (candidateIds.length === 0) {
    return [];
  }

  const now = new Date();
  const [riderDocs, pendingOffers] = await Promise.all([
    Rider.find({
      _id: { $in: candidateIds },
      status: { $ne: 'OFFLINE' },
      $expr: { $lt: ['$activeOrderCount', '$maxCapacity'] },
    }).lean(),
    RiderOffer.aggregate([
      {
        $match: {
          riderId: { $in: candidateIds.map((id) => new mongoose.Types.ObjectId(id)) },
          status: 'PENDING',
          expiresAt: { $gt: now },
        },
      },
      { $group: { _id: '$riderId', count: { $sum: 1 } } },
    ]),
  ]);

  const riderMap = new Map(riderDocs.map((d) => [String(d._id), d]));
  const pendingCountMap = new Map(pendingOffers.map((p) => [String(p._id), p.count]));

  // Preload active orders for potential batch compatibility checks
  const batchCandidateOrderIds = [];
  if (env.BATCH_DISPATCH_ENABLED) {
    for (const r of riderDocs) {
      if (r.activeOrderCount > 0 && Array.isArray(r.activeOrderIds) && r.activeOrderIds.length > 0) {
        batchCandidateOrderIds.push(...r.activeOrderIds);
      }
    }
  }
  const activeOrdersMap = new Map();
  if (batchCandidateOrderIds.length > 0) {
    const activeOrders = await Order.find({
      _id: { $in: batchCandidateOrderIds },
      status: { $in: ['READY', 'PICKED_UP'] },
    })
      .select('_id pickupLocation deliveryAddress status')
      .lean();
    for (const o of activeOrders) {
      activeOrdersMap.set(String(o._id), o);
    }
  }

  const ranked = [];
  for (const geoRider of filteredNearby) {
    const riderDoc = riderMap.get(geoRider.riderId);
    if (!riderDoc) continue;

    const pendingCount = pendingCountMap.get(geoRider.riderId) || 0;
    const effectiveLoad = riderDoc.activeOrderCount + pendingCount;
    if (effectiveLoad >= riderDoc.maxCapacity) {
      continue;
    }

    let isBatchOffer = false;
    let batchBonus = 0;

    if (riderDoc.activeOrderCount > 0) {
      if (!env.BATCH_DISPATCH_ENABLED) {
        // When batching disabled, only offer to completely idle riders
        continue;
      }
      const existingOrders = (riderDoc.activeOrderIds || [])
        .map((oid) => activeOrdersMap.get(String(oid)))
        .filter(Boolean);
      const compatible = existingOrders.some((existing) =>
        isBatchCompatible(
          existing,
          order,
          env.BATCH_MAX_PICKUP_DISTANCE_METERS,
          env.BATCH_MAX_DROPOFF_DISTANCE_METERS
        )
      );
      if (!compatible) {
        continue;
      }
      isBatchOffer = true;
      // Slightly prefer idle riders at identical distance, while allowing close batchable riders
      batchBonus = 250;
    }

    // Score: lower is better (distance meters + mild fairness load penalty + batch adjustment)
    const loadPenalty = riderDoc.activeOrderCount * 400 + pendingCount * 200;
    const score = Math.round(geoRider.distanceMeters + loadPenalty - batchBonus);

    ranked.push({
      riderId: geoRider.riderId,
      distanceMeters: Math.round(geoRider.distanceMeters),
      score,
      isBatchOffer,
      activeOrderCount: riderDoc.activeOrderCount,
      maxCapacity: riderDoc.maxCapacity,
    });
  }

  ranked.sort((a, b) => a.score - b.score || a.distanceMeters - b.distanceMeters);
  return ranked;
}

/**
 * Core asynchronous dispatch worker handler for a single READY order.
 * Safe to retry and safe under concurrent worker execution.
 */
async function dispatchOrder(orderId, attemptNumber = 1) {
  if (!mongoose.Types.ObjectId.isValid(String(orderId))) {
    return { status: 'INVALID_ORDER_ID' };
  }

  const order = await Order.findById(orderId);
  if (!order) {
    return { status: 'ORDER_NOT_FOUND' };
  }

  if (order.status !== 'READY' || order.riderId) {
    return {
      status: 'SKIPPED',
      reason: order.riderId ? 'ALREADY_ASSIGNED' : `ORDER_STATUS_${order.status}`,
    };
  }

  const now = new Date();

  // Expire any stale pending offers for this order before creating a new one
  const existingPending = await RiderOffer.findOne({ orderId: order._id, status: 'PENDING' });
  if (existingPending) {
    if (existingPending.expiresAt > now) {
      return {
        status: 'OFFER_ALREADY_PENDING',
        offerId: String(existingPending._id),
        riderId: String(existingPending.riderId),
      };
    }
    // Overdue pending offer — expire it cleanly and add rider to rejected list
    const expired = await RiderOffer.findOneAndUpdate(
      { _id: existingPending._id, status: 'PENDING', expiresAt: { $lte: now } },
      { $set: { status: 'EXPIRED', respondedAt: now } },
      { new: true }
    );
    if (expired) {
      await Order.updateOne(
        { _id: order._id },
        { $addToSet: { rejectedRiderIds: expired.riderId } }
      );
      order.rejectedRiderIds.push(expired.riderId);
    }
  }

  // Surge-aware radius expansion on later attempts
  const zoneDemand = await updateSurgeZoneDemand(order, 1);
  const expandFactor = attemptNumber > 2 || zoneDemand >= env.SURGE_PENDING_THRESHOLD ? 1.5 : 1;
  const searchRadius = Math.min(
    Math.round(env.DISPATCH_RADIUS_METERS * expandFactor),
    env.MAX_DISPATCH_RADIUS_METERS
  );

  const candidates = await findAndRankEligibleRiders(order, searchRadius);
  if (candidates.length === 0) {
    if (attemptNumber < env.MAX_DISPATCH_ATTEMPTS) {
      const nextAttempt = attemptNumber + 1;
      const delayMs = Math.min(2000 * nextAttempt, 15000);
      await Order.updateOne(
        { _id: order._id, status: 'READY', riderId: null },
        {
          $set: { dispatchStatus: 'SEARCHING' },
          $inc: { dispatchAttempts: 1 },
        }
      );
      await enqueueOrderDispatch(order, {
        attemptNumber: nextAttempt,
        delayMs,
        dedupeSuffix: 'wait',
      });
      return { status: 'RETRY_SCHEDULED', attemptNumber: nextAttempt, delayMs };
    }

    await Order.updateOne(
      { _id: order._id, status: 'READY', riderId: null },
      {
        $set: { dispatchStatus: 'EXHAUSTED' },
        $inc: { dispatchAttempts: 1 },
      }
    );
    await publishOrderEvent(order._id, 'dispatch', {
      status: order.status,
      dispatchStatus: 'EXHAUSTED',
      message: 'No eligible riders available right now.',
    });
    return { status: 'EXHAUSTED' };
  }

  // Try creating the offer for ranked candidates in order.
  // Unique partial index { orderId: 1 } where status='PENDING' prevents duplicate offers under concurrency.
  for (const candidate of candidates) {
    const expiresAt = new Date(Date.now() + env.OFFER_TIMEOUT_SECONDS * 1000);
    let offer;
    try {
      offer = await RiderOffer.create({
        orderId: order._id,
        riderId: candidate.riderId,
        status: 'PENDING',
        distanceMeters: candidate.distanceMeters,
        score: candidate.score,
        isBatchOffer: candidate.isBatchOffer,
        offeredAt: new Date(),
        expiresAt,
        attemptNumber,
      });
    } catch (err) {
      if (err && err.code === 11000) {
        // Another worker already created a PENDING or ACCEPTED offer for this order.
        logger.debug('Duplicate offer creation prevented by unique partial index', {
          orderId: String(order._id),
          riderId: candidate.riderId,
        });
        return { status: 'CONCURRENT_OFFER_EXISTS' };
      }
      throw err;
    }

    await Order.updateOne(
      { _id: order._id, status: 'READY', riderId: null },
      {
        $set: { dispatchStatus: 'OFFERED' },
        $inc: { dispatchAttempts: 1 },
      }
    );

    await addOfferExpiryJob({
      offerId: offer._id,
      orderId: order._id,
      riderId: candidate.riderId,
      delayMs: env.OFFER_TIMEOUT_SECONDS * 1000,
    });

    logger.info('Created rider offer', {
      orderId: String(order._id),
      offerId: String(offer._id),
      riderId: candidate.riderId,
      distanceMeters: candidate.distanceMeters,
      isBatchOffer: candidate.isBatchOffer,
      expiresAt: expiresAt.toISOString(),
    });

    return {
      status: 'OFFERED',
      offerId: String(offer._id),
      riderId: candidate.riderId,
      distanceMeters: candidate.distanceMeters,
      expiresAt: expiresAt.toISOString(),
    };
  }

  return { status: 'EXHAUSTED' };
}

/**
 * Expires an unanswered offer and triggers dispatch to the next eligible rider.
 */
async function expireOffer({ offerId, orderId, riderId }) {
  const now = new Date();
  const expired = await RiderOffer.findOneAndUpdate(
    {
      _id: offerId,
      status: 'PENDING',
    },
    {
      $set: { status: 'EXPIRED', respondedAt: now },
    },
    { new: true }
  );

  if (!expired) {
    return { status: 'NO_OP', reason: 'OFFER_ALREADY_HANDLED' };
  }

  const order = await Order.findOneAndUpdate(
    { _id: orderId || expired.orderId, status: 'READY', riderId: null },
    {
      $addToSet: { rejectedRiderIds: riderId || expired.riderId },
      $set: { dispatchStatus: 'SEARCHING' },
    },
    { new: true }
  );

  if (order) {
    await enqueueOrderDispatch(order, {
      attemptNumber: (expired.attemptNumber || 1) + 1,
      dedupeSuffix: `exp-${String(offerId).slice(-6)}`,
    });
    logger.info('Offer expired; re-enqueued dispatch', {
      offerId: String(offerId),
      orderId: String(order._id),
      riderId: String(expired.riderId),
    });
    return { status: 'EXPIRED_AND_REQUEUED' };
  }

  return { status: 'EXPIRED' };
}

/**
 * Lists currently valid PENDING offers for a rider.
 * Lazily marks any overdue offers EXPIRED so clients never see stale offers.
 */
async function getActiveOffersForRider(riderId) {
  const now = new Date();

  const overdue = await RiderOffer.find({
    riderId,
    status: 'PENDING',
    expiresAt: { $lte: now },
  }).lean();

  for (const stale of overdue) {
    await expireOffer({
      offerId: stale._id,
      orderId: stale.orderId,
      riderId: stale.riderId,
    });
  }

  const offers = await RiderOffer.find({
    riderId,
    status: 'PENDING',
    expiresAt: { $gt: now },
  })
    .sort({ offeredAt: -1 })
    .lean();

  return offers.map((o) => ({
    offer_id: String(o._id),
    order_id: String(o.orderId),
    rider_id: String(o.riderId),
    status: o.status,
    distance_meters: o.distanceMeters,
    is_batch_offer: Boolean(o.isBatchOffer),
    offered_at: o.offeredAt,
    expires_at: o.expiresAt,
  }));
}

/**
 * Rider explicitly rejects an offer. Immediately re-enqueues dispatch.
 */
async function rejectOffer({ offerId, riderId }) {
  const now = new Date();
  const offer = await RiderOffer.findById(offerId);
  if (!offer) {
    throw new NotFoundError('Offer not found', 'OFFER_NOT_FOUND');
  }
  if (String(offer.riderId) !== String(riderId)) {
    throw new ForbiddenError('Offer does not belong to this rider', 'OFFER_FORBIDDEN');
  }

  const updated = await RiderOffer.findOneAndUpdate(
    { _id: offerId, riderId, status: 'PENDING', expiresAt: { $gt: now } },
    { $set: { status: 'REJECTED', respondedAt: now } },
    { new: true }
  );

  if (!updated) {
    if (offer.status === 'PENDING' && offer.expiresAt <= now) {
      await expireOffer({ offerId: offer._id, orderId: offer.orderId, riderId: offer.riderId });
      throw new ConflictError('Offer has already expired', 'OFFER_EXPIRED');
    }
    throw new ConflictError(`Offer cannot be rejected in status ${offer.status}`, 'OFFER_NOT_PENDING');
  }

  const order = await Order.findOneAndUpdate(
    { _id: updated.orderId, status: 'READY', riderId: null },
    {
      $addToSet: { rejectedRiderIds: riderId },
      $set: { dispatchStatus: 'SEARCHING' },
    },
    { new: true }
  );

  if (order) {
    await enqueueOrderDispatch(order, {
      attemptNumber: (updated.attemptNumber || 1) + 1,
      dedupeSuffix: `rej-${String(offerId).slice(-6)}`,
    });
  }

  return {
    offer_id: String(updated._id),
    order_id: String(updated.orderId),
    status: 'REJECTED',
  };
}

/**
 * Concurrency-safe atomic offer acceptance.
 *
 * Guarantees:
 * 1. Idempotent if the exact same rider retries accepting the same already-ACCEPTED offer.
 * 2. Late acceptance after expiresAt is strictly rejected with 409 OFFER_EXPIRED.
 * 3. One order can NEVER be assigned to two riders (conditional riderId: null + unique ACCEPTED index).
 * 4. One rider can NEVER exceed maxCapacity (atomic $expr activeOrderCount < maxCapacity).
 * 5. Runs in a MongoDB transaction when replica-set is available; otherwise uses ordered
 *    atomic conditional updates with strict compensating rollbacks.
 */
async function acceptOffer({ offerId, riderId, actorUserId }) {
  const now = new Date();

  // Fast-path idempotency check
  const existingOffer = await RiderOffer.findById(offerId);
  if (!existingOffer) {
    throw new NotFoundError('Offer not found', 'OFFER_NOT_FOUND');
  }
  if (String(existingOffer.riderId) !== String(riderId)) {
    throw new ForbiddenError('Offer does not belong to this rider', 'OFFER_FORBIDDEN');
  }
  if (existingOffer.status === 'ACCEPTED') {
    const existingOrder = await Order.findById(existingOffer.orderId);
    if (existingOrder && String(existingOrder.riderId) === String(riderId)) {
      return {
        offer_id: String(existingOffer._id),
        order_id: String(existingOrder._id),
        rider_id: String(riderId),
        status: 'ACCEPTED',
        order_status: existingOrder.status,
        estimated_eta_minutes: existingOrder.estimatedEtaMinutes,
        eta_is_estimate: true,
        idempotent_replay: true,
      };
    }
  }
  if (existingOffer.status === 'PENDING' && existingOffer.expiresAt <= now) {
    await expireOffer({
      offerId: existingOffer._id,
      orderId: existingOffer.orderId,
      riderId: existingOffer.riderId,
    });
    throw new ConflictError('Offer has expired and can no longer be accepted', 'OFFER_EXPIRED');
  }
  if (existingOffer.status !== 'PENDING') {
    throw new ConflictError(
      `Offer is no longer available (status: ${existingOffer.status})`,
      'OFFER_NO_LONGER_AVAILABLE'
    );
  }

  let liveLocation = null;
  try {
    liveLocation = await getRiderLiveLocation(riderId);
  } catch (_err) {
    liveLocation = null;
  }

  const txResult = await withOptionalTransaction(async (session, inTransaction) => {
    const opts = session ? { new: true, session } : { new: true };
    const claimTime = new Date();

    // STEP 1: Atomically claim the PENDING unexpired offer
    let claimedOffer;
    try {
      claimedOffer = await RiderOffer.findOneAndUpdate(
        {
          _id: offerId,
          riderId,
          status: 'PENDING',
          expiresAt: { $gt: claimTime },
        },
        {
          $set: { status: 'ACCEPTED', respondedAt: claimTime },
        },
        opts
      );
    } catch (err) {
      if (err && err.code === 11000) {
        throw new ConflictError('Order has already been accepted by another rider', 'ORDER_ALREADY_ASSIGNED');
      }
      throw err;
    }

    if (!claimedOffer) {
      const fresh = await RiderOffer.findById(offerId).session(session || null);
      if (fresh && fresh.status === 'ACCEPTED' && String(fresh.riderId) === String(riderId)) {
        const orderDoc = await Order.findById(fresh.orderId).session(session || null);
        return { offer: fresh, order: orderDoc, idempotentReplay: true, rider: null };
      }
      if (fresh && fresh.status === 'PENDING' && fresh.expiresAt <= claimTime) {
        throw new ConflictError('Offer has expired and can no longer be accepted', 'OFFER_EXPIRED');
      }
      throw new ConflictError('Offer is no longer available for acceptance', 'OFFER_NO_LONGER_AVAILABLE');
    }

    // STEP 2: Atomically reserve rider capacity
    const reservedRider = await Rider.findOneAndUpdate(
      {
        _id: riderId,
        status: { $ne: 'OFFLINE' },
        $expr: { $lt: ['$activeOrderCount', '$maxCapacity'] },
      },
      {
        $inc: { activeOrderCount: 1 },
        $addToSet: { activeOrderIds: claimedOffer.orderId },
        $set: { lastAssignedAt: claimTime },
      },
      opts
    );

    if (!reservedRider) {
      if (!inTransaction) {
        // Standalone compensation: revert offer claim
        await RiderOffer.updateOne(
          { _id: claimedOffer._id, status: 'ACCEPTED' },
          { $set: { status: 'REJECTED', respondedAt: claimTime } }
        );
      }
      throw new ConflictError(
        'Rider has reached maximum order capacity or is offline',
        'RIDER_CAPACITY_EXCEEDED'
      );
    }

    // Keep rider status accurately synced with capacity
    if (reservedRider.activeOrderCount >= reservedRider.maxCapacity && reservedRider.status !== 'BUSY') {
      await Rider.updateOne({ _id: riderId }, { $set: { status: 'BUSY' } }, session ? { session } : {});
      reservedRider.status = 'BUSY';
    }

    // STEP 3: Atomically assign order ONLY if still READY and unassigned (riderId: null)
    const preOrder = await Order.findById(claimedOffer.orderId).session(session || null).lean();
    const etaInfo = preOrder
      ? calculateEta({
          order: preOrder,
          riderLocation: liveLocation
            ? { lat: liveLocation.latitude, lng: liveLocation.longitude }
            : null,
        })
      : null;

    const assignedOrder = await Order.findOneAndUpdate(
      {
        _id: claimedOffer.orderId,
        status: 'READY',
        riderId: null,
      },
      {
        $set: {
          riderId,
          dispatchStatus: 'ASSIGNED',
          assignedAt: claimTime,
          isBatched: reservedRider.activeOrderCount > 1,
          ...(etaInfo ? { estimatedEtaMinutes: etaInfo.etaMinutes } : {}),
        },
        $push: {
          statusHistory: {
            status: 'READY',
            changedBy: actorUserId || null,
            role: 'rider',
            reason: `Assigned to rider ${riderId} via offer ${offerId}`,
            timestamp: claimTime,
          },
        },
      },
      opts
    );

    if (!assignedOrder) {
      if (!inTransaction) {
        // Standalone compensation: release rider slot and mark offer superseded
        await Rider.updateOne(
          { _id: riderId },
          {
            $inc: { activeOrderCount: -1 },
            $pull: { activeOrderIds: claimedOffer.orderId },
            $set: { status: 'AVAILABLE' },
          }
        );
        await RiderOffer.updateOne(
          { _id: claimedOffer._id, status: 'ACCEPTED' },
          { $set: { status: 'SUPERSEDED', respondedAt: claimTime } }
        );
      }
      throw new ConflictError(
        'Order is already assigned or no longer ready for pickup',
        'ORDER_ALREADY_ASSIGNED'
      );
    }

    // STEP 4: Supersede any other open offers for this order
    await RiderOffer.updateMany(
      {
        orderId: assignedOrder._id,
        _id: { $ne: claimedOffer._id },
        status: 'PENDING',
      },
      { $set: { status: 'SUPERSEDED', respondedAt: claimTime } },
      session ? { session } : {}
    );

    return {
      offer: claimedOffer,
      order: assignedOrder,
      rider: reservedRider,
      etaInfo,
      idempotentReplay: false,
    };
  });

  if (!txResult.idempotentReplay) {
    // Post-commit Redis sync & live SSE tracking notification
    await Promise.all([
      syncRiderActiveOrder(riderId, txResult.order._id, 'add', txResult.order),
      updateSurgeZoneDemand(txResult.order, -1),
      publishOrderEvent(txResult.order._id, 'assignment', {
        status: txResult.order.status,
        dispatchStatus: 'ASSIGNED',
        riderId: String(riderId),
        riderName: txResult.rider?.name || 'Rider',
        eta: txResult.order.estimatedEtaMinutes,
        eta_is_estimate: true,
        isBatched: Boolean(txResult.order.isBatched),
      }),
    ]);

    logger.info('Order atomically assigned to rider', {
      orderId: String(txResult.order._id),
      offerId: String(txResult.offer._id),
      riderId: String(riderId),
      activeOrderCount: txResult.rider?.activeOrderCount,
      maxCapacity: txResult.rider?.maxCapacity,
      dispatchLatencyMs: txResult.order.readyAt
        ? Date.now() - new Date(txResult.order.readyAt).getTime()
        : null,
    });
  }

  return {
    offer_id: String(txResult.offer._id),
    order_id: String(txResult.order._id),
    rider_id: String(riderId),
    status: 'ACCEPTED',
    order_status: txResult.order.status,
    is_batched: Boolean(txResult.order.isBatched),
    estimated_eta_minutes: txResult.order.estimatedEtaMinutes,
    eta_is_estimate: true,
    idempotent_replay: txResult.idempotentReplay,
  };
}

module.exports = {
  enqueueOrderDispatch,
  dispatchOrder,
  expireOffer,
  getActiveOffersForRider,
  rejectOffer,
  acceptOffer,
  findAndRankEligibleRiders,
  updateSurgeZoneDemand,
};
