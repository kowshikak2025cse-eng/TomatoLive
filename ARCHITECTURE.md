# Tomato Live — System Architecture

> Companion design document for **Tomato Live (India AI Open 2026 | Software Engineer — Backend)**.  
> For setup, API examples, and test logins see [README.md](./README.md).

---

## 1. High-Level System Diagram

```mermaid
flowchart LR
    subgraph Clients["Clients & External Services"]
        C["Customer App"]
        R["Rider App (5s GPS pings)"]
        M["Restaurant Dashboard"]
        P["Payment Provider Webhook"]
        LLM["OpenAI-compatible LLM (optional)"]
    end

    subgraph API["HTTP API Process (src/server.js)"]
        EX["Express + Helmet + CORS + Rate Limit"]
        AUTH["JWT Auth + RBAC + Zod"]
        WH["Raw-Body HMAC-SHA256 Verifier"]
        SSE["SSE Stream Manager (/track)"]
        SUP["Grounded AI Support + Delay Classifier"]
    end

    subgraph Worker["Worker Process (src/worker.js)"]
        BW["BullMQ Dispatch Worker"]
        EXW["Delayed Offer Expiry Handler"]
        REP["Stale Rider Reaper (15s tick)"]
    end

    subgraph Data["Data & Messaging Layer"]
        MDB[("MongoDB Replica Set / Atlas\n(Source of Truth + ACID Tx)")]
        RDS[("Redis\nGEO + Meta + Pub/Sub + BullMQ")]
    end

    C -->|REST / SSE| EX
    R -->|REST / GPS| EX
    M -->|REST| EX
    P -->|POST /api/payments/webhook| WH
    EX --> AUTH
    AUTH --> MDB
    AUTH --> RDS
    WH --> MDB
    AUTH -->|Enqueue READY order| RDS
    SSE <-->|Multiplexed Pub/Sub| RDS
    SUP --> MDB
    SUP --> RDS
    SUP -.->|Tool JSON grounding| LLM

    RDS <-->|BullMQ order-dispatch| BW
    RDS <-->|Delayed expire-offer| EXW
    BW --> MDB
    BW --> RDS
    EXW --> MDB
    EXW --> RDS
    REP --> RDS
```

### Runtime Process Separation
- **`src/server.js` (API Web Service):** Handles REST endpoints, raw-body payment webhooks, Server-Sent Events (`/api/orders/:id/track`) multiplexed over a single Redis Pub/Sub subscriber connection per process, and asynchronous job enqueuing.
- **`src/worker.js` (Background Worker):** Consumes BullMQ `order-dispatch` jobs (`dispatch-order` and delayed `expire-offer` jobs) and runs a periodic stale-rider reaper removing riders silent for `> RIDER_OFFLINE_SECONDS` (default 60s) from `riders:geo`.

---

## 2. Order & Asynchronous Dispatch Flow

```mermaid
sequenceDiagram
    participant C as Customer
    participant P as Payment Webhook
    participant M as Restaurant
    participant API as Express API
    participant DB as MongoDB (Replica Set)
    participant R as Redis / BullMQ
    participant W as Dispatch Worker
    participant D as Rider

    C->>API: POST /api/orders (Idempotency-Key)
    API->>DB: Insert Order (PLACED, server-priced)
    P->>API: POST /api/payments/webhook (X-Signature)
    API->>API: Verify HMAC-SHA256 on raw body + timestamp
    API->>DB: Insert WebhookEvent + Payment, mark PAID
    M->>API: POST /api/orders/:id/status (ACCEPTED)
    M->>API: POST /api/orders/:id/status (READY)
    API->>DB: Atomic status update (ACCEPTED -> READY)
    API->>R: Enqueue dispatch-order (deduped jobId)
    W->>R: Consume dispatch-order + GEOSEARCH riders:geo
    W->>DB: Create RiderOffer (PENDING, 30s TTL)
    W->>R: Enqueue delayed expire-offer (30s)
    D->>API: GET /api/riders/:id/offers
    D->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>DB: ACID Tx: Claim Offer + Reserve Capacity + Assign Order
    API->>R: Sync active order + publish SSE assignment event
    D->>API: POST /api/riders/:id/location (every 5s)
    API->>R: GEOADD + HSET meta + publish SSE location/ETA
    API-->>C: SSE event: location (latitude, longitude, eta)
```

---

## 3. Data Model

### 3.1 MongoDB Collections

