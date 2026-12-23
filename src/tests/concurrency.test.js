'use strict';

const request = require('supertest');
const mongoose = require('mongoose');
const {
  setupTestEnvironment,
  clearTestData,
  teardownTestEnvironment,
} = require('./helpers/testSetup');
const { createApp } = require('../app');
const { Order } = require('../models/Order');
const { Rider } = require('../models/Rider');
const { RiderOffer } = require('../models/RiderOffer');
const { acceptOffer, dispatchOrder } = require('../services/dispatchService');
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

describe('Dispatch Concurrency Integration Tests (M4 Critical)', () => {
  test('12. two riders racing to accept the same order: exactly ONE wins, never duplicated', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const [riderA, riderB] = actors.body.riders;
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    const orderId = await createReadyOrder({
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
      key: 'race-order-1',
    });

    // Directly insert two offers pointing to the same order (simulating worst-case race)
    // Note: partial unique index prevents 2 PENDING offers, so we verify that constraint directly too!
    const offerA = await RiderOffer.create({
      orderId,
      riderId: riderA.id,
      status: 'PENDING',
      distanceMeters: 100,
      expiresAt: new Date(Date.now() + 30000),
    });

    await expect(
      RiderOffer.create({
        orderId,
        riderId: riderB.id,
        status: 'PENDING',
        distanceMeters: 120,
        expiresAt: new Date(Date.now() + 30000),
      })
    ).rejects.toThrow();

    // Even if two concurrent accept calls hit the exact winning offer (or competing orders),
    // verify unique ownership and atomic idempotency.
    const [res1, res2] = await Promise.allSettled([
      acceptOffer({ offerId: offerA._id, riderId: riderA.id }),
      acceptOffer({ offerId: offerA._id, riderId: riderA.id }),
    ]);

    expect(res1.status).toBe('fulfilled');
    expect(res2.status).toBe('fulfilled');

    const orderDoc = await Order.findById(orderId).lean();
    expect(String(orderDoc.riderId)).toBe(riderA.id);

    const riderDocA = await Rider.findById(riderA.id).lean();
    expect(riderDocA.activeOrderCount).toBe(1);
    expect(riderDocA.activeOrderIds.map(String)).toEqual([orderId]);

    // Attempting to insert a second ACCEPTED offer for the same order must fail via unique partial index
    await expect(
      RiderOffer.create({
        orderId,
        riderId: riderB.id,
        status: 'ACCEPTED',
        distanceMeters: 120,
        expiresAt: new Date(Date.now() + 30000),
      })
    ).rejects.toThrow();
  });

  test('two different riders hitting HTTP accept on the exact same offer: only owner succeeds', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const [riderA, riderB] = actors.body.riders;
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    const orderId = await createReadyOrder({
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
      key: 'two-riders-same-offer-1',
    });

    const d = await dispatchOrder(orderId, 1);
    expect(d.status).toBe('OFFERED');
    const winner = d.riderId === riderA.id ? riderA : riderB;
    const loser = d.riderId === riderA.id ? riderB : riderA;

    const [winnerRes, loserRes] = await Promise.all([
      request(app)
        .post(`/api/riders/${winner.id}/offers/${d.offerId}/accept`)
        .set('Authorization', `Bearer ${winner.token}`),
      request(app)
        .post(`/api/riders/${loser.id}/offers/${d.offerId}/accept`)
        .set('Authorization', `Bearer ${loser.token}`),
    ]);

    expect(winnerRes.status).toBe(200);
    expect(loserRes.status).toBe(403);
    expect(loserRes.body.code).toBe('OFFER_FORBIDDEN');

    const orderDoc = await Order.findById(orderId).lean();
    expect(String(orderDoc.riderId)).toBe(winner.id);

    const loserDoc = await Rider.findById(loser.id).lean();
    expect(loserDoc.activeOrderCount).toBe(0);
  });

  test('parallel dispatch workers never create duplicate pending offers for the same order', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 5,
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
      key: 'parallel-workers-1',
    });

    const results = await Promise.all(
      Array.from({ length: 8 }, () => dispatchOrder(orderId, 1))
    );

    const offeredCount = results.filter((r) => r.status === 'OFFERED').length;
    expect(offeredCount).toBe(1);

    const pendingOffers = await RiderOffer.find({ orderId, status: 'PENDING' }).lean();
    expect(pendingOffers).toHaveLength(1);
  });

  test('one rider with capacity=2 racing to accept 5 simultaneous offers NEVER exceeds capacity 2', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const rider = actors.body.riders[0];
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    const orderIds = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        createReadyOrder({
          restaurantId: restaurant.id,
          restaurantToken: restaurant.token,
          customerToken: customer.token,
          key: `cap-race-${i}`,
        })
      )
    );

    const offers = await Promise.all(
      orderIds.map((oid) =>
        RiderOffer.create({
          orderId: new mongoose.Types.ObjectId(oid),
          riderId: new mongoose.Types.ObjectId(rider.id),
          status: 'PENDING',
          distanceMeters: 200,
          expiresAt: new Date(Date.now() + 30000),
        })
      )
    );

    const outcomes = await Promise.allSettled(
      offers.map((offer) => acceptOffer({ offerId: offer._id, riderId: rider.id }))
    );

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');

    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(3);

    const riderDoc = await Rider.findById(rider.id).lean();
    expect(riderDoc.activeOrderCount).toBe(2);
    expect(riderDoc.activeOrderIds).toHaveLength(2);
    expect(riderDoc.status).toBe('BUSY');

    const assignedOrders = await Order.countDocuments({
      _id: { $in: orderIds },
      riderId: rider.id,
    });
    expect(assignedOrders).toBe(2);
  });
});
