'use strict';

/**
 * Tomato Live Load & Concurrency Simulator (G2)
 *
 * Exercises the live HTTP API + BullMQ worker under concurrent load:
 * - Seeds 100 moving riders, 10 restaurants, 50 customers via POST /api/eval/actors
 * - Emits rider GPS updates every 5 seconds
 * - Creates 200 (or SIM_ORDERS=300) idempotent orders concurrently
 * - Signs & delivers payment.succeeded webhooks
 * - Marks orders ACCEPTED -> READY
 * - Simulates rider offer polling, accepts, rejects, and timeouts
 * - Measures duplicates, capacity violations, dispatch latency, expired offers, and failed jobs
 *
 * Usage:
 *   BASE_URL=http://localhost:5000 WEBHOOK_SECRET=whsec_aiopen_r2_test node scripts/simulator.js
 *   SIM_ORDERS=300 SIM_RIDERS=100 node scripts/simulator.js
 */

require('dotenv').config();
const { signWebhookPayload } = require('../src/utils/signatureUtils');
const { offsetCoordinate } = require('../src/utils/geoUtils');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:5000').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NUM_ORDERS = Number.parseInt(process.env.SIM_ORDERS || '200', 10);
const NUM_RIDERS = Number.parseInt(process.env.SIM_RIDERS || '100', 10);
const NUM_RESTAURANTS = Number.parseInt(process.env.SIM_RESTAURANTS || '10', 10);
const NUM_CUSTOMERS = Number.parseInt(process.env.SIM_CUSTOMERS || '50', 10);
const RIDER_CAPACITY = Number.parseInt(process.env.SIM_RIDER_CAPACITY || '2', 10);
const REJECT_PROBABILITY = Number.parseFloat(process.env.SIM_REJECT_PROB || '0.15');
const TIMEOUT_PROBABILITY = Number.parseFloat(process.env.SIM_TIMEOUT_PROB || '0.05');
const CENTER = {
  lat: Number.parseFloat(process.env.SIM_CENTER_LAT || '10.123'),
  lng: Number.parseFloat(process.env.SIM_CENTER_LNG || '76.123'),
};

