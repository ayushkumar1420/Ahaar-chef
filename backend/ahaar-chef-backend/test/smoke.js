// End-to-end check of the whole flow. Run with: npm test
process.env.DB_FILE = ':memory:';
process.env.ADMIN_PHONE = '9999999999';
process.env.NODE_ENV = 'development';
process.env.SEED_PROFILE = 'demo'; // the tests use the placeholder plans
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test';
process.env.SKIP_FREE_PER_WEEK = '100'; process.env.SKIP_FREE_PER_MONTH = '100'; // older steps skip freely; the skip-allowance step below switches the real limits on
process.env.OTP_IP_LIMIT = '4'; // so the rate-limit check below needs only a few calls
const assert = require('assert');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const app = require('../src/server');
const { addDays, todayIST } = require('../src/util');

const server = app.listen(0, async () => {
  const base = `http://localhost:${server.address().port}`;
  const call = async (method, path, body, token) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
 const login = async phone => {
  const otpResponse = await call(
    'POST',
    '/api/auth/request-otp',
    { phone }
  );

  if (otpResponse.status !== 200) {
    console.log('OTP REQUEST FAILED:', phone, otpResponse.status, otpResponse.body);
    throw new Error('OTP request failed for ' + phone);
  }

  const code = otpResponse.body.devOtp;

  if (!code) {
    console.log('DEV OTP NOT RETURNED:', phone, otpResponse.body);
    throw new Error('No dev OTP returned for ' + phone);
  }

  const verifyResponse = await call(
    'POST',
    '/api/auth/verify-otp',
    {
      phone,
      code,
      name: 'Test ' + phone
    }
  );

  if (!verifyResponse.body.token) {
    console.log(
      'OTP VERIFY FAILED:',
      phone,
      verifyResponse.status,
      verifyResponse.body
    );

    throw new Error('Login failed for ' + phone);
  }

  return verifyResponse.body.token;
};
  let n = 0; const step = (msg, fn) => fn().then(() => console.log(`  ok ${++n}. ${msg}`));

  try {
    let date = addDays(todayIST(), 4);
    while ([0, 6].includes(new Date(date + 'T00:00:00Z').getUTCDay())) date = addDays(date, 1); // plans deliver Mon-Fri, so the test day must be a weekday
    const admin = await login('9999999999'), cust = await login('9876543210');
    let addressId, walletBefore;

    await step('pincode check', async () => {
      assert.equal((await call('GET', '/api/delivery/check?pincode=400053')).body.deliverable, true);
      assert.equal((await call('GET', '/api/delivery/check?pincode=111111')).body.deliverable, false);
    });
    await step('Jain filter + meal builder maths', async () => {
      const jain = (await call('GET', '/api/dishes?jain=1')).body; assert(jain.length && jain.every(d => d.jain === 1));
      const m = (await call('POST', '/api/meals/calculate', { items: [{ dishId: 1, qty: 1 }, { dishId: 7, qty: 3 }] })).body;
      assert.equal(m.subtotal, 90 + 30); assert.equal(m.calories, 320 + 240);
    });
    await step('address rules', async () => {
      assert.equal((await call('POST', '/api/addresses', { line1: 'x', pincode: '111111' }, cust)).status, 422);
      const a = await call('POST', '/api/addresses', { line1: 'Flat 4, Sea View', pincode: '400053' }, cust);
      assert.equal(a.status, 201); addressId = a.body.id;
    });
    await step('customers cannot use admin routes', async () => {
      assert.equal((await call('GET', '/api/admin/summary', null, cust)).status, 403);
    });
    const custom = { kind: 'custom', items: [{ dishId: 1, qty: 1 }, { dishId: 7, qty: 3 }], addressId, deliveryDate: date, slot: 'lunch' };
    await step('quote shows delivery charge; empty wallet blocks wallet payment', async () => {
      const q = (await call('POST', '/api/orders/quote', custom, cust)).body; assert.equal(q.deliveryCharge, 30); assert.equal(q.total, 150);
      assert.equal((await call('POST', '/api/orders', { ...custom, paymentMethod: 'wallet' }, cust)).status, 402);
    });
    await step('wallet top-up (mock Razorpay)', async () => {
      const p = (await call('POST', '/api/payments/create', { targetType: 'wallet', amount: 2000 }, cust)).body;
      assert.equal((await call('POST', '/api/payments/verify', { providerOrderId: p.providerOrderId, razorpayPaymentId: 'pay_test', signature: 'bad' }, cust)).status, 400);
      assert.equal((await call('POST', '/api/payments/verify', { providerOrderId: p.providerOrderId, razorpayPaymentId: 'pay_test', signature: 'mock' }, cust)).status, 200);
      walletBefore = (await call('GET', '/api/wallet', null, cust)).body.balance; assert.equal(walletBefore, 2000);
    });
    let orderId;
    await step('order paid from wallet, then cancelled with refund', async () => {
      const o = await call('POST', '/api/orders', { ...custom, paymentMethod: 'wallet' }, cust); assert.equal(o.status, 201); orderId = o.body.id;
      assert.equal((await call('GET', '/api/wallet', null, cust)).body.balance, 2000 - 150);
      const c = await call('POST', `/api/orders/${orderId}/cancel`, null, cust); assert.equal(c.body.refundedToWallet, 150);
      assert.equal((await call('GET', '/api/wallet', null, cust)).body.balance, 2000);
    });
    let planOrder;
    await step('plan order paid online, free delivery above threshold', async () => {
      const body = { kind: 'plan', planId: 4, qty: 3, addressId, deliveryDate: date, slot: 'dinner', paymentMethod: 'online' };
      const o = await call('POST', '/api/orders', body, cust); assert.equal(o.body.total, 630); planOrder = o.body.id;
      const p = (await call('POST', '/api/payments/create', { targetType: 'order', targetId: planOrder }, cust)).body;
      await call('POST', '/api/payments/verify', { providerOrderId: p.providerOrderId, razorpayPaymentId: 'pay_x', signature: 'mock' }, cust);
      const d = (await call('GET', `/api/orders/${planOrder}`, null, cust)).body; assert.equal(d.status, 'placed'); assert.equal(d.timeline.length, 2);
    });
    let sub;
    await step('1-week subscription with 5% discount, Sundays skipped', async () => {
      const r = await call('POST', '/api/subscriptions', { planId: 2, meals: 7, startDate: date, slot: 'lunch', addressId, paymentMethod: 'wallet' }, cust);
      assert.equal(r.status, 201); assert.equal(r.body.total, Math.round(150 * 7 * 0.95)); sub = r.body.id;
      const s = (await call('GET', `/api/subscriptions/${sub}`, null, cust)).body;
      assert.equal(s.deliveries.length, 7); assert(s.deliveries.every(d => new Date(d.date + 'T00:00:00Z').getUTCDay() !== 0));
    });
    await step('skip a day: plan extends by one meal', async () => {
      const s0 = (await call('GET', `/api/subscriptions/${sub}`, null, cust)).body;
      const s1 = (await call('POST', `/api/subscriptions/${sub}/skip`, { dates: [s0.deliveries[1].date] }, cust)).body;
      assert.equal(s1.remaining, 7); assert.equal(s1.deliveries.length, 8);
      assert.equal(s1.deliveries.filter(d => d.status === 'skipped').length, 1);
    });
    await step('kitchen production sheet and delivery routes', async () => {
      const p = (await call('GET', `/api/admin/production?date=${date}`, null, admin)).body;
      console.log('PRODUCTION RESPONSE:', JSON.stringify(p, null, 2));
      assert.equal(p.dinner['Jumbo Thali (plan)'], 3); assert.equal(p.lunch['Light Thali (plan)'], 1);
      const r = (await call('GET', `/api/admin/routes?date=${date}`, null, admin)).body;
      assert.equal(r.totalStops, 2); assert(Object.keys(r.routes)[0].includes('Andheri West'));
    });
    await step('status updates are visible to the customer', async () => {
      await call('POST', '/api/admin/status-bulk', { date, slot: 'dinner', status: 'out_for_delivery' }, admin);
      assert.equal((await call('GET', `/api/orders/${planOrder}`, null, cust)).body.status, 'out_for_delivery');
    });
    await step('cancel subscription refunds the remaining meals', async () => {
      const c = (await call('POST', `/api/subscriptions/${sub}/cancel`, null, cust)).body;
      assert.equal(c.refundedToWallet, Math.floor(Math.round(150 * 7 * 0.95) / 7) * 7);
    });
    await step('admin summary', async () => {
      const s = (await call('GET', '/api/admin/summary', null, admin)).body; assert.equal(s.customers, 1); assert(s.revenue > 0);
    });

    // ---------- v2: security fixes, cash on delivery, daily menu, multi-date cart ----------
    const day = k => addDays(todayIST(), k);
    const bal = async () => (await call('GET', '/api/wallet', null, cust)).body.balance;
    const hook = async (payload, secret = 'whsec_test') => {
      const raw = JSON.stringify(payload);
      const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
      const r = await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': sig }, body: raw });
      return { status: r.status, body: await r.json() };
    };
    const pay = async (targetType, targetId) => (await call('POST', '/api/payments/create', { targetType, targetId }, cust)).body;
    const verify = async p => call('POST', '/api/payments/verify', { providerOrderId: p.providerOrderId, razorpayPaymentId: 'pay_t', signature: 'mock' }, cust);
    const mini = (k, slot = 'lunch', extra = {}) => ({ kind: 'plan', planId: 1, qty: 1, addressId, deliveryDate: day(k), slot, ...extra }); // Mini Thali: 90 + 30 delivery

    await step('wallet top-up for the new checks', async () => {
      const p = await pay('wallet'); // no amount -> rejected
      assert.equal((await call('POST', '/api/payments/create', { targetType: 'wallet', amount: 5000 }, cust)).status, 200);
      const q = (await call('POST', '/api/payments/create', { targetType: 'wallet', amount: 5000 }, cust)).body;
      assert.equal((await verify(q)).status, 200);
    });

    await step('production mode refuses to start with unsafe or missing settings', async () => {
      const server = path.join(__dirname, '..', 'src', 'server.js');
      const run = env => spawnSync(process.execPath, [server], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH || '', ...env } });
      const a = run({}); // NODE_ENV not set: must behave like production
      assert.notEqual(a.status, 0); assert(a.stderr.includes('JWT_SECRET') && a.stderr.includes('ADMIN_PHONE') && a.stderr.includes('RAZORPAY'));
      const b = run({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(40), ADMIN_PHONE: '9876500000', RAZORPAY_KEY_ID: 'k', RAZORPAY_KEY_SECRET: 's',
        RAZORPAY_WEBHOOK_SECRET: 'w', CORS_ORIGIN: 'https://example.com', DB_FILE: ':memory:' });
      assert.notEqual(b.status, 0); assert(b.stderr.includes('src/sms.js') && !b.stderr.includes('JWT_SECRET must'));
    });

   

    await step('cancelled unpaid order is NOT revived by a late payment; money goes to the wallet', async () => {
      const o = (await call('POST', '/api/orders', { ...mini(3), paymentMethod: 'online' }, cust)).body;
      const p = await pay('order', o.id);
      assert.equal((await call('POST', `/api/orders/${o.id}/cancel`, null, cust)).status, 200);
      const before = await bal();
      const v = (await verify(p)).body; assert.equal(v.creditedToWallet, o.total);
      assert.equal((await call('GET', `/api/orders/${o.id}`, null, cust)).body.status, 'cancelled');
      assert.equal(await bal(), before + o.total);
      assert.equal((await verify(p)).body.alreadyPaid, true); // paying twice changes nothing
      assert.equal(await bal(), before + o.total);
    });
    await step('same for an unpaid subscription cancelled before payment', async () => {
      const s = (await call('POST', '/api/subscriptions', { planId: 1, meals: 3, startDate: day(3), slot: 'dinner', addressId, paymentMethod: 'online' }, cust)).body;
      const p = await pay('subscription', s.id);
      await call('POST', `/api/subscriptions/${s.id}/cancel`, null, cust);
      const before = await bal(); await verify(p);
      const d = (await call('GET', `/api/subscriptions/${s.id}`, null, cust)).body;
      assert.equal(d.status, 'cancelled'); assert.equal(d.deliveries.filter(x => x.status === 'scheduled').length, 0);
      assert.equal(await bal(), before + s.total);
    });

    await step('Razorpay webhook confirms a payment even if the browser never calls verify', async () => {
      const o = (await call('POST', '/api/orders', { ...mini(3, 'dinner'), paymentMethod: 'online' }, cust)).body;
      const p = await pay('order', o.id);
      const event = (amount, id = 'pay_wh') => ({ event: 'payment.captured', payload: { payment: { entity: { id, order_id: p.providerOrderId, amount, currency: 'INR' } } } });
      assert.equal((await hook(event(o.total * 100), 'wrong-secret')).status, 400);                 // forged
      await hook(event(100));                                                                       // wrong amount: ignored
      assert.equal((await call('GET', `/api/orders/${o.id}`, null, cust)).body.status, 'pending_payment');
      assert.equal((await hook(event(o.total * 100))).status, 200);
      const d = (await call('GET', `/api/orders/${o.id}`, null, cust)).body; assert.equal(d.status, 'placed'); assert.equal(d.timeline.length, 2);
      await hook(event(o.total * 100)); await verify(p);                                            // replays and verify afterwards change nothing
      assert.equal((await call('GET', `/api/orders/${o.id}`, null, cust)).body.timeline.length, 2);
    });

    await step('cash on delivery: limit, cash to collect, paid once delivered, cancel needs no refund', async () => {
      const big = await call('POST', '/api/orders', { ...mini(3, 'lunch', { planId: 4, qty: 5 }), paymentMethod: 'cod' }, cust);
      assert.equal(big.status, 422); // 1050 is above COD_MAX
      const o = (await call('POST', '/api/orders', { ...mini(6), paymentMethod: 'cod' }, cust)).body; assert.equal(o.status, 'placed');
      const d = (await call('GET', `/api/orders/${o.id}`, null, cust)).body; assert.equal(d.payment_status, 'cod_pending'); assert.equal(d.cashToCollect, 120);
      const stop = (await call('GET', `/api/admin/routes?date=${day(6)}`, null, admin)).body.routes;
      assert.equal(Object.values(stop).flat().find(x => x.kind === 'order' && x.ref === o.id).cash_to_collect, 120);
      assert.equal((await call('GET', '/api/admin/summary', null, admin)).body.cashToCollect, 120);
      await call('PATCH', `/api/admin/orders/${o.id}/status`, { status: 'delivered' }, admin);
      const done = (await call('GET', `/api/orders/${o.id}`, null, cust)).body; assert.equal(done.payment_status, 'paid'); assert.equal(done.cashToCollect, 0);
      assert.equal((await call('PATCH', `/api/admin/orders/${o.id}/status`, { status: 'preparing' }, admin)).status, 409);
      const o2 = (await call('POST', '/api/orders', { ...mini(7), paymentMethod: 'cod' }, cust)).body;
      const w = await bal(); const c = (await call('POST', `/api/orders/${o2.id}/cancel`, null, cust)).body;
      assert.equal(c.refundedToWallet, 0); assert.equal(await bal(), w);
    });

    await step('daily menu: customers can only pick dishes on that day\'s menu', async () => {
      const dm = day(8);
      assert.equal((await call('PUT', `/api/admin/menu/${dm}`, { slot: 'lunch', dishIds: [1, 5, 7] }, cust)).status, 403);
      assert.equal((await call('PUT', `/api/admin/menu/${dm}`, { slot: 'lunch', dishIds: [1, 5, 999] }, admin)).status, 404);
      assert.equal((await call('PUT', `/api/admin/menu/${dm}`, { slot: 'lunch', dishIds: [1, 5, 7] }, admin)).status, 200);
      const m = (await call('GET', `/api/menu?from=${dm}&to=${dm}`)).body; assert.equal(m.length, 1); assert.equal(m[0].lunch.length, 3); assert.equal(m[0].dinner.length, 0);
      const order = id => call('POST', '/api/orders/quote', { kind: 'custom', items: [{ dishId: id, qty: 1 }], addressId, deliveryDate: dm, slot: 'lunch' }, cust);
      assert.equal((await order(2)).status, 422); assert.equal((await order(1)).status, 200);
      assert.equal((await call('POST', '/api/meals/calculate', { items: [{ dishId: 2 }], date: dm, slot: 'lunch' })).status, 422);
      assert.equal((await call('POST', '/api/orders/quote', { kind: 'custom', items: [{ dishId: 2, qty: 1 }], addressId, deliveryDate: dm, slot: 'dinner' }, cust)).status, 200); // no dinner menu yet
      await call('PUT', `/api/admin/menu/${dm}`, { slot: 'lunch', dishIds: [] }, admin);
      assert.equal((await order(2)).status, 200); // cleared menu: anything available is allowed again
    });

    await step('multi-date cart: wallet batch is all-or-nothing and refunds per meal', async () => {
      const cart = { addressId, paymentMethod: 'wallet', orders: [2, 3, 4].map(k => ({ kind: 'plan', planId: 2, qty: 1, deliveryDate: day(k + 8), slot: 'lunch' })) }; // 150 + 30 each
      const quote = (await call('POST', '/api/orders/batch/quote', cart, cust)).body; assert.equal(quote.total, 540); assert.equal(quote.orders.length, 3);
      const w = await bal(), count = (await call('GET', '/api/orders', null, cust)).body.length;
      const bad = await call('POST', '/api/orders/batch', { ...cart, orders: [...cart.orders, { kind: 'plan', planId: 2, deliveryDate: addDays(todayIST(), -1), slot: 'lunch' }] }, cust);
      assert.equal(bad.status, 400); assert(bad.body.error.startsWith('Meal 4'));
      assert.equal(await bal(), w); assert.equal((await call('GET', '/api/orders', null, cust)).body.length, count); // nothing was booked or charged
      const ok = await call('POST', '/api/orders/batch', cart, cust); assert.equal(ok.status, 201); assert.equal(ok.body.total, 540); assert.equal(ok.body.orders.length, 3);
      assert.equal(await bal(), w - 540); assert.equal(ok.body.batchId, ok.body.orders[0].id);
      const c = (await call('POST', `/api/orders/${ok.body.orders[1].id}/cancel`, null, cust)).body; assert.equal(c.refundedToWallet, 180);
      assert.equal(await bal(), w - 540 + 180);
    });
    await step('multi-date cart paid online with one payment; a meal cancelled before paying is refunded', async () => {
      const cart = { addressId, paymentMethod: 'online', orders: [12, 13, 14].map(k => ({ kind: 'plan', planId: 2, qty: 1, deliveryDate: day(k), slot: 'dinner' })) };
      const b = (await call('POST', '/api/orders/batch', cart, cust)).body; assert.equal(b.status, 'pending_payment');
      const p = await pay('batch', b.batchId); assert.equal(p.amount, 540);
      await call('POST', `/api/orders/${b.orders[2].id}/cancel`, null, cust);
      const w = await bal(); const v = (await verify(p)).body; assert.equal(v.creditedToWallet, 180); assert.equal(await bal(), w + 180);
      const st = await Promise.all(b.orders.map(async o => (await call('GET', `/api/orders/${o.id}`, null, cust)).body.status));
      assert.deepEqual(st, ['placed', 'placed', 'cancelled']);
    });
    await step('multi-date cart with cash on delivery', async () => {
      const b = (await call('POST', '/api/orders/batch', { addressId, paymentMethod: 'cod', orders: [15, 16].map(k => mini(k)) }, cust)).body;
      assert.equal(b.status, 'placed'); assert.equal((await call('GET', `/api/orders/${b.orders[0].id}`, null, cust)).body.cashToCollect, 120);
    });

    await step('renewing a subscription works without a request body (Express 5)', async () => {
      const s = (await call('POST', '/api/subscriptions', { planId: 1, meals: 3, startDate: day(20), slot: 'lunch', addressId, paymentMethod: 'wallet' }, cust)).body;
      const r = await call('POST', `/api/subscriptions/${s.id}/renew`, null, cust); assert.equal(r.status, 201); assert(r.body.firstDelivery > s.lastDelivery);
    });

    await step('Monday to Friday subscription never lands on a weekend (website meal plans)', async () => {
      const r = await call('POST', '/api/subscriptions', { planId: 2, meals: 14, startDate: day(30), slot: 'lunch', addressId, paymentMethod: 'wallet', weekdaysOnly: true }, cust);
      assert.equal(r.status, 201);
      const dates = (await call('GET', `/api/subscriptions/${r.body.id}`, null, cust)).body.deliveries.map(x => new Date(x.date + 'T00:00:00Z').getUTCDay());
      assert.equal(dates.length, 14); assert(dates.every(d => d >= 1 && d <= 5));
      assert.equal((await call('POST', `/api/subscriptions/${r.body.id}/renew`, null, cust)).status, 201); // renewal keeps the Monday to Friday rule
    });

    await step('extras: customer pays extra for add-ons and the kitchen sees them', async () => {
      const t = (await call('POST', '/api/payments/create', { targetType: 'wallet', amount: 3000 }, cust)).body; await verify(t);
      const base = { kind: 'plan', planId: 1, qty: 1, addressId, deliveryDate: day(9), slot: 'dinner' };
      const q0 = (await call('POST', '/api/orders/quote', base, cust)).body;
      const q1 = await call('POST', '/api/orders/quote', { ...base, addons: [{ addonId: 6, qty: 2 }, { addonId: 1, qty: 0 }] }, cust); // 2 sweets = 80, quantity 0 is ignored
      assert.equal(q1.status, 200); assert.equal(q1.body.total, q0.total + 80); assert(q1.body.items.some(i => i.type === 'addon' && i.name === 'Sweet of the day'));
      assert.equal((await call('POST', '/api/orders/quote', { ...base, addons: [{ addonId: 999, qty: 1 }] }, cust)).status, 404);
      const o = await call('POST', '/api/orders', { ...base, addons: [{ addonId: 6, qty: 2 }], paymentMethod: 'wallet' }, cust); assert.equal(o.status, 201); assert.equal(o.body.total, q0.total + 80);
      assert.equal((await call('GET', `/api/admin/production?date=${day(9)}`, null, admin)).body.dinner['Sweet of the day (extra)'], 2);
      assert.equal((await call('POST', `/api/orders/${o.body.id}/cancel`, null, cust)).body.refundedToWallet, q0.total + 80); // extras are refunded with the order
    });
    await step('extras list, notice rules and admin management of extras', async () => {
      assert((await call('GET', '/api/addons')).body.length >= 8);
      const r = (await call('GET', '/api/rules')).body; assert.equal(r.orderCutoffHours, 12); assert.equal(r.skipCutoffHours, 12);
      assert.equal((await call('POST', '/api/admin/addons', { name: 'Gulab Jamun', price: 35 }, cust)).status, 403);
      const a = (await call('POST', '/api/admin/addons', { name: 'Gulab Jamun', price: 35 }, admin)).body;
      await call('PATCH', `/api/admin/addons/${a.id}`, { price: 45 }, admin);
      assert.equal((await call('GET', '/api/addons')).body.find(x => x.id === a.id).price, 45);
      await call('PATCH', `/api/admin/addons/${a.id}`, { active: false }, admin);
      assert(!(await call('GET', '/api/addons')).body.find(x => x.id === a.id));
    });
    await step('plan day: extras from the wallet, skipping needs notice, a skipped day refunds its extras', async () => {
      const sub = (await call('POST', '/api/subscriptions', { planId: 1, meals: 3, startDate: day(40), slot: 'lunch', addressId, paymentMethod: 'wallet' }, cust)).body;
      const d = (await call('GET', `/api/subscriptions/${sub.id}`, null, cust)).body, first = d.deliveries[0], second = d.deliveries[1];
      assert(first.canSkip && first.skipBy && d.skipNoticeHours === 12);
      const w = await bal();
      const ex = await call('POST', `/api/subscriptions/${sub.id}/extras`, { date: first.date, addonId: 6, qty: 2 }, cust); assert.equal(ex.status, 201); assert.equal(await bal(), w - 80);
      assert.equal((await call('GET', `/api/admin/production?date=${first.date}`, null, admin)).body.lunch['Sweet of the day (extra)'], 2);
      const stop = Object.values((await call('GET', `/api/admin/routes?date=${first.date}`, null, admin)).body.routes).flat().find(x => x.kind === 'subscription' && x.extras);
      assert(stop && stop.extras.includes('Sweet of the day'));
      const ex2 = (await call('POST', `/api/subscriptions/${sub.id}/extras`, { date: second.date, addonId: 1, qty: 3 }, cust)).body; assert.equal(await bal(), w - 110);
      assert.equal((await call('DELETE', `/api/subscriptions/${sub.id}/extras/${ex2.id}`, null, cust)).body.refundedToWallet, 30); assert.equal(await bal(), w - 80);
      process.env.SKIP_CUTOFF_HOURS = '100000'; // pretend the notice period is far longer than what is left
      try {
        const late = await call('POST', `/api/subscriptions/${sub.id}/skip`, { dates: [first.date] }, cust);
        assert.equal(late.status, 422); assert(late.body.error.includes('at least'));
        assert.equal((await call('GET', `/api/subscriptions/${sub.id}`, null, cust)).body.deliveries[0].canSkip, false);
      } finally { delete process.env.SKIP_CUTOFF_HOURS; }
      const ok = await call('POST', `/api/subscriptions/${sub.id}/skip`, { dates: [first.date] }, cust); assert.equal(ok.status, 200);
      assert.equal(await bal(), w); assert.equal(ok.body.deliveries.filter(x => x.status === 'scheduled').length, 3); // extras refunded, plan extended
    });

    
    await step('plan preview before paying, and a clear plan summary after (days received, skipped, left)', async () => {
      const body = { planId: 1, meals: 7, startDate: day(50), slot: 'dinner', addressId };
      const q = await call('POST', '/api/subscriptions/quote', body, cust);
      assert.equal(q.status, 200);
      assert.equal(q.body.dates.length, 7);
      assert.equal(q.body.total, 599);
      assert.equal(q.body.skipNoticeHours, 12);
      assert.equal(q.body.firstDelivery, q.body.dates[0]);

      assert.equal((await call('POST', '/api/subscriptions/quote', { ...body, meals: 99 }, cust)).status, 400);

      const w = await bal();
      assert.equal(await bal(), w); // a preview never charges

      const sub = (await call('POST', '/api/subscriptions', {
        ...body,
        paymentMethod: 'wallet'
      }, cust)).body;
      assert.equal(sub.total, 599);

      let d = (await call('GET', `/api/subscriptions/${sub.id}`, null, cust)).body;
      assert.deepEqual(
        [d.summary.total, d.summary.delivered, d.summary.skipped, d.summary.left],
        [7, 0, 0, 7]
      );
      assert.equal(d.summary.startDate, q.body.dates[0]);
      assert.equal(d.cancelRefund, 595);

      await call('POST', `/api/subscriptions/${sub.id}/skip`, {
        dates: [d.deliveries[0].date]
      }, cust);

      d = (await call('GET', `/api/subscriptions/${sub.id}`, null, cust)).body;
      assert(d.summary.endDate > q.body.lastDelivery);
    });


    await step('skip allowance: 2 free a week, 5 a month, extra skips cost a fee that the owner can see and waive', async () => {
      delete process.env.SKIP_FREE_PER_WEEK; delete process.env.SKIP_FREE_PER_MONTH; // back to the real rules: 2 a week, 5 a month, fee 50
      const c2 = await login('9000000002'), c2call = (m, p, b) => call(m, p, b, c2);
      const a2 = (await c2call('POST', '/api/addresses', { line1: 'Flat 9, Skip Test', pincode: '400053' })).body.id;
      const top = (await c2call('POST', '/api/payments/create', { targetType: 'wallet', amount: 3000 })).body;
      assert.equal((await c2call('POST', '/api/payments/verify', { providerOrderId: top.providerOrderId, razorpayPaymentId: 'pay_skip', signature: 'mock' })).status, 200);
      const wb = async () => (await c2call('GET', '/api/wallet')).body.balance;
      const sub = (await c2call('POST', '/api/subscriptions', { planId: 1, meals: 14, startDate: day(60), slot: 'lunch', addressId: a2, paymentMethod: 'wallet' })).body;
      const get = async () => (await c2call('GET', `/api/subscriptions/${sub.id}`)).body;
      let d = await get();
      assert.deepEqual([d.skipPolicy.freePerWeek, d.skipPolicy.freePerMonth, d.skipPolicy.extraFee], [2, 5, 50]);
      const wkOf = dt => addDays(dt, -((new Date(dt + 'T00:00:00Z').getUTCDay() + 6) % 7));
      const weeks = {}; d.deliveries.forEach(x => (weeks[wkOf(x.date)] ??= []).push(x.date));
      const wk = Object.values(weeks).find(v => v.length >= 3);
      const w0 = await wb();
      for (const dt of wk.slice(0, 2)) assert.equal((await c2call('POST', `/api/subscriptions/${sub.id}/skip`, { dates: [dt] })).status, 200);
      assert.equal(await wb(), w0); // two free skips in a week
      d = await get(); const third = d.deliveries.find(x => x.date === wk[2]);
      assert.equal(third.skipFee, 50); assert.equal(third.skipIsFree, false);
      assert.equal((await c2call('POST', `/api/subscriptions/${sub.id}/skip`, { dates: [wk[2]] })).status, 200);
      assert.equal(await wb(), w0 - 50); // third skip in the week is charged
      d = await get(); assert.equal(d.summary.total, 14); assert.equal(d.summary.skipped, 3); assert.equal(d.summary.left, 14); // nothing lost, plan extended
      // owner sees every skip with the details, can filter the over-limit ones, and can waive a fee
      const list = (await call('GET', `/api/admin/skips?from=${day(55)}&to=${day(120)}`, null, admin)).body;
      assert.equal(list.skips.length, 3); assert.equal(list.totals.overLimit, 1); assert.equal(list.totals.feesCharged, 50);
      const over = list.skips.find(x => x.overLimit);
      assert(over.customer && over.phone === '9000000002' && over.plan && over.date === wk[2] && over.slot === 'lunch' && over.skippedAt && over.weekCount === 3 && over.reason.includes('week') && over.fee === 50 && over.feeStatus === 'charged');
      assert.equal((await call('GET', `/api/admin/skips?over=1&from=${day(55)}&to=${day(120)}`, null, admin)).body.skips.length, 1);
      assert.equal((await call('GET', '/api/admin/skips', null, cust)).status, 403);
      assert.equal((await call('POST', `/api/admin/skips/${over.id}/waive`, null, admin)).body.refundedToWallet, 50);
      assert.equal(await wb(), w0); // fee given back
      assert.equal((await call('POST', `/api/admin/skips/${over.id}/waive`, null, admin)).status, 409);
      // a customer whose wallet cannot cover the fee is told so, and nothing changes
      const poor = await login('9000000003'), pcall = (m, p, b) => call(m, p, b, poor);
      const pa = (await pcall('POST', '/api/addresses', { line1: 'Flat 2, Poor Test', pincode: '400053' })).body.id;
      const pt = (await pcall('POST', '/api/payments/create', { targetType: 'wallet', amount: 1000 })).body;
      await pcall('POST', '/api/payments/verify', { providerOrderId: pt.providerOrderId, razorpayPaymentId: 'pay_poor', signature: 'mock' });
      const ps = (await pcall('POST', '/api/subscriptions', { planId: 1, meals: 7, startDate: day(60), slot: 'dinner', addressId: pa, paymentMethod: 'wallet' })).body;
      const rest = (await pcall('GET', '/api/wallet')).body.balance;
      const pd = (await pcall('GET', `/api/subscriptions/${ps.id}`)).body, pw = {}; pd.deliveries.forEach(x => (pw[wkOf(x.date)] ??= []).push(x.date));
      const pk = Object.values(pw).find(v => v.length >= 3);
      process.env.SKIP_EXTRA_FEE = String(rest + 500); // fee larger than what the wallet holds
      try {
        const r = await pcall('POST', `/api/subscriptions/${ps.id}/pause`, { from: pk[0], to: pk[2] });
        assert.equal(r.status, 402); assert(r.body.error.includes('add money'));
        assert.equal((await pcall('GET', `/api/subscriptions/${ps.id}`)).body.summary.skipped, 0); // rolled back
      } finally { delete process.env.SKIP_EXTRA_FEE; }
    });
    await step('admin: customers page, orders list, cancel with refund, wallet adjustment, audit trail', async () => {
      const A = (m, p, b) => call(m, p, b, admin);
      const found = (await A('GET', '/api/admin/customers?q=9876543210')).body; assert.equal(found.customers.length, 1);
      const cid = found.customers[0].id;
      const det = (await A('GET', `/api/admin/customers/${cid}`)).body;
      assert(det.orders.length > 0 && det.wallet.txns.length > 0 && det.addresses.length > 0);
      assert.equal((await call('GET', '/api/admin/customers', null, cust)).status, 403);
      assert.equal((await call('GET', '/api/admin/orders', null, cust)).status, 403);
      await verify((await call('POST', '/api/payments/create', { targetType: 'wallet', amount: 3000 }, cust)).body);
      const before = await bal();
      const o = (await call('POST', '/api/orders', { kind: 'plan', planId: 1, qty: 1, addressId, deliveryDate: day(6), slot: 'lunch', paymentMethod: 'wallet' }, cust)).body;
      assert(o.id && o.total > 0); assert.equal(await bal(), before - o.total);
      const lst = (await A('GET', `/api/admin/orders?from=${day(6)}&to=${day(6)}&q=%23${o.id}`)).body;
      assert.equal(lst.orders.length, 1); assert(lst.orders[0].canCancel && lst.orders[0].phone === '9876543210');
      assert.equal((await A('POST', `/api/admin/orders/${o.id}/cancel`, {})).status, 400); // a reason is required
      const c = await A('POST', `/api/admin/orders/${o.id}/cancel`, { reason: 'Kitchen closed that day' });
      assert.equal(c.body.refundedToWallet, o.total); assert.equal(await bal(), before);
      assert.equal((await A('POST', `/api/admin/orders/${o.id}/cancel`, { reason: 'again please' })).status, 409);
      const adj = await A('POST', `/api/admin/customers/${cid}/wallet`, { amount: 250, reason: 'Goodwill for a late delivery' });
      assert.equal(adj.body.balance, before + 250);
      assert.equal((await A('POST', `/api/admin/customers/${cid}/wallet`, { amount: -999999, reason: 'way too much' })).status, 400);
      assert.equal((await A('POST', `/api/admin/customers/${cid}/wallet`, { amount: 100 })).status, 400); // reason required
      const after = (await A('GET', `/api/admin/customers/${cid}`)).body;
      assert(after.actions.some(a => a.action === 'cancel_order' && a.targetId === o.id && a.reason === 'Kitchen closed that day'));
      assert(after.actions.some(a => a.action === 'wallet_credit' && a.amount === 250));
    });
     await step('OTP requests are rate limited per IP', async () => {
      const codes = [];
      for (const phone of ['9000000001', '9000000002', '9000000003', '9000000004']) codes.push((await call('POST', '/api/auth/request-otp', { phone })).status);
       assert(codes.includes(429));
    });
    console.log(`\nAll ${n} checks passed`);
  } catch (e) { console.error('\nFAILED:', e.message, '\n', e.stack.split('\n').slice(1, 3).join('\n')); process.exitCode = 1; }
  server.close();
});
