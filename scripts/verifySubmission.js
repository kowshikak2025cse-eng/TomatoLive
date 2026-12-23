'use strict';

/**
 * Live Pre-Submission Verification Script (for Render or localhost)
 *
 * Verifies:
 *   0. /health and /docs
 *   1. Exact POST /api/eval/actors request & response structure
 *   2. Payment security: invalid signature, expired timestamp, replay/duplicate webhook
 *   3. Double assignment: two riders attempt to accept the same offer (only one wins)
 *   4. Capacity: rider with capacity 2 never receives a 3rd active order
 *   5. Live tracking SSE: customer receives order status + rider location updates
 *   (Optional: WAIT_TIMEOUT=true waits 31s to verify real 30s BullMQ offer timeout)
 *
 * Usage (PowerShell):
 *   $env:BASE_URL="https://your-app.onrender.com"
 *   $env:WEBHOOK_SECRET="whsec_aiopen_r2_test"
 *   node scripts/verifySubmission.js
 */

require('dotenv').config();
const { signWebhookPayload } = require('../src/utils/signatureUtils');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:5000').replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const WAIT_TIMEOUT = String(process.env.WAIT_TIMEOUT || 'false').toLowerCase() === 'true';

const results = [];

function record(name, passed, detail) {
  results.push({ name, passed, detail });
  console.log(`${passed ? 'PASS' : 'FAIL'} | ${name} — ${detail}`);
}

