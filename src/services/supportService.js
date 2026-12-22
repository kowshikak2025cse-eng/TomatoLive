'use strict';

const { Order } = require('../models/Order');
const { Restaurant } = require('../models/Restaurant');
const { Rider } = require('../models/Rider');
const { Payment } = require('../models/Payment');
const { env } = require('../config/env');
const { getRiderLiveLocation, findNearbyOnlineRiders } = require('./riderLocationService');
const { calculateEta } = require('./etaService');
const { classifyOrderDelay } = require('./delayClassificationService');
const { ForbiddenError, NotFoundError } = require('../utils/errors');
const { logger } = require('../utils/logger');

/**
 * Structured backend tool functions that retrieve real data strictly from MongoDB/Redis.
 */
async function getOrderStatusTool(orderId) {
  const order = await Order.findById(orderId).lean();
  if (!order) return null;
  const restaurant = await Restaurant.findById(order.restaurantId)
    .select('name averagePrepTimeMinutes address location')
    .lean();
  return {
    id: String(order._id),
    status: order.status,
    dispatchStatus: order.dispatchStatus,
    dispatchAttempts: order.dispatchAttempts || 0,
    total: order.total,
    currency: order.currency || 'INR',
    items: order.items.map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unitPrice })),
    restaurantName: restaurant?.name || 'Unavailable',
    createdAt: order.createdAt,
    acceptedByRestaurantAt: order.acceptedByRestaurantAt,
    readyAt: order.readyAt,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    cancellationReason: order.cancellationReason || null,
    _rawOrder: order,
    _rawRestaurant: restaurant,
  };
}

async function getPaymentStatusTool(order) {
  const latestPayment = await Payment.findOne({ orderId: order._id })
    .sort({ createdAt: -1 })
    .select('status amount currency eventId processedAt')
    .lean();
  return {
    paymentStatus: order.paymentStatus,
    paidAt: order.paidAt || null,
    latestEventId: latestPayment?.eventId || order.paymentEventId || null,
    amount: latestPayment?.amount ?? order.total,
  };
}

async function getRiderInfoTool(order) {
  if (!order.riderId) {
    return {
      assigned: false,
      message: 'No rider is currently assigned to this order.',
    };
  }
  const rider = await Rider.findById(order.riderId)
    .select('name vehicleType status')
    .lean();
  if (!rider) {
    return {
      assigned: true,
      riderId: String(order.riderId),
      name: 'Unavailable',
      vehicleType: 'Unavailable',
    };
  }
  return {
    assigned: true,
    riderId: String(rider._id),
    name: rider.name || 'Unavailable',
    vehicleType: rider.vehicleType || 'Unavailable',
    status: rider.status,
  };
}

async function getLatestLocationAndEtaTool(order) {
  let riderLiveLocation = null;
  if (order.riderId) {
    try {
      riderLiveLocation = await getRiderLiveLocation(order.riderId);
    } catch (_err) {
      riderLiveLocation = null;
    }
  }

  const eta = calculateEta({
    order,
    riderLocation: riderLiveLocation
      ? { lat: riderLiveLocation.latitude, lng: riderLiveLocation.longitude }
      : null,
  });

  return {
    locationAvailable: Boolean(riderLiveLocation),
    riderLiveLocation,
    eta,
  };
}

