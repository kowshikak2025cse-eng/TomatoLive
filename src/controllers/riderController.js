'use strict';

const { Rider } = require('../models/Rider');
const { getRedisClient } = require('../config/redis');
const {
  updateRiderLocation,
  getRiderLiveLocation,
  findNearbyOnlineRiders,
  getRiderActiveOrderIds,
  setRiderOfflineInRedis,
} = require('../services/riderLocationService');
const {
  getActiveOffersForRider,
  acceptOffer,
  rejectOffer,
} = require('../services/dispatchService');
const { calculateEta } = require('../services/etaService');
const { publishOrderEvent } = require('../services/trackingService');
const { ForbiddenError, NotFoundError } = require('../utils/errors');

async function verifyRiderOwnership(req, riderId) {
  if (req.user.role === 'admin') {
    const rider = await Rider.findById(riderId).select('_id userId status maxCapacity activeOrderCount').lean();
    if (!rider) throw new NotFoundError('Rider not found', 'RIDER_NOT_FOUND');
    return rider;
  }

  const rider = await Rider.findById(riderId).select('_id userId status maxCapacity activeOrderCount').lean();
  if (!rider) {
    throw new NotFoundError('Rider not found', 'RIDER_NOT_FOUND');
  }
  if (String(rider.userId) !== String(req.user.id)) {
    throw new ForbiddenError('You can only access or modify your own rider profile', 'FORBIDDEN');
  }
  return rider;
}

/**
 * POST /api/riders/:id/location
 * Fast Redis-only location write path (no MongoDB write per GPS ping).
 * Publishes real-time location + ETA estimate SSE events for active orders.
 */
async function postLocation(req, res, next) {
  try {
    const riderId = req.params.id;
    // Fast ownership verification via JWT riderId claim when present (avoids MongoDB read on every 5s ping!)
    if (req.user.role !== 'admin') {
      if (!req.user.riderId || String(req.user.riderId) !== String(riderId)) {
        await verifyRiderOwnership(req, riderId);
      }
    }

    const result = await updateRiderLocation(riderId, {
      latitude: req.body.latitude,
      longitude: req.body.longitude,
      timestamp: req.body.timestamp,
    });

    // Fan-out location + ETA updates to SSE streams of active orders via Redis only
    try {
      const activeOrderIds = await getRiderActiveOrderIds(riderId);
      if (activeOrderIds.length > 0) {
        const redis = getRedisClient();
        await Promise.all(
          activeOrderIds.map(async (orderId) => {
            const meta = await redis.hgetall(`order:trackmeta:${orderId}`);
            let etaInfo = null;
            if (meta && meta.dropoffLat && meta.dropoffLng) {
              etaInfo = calculateEta({
                order: {
                  status: meta.status || 'PICKED_UP',
                  pickupLocation:
                    meta.pickupLat && meta.pickupLng
                      ? {
                          lat: Number.parseFloat(meta.pickupLat),
                          lng: Number.parseFloat(meta.pickupLng),
                        }
                      : null,
                  deliveryAddress: {
                    lat: Number.parseFloat(meta.dropoffLat),
                    lng: Number.parseFloat(meta.dropoffLng),
                  },
                },
                riderLocation: {
                  lat: req.body.latitude,
                  lng: req.body.longitude,
                },
              });
            }

            await publishOrderEvent(orderId, 'location', {
              riderId: String(riderId),
              latitude: req.body.latitude,
              longitude: req.body.longitude,
              eta: etaInfo?.etaMinutes ?? null,
              eta_is_estimate: true,
              eta_note:
                etaInfo?.note || 'Estimated travel time; not a guaranteed arrival time.',
              timestamp: result.timestamp,
            });
          })
        );
      }
    } catch (_err) {
      // Non-fatal: location update itself succeeded in Redis
    }

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    return next(err);
  }
}

async function getRiderProfile(req, res, next) {
  try {
    const riderId = req.params.id;
    await verifyRiderOwnership(req, riderId);
    const [rider, liveLocation] = await Promise.all([
      Rider.findById(riderId),
      getRiderLiveLocation(riderId),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        ...rider.toJSON(),
        liveLocation,
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function updateAvailability(req, res, next) {
  try {
    const riderId = req.params.id;
    await verifyRiderOwnership(req, riderId);

    const { status } = req.body;
    const rider = await Rider.findByIdAndUpdate(riderId, { $set: { status } }, { new: true });

    if (status === 'OFFLINE') {
      await setRiderOfflineInRedis(riderId);
    }

    return res.status(200).json({
      success: true,
      data: rider.toJSON(),
    });
  } catch (err) {
    return next(err);
  }
}

async function getOffers(req, res, next) {
  try {
    const riderId = req.params.id;
    await verifyRiderOwnership(req, riderId);
    const offers = await getActiveOffersForRider(riderId);

    // Exposes offers both at top level (matches spec snippet) and inside data (matches global envelope).
    return res.status(200).json({
      success: true,
      offers,
      data: { offers },
    });
  } catch (err) {
    return next(err);
  }
}

async function acceptOfferHandler(req, res, next) {
  try {
    const riderId = req.params.id;
    await verifyRiderOwnership(req, riderId);

    const result = await acceptOffer({
      offerId: req.params.offerId,
      riderId,
      actorUserId: req.user.id,
    });

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    return next(err);
  }
}

async function rejectOfferHandler(req, res, next) {
  try {
    const riderId = req.params.id;
    await verifyRiderOwnership(req, riderId);

    const result = await rejectOffer({
      offerId: req.params.offerId,
      riderId,
    });

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    return next(err);
  }
}

async function getNearbyRiders(req, res, next) {
  try {
    const lat = Number.parseFloat(req.query.lat);
    const lng = Number.parseFloat(req.query.lng);
    const radiusMeters = req.query.radius ? Number.parseInt(req.query.radius, 10) : undefined;
    const riders = await findNearbyOnlineRiders({ lat, lng, radiusMeters });
    return res.status(200).json({
      success: true,
      data: { riders, count: riders.length },
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  postLocation,
  getRiderProfile,
  updateAvailability,
  getOffers,
  acceptOfferHandler,
  rejectOfferHandler,
  getNearbyRiders,
};
