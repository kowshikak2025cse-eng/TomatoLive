'use strict';

const request = require('supertest');
const {
  setupTestEnvironment,
  clearTestData,
  teardownTestEnvironment,
  getRecordedJobs,
} = require('./helpers/testSetup');
const { createApp } = require('../app');
const { signWebhookPayload } = require('../utils/signatureUtils');
const { env } = require('../config/env');

let app;
let customerToken;
let restaurantToken;
let restaurantId;
let riderId;
let riderToken;
let adminToken;

async function seedActors() {
  const actors = await request(app).post('/api/eval/actors').send({
    riders: 1,
    restaurants: 1,
    customers: 1,
    near: { lat: 10.123, lng: 76.123 },
    rider_capacity: 2,
  });
  customerToken = actors.body.customers[0].token;
  restaurantToken = actors.body.restaurants[0].token;
  restaurantId = actors.body.restaurants[0].id;
  riderId = actors.body.riders[0].id;
  riderToken = actors.body.riders[0].token;

  const adminRes = await request(app).post('/api/auth/register').send({
    name: 'Admin User',
    email: 'admin@tomatolive.test',
    password: 'Password123!',
    role: 'admin',
  });
  adminToken = adminRes.body.data.token;
}

async function payOrder(orderId, amount) {
  const raw = JSON.stringify({
    id: `pay_${orderId}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  const sig = signWebhookPayload(env.WEBHOOK_SECRET, raw);
  return request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', sig)
    .send(raw);
}

beforeAll(async () => {
  await setupTestEnvironment();
  app = createApp();
});

beforeEach(async () => {
  await clearTestData();
  await seedActors();
});

afterAll(async () => {
  await teardownTestEnvironment();
});

describe('Order Management (M2)', () => {
  test('4. prevents duplicate orders with same Idempotency-Key and ignores client-sent total', async () => {
    const missingKey = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        restaurantId,
        items: [{ itemId: 'item_1', quantity: 1 }],
        deliveryAddress: { lat: 10.13, lng: 76.13 },
      });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const payload = {
      restaurantId,
      items: [{ itemId: 'item_1', quantity: 2 }], // server price: 220 * 2 + 30 delivery = 470
      deliveryAddress: { street: 'Main Rd', city: 'Kochi', lat: 10.13, lng: 76.13 },
      total: 1, // malicious client-supplied total MUST be ignored!
    };

    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-order-1')
      .send(payload);

    expect(first.status).toBe(201);
    expect(first.body.data.status).toBe('PLACED');
    expect(first.body.data.total).toBe(470);
    expect(first.body.data.id).toBeTruthy();

    const second = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-order-1')
      .send(payload);

    expect(second.status).toBe(200);
    expect(second.body.data.id).toBe(first.body.data.id);
    expect(second.body.data.idempotentReplay).toBe(true);
  });

  test('5. enforces valid order lifecycle transitions, payment gating, and cancellation rules', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-lifecycle-1')
      .send({
        restaurantId,
        items: [{ itemId: 'item_3', quantity: 1 }], // 250 + 30 = 280
        deliveryAddress: { lat: 10.13, lng: 76.13 },
      });
    const orderId = created.body.data.id;
    const total = created.body.data.total;

    // Cannot accept before payment verified
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.code).toBe('PAYMENT_REQUIRED');

    // Pay order
    const payRes = await payOrder(orderId, total);
    expect(payRes.status).toBe(200);

    // Illegal jump PLACED -> READY rejected
    const illegalJump = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(illegalJump.status).toBe(409);
    expect(illegalJump.body.code).toBe('INVALID_STATUS_TRANSITION');

    // Customer cannot ACCEPT order
    const custAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'ACCEPTED' });
    expect(custAccept.status).toBe(403);

    // Restaurant ACCEPTED
    const acceptRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.status).toBe('ACCEPTED');

    // Customer cannot cancel after restaurant acceptance
    const lateCustCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'CANCELLED', reason: 'Changed mind' });
    expect(lateCustCancel.status).toBe(409);
    expect(lateCustCancel.body.code).toBe('CANCELLATION_NOT_ALLOWED');

    // Restaurant marks READY -> must enqueue async dispatch job
    const readyRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.data.status).toBe('READY');
    expect(getRecordedJobs().some((j) => j.name === 'dispatch-order' && j.data.orderId === orderId)).toBe(true);

    // Unassigned rider cannot mark PICKED_UP
    const unauthorizedPickup = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ status: 'PICKED_UP' });
    expect(unauthorizedPickup.status).toBe(403);

    // Admin can cancel with reason
    const adminCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'CANCELLED', reason: 'Operational test cancel' });
    expect(adminCancel.status).toBe(200);
    expect(adminCancel.body.data.status).toBe('CANCELLED');
    expect(adminCancel.body.data.cancelledByRole).toBe('admin');

    // Terminal order rejects further transitions
    const afterCancel = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'DELIVERED' });
    expect(afterCancel.status).toBe(409);
  });

  test('customer can cancel before acceptance; restaurant requires reason to cancel', async () => {
    const o1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-cancel-1')
      .send({
        restaurantId,
        items: [{ itemId: 'item_2', quantity: 1 }],
        deliveryAddress: { lat: 10.13, lng: 76.13 },
      });

    const custCancel = await request(app)
      .post(`/api/orders/${o1.body.data.id}/status`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ status: 'CANCELLED', reason: 'Ordered wrong item' });
    expect(custCancel.status).toBe(200);
    expect(custCancel.body.data.status).toBe('CANCELLED');

    const o2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'idem-cancel-2')
      .send({
        restaurantId,
        items: [{ itemId: 'item_2', quantity: 1 }],
        deliveryAddress: { lat: 10.13, lng: 76.13 },
      });

    const noReason = await request(app)
      .post(`/api/orders/${o2.body.data.id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'CANCELLED' });
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('CANCELLATION_REASON_REQUIRED');

    const withReason = await request(app)
      .post(`/api/orders/${o2.body.data.id}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'CANCELLED', reason: 'Kitchen out of batter' });
    expect(withReason.status).toBe(200);
    expect(withReason.body.data.status).toBe('CANCELLED');
  });
});
