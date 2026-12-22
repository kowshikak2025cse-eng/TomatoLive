'use strict';

const { Order } = require('../models/Order');
const { Restaurant } = require('../models/Restaurant');
const { Rider } = require('../models/Rider');
const { RiderOffer } = require('../models/RiderOffer');
const { env } = require('../config/env');
const { enqueueOrderDispatch, updateSurgeZoneDemand } = require('./dispatchService');
const { syncRiderActiveOrder, getRiderLiveLocation } = require('./riderLocationService');
const { publishOrderEvent } = require('./trackingService');
const { calculateEta } = require('./etaService');
const { getGeoCell } = require('../utils/geoUtils');
const {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} = require('../utils/errors');

const ALLOWED_FORWARD_TRANSITIONS = {
  PLACED: ['ACCEPTED'],
  ACCEPTED: ['READY'],
  READY: ['PICKED_UP'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function formatOrderResponse(orderDoc) {
  const obj = typeof orderDoc.toJSON === 'function' ? orderDoc.toJSON() : { ...orderDoc };
  if (!obj.id && obj._id) {
    obj.id = String(obj._id);
  }
  return obj;
}

/**
 * Creates a new customer order using trusted server-side menu pricing.
 * Enforces idempotency on (customerId, idempotencyKey).
 * Never assigns a rider inside this HTTP request.
 */
async function createOrder({ customerId, idempotencyKey, restaurantId, items, deliveryAddress, notes = '' }) {
  if (!idempotencyKey || !String(idempotencyKey).trim()) {
    throw new BadRequestError('Idempotency-Key header is required', 'IDEMPOTENCY_KEY_REQUIRED');
  }
  const normalizedKey = String(idempotencyKey).trim();

  // Check for existing idempotent order first
  const existing = await Order.findOne({ customerId, idempotencyKey: normalizedKey });
  if (existing) {
    return { order: formatOrderResponse(existing), idempotentReplay: true };
  }

  const restaurant = await Restaurant.findById(restaurantId).lean();
  if (!restaurant) {
    throw new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND');
  }
  if (!restaurant.isOpen) {
    throw new ConflictError('Restaurant is currently closed', 'RESTAURANT_CLOSED');
  }

  const menuMap = new Map(restaurant.menu.map((m) => [m.itemId, m]));
  const computedItems = [];
  let subtotal = 0;

  for (const requested of items) {
    const menuItem = menuMap.get(requested.itemId);
    if (!menuItem) {
      throw new BadRequestError(
        `Menu item "${requested.itemId}" does not exist at this restaurant`,
        'INVALID_MENU_ITEM'
      );
    }
    if (!menuItem.isAvailable) {
      throw new ConflictError(
        `Menu item "${menuItem.name}" is currently unavailable`,
        'MENU_ITEM_UNAVAILABLE'
      );
    }

    const lineTotal = Number((menuItem.price * requested.quantity).toFixed(2));
    subtotal += lineTotal;
    computedItems.push({
      itemId: menuItem.itemId,
      name: menuItem.name,
      unitPrice: menuItem.price,
      quantity: requested.quantity,
      lineTotal,
    });
  }

  subtotal = Number(subtotal.toFixed(2));
  const deliveryFee = Number(env.DELIVERY_FEE_INR.toFixed(2));
  const total = Number((subtotal + deliveryFee).toFixed(2));

  const pickupLng = restaurant.location.coordinates[0];
  const pickupLat = restaurant.location.coordinates[1];

  const orderDoc = {
    customerId,
    restaurantId: restaurant._id,
    idempotencyKey: normalizedKey,
    items: computedItems,
    subtotal,
    deliveryFee,
    total,
    deliveryAddress,
    pickupLocation: { lat: pickupLat, lng: pickupLng },
    notes,
    status: 'PLACED',
    paymentStatus: 'PENDING',
    dispatchStatus: 'PENDING',
    surgeZone: getGeoCell(pickupLat, pickupLng),
    statusHistory: [
      {
        status: 'PLACED',
        changedBy: customerId,
        role: 'customer',
        reason: 'Order placed',
        timestamp: new Date(),
      },
    ],
  };

  let created;
  try {
    created = await Order.create(orderDoc);
  } catch (err) {
    // Handle simultaneous duplicate request racing past the initial lookup
    if (err && err.code === 11000) {
      const raceWinner = await Order.findOne({ customerId, idempotencyKey: normalizedKey });
      if (raceWinner) {
        return { order: formatOrderResponse(raceWinner), idempotentReplay: true };
      }
    }
    throw err;
  }

  return { order: formatOrderResponse(created), idempotentReplay: false };
}

async function releaseRiderFromOrder(riderId, orderId, { completed = false } = {}) {
  if (!riderId) return;
  const update = {
    $inc: {
      activeOrderCount: -1,
      ...(completed ? { completedDeliveries: 1 } : {}),
    },
    $pull: { activeOrderIds: orderId },
  };
  const updated = await Rider.findOneAndUpdate(
    { _id: riderId, activeOrderCount: { $gt: 0 } },
    update,
    { new: true }
  );
  if (updated && updated.activeOrderCount < updated.maxCapacity && updated.status === 'BUSY') {
    await Rider.updateOne({ _id: riderId }, { $set: { status: 'AVAILABLE' } });
  }
  await syncRiderActiveOrder(riderId, orderId, 'remove', 'clear');
}

async function verifyStatusUpdatePermission({ user, order, targetStatus, reason }) {
  if (user.role === 'admin') {
    if (targetStatus === 'CANCELLED' && (!reason || !reason.trim())) {
      throw new BadRequestError('Cancellation reason is required', 'CANCELLATION_REASON_REQUIRED');
    }
    return;
  }

  if (targetStatus === 'CANCELLED') {
    if (user.role === 'customer') {
      if (String(order.customerId) !== String(user.id)) {
        throw new ForbiddenError('You can only cancel your own orders', 'FORBIDDEN');
      }
      if (order.status !== 'PLACED') {
        throw new ConflictError(
          'Customers can only cancel an order before restaurant acceptance',
          'CANCELLATION_NOT_ALLOWED'
        );
      }
      return;
    }

    if (user.role === 'restaurant') {
      const restaurant = await Restaurant.findById(order.restaurantId).select('ownerId').lean();
      if (!restaurant || String(restaurant.ownerId) !== String(user.id)) {
        throw new ForbiddenError('You can only cancel orders for your own restaurant', 'FORBIDDEN');
      }
      if (!['PLACED', 'ACCEPTED', 'READY'].includes(order.status)) {
        throw new ConflictError(
          'Restaurants can only cancel orders before pickup',
          'CANCELLATION_NOT_ALLOWED'
        );
      }
      if (!reason || !reason.trim()) {
        throw new BadRequestError(
          'A valid reason is required for restaurant cancellation',
          'CANCELLATION_REASON_REQUIRED'
        );
      }
      return;
    }

    throw new ForbiddenError('You are not authorized to cancel this order', 'FORBIDDEN');
  }

  if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
    if (user.role !== 'restaurant') {
      throw new ForbiddenError('Only the restaurant or admin can update to this status', 'FORBIDDEN');
    }
    const restaurant = await Restaurant.findById(order.restaurantId).select('ownerId').lean();
    if (!restaurant || String(restaurant.ownerId) !== String(user.id)) {
      throw new ForbiddenError('You can only update orders for your own restaurant', 'FORBIDDEN');
    }
    return;
  }

  if (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') {
    if (user.role !== 'rider') {
      throw new ForbiddenError('Only the assigned rider or admin can update to this status', 'FORBIDDEN');
    }
    const rider = user.riderId
      ? { _id: user.riderId }
      : await Rider.findOne({ userId: user.id }).select('_id').lean();
    if (!rider || !order.riderId || String(order.riderId) !== String(rider._id)) {
      throw new ForbiddenError('Only the assigned rider can update this order status', 'FORBIDDEN');
    }
    return;
  }

  throw new ForbiddenError('Unauthorized status transition', 'FORBIDDEN');
}

/**
 * Transitions an order status atomically while enforcing state machine rules,
 * role permissions, payment gating, and async dispatch enqueue on READY.
 */
async function updateOrderStatus({ orderId, targetStatus, reason = '', user }) {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
  }

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    throw new ConflictError(
      `Order is already in terminal state ${order.status}`,
      'INVALID_STATUS_TRANSITION'
    );
  }

  // Validate authorization first so unauthorized users always receive 403
  await verifyStatusUpdatePermission({ user, order, targetStatus, reason });

  if (targetStatus !== 'CANCELLED') {
    const allowed = ALLOWED_FORWARD_TRANSITIONS[order.status] || [];
    if (!allowed.includes(targetStatus)) {
      throw new ConflictError(
        `Invalid status transition from ${order.status} to ${targetStatus}`,
        'INVALID_STATUS_TRANSITION'
      );
    }
  }

  if (targetStatus === 'ACCEPTED' && env.REQUIRE_PAYMENT_BEFORE_ACCEPT && order.paymentStatus !== 'PAID') {
    throw new ConflictError(
      'Order cannot be accepted until payment is verified',
      'PAYMENT_REQUIRED'
    );
  }

  const now = new Date();
  const setFields = { status: targetStatus };

  if (targetStatus === 'ACCEPTED') {
    setFields.acceptedByRestaurantAt = now;
  } else if (targetStatus === 'READY') {
    setFields.readyAt = now;
    setFields.dispatchStatus = 'SEARCHING';
    setFields.dispatchStartedAt = now;
  } else if (targetStatus === 'PICKED_UP') {
    setFields.pickedUpAt = now;
  } else if (targetStatus === 'DELIVERED') {
    setFields.deliveredAt = now;
    setFields.estimatedEtaMinutes = 0;
  } else if (targetStatus === 'CANCELLED') {
    setFields.cancelledAt = now;
    setFields.cancellationReason = reason.trim();
    setFields.cancelledByRole = user.role;
    setFields.dispatchStatus = 'NOT_NEEDED';
  }

  // Atomic conditional update prevents concurrent status-change races
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status },
    {
      $set: setFields,
      $push: {
        statusHistory: {
          status: targetStatus,
          changedBy: user.id,
          role: user.role,
          reason: reason ? reason.trim() : `Transitioned to ${targetStatus}`,
          timestamp: now,
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new ConflictError(
      'Order status changed concurrently; please refresh and retry',
      'STATUS_CONFLICT'
    );
  }

  // Side effects after committed state transition
  if (targetStatus === 'READY') {
    await enqueueOrderDispatch(updated, { attemptNumber: 1 });
  } else if (targetStatus === 'PICKED_UP' && updated.riderId) {
    await syncRiderActiveOrder(updated.riderId, updated._id, 'add', updated);
  } else if (targetStatus === 'DELIVERED') {
    await Promise.all([
      releaseRiderFromOrder(updated.riderId, updated._id, { completed: true }),
      updateSurgeZoneDemand(updated, -1),
    ]);
  } else if (targetStatus === 'CANCELLED') {
    await Promise.all([
      RiderOffer.updateMany(
        { orderId: updated._id, status: 'PENDING' },
        { $set: { status: 'SUPERSEDED', respondedAt: now } }
      ),
      releaseRiderFromOrder(updated.riderId, updated._id, { completed: false }),
      updateSurgeZoneDemand(updated, -1),
    ]);
  }

  // Compute updated ETA estimate for SSE event
  let riderLoc = null;
  if (updated.riderId) {
    try {
      riderLoc = await getRiderLiveLocation(updated.riderId);
    } catch (_err) {
      riderLoc = null;
    }
  }
  const etaInfo = calculateEta({
    order: updated,
    riderLocation: riderLoc ? { lat: riderLoc.latitude, lng: riderLoc.longitude } : null,
  });

  await publishOrderEvent(updated._id, 'status', {
    status: updated.status,
    previousStatus: order.status,
    dispatchStatus: updated.dispatchStatus,
    eta: etaInfo?.etaMinutes ?? null,
    eta_is_estimate: true,
    reason: reason || undefined,
  });

  return formatOrderResponse(updated);
}

async function getOrderByIdAuthorized(orderId, user) {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
  }

  if (user.role === 'admin') {
    return formatOrderResponse(order);
  }
  if (user.role === 'customer' && String(order.customerId) === String(user.id)) {
    return formatOrderResponse(order);
  }
  if (user.role === 'restaurant') {
    const restaurant = await Restaurant.findById(order.restaurantId).select('ownerId').lean();
    if (restaurant && String(restaurant.ownerId) === String(user.id)) {
      return formatOrderResponse(order);
    }
  }
  if (user.role === 'rider') {
    const riderId = user.riderId
      ? String(user.riderId)
      : String((await Rider.findOne({ userId: user.id }).select('_id').lean())?._id || '');
    if (riderId && order.riderId && String(order.riderId) === riderId) {
      return formatOrderResponse(order);
    }
  }

  throw new ForbiddenError('You do not have access to this order', 'FORBIDDEN');
}

async function listOrdersForUser(user, { status, limit = 50, page = 1 } = {}) {
  const filter = {};
  if (status) filter.status = status;

  if (user.role === 'customer') {
    filter.customerId = user.id;
  } else if (user.role === 'restaurant') {
    const owned = await Restaurant.find({ ownerId: user.id }).select('_id').lean();
    filter.restaurantId = { $in: owned.map((r) => r._id) };
  } else if (user.role === 'rider') {
    const rider = user.riderId
      ? { _id: user.riderId }
      : await Rider.findOne({ userId: user.id }).select('_id').lean();
    if (!rider) return { orders: [], total: 0, page, limit };
    filter.riderId = rider._id;
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);

  const [orders, total] = await Promise.all([
    Order.find(filter)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    Order.countDocuments(filter),
  ]);

  return {
    orders: orders.map(formatOrderResponse),
    total,
    page: safePage,
    limit: safeLimit,
  };
}

module.exports = {
  createOrder,
  updateOrderStatus,
  getOrderByIdAuthorized,
  listOrdersForUser,
  ALLOWED_FORWARD_TRANSITIONS,
};
