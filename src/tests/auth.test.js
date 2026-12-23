'use strict';

const request = require('supertest');
const {
  setupTestEnvironment,
  clearTestData,
  teardownTestEnvironment,
} = require('./helpers/testSetup');
const { createApp } = require('../app');

let app;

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

describe('Authentication and Authorization (M1)', () => {
  test('1. registers a customer, logs in, and accesses /api/auth/me', async () => {
    const regRes = await request(app).post('/api/auth/register').send({
      name: 'Asha Nair',
      email: 'asha@example.com',
      password: 'Password123!',
      role: 'customer',
    });

    expect(regRes.status).toBe(201);
    expect(regRes.body.success).toBe(true);
    expect(regRes.body.data.token).toBeTruthy();
    expect(regRes.body.data.user.role).toBe('customer');
    expect(regRes.body.data.user.passwordHash).toBeUndefined();

    // Duplicate email rejected
    const dupRes = await request(app).post('/api/auth/register').send({
      name: 'Asha Dup',
      email: 'asha@example.com',
      password: 'Password123!',
      role: 'customer',
    });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.success).toBe(false);
    expect(dupRes.body.code).toBe('EMAIL_EXISTS');

    // Login
    const loginRes = await request(app).post('/api/auth/login').send({
      email: 'asha@example.com',
      password: 'Password123!',
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.token).toBeTruthy();

    // Wrong password rejected
    const badLogin = await request(app).post('/api/auth/login').send({
      email: 'asha@example.com',
      password: 'WrongPassword',
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.body.code).toBe('INVALID_CREDENTIALS');

    // /me with valid token
    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${loginRes.body.data.token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.user.email).toBe('asha@example.com');
  });

  test('2. rejects unauthorized API requests without or with invalid JWT', async () => {
    const noToken = await request(app).get('/api/auth/me');
    expect(noToken.status).toBe(401);
    expect(noToken.body.success).toBe(false);
    expect(noToken.body.code).toBe('TOKEN_MISSING');

    const badToken = await request(app)
      .get('/api/orders')
      .set('Authorization', 'Bearer not.a.valid.jwt');
    expect(badToken.status).toBe(401);
    expect(badToken.body.code).toBe('TOKEN_INVALID');
  });

  test('3. enforces role-based access control across roles', async () => {
    const custRes = await request(app).post('/api/auth/register').send({
      name: 'Customer One',
      email: 'cust1@example.com',
      password: 'Password123!',
      role: 'customer',
    });
    const custToken = custRes.body.data.token;

    const restRes = await request(app).post('/api/auth/register').send({
      name: 'Owner One',
      email: 'owner1@example.com',
      password: 'Password123!',
      role: 'restaurant',
    });
    const restToken = restRes.body.data.token;

    // Customer cannot create a restaurant
    const forbiddenCreateRest = await request(app)
      .post('/api/restaurants')
      .set('Authorization', `Bearer ${custToken}`)
      .send({ name: 'Hacker Kitchen', lat: 10.0, lng: 76.0 });
    expect(forbiddenCreateRest.status).toBe(403);
    expect(forbiddenCreateRest.body.code).toBe('FORBIDDEN');

    // Restaurant owner cannot create a customer order
    const forbiddenOrder = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${restToken}`)
      .set('Idempotency-Key', 'rb-test-1')
      .send({
        restaurantId: '507f1f77bcf86cd799439011',
        items: [{ itemId: 'item_1', quantity: 1 }],
        deliveryAddress: { lat: 10.0, lng: 76.0 },
      });
    expect(forbiddenOrder.status).toBe(403);

    // Customer cannot query nearby riders
    const forbiddenNearby = await request(app)
      .get('/api/riders/nearby?lat=10&lng=76')
      .set('Authorization', `Bearer ${custToken}`);
    expect(forbiddenNearby.status).toBe(403);
  });

  test('exposes health check and Swagger documentation at /docs and /docs.json', async () => {
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.data.status).toBe('ok');

    const docsJson = await request(app).get('/docs.json');
    expect(docsJson.status).toBe(200);
    expect(docsJson.body.openapi).toBe('3.0.3');
    expect(docsJson.body.paths['/api/orders']).toBeDefined();
    expect(docsJson.body.paths['/api/eval/actors']).toBeDefined();

    const docsUi = await request(app).get('/docs/');
    expect(docsUi.status).toBe(200);
  });

  test('POST /api/eval/actors returns exact mandated response structure', async () => {
    const res = await request(app).post('/api/eval/actors').send({
      riders: 10,
      restaurants: 5,
      customers: 10,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(10);
    expect(res.body.restaurants).toHaveLength(5);
    expect(res.body.customers).toHaveLength(10);
    expect(Object.keys(res.body.riders[0]).sort()).toEqual(['capacity', 'id', 'token']);
    expect(res.body.riders[0].capacity).toBe(2);
    expect(Object.keys(res.body.restaurants[0]).sort()).toEqual(['id', 'token']);
    expect(Object.keys(res.body.customers[0]).sort()).toEqual(['id', 'token']);
  });
});
