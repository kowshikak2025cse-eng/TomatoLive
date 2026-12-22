# Tomato Live – Order Dispatch & Live Tracking Backend

Production-quality food delivery order dispatch and live tracking backend built for **India AI Open 2026 | Software Engineer (Backend)**.

Designed to handle **50,000+ orders/day** in a single city with fast Redis GEO nearest-rider search, asynchronous BullMQ dispatch, concurrency-safe atomic rider assignment, Server-Sent Events (SSE) live tracking, HMAC-SHA256 payment webhook verification, and grounded AI customer support with deterministic operational delay classification.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for system diagrams, complete data model, Redis keyspace, and engineering trade-offs.

---

## Architecture Overview

```
                         ┌──────────────────────────────┐
   Mobile / Web Clients  │      Tomato Live HTTP API    │
   (Customer/Rider/Rest) ├──────────────────────────────┤
 ───────────────────────►│ Express + Helmet + Zod       │◄─── Payment Webhook
   SSE (/track)          │ JWT Auth + RBAC + Rate Limit │     (raw body HMAC)
 ◄───────────────────────┤ Swagger UI (/docs)           │
                         └───┬──────────┬───────────┬───┘
                             │          │           │
                     MongoDB │    Redis │    BullMQ │ (enqueue)
                    (Source) │   GEO +  │    Queue  │
                             │  PubSub  │           ▼
                             │          │  ┌──────────────────────┐
                             │          │  │ Tomato Live Worker   │
                             └──────────┼──┤ BullMQ Dispatch      │
                                        │  │ Offer Expiry Jobs    │
                                        └──┤ Stale Rider Reaper   │
                                           └──────────────────────┘
```

### Process Separation
- **API Process (`src/server.js`)**: Handles REST endpoints, payment webhooks, SSE live tracking (multiplexed over a single Redis Pub/Sub subscriber connection per process), and enqueues dispatch jobs.
- **Worker Process (`src/worker.js`)**: Consumes BullMQ `order-dispatch` jobs (`dispatch-order` and delayed `expire-offer` jobs) and runs a periodic stale-rider reaper that removes riders with no GPS ping in `RIDER_OFFLINE_SECONDS` (default 60s) from the Redis GEO index.

### Folder Structure
```
src/
  config/         # env.js, database.js (transaction detection/helper), redis.js
  controllers/    # auth, restaurant, order, rider, payment, support
  models/         # User, Restaurant, Rider, Order, RiderOffer, Payment, WebhookEvent
  routes/         # auth, restaurant, order, rider, payment, support, evaluation
  middleware/     # authMiddleware, roleMiddleware, validateMiddleware, errorMiddleware, rateLimitMiddleware
  services/       # auth, order, dispatch, riderLocation, payment, tracking, eta, support, delayClassification
  queues/         # dispatchQueue.js, dispatchWorker.js
  utils/          # errors.js, logger.js, geoUtils.js, signatureUtils.js
  docs/           # swagger.js (OpenAPI 3.0.3 served at /docs)
  tests/          # Jest + Supertest unit & concurrency integration suites
  app.js          # Express app factory
  server.js       # HTTP API entrypoint
  worker.js       # BullMQ worker entrypoint
scripts/
  seed.js         # Demo data seeder
  simulator.js    # Load & concurrency simulator (200-300 orders, 100 riders)
render.yaml       # Render Blueprint (API + Worker + Redis)
```

---

## Core Modules

| Module | Endpoint(s) | Key Guarantees |
|--------|-------------|----------------|
| **M1 Auth & RBAC** | `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` | bcrypt password hashing, JWT tokens, 4 roles (`customer`, `restaurant`, `rider`, `admin`), admin signup guarded by env flag/key |
| **M2 Orders** | `POST /api/orders`, `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status` | Required `Idempotency-Key`, unique `(customerId, idempotencyKey)`, server-calculated pricing only, payment-gated acceptance, role-specific cancellation rules, async BullMQ enqueue on `READY` |
| **M3 Rider Location** | `POST /api/riders/:id/location`, `PATCH /api/riders/:id/availability`, `GET /api/riders/nearby` | Pure Redis GEO write path (zero MongoDB writes per 5s ping), offline after 60s without ping |
| **M4 Async Dispatch** | `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept`, `.../reject` | BullMQ retries + deduplication, Redis GEO nearest search, 30s expiry delayed jobs, batch route compatibility scoring, surge-zone priority boosting |
| **M5 Live Tracking** | `GET /api/orders/:id/track` | Authenticated SSE, strict customer ownership check, Redis Pub/Sub multiplexed subscriber, `Last-Event-ID` event replay, ETA clearly labeled as estimate |
| **M6 Payment Webhook** | `POST /api/payments/webhook` | Raw-body `express.raw()` capture, constant-time HMAC-SHA256 verification, replay timestamp tolerance, unique `WebhookEvent.eventId` idempotency, order total verification |
| **M7 AI Support** | `POST /api/support/ask`, `GET /api/support/orders/:id/delay-classification` | Strict ownership check, real DB/Redis tool calls, OpenAI-compatible LLM integration with deterministic grounded fallback, structured delay classifier |
| **Eval Hook** | `POST /api/eval/actors` | Enabled only when `ENABLE_EVAL_ENDPOINTS=true`; returns exact `{ riders, restaurants, customers }` payload |