async function gatherSupportContext(orderId, user) {
  const orderStatusData = await getOrderStatusTool(orderId);
  if (!orderStatusData) {
    throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
  }

  const rawOrder = orderStatusData._rawOrder;
  const rawRestaurant = orderStatusData._rawRestaurant;

  // Strict authorization: customers can ONLY view their own orders
  if (user.role === 'customer' && String(rawOrder.customerId) !== String(user.id)) {
    throw new ForbiddenError('You can only ask support about your own orders', 'FORBIDDEN');
  }
  if (
    user.role === 'restaurant' &&
    (!rawRestaurant || String(rawRestaurant.ownerId || '') !== String(user.id))
  ) {
    // Query ownerId explicitly because projection omitted it
    const owned = await Restaurant.findById(rawOrder.restaurantId).select('ownerId').lean();
    if (!owned || String(owned.ownerId) !== String(user.id)) {
      throw new ForbiddenError('You can only access support data for your restaurant orders', 'FORBIDDEN');
    }
  }

  const [paymentData, riderData, locationData] = await Promise.all([
    getPaymentStatusTool(rawOrder),
    getRiderInfoTool(rawOrder),
    getLatestLocationAndEtaTool(rawOrder),
  ]);

  let nearbyOnlineCount = null;
  if (rawOrder.status === 'READY' && !rawOrder.riderId && rawOrder.pickupLocation) {
    try {
      const nearby = await findNearbyOnlineRiders({
        lat: rawOrder.pickupLocation.lat,
        lng: rawOrder.pickupLocation.lng,
        radiusMeters: env.DISPATCH_RADIUS_METERS,
        count: 10,
      });
      nearbyOnlineCount = nearby.length;
    } catch (_err) {
      nearbyOnlineCount = null;
    }
  }

  const delayClassification = classifyOrderDelay({
    order: rawOrder,
    restaurant: rawRestaurant,
    riderLiveLocation: locationData.riderLiveLocation,
    nearbyOnlineCount,
    eta: locationData.eta,
  });

  // Strip internal raw mongoose objects before returning/sending to LLM
  const cleanOrderStatus = { ...orderStatusData };
  delete cleanOrderStatus._rawOrder;
  delete cleanOrderStatus._rawRestaurant;

  return {
    order: cleanOrderStatus,
    payment: paymentData,
    rider: riderData,
    location: locationData.riderLiveLocation,
    eta: locationData.eta,
    delayClassification,
  };
}

/**
 * Deterministic, strictly grounded response generator used when AI_API_KEY
 * is not configured or the external LLM provider is unavailable.
 */
function buildDeterministicAnswer(question, context) {
  const q = String(question || '').toLowerCase();
  const { order, payment, rider, location, eta, delayClassification } = context;
  const parts = [];

  const askingWho = /\b(who|rider|driver|delivering|name|vehicle)\b/.test(q);
  const askingWhere = /\b(where|location|gps|coordinates|far|map|track)\b/.test(q);
  const askingEta = /\b(eta|when|time|arrive|how long|minutes)\b/.test(q);
  const askingLate = /\b(late|delay|slow|why|taking so long|issue|stuck)\b/.test(q);
  const askingFood = /\b(food|prepared|ready|restaurant|cook|accept)\b/.test(q);
  const askingPayment = /\b(pay|paid|payment|charge|amount|refund)\b/.test(q);

  parts.push(`Order ${order.id} from ${order.restaurantName} is currently in status "${order.status}".`);

  if (askingFood) {
    if (order.status === 'PLACED') {
      parts.push('The restaurant has not accepted or started preparing your food yet.');
    } else if (order.status === 'ACCEPTED') {
      parts.push('The restaurant has accepted your order and is currently preparing your food.');
    } else if (['READY', 'PICKED_UP', 'DELIVERED'].includes(order.status)) {
      parts.push('Your restaurant has finished preparing your food.');
    } else if (order.status === 'CANCELLED') {
      parts.push(`Your order was cancelled${order.cancellationReason ? `: ${order.cancellationReason}` : ''}.`);
    }
  }

  if (askingPayment) {
    parts.push(`Payment status is "${payment.paymentStatus}" for ${payment.amount} ${order.currency}.`);
  }

  if (askingWho) {
    if (rider.assigned) {
      parts.push(
        `Your assigned rider is ${rider.name} (vehicle: ${rider.vehicleType}).`
      );
    } else {
      parts.push('No rider has been assigned to your order yet.');
    }
  }

  if (askingWhere) {
    if (location && location.isOnline) {
      parts.push(
        `Latest live rider coordinates are (${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}), updated ${location.ageSeconds ?? 'unknown'} second(s) ago.`
      );
    } else if (rider.assigned) {
      parts.push('A rider is assigned, but live location data is currently unavailable.');
    } else {
      parts.push('Live rider location is unavailable because no rider is assigned yet.');
    }
  }

  if (askingEta) {
    if (eta && typeof eta.etaMinutes === 'number') {
      if (order.status === 'DELIVERED') {
        parts.push('Your order has already been delivered.');
      } else {
        parts.push(
          `Your current estimated delivery ETA is approximately ${eta.etaMinutes} minute(s) (this is an estimate based on distance and average city speed, not a guaranteed arrival time).`
        );
      }
    } else {
      parts.push('ETA is currently unavailable for this order.');
    }
  }

  if (askingLate) {
    parts.push(
      `Delay analysis (${delayClassification.category}): ${delayClassification.reason}`
    );
  }

  // Generic question fallback summarizing key grounded facts
  if (!askingWho && !askingWhere && !askingEta && !askingLate && !askingFood && !askingPayment) {
    parts.push(`Payment status: ${payment.paymentStatus}.`);
    if (rider.assigned) {
      parts.push(`Assigned rider: ${rider.name} (${rider.vehicleType}).`);
    } else {
      parts.push('Assigned rider: Not yet assigned.');
    }
    if (eta && typeof eta.etaMinutes === 'number' && order.status !== 'DELIVERED') {
      parts.push(`Estimated ETA: ~${eta.etaMinutes} minute(s) (estimate only, not guaranteed).`);
    }
    if (delayClassification.category !== 'NO_DELAY') {
      parts.push(`Delay note (${delayClassification.category}): ${delayClassification.reason}`);
    }
  }

  return parts.join(' ');
}

