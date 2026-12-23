'use strict';

const http = require('http');
const request = require('supertest');
const {
  setupTestEnvironment,
  clearTestData,
  teardownTestEnvironment,
} = require('./helpers/testSetup');
const { createApp } = require('../app');
const { dispatchOrder, acceptOffer } = require('../services/dispatchService');
const { signWebhookPayload } = require('../utils/signatureUtils');
const { env } = require('../config/env');

let app;
let server;
let baseUrl;

beforeAll(async () => {
  await setupTestEnvironment();
  app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

beforeEach(async () => {
  await clearTestData();
});

afterAll(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await teardownTestEnvironment();
});

describe('SSE Live Tracking (M5) & Grounded AI Support (M7)', () => {
  test('15. enforces strict authorization on SSE tracking endpoint and streams real events', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const [cust1, cust2] = actors.body.customers;
    const restaurant = actors.body.restaurants[0];
    const rider = actors.body.riders[0];

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', 'sse-order-1')
      .send({
        restaurantId: restaurant.id,
        items: [{ itemId: 'item_1', quantity: 1 }],
        deliveryAddress: { lat: 10.13, lng: 76.13 },
      });
    const orderId = orderRes.body.data.id;

    // Customer 2 must NOT be allowed to track Customer 1's order
    const forbiddenRes = await request(app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${cust2.token}`);
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.body.code).toBe('FORBIDDEN');

    // Unauthenticated rejected
    const unauthRes = await request(app).get(`/api/orders/${orderId}/track`);
    expect(unauthRes.status).toBe(401);

    // Owner opens real SSE stream and receives snapshot + live status/location updates
    const controller = new AbortController();
    let settled = false;
    const ssePromise = new Promise((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/orders/${orderId}/track`,
        {
          headers: { Authorization: `Bearer ${cust1.token}` },
          signal: controller.signal,
        },
        (res) => {
          let collected = '';
          expect(res.statusCode).toBe(200);
          expect(res.headers['content-type']).toContain('text/event-stream');

          res.on('data', (chunk) => {
            collected += chunk.toString('utf8');
            if (!settled && collected.includes('event: location')) {
              settled = true;
              controller.abort();
              req.destroy();
              resolve(collected);
            }
          });
          res.on('error', (err) => {
            if (!settled && err.name !== 'AbortError') reject(err);
          });
        }
      );
      req.on('error', (err) => {
        if (!settled && err.name !== 'AbortError') {
          reject(err);
        }
      });
    });

    // Wait briefly for subscription to attach, then send payment + READY + dispatch + GPS ping
    await new Promise((r) => setTimeout(r, 150));

    const raw = JSON.stringify({
      id: `pay_sse_${orderId}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderRes.body.data.total },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhookPayload(env.WEBHOOK_SECRET, raw))
      .send(raw);

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });

    const d = await dispatchOrder(orderId, 1);
    await acceptOffer({ offerId: d.offerId, riderId: rider.id });

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ latitude: 10.1255, longitude: 76.1255 });

    const streamData = await ssePromise;
    expect(streamData).toContain('event: snapshot');
    expect(streamData).toContain('event: payment');
    expect(streamData).toContain('event: status');
    expect(streamData).toContain('"status":"ACCEPTED"');
    expect(streamData).toContain('"status":"READY"');
    expect(streamData).toContain('event: assignment');
    expect(streamData).toContain('event: location');
    expect(streamData).toContain('10.1255');
    expect(streamData).toContain('76.1255');
    expect(streamData).toContain('eta_is_estimate');
  });

  test('16. AI support uses grounded backend data, protects privacy, and classifies delays', async () => {
    const actors = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    const [cust1, cust2] = actors.body.customers;
    const restaurant = actors.body.restaurants[0];

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', 'support-order-1')
      .send({
        restaurantId: restaurant.id,
        items: [{ itemId: 'item_1', quantity: 1 }],
        deliveryAddress: { lat: 10.13, lng: 76.13 },
      });
    const orderId = orderRes.body.data.id;

    // Customer 2 cannot ask about Customer 1's order
    const forbidden = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust2.token}`)
      .send({ orderId, question: 'Where is my order?' });
    expect(forbidden.status).toBe(403);

    // Ask about unassigned order (deterministic fallback grounded in real DB data)
    const askRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ orderId, question: 'Who is delivering my order and what is my ETA?' });

    expect(askRes.status).toBe(200);
    expect(askRes.body.data.source).toBe('deterministic_fallback');
    expect(askRes.body.data.answer).toContain('PLACED');
    expect(askRes.body.data.answer.toLowerCase()).toContain('no rider');
    expect(askRes.body.data.answer.toLowerCase()).toContain('estimate');
    expect(askRes.body.data.toolData.rider.assigned).toBe(false);
    expect(askRes.body.data.delayClassification).toEqual(
      expect.objectContaining({
        category: expect.any(String),
        reason: expect.any(String),
        evidence: expect.any(Array),
        confidence: expect.any(Number),
      })
    );

    // Delay classification endpoint
    const delayRes = await request(app)
      .get(`/api/support/orders/${orderId}/delay-classification`)
      .set('Authorization', `Bearer ${cust1.token}`);
    expect(delayRes.status).toBe(200);
    expect(delayRes.body.data.orderId).toBe(orderId);
    expect(delayRes.body.data.disclaimer).toContain('No external traffic feed');
  });
});