---

## Dispatch Concurrency Strategy (Critical)

Tomato Live guarantees **zero duplicate order assignments** and **zero rider capacity violations** even under concurrent workers, duplicate HTTP retries, and simultaneous accept requests:

1. **Database-Level Unique Partial Indexes (`src/models/RiderOffer.js`)**:
   - `{ orderId: 1 }` with `unique: true` and `partialFilterExpression: { status: 'PENDING' }` → At most **one** active offer per order can exist across all parallel BullMQ workers.
   - `{ orderId: 1 }` with `unique: true` and `partialFilterExpression: { status: 'ACCEPTED' }` → At most **one** accepted offer per order can ever exist in history.

2. **Atomic Conditional Offer Acceptance (`src/services/dispatchService.js`)**:
   - **Step 1 (Offer Claim)**: `RiderOffer.findOneAndUpdate({ _id: offerId, riderId, status: 'PENDING', expiresAt: { $gt: now } }, { $set: { status: 'ACCEPTED', respondedAt: now } })`. Late accepts after 30s fail with `409 OFFER_EXPIRED`.
   - **Step 2 (Capacity Reservation)**: `Rider.findOneAndUpdate({ _id: riderId, status: { $ne: 'OFFLINE' }, $expr: { $lt: ['$activeOrderCount', '$maxCapacity'] } }, { $inc: { activeOrderCount: 1 }, $addToSet: { activeOrderIds: orderId } })`. A rider can never exceed `maxCapacity`.
   - **Step 3 (Order Ownership)**: `Order.findOneAndUpdate({ _id: orderId, status: 'READY', riderId: null }, { $set: { riderId, dispatchStatus: 'ASSIGNED', assignedAt: now } })`. An already-assigned order can never be overwritten.
   - **Step 4 (Supersede)**: All other pending offers for the order are marked `SUPERSEDED`.

3. **Transactions + Safe Fallback (`src/config/database.js`)**:
   - When running on MongoDB Atlas, a replica set, or `MongoMemoryReplSet`, Steps 1–4 execute inside a real Mongoose ACID **transaction** with automatic retry on `TransientTransactionError` / `WriteConflict`.
   - If connected to a standalone MongoDB instance without replica set support, the same ordered atomic conditional updates run with strict compensating rollbacks if any later step fails.

4. **Idempotency & Deduplication**:
   - Re-sending `accept` by the winning rider for an already-accepted offer returns `200 OK` (`idempotent_replay: true`).
   - BullMQ jobs use deterministic `jobId`s (`dispatch-<orderId>-a<attempt>`, `expire-<offerId>`) with exponential backoff retries.

---

## Local Development Setup

### Prerequisites
- Node.js >= 20 (tested with Node 24)
- MongoDB (local or MongoDB Atlas)
- Redis (local or Redis Cloud)

### Installation
```bash
npm install
cp .env.example .env
# Edit .env with your MONGO_URI, REDIS_URL, JWT_SECRET, WEBHOOK_SECRET
```

### Start Services
```bash
# Terminal 1: HTTP API Server
npm run dev

# Terminal 2: BullMQ Dispatch Worker
npm run worker

# Optional: Seed demo accounts
npm run seed
```