| Collection | Key Fields | Critical Indexes / Constraints |
|------------|-----------|-------------------------------|
| `users` | `name`, `email`, `passwordHash` (`select: false`), `role` (`customer\|restaurant\|rider\|admin`), `phone`, `isActive` | Unique `{ email: 1 }`; index `{ role: 1 }` |
| `restaurants` | `ownerId`, `name`, `address`, `location` (GeoJSON `Point`), `isOpen`, `averagePrepTimeMinutes`, embedded `menu[]` (`itemId`, `name`, `price`, `isAvailable`, `prepTimeMinutes`) | `2dsphere` `{ location: "2dsphere" }`; `{ ownerId: 1 }`; `{ isOpen: 1 }` |
| `riders` | `userId`, `name`, `vehicleType`, `maxCapacity`, `activeOrderCount`, `activeOrderIds[]`, `status` (`OFFLINE\|AVAILABLE\|BUSY`), `lastSeenAt`, `lastAssignedAt`, `completedDeliveries` | Unique `{ userId: 1 }`; compound `{ status: 1, activeOrderCount: 1, maxCapacity: 1 }` |
| `orders` | `customerId`, `restaurantId`, `riderId`, `idempotencyKey`, embedded `items[]` price snapshots, `subtotal`, `deliveryFee`, `total`, `deliveryAddress`, `pickupLocation`, `status`, `paymentStatus`, `dispatchStatus`, `rejectedRiderIds[]`, `estimatedEtaMinutes`, `isBatched`, `surgeZone`, `statusHistory[]` | Unique `{ customerId: 1, idempotencyKey: 1 }`; `{ status: 1, dispatchStatus: 1, createdAt: 1 }`; `{ restaurantId: 1, status: 1, createdAt: -1 }` |
| `rideroffers` | `orderId`, `riderId`, `status` (`PENDING\|ACCEPTED\|REJECTED\|EXPIRED\|SUPERSEDED`), `distanceMeters`, `score`, `isBatchOffer`, `offeredAt`, `expiresAt`, `respondedAt`, `attemptNumber` | **Unique partial** `{ orderId: 1 }` where `status: "PENDING"`; **Unique partial** `{ orderId: 1 }` where `status: "ACCEPTED"`; `{ riderId: 1, status: 1, expiresAt: 1 }` |
| `payments` | `orderId`, `eventId`, `type`, `amount`, `currency`, `status` (`SUCCEEDED\|FAILED\|AMOUNT_MISMATCH\|REFUNDED`), `signatureTimestamp`, `processedAt` | Unique `{ eventId: 1 }`; `{ orderId: 1 }` |
| `webhookevents` | `eventId`, `source`, `eventType`, `signatureTimestamp`, `payloadHash`, `status` (`PROCESSING\|PROCESSED\|REJECTED\|FAILED`), `result`, `receivedAt`, `processedAt` | Unique `{ eventId: 1 }` (replay & duplicate protection) |

### 3.2 Embedded Menu Items Rationale
Menu items live inside `restaurants.menu[]` because restaurants typically have compact, bounded menus fetched together for display and order price verification. When an order is placed, trusted item prices (`unitPrice`, `lineTotal`) are snapshotted into `orders.items[]` so historical orders remain immutable even if a restaurant updates prices later.

### 3.3 Redis Keyspace

| Key Pattern | Type | Purpose |
|-------------|------|---------|
| `riders:geo` | GEO (ZSET) | Active rider coordinates for `GEOSEARCH ... BYRADIUS ... ASC` |
| `riders:last_seen` | ZSET | Score = epoch ms of last ping for O(log N) stale-rider reaping |
| `rider:meta:<riderId>` | Hash (TTL) | `lat`, `lng`, `lastSeenAt`, `pingTimestamp`, `online` |
| `rider:active_orders:<riderId>` | Set (TTL) | Active order IDs assigned to rider (zero-DB GPS fan-out) |
| `order:trackmeta:<orderId>` | Hash (TTL) | Pickup/dropoff coords & status for fast ETA calculation on GPS pings |
| `order:events:<orderId>` | Pub/Sub channel | Live SSE fan-out across API instances |
| `order:events:history:<orderId>` | List (capped 50, TTL 6h) | Event replay buffer for SSE `Last-Event-ID` reconnects |
| `order:events:seq:<orderId>` | String (counter) | Monotonic per-order SSE event sequence number |
| `surge:orders:<geoCell>` | Set (TTL 1h) | Pending READY orders in ~2km cell for surge-aware dispatch priority |