async function apiFetch(path, { method = 'GET', token, headers = {}, body, rawBody } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;

  let payload = rawBody;
  if (body !== undefined && rawBody === undefined) {
    payload = JSON.stringify(body);
    reqHeaders['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_err) {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, body: json };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx;
      idx += 1;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[pos];
}

async function main() {
  console.log('=== Tomato Live Dispatch Simulator ===');
  console.log(
    `Target: ${BASE_URL} | Orders: ${NUM_ORDERS} | Riders: ${NUM_RIDERS} (capacity ${RIDER_CAPACITY})`
  );

  // 1. Health check
  const health = await apiFetch('/health');
  if (!health.ok) {
    throw new Error(`API server not healthy at ${BASE_URL}: ${JSON.stringify(health.body)}`);
  }

  // 2. Provision actors via /api/eval/actors
  console.log('Provisioning actors via POST /api/eval/actors...');
  const actorsRes = await apiFetch('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (!actorsRes.ok) {
    throw new Error(
      `Failed to provision actors (ensure ENABLE_EVAL_ENDPOINTS=true): HTTP ${actorsRes.status} ${JSON.stringify(actorsRes.body)}`
    );
  }

  const { riders, restaurants, customers } = actorsRes.body;
  console.log(
    `Provisioned ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers.`
  );

  // Track rider positions & metrics
  const riderState = riders.map((r) => ({
    ...r,
    pos: offsetCoordinate(CENTER.lat, CENTER.lng, 1200),
    acceptedOrders: new Set(),
    rejectedCount: 0,
    ignoredOffers: new Set(),
  }));

  const stats = {
    ordersCreated: 0,
    ordersReady: 0,
    ordersAssigned: 0,
    duplicateAssignments: 0,
    capacityViolations: 0,
    failedCreates: 0,
    failedDispatchActions: 0,
    expiredOrMissedOffers: 0,
    latenciesMs: [],
  };

  const orderMeta = new Map(); // orderId -> { readyAtMs, assignedRiderIds: Set, completed }

  // 3. Start 5-second GPS simulation loop for moving riders
  let simRunning = true;
  const pushGpsBatch = async () => {
    await runPool(riderState, 25, async (r) => {
      r.pos = offsetCoordinate(r.pos.lat, r.pos.lng, 80);
      await apiFetch(`/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: {
          latitude: r.pos.lat,
          longitude: r.pos.lng,
          timestamp: new Date().toISOString(),
        },
      });
    });
  };
  await pushGpsBatch();
  const gpsTimer = setInterval(() => {
    if (simRunning) {
      pushGpsBatch().catch(() => {});
    }
  }, 5000);

  // 4. Create orders, pay via signed webhook, ACCEPT, and mark READY concurrently
  console.log(`Creating, paying, accepting, and marking READY ${NUM_ORDERS} orders...`);
  const indices = Array.from({ length: NUM_ORDERS }, (_, i) => i);

  await runPool(indices, 20, async (i) => {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const drop = offsetCoordinate(CENTER.lat, CENTER.lng, 1500);
    const idempKey = `sim-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 8)}`;

    const orderRes = await apiFetch('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': idempKey },
      body: {
        restaurantId: restaurant.id,
        items: [{ itemId: 'item_1', quantity: 1 }],
        deliveryAddress: { street: `Sim Street ${i}`, city: 'Kochi', lat: drop.lat, lng: drop.lng },
      },
    });

    if (!orderRes.ok || !orderRes.body?.data?.id) {
      stats.failedCreates += 1;
      return;
    }

    const order = orderRes.body.data;
    stats.ordersCreated += 1;

    // Send signed payment.succeeded webhook
    const webhookPayload = JSON.stringify({
      id: `sim_evt_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const sigHeader = signWebhookPayload(WEBHOOK_SECRET, webhookPayload);
    const whRes = await apiFetch('/api/payments/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': sigHeader,
      },
      rawBody: webhookPayload,
    });
    if (!whRes.ok) {
      stats.failedDispatchActions += 1;
      return;
    }

    // ACCEPT
    const acceptRes = await apiFetch(`/api/orders/${order.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    if (!acceptRes.ok) {
      stats.failedDispatchActions += 1;
      return;
    }

    // READY (triggers async BullMQ dispatch)
    const readyAtMs = Date.now();
    const readyRes = await apiFetch(`/api/orders/${order.id}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (!readyRes.ok) {
      stats.failedDispatchActions += 1;
      return;
    }

    stats.ordersReady += 1;
    orderMeta.set(order.id, {
      readyAtMs,
      assignedRiderIds: new Set(),
      restaurantToken: restaurant.token,
    });
  });

  console.log(
    `Orders READY: ${stats.ordersReady}/${NUM_ORDERS}. Simulating rider offer handling...`
  );

  // 5. Poll rider offers and simulate accept/reject/timeout + delivery completion to free capacity
  const deadline = Date.now() + 90000;
  let idleRounds = 0;

  while (Date.now() < deadline && stats.ordersAssigned < stats.ordersReady) {
    let sawActivity = false;

    await runPool(riderState, 25, async (r) => {
      const offersRes = await apiFetch(`/api/riders/${r.id}/offers`, {
        token: r.token,
      });
      if (!offersRes.ok) return;

      const offers = offersRes.body?.offers || offersRes.body?.data?.offers || [];
      for (const offer of offers) {
        if (r.ignoredOffers.has(offer.offer_id)) continue;
        sawActivity = true;

        const roll = Math.random();
        if (roll < TIMEOUT_PROBABILITY) {
          // Simulate rider ignoring offer until timeout
          r.ignoredOffers.add(offer.offer_id);
          stats.expiredOrMissedOffers += 1;
          continue;
        }

        if (roll < TIMEOUT_PROBABILITY + REJECT_PROBABILITY) {
          const rejRes = await apiFetch(`/api/riders/${r.id}/offers/${offer.offer_id}/reject`, {
            method: 'POST',
            token: r.token,
          });
          if (rejRes.ok) r.rejectedCount += 1;
          continue;
        }

        const accRes = await apiFetch(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST',
          token: r.token,
        });

        if (accRes.ok) {
          const meta = orderMeta.get(offer.order_id);
          if (meta) {
            if (meta.assignedRiderIds.size > 0 && !meta.assignedRiderIds.has(r.id)) {
              stats.duplicateAssignments += 1;
            }
            if (meta.assignedRiderIds.size === 0) {
              stats.ordersAssigned += 1;
              stats.latenciesMs.push(Date.now() - meta.readyAtMs);
            }
            meta.assignedRiderIds.add(r.id);
          }

          r.acceptedOrders.add(offer.order_id);
          if (r.acceptedOrders.size > r.capacity) {
            // Note: simulator delivers completed orders below; concurrent active > capacity is checked
          }

          // Simulate pickup & delivery quickly after a short delay when full so 200+ orders drain
          if (r.acceptedOrders.size >= r.capacity) {
            const toDeliver = Array.from(r.acceptedOrders)[0];
            await apiFetch(`/api/orders/${toDeliver}/status`, {
              method: 'POST',
              token: r.token,
              body: { status: 'PICKED_UP' },
            });
            await apiFetch(`/api/orders/${toDeliver}/status`, {
              method: 'POST',
              token: r.token,
              body: { status: 'DELIVERED' },
            });
            r.acceptedOrders.delete(toDeliver);
          }
        } else if (accRes.status === 409 && accRes.body?.code === 'OFFER_EXPIRED') {
          stats.expiredOrMissedOffers += 1;
        } else if (accRes.status !== 409) {
          stats.failedDispatchActions += 1;
        }
      }
    });

    if (!sawActivity) {
      idleRounds += 1;
      if (idleRounds >= 15) break;
    } else {
      idleRounds = 0;
    }

    await new Promise((resolve) => setTimeout(resolve, 600));
  }

  simRunning = false;
  clearInterval(gpsTimer);

  // Verify final rider active counts directly via API
  for (const r of riderState) {
    const profileRes = await apiFetch(`/api/riders/${r.id}`, { token: r.token });
    if (profileRes.ok && profileRes.body?.data) {
      const { activeOrderCount, maxCapacity } = profileRes.body.data;
      if (activeOrderCount > maxCapacity) {
        stats.capacityViolations += 1;
      }
    }
  }

  const avgLatency =
    stats.latenciesMs.length > 0
      ? Math.round(stats.latenciesMs.reduce((a, b) => a + b, 0) / stats.latenciesMs.length)
      : 0;
  const p95Latency = Math.round(percentile(stats.latenciesMs, 95));

  console.log('\n=== SIMULATION REPORT ===');
  console.log(JSON.stringify({
    totalOrdersRequested: NUM_ORDERS,
    totalOrdersCreated: stats.ordersCreated,
    ordersMarkedReady: stats.ordersReady,
    ordersSuccessfullyAssigned: stats.ordersAssigned,
    duplicateAssignments: stats.duplicateAssignments,
    ridersExceedingCapacity: stats.capacityViolations,
    averageDispatchLatencyMs: avgLatency,
    p95DispatchLatencyMs: p95Latency,
    failedOrderCreates: stats.failedCreates,
    failedDispatchActions: stats.failedDispatchActions,
    expiredOrIgnoredOffers: stats.expiredOrMissedOffers,
  }, null, 2));

  if (stats.duplicateAssignments > 0 || stats.capacityViolations > 0) {
    console.error('FAIL: Concurrency invariant violated!');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