Verify readiness:
- Health check: `http://localhost:5000/health`
- Swagger UI: `http://localhost:5000/docs`
- OpenAPI JSON: `http://localhost:5000/docs.json`

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `5000` | HTTP server port |
| `NODE_ENV` | `development` | `development`, `production`, or `test` |
| `CORS_ORIGIN` | `*` | Allowed origins (comma-separated in production) |
| `MONGO_URI` | `mongodb://127.0.0.1:27017/tomato_live` | MongoDB connection string |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis connection string |
| `JWT_SECRET` | *(required in prod)* | Secret used to sign JWT access tokens |
| `JWT_EXPIRES_IN` | `1d` | JWT expiration window |
| `ALLOW_ADMIN_SIGNUP` | `false` | Allow `role: "admin"` during `/api/auth/register` |
| `ADMIN_SETUP_KEY` | `""` | Optional key allowing admin signup without flag |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Secret for HMAC-SHA256 webhook verification |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Max allowed clock skew for webhook timestamp |
| `REQUIRE_PAYMENT_BEFORE_ACCEPT` | `true` | Block `PLACED -> ACCEPTED` until payment is `PAID` |
| `ENABLE_EVAL_ENDPOINTS` | `false` | Enables `POST /api/eval/actors` |
| `AI_API_KEY` | `""` | Optional OpenAI-compatible API key; uses deterministic fallback when empty |
| `AI_MODEL` | `gpt-4o-mini` | LLM model name |
| `AI_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible chat completions base URL |
| `DISPATCH_RADIUS_METERS` | `5000` | Base Redis GEO search radius |
| `MAX_DISPATCH_RADIUS_METERS` | `10000` | Expanded surge/retry GEO search radius |
| `OFFER_TIMEOUT_SECONDS` | `30` | Rider offer acceptance window |
| `RIDER_OFFLINE_SECONDS` | `60` | Stale GPS offline threshold |
| `BATCH_DISPATCH_ENABLED` | `true` | Allow up to 2 route-compatible orders per rider |
| `AVERAGE_SPEED_KMH` | `24` | Speed used for distance-based ETA estimates |

---

## Payment Webhook Signature Example

Signature header format:
```
X-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256>
```

Formula: `HMAC-SHA256(WEBHOOK_SECRET, "<t>.<exact_raw_body>")`

Node.js example:
```js
const crypto = require('crypto');

const secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const rawBody = JSON.stringify({
  id: 'payment_event_001',
  type: 'payment.succeeded',
  data: { order_id: 'ORDER_ID', amount: 250 },
});
const t = Math.floor(Date.now() / 1000);
const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');

console.log(`X-Signature: t=${t},v1=${v1}`);
```

---

## API Usage Examples

### 1. Provision evaluation actors (requires `ENABLE_EVAL_ENDPOINTS=true`)
```bash
curl -X POST http://localhost:5000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":10,"restaurants":5,"customers":10,"near":{"lat":10.123,"lng":76.123},"rider_capacity":2}'
```

### 2. Place an idempotent order
```bash
curl -X POST http://localhost:5000/api/orders \
  -H "Authorization: Bearer <CUSTOMER_TOKEN>" \
  -H "Idempotency-Key: unique-key-001" \
  -H "Content-Type: application/json" \
  -d '{"restaurantId":"<REST_ID>","items":[{"itemId":"item_3","quantity":1}],"deliveryAddress":{"street":"MG Road","city":"Kochi","lat":10.13,"lng":76.13}}'
```

### 3. Stream live order tracking (SSE)
```bash
curl -N -H "Authorization: Bearer <CUSTOMER_TOKEN>" \
  http://localhost:5000/api/orders/<ORDER_ID>/track
```

### 4. Ask grounded AI support
```bash
curl -X POST http://localhost:5000/api/support/ask \
  -H "Authorization: Bearer <CUSTOMER_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"orderId":"<ORDER_ID>","question":"Where is my order and why is it late?"}'
```

---

## Running Automated Tests

```bash
npm test
```

The Jest test suite runs against a real in-memory **MongoDB Replica Set (`MongoMemoryReplSet`)** so Mongoose transactions and unique partial indexes are exercised faithfully, covering:
1. Customer registration & login
2. Unauthorized API requests (missing/invalid JWT)
3. Role-based access control (RBAC)
4. Duplicate order prevention (`Idempotency-Key`) & server-side pricing
5. Illegal order state transitions, payment gating & cancellation rules
6. Invalid/forged HMAC webhook signatures
7. Duplicate webhook event idempotency
8. Expired webhook timestamp replay protection
9. Nearest rider selection via Redis GEO
10. Offline/stale rider exclusion (> 60s)
11. Rider capacity enforcement
12. Concurrent acceptance & parallel worker race protection
13. Late acceptance rejection after 30s expiry
14. Dispatch retry on reject/expiry
15. SSE tracking authorization & live streaming
16. Grounded AI support, privacy & delay classification

---

## Running the Load Simulator

With MongoDB, Redis, API server (`ENABLE_EVAL_ENDPOINTS=true`), and worker running:

```bash
# Default: 200 orders, 100 moving riders, 5s GPS pings
BASE_URL=http://localhost:5000 npm run simulate