async function apiFetch(path, { method = 'GET', token, headers = {}, body, rawBody } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;

  let payload = rawBody;
  if (body !== undefined && rawBody === undefined) {
    payload = JSON.stringify(body);
    reqHeaders['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${BASE_URL}${path}`, { method, headers: reqHeaders, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_err) {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, body: json };
}

async function createOrder(customerToken, restaurantId, key) {
  const res = await apiFetch('/api/orders', {
    method: 'POST',
    token: customerToken,
    headers: { 'Idempotency-Key': key },
    body: {
      restaurantId,
      items: [{ itemId: 'item_1', quantity: 1 }],
      deliveryAddress: { street: 'Verify Street', city: 'Kochi', lat: 10.13, lng: 76.13 },
    },
  });
  if (!res.ok) throw new Error(`Create order failed: HTTP ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
}

async function payOrder(orderId, amount, eventId = `verify_pay_${orderId}`) {
  const raw = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  const sig = signWebhookPayload(WEBHOOK_SECRET, raw);
  return {
    raw,
    sig,
    res: await apiFetch('/api/payments/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
      rawBody: raw,
    }),
  };
}

async function pollOffers(riders, orderId, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const r of riders) {
      const res = await apiFetch(`/api/riders/${r.id}/offers`, { token: r.token });
      if (!res.ok) continue;
      const offers = res.body?.offers || res.body?.data?.offers || [];
      const match = offers.find((o) => o.order_id === orderId);
      if (match) return { rider: r, offer: match };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

async function run() {
  console.log(`\n=== Tomato Live Submission Verification ===\nTarget: ${BASE_URL}\n`);

  // 0. Health & docs
  const health = await apiFetch('/health');
  record('Health Check', health.ok && health.body?.data?.status === 'ok', `HTTP ${health.status} ${JSON.stringify(health.body?.data || health.body)}`);

  const docs = await fetch(`${BASE_URL}/docs.json`);
  record('OpenAPI Docs', docs.ok, `HTTP ${docs.status}`);

  // 1. Exact /api/eval/actors format
  const actorsRes = await apiFetch('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: 10,
      restaurants: 5,
      customers: 10,
      near: { lat: 10.123, lng: 76.123 },
      rider_capacity: 2,
    },
  });

  const keysOk =
    actorsRes.ok &&
    Object.keys(actorsRes.body).sort().join(',') === 'customers,restaurants,riders' &&
    actorsRes.body.riders.length === 10 &&
    actorsRes.body.restaurants.length === 5 &&
    actorsRes.body.customers.length === 10 &&
    Object.keys(actorsRes.body.riders[0]).sort().join(',') === 'capacity,id,token' &&
    actorsRes.body.riders[0].capacity === 2 &&
    Object.keys(actorsRes.body.restaurants[0]).sort().join(',') === 'id,token' &&
    Object.keys(actorsRes.body.customers[0]).sort().join(',') === 'id,token';

  record(
    'Eval Actors Exact Format',
    keysOk,
    actorsRes.ok
      ? `riders=${actorsRes.body.riders?.length}, restaurants=${actorsRes.body.restaurants?.length}, customers=${actorsRes.body.customers?.length}`
      : `HTTP ${actorsRes.status} (ensure ENABLE_EVAL_ENDPOINTS=true)`
  );

  if (!actorsRes.ok) {
    throw new Error('Cannot continue without /api/eval/actors enabled.');
  }

  const { riders, restaurants, customers } = actorsRes.body;
  const cust = customers[0];
  const rest = restaurants[0];

  // 2. Payment security
  const orderPay = await createOrder(cust.token, rest.id, `verify-pay-${Date.now()}`);
  const badRaw = JSON.stringify({
    id: `bad_evt_${Date.now()}`,
    type: 'payment.succeeded',
    data: { order_id: orderPay.id, amount: orderPay.total },
  });
  const badSigRes = await apiFetch('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhookPayload('wrong_secret', badRaw) },
    rawBody: badRaw,
  });

  const expiredTs = Math.floor(Date.now() / 1000) - 900;
  const expiredRes = await apiFetch('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhookPayload(WEBHOOK_SECRET, badRaw, expiredTs) },
    rawBody: badRaw,
  });

  const goodPay = await payOrder(orderPay.id, orderPay.total, `good_evt_${orderPay.id}`);
  const replayPay = await apiFetch('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': goodPay.sig },
    rawBody: goodPay.raw,
  });

  const payOk =
    badSigRes.status === 401 &&
    expiredRes.status === 401 &&
    goodPay.res.status === 200 &&
    replayPay.status === 200 &&
    replayPay.body?.data?.duplicate === true;
  record(
    'Payment Security',
    payOk,
    `badSig=${badSigRes.status}, expired=${expiredRes.status}, valid=${goodPay.res.status}, replayDup=${replayPay.body?.data?.duplicate}`
  );

  // 3. Double assignment + Live SSE tracking
  const sseController = new AbortController();
  let sseText = '';
  const ssePromise = fetch(`${BASE_URL}/api/orders/${orderPay.id}/track`, {
    headers: { Authorization: `Bearer ${cust.token}` },
    signal: sseController.signal,
  }).then(async (res) => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
      if (sseText.includes('event: location') && sseText.includes('event: status')) {
        sseController.abort();
        break;
      }
    }
  }).catch(() => {});

  await new Promise((r) => setTimeout(r, 400));
  await apiFetch(`/api/orders/${orderPay.id}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
  await apiFetch(`/api/orders/${orderPay.id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });

  const offered = await pollOffers(riders, orderPay.id);
  if (!offered) {
    record('Double Assignment', false, 'No offer appeared within 15s (is worker running?)');
    sseController.abort();
  } else {
    const otherRider = riders.find((r) => r.id !== offered.rider.id);
    const [rWin, rLose] = await Promise.all([
      apiFetch(`/api/riders/${offered.rider.id}/offers/${offered.offer.offer_id}/accept`, { method: 'POST', token: offered.rider.token }),
      apiFetch(`/api/riders/${otherRider.id}/offers/${offered.offer.offer_id}/accept`, { method: 'POST', token: otherRider.token }),
    ]);
    record(
      'Double Assignment',
      rWin.status === 200 && rLose.status === 403,
      `offeredRider=${rWin.status}, otherRider=${rLose.status}`
    );

    await apiFetch(`/api/riders/${offered.rider.id}/location`, {
      method: 'POST',
      token: offered.rider.token,
      body: { latitude: 10.1255, longitude: 76.1255, timestamp: new Date().toISOString() },
    });

    await Promise.race([ssePromise, new Promise((r) => setTimeout(r, 4000))]);
    sseController.abort();

    const sseOk =
      sseText.includes('event: status') &&
      sseText.includes('event: location') &&
      sseText.includes('10.1255');
    record(
      'Live Tracking SSE',
      sseOk,
      `statusEvt=${sseText.includes('event: status')}, locationEvt=${sseText.includes('event: location')}`
    );
  }

  // 4. Capacity (1 isolated rider, capacity 2, 3 orders)
  const capActors = await apiFetch('/api/eval/actors', {
    method: 'POST',
    body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 11.5, lng: 77.5 }, rider_capacity: 2 },
  });
  const capRider = capActors.body.riders[0];
  const capRest = capActors.body.restaurants[0];
  const capCust = capActors.body.customers[0];

  const capOrders = [];
  for (let i = 0; i < 3; i += 1) {
    const o = await createOrder(capCust.token, capRest.id, `verify-cap-${Date.now()}-${i}`);
    await payOrder(o.id, o.total, `cap_pay_${o.id}`);
    await apiFetch(`/api/orders/${o.id}/status`, { method: 'POST', token: capRest.token, body: { status: 'ACCEPTED' } });
    await apiFetch(`/api/orders/${o.id}/status`, { method: 'POST', token: capRest.token, body: { status: 'READY' } });
    capOrders.push(o);
    if (i < 2) {
      const m = await pollOffers([capRider], o.id);
      if (m) {
        await apiFetch(`/api/riders/${capRider.id}/offers/${m.offer.offer_id}/accept`, {
          method: 'POST',
          token: capRider.token,
        });
      }
    }
  }
  const thirdOffer = await pollOffers([capRider], capOrders[2].id, 3000);
  const riderProfile = await apiFetch(`/api/riders/${capRider.id}`, { token: capRider.token });
  const activeCount = riderProfile.body?.data?.activeOrderCount;
  record(
    'Capacity Limit (2 max)',
    activeCount === 2 && thirdOffer === null,
    `activeOrderCount=${activeCount}, thirdOrderOffered=${Boolean(thirdOffer)}`
  );

  // 5. Optional real 30s timeout test
  if (WAIT_TIMEOUT) {
    console.log('\nWaiting ~32s to test live 30s offer timeout & reassignment...');
    const tActors = await apiFetch('/api/eval/actors', {
      method: 'POST',
      body: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.2, lng: 78.2 }, rider_capacity: 2 },
    });
    const tOrder = await createOrder(tActors.body.customers[0].token, tActors.body.restaurants[0].id, `verify-timeout-${Date.now()}`);
    await payOrder(tOrder.id, tOrder.total, `to_pay_${tOrder.id}`);
    await apiFetch(`/api/orders/${tOrder.id}/status`, { method: 'POST', token: tActors.body.restaurants[0].token, body: { status: 'ACCEPTED' } });
    await apiFetch(`/api/orders/${tOrder.id}/status`, { method: 'POST', token: tActors.body.restaurants[0].token, body: { status: 'READY' } });
    const first = await pollOffers(tActors.body.riders, tOrder.id);
    await new Promise((r) => setTimeout(r, 32000));
    const lateAccept = await apiFetch(`/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, {
      method: 'POST',
      token: first.rider.token,
    });
    const secondRider = tActors.body.riders.filter((r) => r.id !== first.rider.id);
    const second = await pollOffers(secondRider, tOrder.id, 10000);
    record(
      '30s Offer Timeout & Late Reject',
      lateAccept.status === 409 && Boolean(second),
      `lateAccept=${lateAccept.status} (${lateAccept.body?.code}), reassignedToNext=${Boolean(second)}`
    );
  } else {
    console.log('SKIP | 30s Offer Timeout (set WAIT_TIMEOUT=true to run live 32s wait)');
  }

  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nSummary: ${results.length - failed}/${results.length} passed.`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Verification failed:', err.message);
  process.exit(1);
});
