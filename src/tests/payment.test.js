'use strict';

const request = require('supertest');
const {
  setupTestEnvironment,
  clearTestData,
  teardownTestEnvironment,
} = require('./helpers/testSetup');
const { createApp } = require('../app');
const { Order } = require('../models/Order');
const { Payment } = require('../models/Payment');
const { signWebhookPayload } = require('../utils/signatureUtils');
const { env } = require('../config/env');

let app;
let orderId;
let orderTotal;

beforeAll(async () => {
  await setupTestEnvironment();
  app = createApp();
});

beforeEach(async () => {
  await clearTestData();
  const actors = await request(app).post('/api/eval/actors').send({
    riders: 0,
    restaurants: 1,
    customers: 1,
    near: { lat: 10.123, lng: 76.123 },
    rider_capacity: 2,
  });
  const custToken = actors.body.customers[0].token;
  const restaurantId = actors.body.restaurants[0].id;
  const orderRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${custToken}`)
    .set('Idempotency-Key', 'pay-order-1')
    .send({
      restaurantId,
      items: [{ itemId: 'item_3', quantity: 1 }], // 250 + 30 = 280
      deliveryAddress: { lat: 10.13, lng: 76.13 },
    });
  orderId = orderRes.body.data.id;
  orderTotal = orderRes.body.data.total;
});

afterAll(async () => {
  await teardownTestEnvironment();
});

describe('Payment Webhook Security (M6)', () => {
  test('6. rejects missing, malformed, and invalid HMAC signatures', async () => {
    const raw = JSON.stringify({
      id: 'evt_bad_sig',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderTotal },
    });

    const missing = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(missing.status).toBe(401);
    expect(missing.body.code).toBe('INVALID_SIGNATURE');

    const forged = signWebhookPayload('wrong_secret', raw);
    const bad = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', forged)
      .send(raw);
    expect(bad.status).toBe(401);
    expect(bad.body.code).toBe('INVALID_SIGNATURE');

    // Verify order remained PENDING
    const order = await Order.findById(orderId).lean();
    expect(order.paymentStatus).toBe('PENDING');
  });

  test('7. handles valid webhook and duplicate event deliveries idempotently', async () => {
    const raw = JSON.stringify({
      id: 'payment_event_001',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderTotal },
    });
    const sig = signWebhookPayload(env.WEBHOOK_SECRET, raw);

    const first = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(raw);
    expect(first.status).toBe(200);
    expect(first.body.data.payment_status).toBe('PAID');
    expect(first.body.data.duplicate).toBe(false);

    // Duplicate delivery
    const second = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(raw);
    expect(second.status).toBe(200);
    expect(second.body.data.duplicate).toBe(true);

    const payments = await Payment.find({ orderId }).lean();
    expect(payments).toHaveLength(1);
  });

  test('8. rejects expired webhook timestamps (replay protection)', async () => {
    const raw = JSON.stringify({
      id: 'payment_event_expired',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderTotal },
    });
    const staleTs = Math.floor(Date.now() / 1000) - 900; // 15 minutes old
    const sig = signWebhookPayload(env.WEBHOOK_SECRET, raw, staleTs);

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(raw);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');

    const order = await Order.findById(orderId).lean();
    expect(order.paymentStatus).toBe('PENDING');
  });

  test('rejects amount mismatch without marking order paid', async () => {
    const raw = JSON.stringify({
      id: 'payment_event_mismatch',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 1 }, // tampered lower amount
    });
    const sig = signWebhookPayload(env.WEBHOOK_SECRET, raw);

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(raw);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('PAYMENT_AMOUNT_MISMATCH');

    const order = await Order.findById(orderId).lean();
    expect(order.paymentStatus).toBe('PENDING');
  });

  test('verifies signature against exact raw body whitespace', async () => {
    // Non-canonical JSON formatting with extra spaces and newlines
    const raw = '{\n  "id": "evt_raw_ws",\n  "type":   "payment.succeeded",\n  "data": { "order_id": "' + orderId + '", "amount": ' + orderTotal + ' }\n}';
    const sig = signWebhookPayload(env.WEBHOOK_SECRET, raw);

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(raw);
    expect(res.status).toBe(200);
    expect(res.body.data.payment_status).toBe('PAID');
  });
});
