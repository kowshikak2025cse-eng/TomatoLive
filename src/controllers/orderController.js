'use strict';

const orderService = require('../services/orderService');
const { Order } = require('../models/Order');
const { Rider } = require('../models/Rider');
const { getRiderLiveLocation } = require('../services/riderLocationService');
const { calculateEta } = require('../services/etaService');
const {
  subscribeToOrderEvents,
  getMissedEvents,
  formatSSEMessage,
} = require('../services/trackingService');
const { ForbiddenError, NotFoundError } = require('../utils/errors');

async function createOrder(req, res, next) {
  try {
    const idempotencyKey = req.headers['idempotency-key'];
    const { order, idempotentReplay } = await orderService.createOrder({
      customerId: req.user.id,
      idempotencyKey,
      restaurantId: req.body.restaurantId,
      items: req.body.items,
      deliveryAddress: req.body.deliveryAddress,
      notes: req.body.notes || '',
    });

    return res.status(idempotentReplay ? 200 : 201).json({
      success: true,
      data: {
        id: order.id,
        status: order.status,
        total: order.total,
        subtotal: order.subtotal,
        deliveryFee: order.deliveryFee,
        paymentStatus: order.paymentStatus,
        dispatchStatus: order.dispatchStatus,
        restaurantId: String(order.restaurantId),
        customerId: String(order.customerId),
        items: order.items,
        deliveryAddress: order.deliveryAddress,
        pickupLocation: order.pickupLocation,
        idempotentReplay,
        createdAt: order.createdAt,
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function listOrders(req, res, next) {
  try {
    const result = await orderService.listOrdersForUser(req.user, {
      status: req.query.status,
      limit: req.query.limit,
      page: req.query.page,
    });
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    return next(err);
  }
}

async function getOrderById(req, res, next) {
  try {
    const order = await orderService.getOrderByIdAuthorized(req.params.id, req.user);
    return res.status(200).json({
      success: true,
      data: order,
    });
  } catch (err) {
    return next(err);
  }
}

async function updateStatus(req, res, next) {
  try {
    const updated = await orderService.updateOrderStatus({
      orderId: req.params.id,
      targetStatus: req.body.status,
      reason: req.body.reason || '',
      user: req.user,
    });
    return res.status(200).json({
      success: true,
      data: updated,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/orders/:id/track
 * Server-Sent Events stream for real-time order status, rider location, and ETA estimate.
 */
async function trackOrderSSE(req, res, next) {
  let unsubscribe = null;
  let heartbeatTimer = null;
  let closed = false;

  try {
    const order = await Order.findById(req.params.id).lean();
    if (!order) {
      return next(new NotFoundError('Order not found', 'ORDER_NOT_FOUND'));
    }

    // Strict ownership verification: only order's customer or admin may stream tracking
    if (req.user.role !== 'admin' && String(order.customerId) !== String(req.user.id)) {
      return next(
        new ForbiddenError('You are not authorized to track this order', 'FORBIDDEN')
      );
    }

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const writeSafe = (chunk) => {
      if (!closed && !res.writableEnded) {
        res.write(chunk);
      }
    };

    // Fetch current live snapshot
    let riderLocation = null;
    let riderInfo = null;
    if (order.riderId) {
      const [loc, riderDoc] = await Promise.all([
        getRiderLiveLocation(order.riderId).catch(() => null),
        Rider.findById(order.riderId).select('name vehicleType status').lean(),
      ]);
      riderLocation = loc;
      if (riderDoc) {
        riderInfo = {
          id: String(riderDoc._id),
          name: riderDoc.name,
          vehicleType: riderDoc.vehicleType,
        };
      }
    }

    const eta = calculateEta({
      order,
      riderLocation: riderLocation
        ? { lat: riderLocation.latitude, lng: riderLocation.longitude }
        : null,
    });

    // Send retry hint & initial snapshot
    writeSafe('retry: 3000\n\n');
    writeSafe(
      formatSSEMessage({
        id: `snapshot-${Date.now()}`,
        event: 'snapshot',
        data: {
          orderId: String(order._id),
          status: order.status,
          paymentStatus: order.paymentStatus,
          dispatchStatus: order.dispatchStatus,
          rider: riderInfo,
          location: riderLocation
            ? {
                latitude: riderLocation.latitude,
                longitude: riderLocation.longitude,
                lastSeenAt: riderLocation.lastSeenAt,
              }
            : null,
          eta: eta?.etaMinutes ?? null,
          eta_is_estimate: true,
          eta_note: eta?.note || 'ETA is an estimate, not a guaranteed arrival time.',
          timestamp: new Date().toISOString(),
        },
      })
    );

    // Replay missed events if client reconnected with Last-Event-ID
    const lastEventId = req.headers['last-event-id'] || req.query.lastEventId;
    if (lastEventId) {
      const missed = await getMissedEvents(order._id, String(lastEventId)).catch(() => []);
      for (const evt of missed) {
        writeSafe(formatSSEMessage(evt));
      }
    }

    // Subscribe to real-time updates for this order
    const listener = (evt) => {
      writeSafe(formatSSEMessage(evt));
    };
    unsubscribe = await subscribeToOrderEvents(order._id, listener);

    // Keep-alive heartbeat comments for proxies / Render load balancer
    heartbeatTimer = setInterval(() => {
      writeSafe(`: heartbeat ${Date.now()}\n\n`);
    }, 20000);
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    const cleanup = async () => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (unsubscribe) {
        await unsubscribe();
        unsubscribe = null;
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  } catch (err) {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (unsubscribe) await unsubscribe().catch(() => {});
    if (!res.headersSent) {
      return next(err);
    }
    res.end();
  }
}

module.exports = {
  createOrder,
  listOrders,
  getOrderById,
  updateStatus,
  trackOrderSSE,
};