---

## 4. Concurrency & Consistency Strategy

To guarantee **zero duplicate order assignments** and **zero rider capacity overflows**:

1. **Unique Partial Indexes (`RiderOffer`):** Enforces at the database engine level that at most one `PENDING` offer and at most one `ACCEPTED` offer can ever exist for a given `orderId`.
2. **Atomic Conditional Offer Acceptance (`src/services/dispatchService.js`):**
   - Step 1: Claim offer only when `{ _id: offerId, riderId, status: 'PENDING', expiresAt: { $gt: now } }`.
   - Step 2: Reserve rider slot only when `{ _id: riderId, status: { $ne: 'OFFLINE' }, $expr: { $lt: ['$activeOrderCount', '$maxCapacity'] } }`.
   - Step 3: Assign order only when `{ _id: orderId, status: 'READY', riderId: null }`.
   - Step 4: Mark any remaining `PENDING` offers for the order `SUPERSEDED`.
3. **ACID Transactions + Standalone Fallback (`src/config/database.js`):**
   - Detects replica-set / `mongos` support automatically and wraps Steps 1–4 in a Mongoose transaction with snapshot reads, majority writes, and transient-conflict retries.
   - Falls back to ordered conditional updates with explicit compensating rollbacks if connected to a standalone MongoDB server.
4. **Idempotency Everywhere:**
   - Order creation: unique `{ customerId, idempotencyKey }`.
   - Payment webhook: unique `WebhookEvent.eventId` inserted **before** mutating order state.
   - Offer acceptance: repeating accept by the winning rider returns `200 OK` (`idempotent_replay: true`).
   - Dispatch queue: deterministic BullMQ `jobId`s prevent duplicate enqueue bursts.

---

## 5. Key Engineering Trade-offs

| Decision | Benefit | Trade-off / Mitigation |
|----------|---------|------------------------|
| **Modular Monolith (API + Worker sharing codebase)** | Simple deployment, shared Mongoose models & services, easy refactoring for a small team | Tighter coupling than microservices; clean module boundaries allow extracting `dispatchWorker` or `tracking` later |
| **Redis-only writes for 5s GPS pings** | At 100–500 active riders pinging every 5s (20–100 writes/sec), avoids MongoDB write amplification and index churn | Latest GPS history is ephemeral (TTL'd in Redis); acceptable for live tracking — long-term breadcrumb analytics can be streamed asynchronously if needed |
| **Server-Sent Events (SSE) over WebSockets** | Unidirectional server→customer stream fits order tracking, works naturally over standard HTTP/proxies/Render, built-in `Last-Event-ID` reconnection | Not bidirectional; fine because riders send GPS via HTTP `POST` (stateless & cacheable) |
| **Multiplexed single Redis Pub/Sub subscriber per API process** | Prevents opening one Redis connection per SSE client (scales to thousands of concurrent viewers) | Adds slight local EventEmitter fan-out overhead (negligible in Node.js) |
| **Embedded `menu[]` in `Restaurant`** | Single-read price verification when placing orders; no joins required | Less suitable if menus grow to thousands of items; adequate for typical restaurant catalogs |
| **Deterministic distance-based ETA** | Predictable, zero external billing/latency, clearly labeled as an estimate | Does not account for real-time road traffic; delay classifier explicitly discloses no live traffic feed is integrated |
| **Deterministic AI fallback** | Grounded answers work 100% offline/without API budget and never hallucinate order facts | Less conversational phrasing than an LLM; seamlessly upgrades when `AI_API_KEY` is configured |
| **BullMQ delayed jobs for 30s expiry** | Precise, crash-safe offer expiration across worker restarts without polling tables | Requires Redis `maxmemory-policy noeviction` (configured in `render.yaml`) |

---

## 6. Capacity Envelope (50,000 Orders/Day)

- Average throughput: `50,000 / 86,400 ≈ 0.58 orders/sec`
- Peak dinner hour (~15% of daily volume): `7,500 / 3,600 ≈ 2.1 orders/sec` (bursty ~10–15 orders/sec)
- With Redis GEO lookups (~1ms), MongoDB pooled connections (`maxPoolSize: 50`), and configurable BullMQ worker concurrency (`DISPATCH_CONCURRENCY=10`, horizontally scalable by running additional worker instances), the architecture has substantial headroom beyond the 50k/day target.
