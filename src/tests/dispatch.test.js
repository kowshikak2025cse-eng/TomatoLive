'use strict';

const request = require('supertest');
const {
  setupTestEnvironment,
  clearTestData,
  teardownTestEnvironment,
  getRecordedJobs,
  clearRecordedJobs,
} = require('./helpers/testSetup');
const { createApp } = require('../app');
const { Rider } = require('../models/Rider');
const { Order } = require('../models/Order');
const { RiderOffer } = require('../models/RiderOffer');
const { dispatchOrder, expireOffer } = require('../services/dispatchService');
const { getRedisClient, REDIS_KEYS } = require('../config/redis');
const { signWebhookPayload } = require('../utils/signatureUtils');
const { env } = require('../config/env');

let app;

async function createReadyOrder({ restaurantId, restaurantToken, customerToken, key }) {
  const orderRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', key)
    .send({
      restaurantId,
      items: [{ itemId: 'item_1', quantity: 1 }],
      deliveryAddress: { lat: 10.129, lng: 76.129 },
    });
  const orderId = orderRes.body.data.id;
  const total = orderRes.body.data.total;

  const raw = JSON.stringify({
    id: `pay_${orderId}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: total },
  });
  await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhookPayload(env.WEBHOOK_SECRET, raw))
    .send(raw);

  await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restaurantToken}`)
    .send({ status: 'ACCEPTED' });

  await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restaurantToken}`)
    .send({ status: 'READY' });

  return orderId;
}

beforeAll(async () => {
  await setupTestEnvironment();
  app = createApp();
});

beforeEach(async () => {
  await clearTestData();
});

afterAll(async () => {
  await teardownTestEnvironment();
});

describe('Rider Location & Asynchronous Dispatch Engine (M3 & M4)', () => {
  test('9. selects the nearest eligible rider based on Redis GEO distance', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const [farRider, nearRider] = actors.body.riders;
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    // Place restaurant at exact coordinate
    const { Restaurant } = require('../models/Restaurant');
    await Restaurant.findByIdAndUpdate(restaurant.id, {
      location: { type: 'Point', coordinates: [76.123, 10.123] },
    });

    // farRider ~2km away, nearRider ~100m away
    await request(app)
      .post(`/api/riders/${farRider.id}/location`)
      .set('Authorization', `Bearer ${farRider.token}`)
      .send({ latitude: 10.141, longitude: 76.123 });

    await request(app)
      .post(`/api/riders/${nearRider.id}/location`)
      .set('Authorization', `Bearer ${nearRider.token}`)
      .send({ latitude: 10.1239, longitude: 76.123 });

    const orderId = await createReadyOrder({
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
      key: 'nearest-1',
    });

    const result = await dispatchOrder(orderId, 1);
    expect(result.status).toBe('OFFERED');
    expect(result.riderId).toBe(nearRider.id);

    const offersRes = await request(app)
      .get(`/api/riders/${nearRider.id}/offers`)
      .set('Authorization', `Bearer ${nearRider.token}`);
    expect(offersRes.status).toBe(200);
    expect(offersRes.body.offers).toHaveLength(1);
    expect(offersRes.body.offers[0].order_id).toBe(orderId);
  });

  test('10. excludes offline riders with stale GPS pings (> 60s old)', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const [staleRider, freshRider] = actors.body.riders;
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    const { Restaurant } = require('../models/Restaurant');
    await Restaurant.findByIdAndUpdate(restaurant.id, {
      location: { type: 'Point', coordinates: [76.123, 10.123] },
    });

    // staleRider is closer but last seen 120 seconds ago
    await request(app)
      .post(`/api/riders/${staleRider.id}/location`)
      .set('Authorization', `Bearer ${staleRider.token}`)
      .send({ latitude: 10.1231, longitude: 76.123 });
    const redis = getRedisClient();
    await redis.hset(
      REDIS_KEYS.riderMeta(staleRider.id),
      'lastSeenAt',
      String(Date.now() - 120 * 1000)
    );

    // freshRider is slightly farther but fresh
    await request(app)
      .post(`/api/riders/${freshRider.id}/location`)
      .set('Authorization', `Bearer ${freshRider.token}`)
      .send({ latitude: 10.128, longitude: 76.123 });

    const orderId = await createReadyOrder({
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
      key: 'stale-excl-1',
    });

    const result = await dispatchOrder(orderId, 1);
    expect(result.status).toBe('OFFERED');
    expect(result.riderId).toBe(freshRider.id);
  });

  test('11. enforces rider capacity limit during dispatch and acceptance', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 1,
    });
    const rider = actors.body.riders[0];
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    const order1 = await createReadyOrder({
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
      key: 'cap-1',
    });
    const order2 = await createReadyOrder({
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
      key: 'cap-2',
    });

    const d1 = await dispatchOrder(order1, 1);
    expect(d1.status).toBe('OFFERED');

    const acc1 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${d1.offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(acc1.status).toBe(200);

    // Rider is now at 1/1 capacity; dispatch for order2 must NOT offer to this full rider
    clearRecordedJobs();
    const d2 = await dispatchOrder(order2, 1);
    expect(d2.status).toBe('RETRY_SCHEDULED');
    const riderDoc = await Rider.findById(rider.id).lean();
    expect(riderDoc.activeOrderCount).toBe(1);
    expect(riderDoc.status).toBe('BUSY');
  });

  test('13. rejects late acceptance after 30s offer expiry and offers next rider', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    const orderId = await createReadyOrder({
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
      key: 'late-1',
    });

    const d = await dispatchOrder(orderId, 1);
    expect(d.status).toBe('OFFERED');
    const firstRider = actors.body.riders.find((r) => r.id === d.riderId);

    // Backdate expiresAt to simulate >30 seconds elapsed without acceptance
    await RiderOffer.updateOne(
      { _id: d.offerId },
      { $set: { expiresAt: new Date(Date.now() - 2000) } }
    );

    // Late acceptance must fail with 409 OFFER_EXPIRED
    const lateRes = await request(app)
      .post(`/api/riders/${firstRider.id}/offers/${d.offerId}/accept`)
      .set('Authorization', `Bearer ${firstRider.token}`);
    expect(lateRes.status).toBe(409);
    expect(lateRes.body.code).toBe('OFFER_EXPIRED');

    const order = await Order.findById(orderId).lean();
    expect(order.riderId).toBeNull();

    // Next eligible rider must receive the offer
    const d2 = await dispatchOrder(orderId, 2);
    expect(d2.status).toBe('OFFERED');
    expect(d2.riderId).not.toBe(firstRider.id);
  });

  test('14. retries dispatch with next eligible rider after rejection and expiry', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 3,
      restaurants: 1,
      customers: 1,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    const orderId = await createReadyOrder({
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
      key: 'retry-1',
    });

    // First offer
    const d1 = await dispatchOrder(orderId, 1);
    expect(d1.status).toBe('OFFERED');
    const rider1 = actors.body.riders.find((r) => r.id === d1.riderId);

    // Reject first offer
    clearRecordedJobs();
    const rejRes = await request(app)
      .post(`/api/riders/${rider1.id}/offers/${d1.offerId}/reject`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(rejRes.status).toBe(200);
    expect(getRecordedJobs().some((j) => j.name === 'dispatch-order')).toBe(true);

    // Second offer must go to a different rider
    const d2 = await dispatchOrder(orderId, 2);
    expect(d2.status).toBe('OFFERED');
    expect(d2.riderId).not.toBe(rider1.id);

    // Expire second offer
    await expireOffer({ offerId: d2.offerId, orderId, riderId: d2.riderId });

    // Third offer must go to the remaining 3rd rider
    const d3 = await dispatchOrder(orderId, 3);
    expect(d3.status).toBe('OFFERED');
    expect(d3.riderId).not.toBe(rider1.id);
    expect(d3.riderId).not.toBe(d2.riderId);
  });
});