/**
 * Calls an OpenAI-compatible LLM endpoint strictly grounded with retrieved tool JSON.
 * Falls back cleanly to deterministic response on missing key or provider failure.
 */
async function callGroundedLLM(question, context) {
  if (!env.AI_API_KEY) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.AI_TIMEOUT_MS);

  const systemPrompt = [
    'You are Tomato Live Customer Support Assistant.',
    'Answer the customer question using ONLY the verified tool_data JSON provided below.',
    'Strict rules:',
    '1. Never invent, guess, or fabricate order status, rider name, coordinates, ETA, traffic, or refund details.',
    '2. If a requested detail is null or unavailable in tool_data, clearly state that it is unavailable.',
    '3. Always describe ETA as an estimate, never as a guaranteed arrival time.',
    '4. Do not claim access to live traffic feeds.',
    '5. Keep answers concise, clear, and helpful.',
  ].join('\n');

  try {
    const response = await fetch(`${env.AI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.AI_API_KEY}`,
      },
      body: JSON.stringify({
        model: env.AI_MODEL,
        temperature: 0.1,
        max_tokens: 300,
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: JSON.stringify({
              question,
              tool_data: context,
            }),
          },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      logger.warn('AI provider returned non-OK status; using deterministic fallback', {
        status: response.status,
      });
      return null;
    }

    const body = await response.json();
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim().length > 0) {
      return content.trim();
    }
    return null;
  } catch (err) {
    logger.warn('AI provider request failed; using deterministic fallback', {
      error: err.message,
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function answerSupportQuestion({ orderId, question, user }) {
  const context = await gatherSupportContext(orderId, user);
  const llmAnswer = await callGroundedLLM(question, context);

  return {
    orderId: context.order.id,
    question,
    answer: llmAnswer || buildDeterministicAnswer(question, context),
    source: llmAnswer ? 'llm' : 'deterministic_fallback',
    toolsUsed: [
      'getOrderStatus',
      'getPaymentStatus',
      'getRiderInfo',
      'getLatestLocationAndEta',
      'classifyOrderDelay',
    ],
    toolData: context,
    delayClassification: context.delayClassification,
  };
}

async function getDelayClassification(orderId, user) {
  const context = await gatherSupportContext(orderId, user);
  return {
    orderId: context.order.id,
    status: context.order.status,
    ...context.delayClassification,
  };
}

module.exports = {
  answerSupportQuestion,
  getDelayClassification,
  gatherSupportContext,
  buildDeterministicAnswer,
};