# Stress run: 300 concurrent orders
BASE_URL=http://localhost:5000 SIM_ORDERS=300 SIM_RIDERS=100 npm run simulate
```

The simulator outputs a JSON verification report including `ordersSuccessfullyAssigned`, `duplicateAssignments` (must be `0`), `ridersExceedingCapacity` (must be `0`), `averageDispatchLatencyMs`, `p95DispatchLatencyMs`, and `expiredOrIgnoredOffers`.

---

## Deployment on Render

This repository includes [`render.yaml`](./render.yaml) defining:
1. **`tomato-live-api`** (Web Service): `npm start`, health check `/health`
2. **`tomato-live-worker`** (Background Worker): `npm run worker`
3. **`tomato-live-redis`** (Managed Redis Key Value with `noeviction` policy required by BullMQ)

Steps:
1. Push repository to GitHub (`.env` is gitignored — never commit secrets).
2. Create a MongoDB Atlas cluster and copy its connection string.
3. In Render Dashboard → **New** → **Blueprint** → select this repository.
4. Fill in `MONGO_URI`, `WEBHOOK_SECRET`, and optionally `AI_API_KEY` (ensure `JWT_SECRET` matches across API and worker).
5. Keep `ENABLE_EVAL_ENDPOINTS=false` in production (enable only during evaluation runs).

---

## Test Logins (from `npm run seed`)

> Run `npm run seed` against your MongoDB + Redis instance to create these demo accounts. Do **not** use demo passwords in production.

| Role | Email | Password | Notes |
|------|-------|----------|-------|
| Admin | `admin@tomatolive.dev` | `DemoPass@123` | Full read/cancel/nearby access |
| Restaurant | `chef@spiceroute.dev` | `DemoPass@123` | Owns *Spice Route Kitchen* (`item_biryani`, `item_dosa`, `item_paneer`) |
| Customer | `customer@tomatolive.dev` | `DemoPass@123` | Places orders, tracks SSE, asks support |
| Rider | `rider@tomatolive.dev` | `DemoPass@123` | Capacity `2`, initial GPS seeded in Redis |

For automated harness / bulk testing, set `ENABLE_EVAL_ENDPOINTS=true` and call `POST /api/eval/actors` to generate fresh actors and JWTs.

---

## Feature Status

| Requirement | Status | Verification |
|-------------|--------|--------------|
| M1 Auth & RBAC (4 roles, bcrypt, JWT) | Done | Verified (`auth.test.js`) |
| M2 Orders (`Idempotency-Key`, server pricing, lifecycle, cancellation) | Done | Verified (`orders.test.js`) |
| M3 Rider Location (Redis GEO, no MongoDB write/ping, 60s offline) | Done | Verified with in-memory Redis GEO adapter (`dispatch.test.js`); live Redis run pending |
| M4 Async Dispatch (BullMQ, 30s expiry, atomic concurrency safety) | Done | Verified against MongoDB 8.3.7 replica set (`dispatch.test.js`, `concurrency.test.js`); live BullMQ worker run pending |
| M5 Live Tracking (SSE, ownership check, `Last-Event-ID`, ETA estimate) | Done | Verified (`tracking.test.js`) |
| M6 Payment Webhook (raw-body HMAC-SHA256, replay & duplicate protection, amount check) | Done | Verified (`payment.test.js`) |
| M7 AI Support & Delay Classifier (grounded tools + deterministic fallback) | Done | Verified fallback mode (`tracking.test.js`); live LLM call pending (`AI_API_KEY`) |
| Eval Hook (`POST /api/eval/actors`) | Done | Verified exact response shape (`auth.test.js`) |
| Bonus: Batch dispatch, surge-zone priority, rate limiting | Done | Implemented in `dispatchService.js` & `rateLimitMiddleware.js` |
| Swagger / OpenAPI (`/docs`, `/docs.json`) | Done | Verified (`auth.test.js`) |
| Load Simulator (`scripts/simulator.js`) | Done | Syntax-checked; requires live API + Redis + Worker run |
| Render Blueprint (`render.yaml`) | Done | `package-lock.json` generated; Git push & Render deploy pending |

---

## AI Usage Log

> Transparent record of AI-assisted development for hackathon submission guidelines.

| Date | Tool / Model | Scope | Human Review / Notes |
|------|--------------|-------|----------------------|
| 2026-12-22 | Antigravity (AI Coding Assistant) | Scaffolded Express modular monolith, Mongoose models & partial unique indexes, Redis GEO location service, BullMQ queue/worker, transactional dispatch acceptance logic, SSE tracking service, HMAC-SHA256 payment webhook verifier, grounded support tools & delay classifier, Swagger spec, Jest/Supertest test suite, `scripts/simulator.js`, `render.yaml`, `README.md`, and `ARCHITECTURE.md`. | Ran syntax checks and executed Jest suite (6/6 suites, 23/23 tests passing) against local MongoDB 8.3.7 replica set. Security scan verified no secrets committed outside `.env`. Live Redis/BullMQ & Render deployment to be verified by the team before final submission. |

*(Team members: add entries below for any additional edits, prompts, debugging, or deployment steps performed with AI tools.)*
