'use strict';

const mongoose = require('mongoose');
const { Order } = require('../models/Order');
const { Payment } = require('../models/Payment');
const { WebhookEvent } = require('../models/WebhookEvent');
const { env } = require('../config/env');
const { verifyWebhookSignature, sha256Hex } = require('../utils/signatureUtils');
const { publishOrderEvent } = require('./trackingService');
const {
  BadRequestError,
  NotFoundError,
  UnauthorizedError,
} = require('../utils/errors');
const { logger } = require('../utils/logger');

const AMOUNT_EPSILON = 0.01;

/**
 * Verifies raw-body HMAC-SHA256 signature, enforces timestamp replay tolerance,
 * ensures idempotency using WebhookEvent unique eventId, validates order amount,
 * and marks the order PAID only after full verification.
 */
async function processPaymentWebhook({ rawBodyBuffer, signatureHeader }) {
  if (!Buffer.isBuffer(rawBodyBuffer) && typeof rawBodyBuffer !== 'string') {
    throw new BadRequestError('Raw webhook payload body is required', 'INVALID_WEBHOOK_BODY');
  }

  const rawBody = Buffer.isBuffer(rawBodyBuffer) ? rawBodyBuffer.toString('utf8') : rawBodyBuffer;

  const verification = verifyWebhookSignature({
    header: signatureHeader,
    rawBody,
    secret: env.WEBHOOK_SECRET,
    toleranceSeconds: env.WEBHOOK_TOLERANCE_SECONDS,
  });

  if (!verification.valid) {
    if (verification.reason === 'TIMESTAMP_EXPIRED') {
      throw new UnauthorizedError(
        'Webhook timestamp is outside the allowed tolerance window',
        'WEBHOOK_TIMESTAMP_EXPIRED'
      );
    }
    throw new UnauthorizedError('Invalid webhook signature', 'INVALID_SIGNATURE');
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (_err) {
    throw new BadRequestError('Webhook body must be valid JSON', 'INVALID_JSON');
  }

  const eventId = payload?.id;
  const eventType = payload?.type;
  const orderId = payload?.data?.order_id;
  const amount = payload?.data?.amount;

  if (!eventId || typeof eventId !== 'string' || !eventType || !orderId || typeof amount !== 'number') {
    throw new BadRequestError(
      'Webhook payload must include id, type, data.order_id, and numeric data.amount',
      'INVALID_WEBHOOK_PAYLOAD'
    );
  }

  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    throw new BadRequestError('Invalid order_id in webhook payload', 'INVALID_ORDER_ID');
  }

  const payloadHash = sha256Hex(rawBody);

  // Atomically register the webhook event ID BEFORE processing to block replay / concurrent duplicates
  let webhookRecord;
  try {
    webhookRecord = await WebhookEvent.create({
      eventId,
      source: 'payment_webhook',
      eventType,
      signatureTimestamp: verification.timestamp,
      payloadHash,
      status: 'PROCESSING',
    });
  } catch (err) {
    if (err && err.code === 11000) {
      const existing = await WebhookEvent.findOne({ eventId }).lean();
      logger.info('Duplicate payment webhook ignored idempotently', { eventId, eventType });
      return {
        received: true,
        duplicate: true,
        event_id: eventId,
        status: existing?.status || 'PROCESSED',
      };
    }
    throw err;
  }

  const order = await Order.findById(orderId);
  if (!order) {
    await WebhookEvent.updateOne(
      { _id: webhookRecord._id },
      { $set: { status: 'REJECTED', processedAt: new Date(), result: { reason: 'ORDER_NOT_FOUND' } } }
    );
    throw new NotFoundError('Referenced order not found', 'ORDER_NOT_FOUND');
  }

  // Strictly verify paid amount matches trusted server-calculated order total
  const amountMatches = Math.abs(amount - order.total) <= AMOUNT_EPSILON;
  if (!amountMatches) {
    await Payment.create({
      orderId: order._id,
      eventId,
      type: eventType,
      amount,
      currency: order.currency || 'INR',
      status: 'AMOUNT_MISMATCH',
      signatureTimestamp: verification.timestamp,
      metadata: { expectedAmount: order.total },
    });
    await WebhookEvent.updateOne(
      { _id: webhookRecord._id },
      {
        $set: {
          status: 'REJECTED',
          processedAt: new Date(),
          result: { reason: 'AMOUNT_MISMATCH', expected: order.total, received: amount },
        },
      }
    );
    throw new BadRequestError(
      `Payment amount (${amount}) does not match order total (${order.total})`,
      'PAYMENT_AMOUNT_MISMATCH'
    );
  }

  const now = new Date();
  if (eventType === 'payment.succeeded') {
    await Payment.create({
      orderId: order._id,
      eventId,
      type: eventType,
      amount,
      currency: order.currency || 'INR',
      status: 'SUCCEEDED',
      signatureTimestamp: verification.timestamp,
      processedAt: now,
    });

    await Order.updateOne(
      { _id: order._id, paymentStatus: { $ne: 'PAID' } },
      {
        $set: {
          paymentStatus: 'PAID',
          paymentEventId: eventId,
          paidAt: now,
        },
      }
    );

    await WebhookEvent.updateOne(
      { _id: webhookRecord._id },
      {
        $set: {
          status: 'PROCESSED',
          processedAt: now,
          result: { orderId: String(order._id), paymentStatus: 'PAID' },
        },
      }
    );

    try {
      await publishOrderEvent(order._id, 'payment', {
        orderId: String(order._id),
        paymentStatus: 'PAID',
        eventId,
        amount,
      });
    } catch (err) {
      logger.warn('Failed to publish payment tracking event', { error: err.message });
    }

    return {
      received: true,
      duplicate: false,
      event_id: eventId,
      order_id: String(order._id),
      payment_status: 'PAID',
    };
  }

  if (eventType === 'payment.failed') {
    await Payment.create({
      orderId: order._id,
      eventId,
      type: eventType,
      amount,
      currency: order.currency || 'INR',
      status: 'FAILED',
      signatureTimestamp: verification.timestamp,
      processedAt: now,
    });

    await Order.updateOne(
      { _id: order._id, paymentStatus: 'PENDING' },
      { $set: { paymentStatus: 'FAILED', paymentEventId: eventId } }
    );

    await WebhookEvent.updateOne(
      { _id: webhookRecord._id },
      {
        $set: {
          status: 'PROCESSED',
          processedAt: now,
          result: { orderId: String(order._id), paymentStatus: 'FAILED' },
        },
      }
    );

    return {
      received: true,
      duplicate: false,
      event_id: eventId,
      order_id: String(order._id),
      payment_status: 'FAILED',
    };
  }

  // Acknowledge unsupported event types without mutating order state
  await WebhookEvent.updateOne(
    { _id: webhookRecord._id },
    { $set: { status: 'PROCESSED', processedAt: now, result: { ignoredEventType: eventType } } }
  );

  return {
    received: true,
    duplicate: false,
    event_id: eventId,
    ignored: true,
    type: eventType,
  };
}

module.exports = { processPaymentWebhook };
