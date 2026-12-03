const router = require('express').Router();
const db = require('../db');
const { requireAdmin } = require('../auth');
const { need, isDate, isSlot, todayIST, addDays, skipRules } = require('../util');
const { logAction, cleanReason } = require('../audit');
const wallet = require('../wallet');
const { setStatus } = require('../orderflow');

router.use('/admin', requireAdmin);

const FLOW = ['placed', 'preparing', 'packed', 'out_for_delivery', 'delivered'];
const LIVE_ORDER = "o.status NOT IN ('cancelled','pending_payment')";
const LIVE_SUB = "sd.status NOT IN ('skipped','cancelled') AND s.payment_status='paid'";

// What the kitchen must cook for a date: totals per slot, plans and single dishes
router.get('/admin/production', (req, res) => {
  const date = req.query.date || todayIST();
  need(isDate(date), 400, 'date must be YYYY-MM-DD');
  const result = { date, lunch: {}, dinner: {} };
  const add = (slot, key, qty) => { result[slot][key] = (result[slot][key] || 0) + qty; };
  db.prepare(`SELECT o.slot, oi.name, oi.item_type, SUM(oi.qty) qty FROM orders o JOIN order_items oi ON oi.order_id=o.id
    WHERE o.delivery_date=? AND ${LIVE_ORDER} GROUP BY o.slot, oi.name, oi.item_type`).all(date)
    .forEach(r => add(r.slot, r.item_type === 'plan' ? `${r.name} (plan)` : r.item_type === 'addon' ? `${r.name} (extra)` : r.name, r.qty));
  db.prepare(`SELECT s.slot, de.name, SUM(de.qty) qty FROM delivery_extras de JOIN subscription_deliveries sd ON sd.id=de.delivery_id
    JOIN subscriptions s ON s.id=sd.subscription_id WHERE sd.date=? AND de.status='active' AND ${LIVE_SUB} GROUP BY s.slot, de.name`).all(date)
    .forEach(r => add(r.slot, `${r.name} (extra)`, r.qty));
  db.prepare(`SELECT s.slot, p.name, COUNT(*) qty FROM subscription_deliveries sd JOIN subscriptions s ON s.id=sd.subscription_id
    JOIN plans p ON p.id=s.plan_id WHERE sd.date=? AND ${LIVE_SUB} GROUP BY s.slot, p.name`).all(date)
    .forEach(r => add(r.slot, `${r.name} (plan)`, r.qty));
  res.json(result);
});

// Delivery run sheet grouped by pincode / area
router.get('/admin/routes', (req, res) => {
  const date = req.query.date || todayIST();
  need(isDate(date), 400, 'date must be YYYY-MM-DD');
  const stops = [
    ...db.prepare(`SELECT 'order' kind, o.id ref, o.slot, o.status, o.payment_method,
      CASE WHEN o.payment_method='cod' AND o.payment_status='cod_pending' THEN o.total ELSE 0 END cash_to_collect, u.name customer, u.phone, a.line1, a.landmark, a.pincode, z.area,
      (SELECT GROUP_CONCAT(qty||' x '||name, ', ') FROM order_items WHERE order_id=o.id) what
      FROM orders o JOIN users u ON u.id=o.user_id JOIN addresses a ON a.id=o.address_id JOIN delivery_zones z ON z.pincode=a.pincode
      WHERE o.delivery_date=? AND ${LIVE_ORDER}`).all(date),
    ...db.prepare(`SELECT 'subscription' kind, sd.id ref, s.slot, sd.status, u.name customer, u.phone, a.line1, a.landmark, a.pincode, z.area, p.name what,
      (SELECT GROUP_CONCAT(qty||' x '||name, ', ') FROM delivery_extras WHERE delivery_id=sd.id AND status='active') extras
      FROM subscription_deliveries sd JOIN subscriptions s ON s.id=sd.subscription_id JOIN users u ON u.id=s.user_id
      JOIN addresses a ON a.id=s.address_id JOIN delivery_zones z ON z.pincode=a.pincode JOIN plans p ON p.id=s.plan_id
      WHERE sd.date=? AND ${LIVE_SUB}`).all(date),
  ].sort((a, b) => a.slot.localeCompare(b.slot) || a.pincode.localeCompare(b.pincode));
  const grouped = {};
  for (const s of stops) ((grouped[`${s.slot}: ${s.area} (${s.pincode})`] ||= []).push(s));
  res.json({ date, totalStops: stops.length, routes: grouped });
});

// Move one order / one subscription delivery along the status flow
router.patch('/admin/orders/:id/status', (req, res) => {
  const { status } = req.body;
  need(FLOW.includes(status), 400, `status must be one of ${FLOW.join(', ')}`);
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  need(o && o.status !== 'cancelled' && o.status !== 'pending_payment', 409, 'Order is not active');
  need(o.status !== 'delivered', 409, 'Order is already delivered');
  db.transaction(() => setStatus(o.id, status))();
  res.json({ ok: true });
});
router.patch('/admin/deliveries/:id/status', (req, res) => {
  const { status } = req.body;
  need(FLOW.slice(1).includes(status), 400, `status must be one of ${FLOW.slice(1).join(', ')}`);
  const r = db.prepare("UPDATE subscription_deliveries SET status=?, updated_at=datetime('now') WHERE id=? AND status NOT IN ('skipped','cancelled')")
    .run(status, req.params.id);
  need(r.changes, 404, 'Delivery not found or not active');
  res.json({ ok: true });
});
// Kitchen shortcut: mark every active order and delivery of a date and slot at once
router.post('/admin/status-bulk', (req, res) => {
  const { date, slot, status } = req.body;
  need(isDate(date) && isSlot(slot) && FLOW.slice(1).includes(status), 400, 'date, slot and status are required');
  db.transaction(() => {
    const ids = db.prepare(`SELECT o.id FROM orders o WHERE o.delivery_date=? AND o.slot=? AND ${LIVE_ORDER} AND o.status!='delivered'`).all(date, slot);
    ids.forEach(({ id }) => setStatus(id, status));
    db.prepare(`UPDATE subscription_deliveries SET status=?, updated_at=datetime('now') WHERE date=? AND status NOT IN ('skipped','cancelled','delivered')
      AND subscription_id IN (SELECT id FROM subscriptions WHERE slot=? AND payment_status='paid')`).run(status, date, slot);
  })();
  res.json({ ok: true });
});

// Daily menu: set what is cooked on a date and slot. dishIds: [] clears it (then any dish can be ordered).
router.put('/admin/menu/:date', (req, res) => {
  const { slot, dishIds } = req.body;
  need(isDate(req.params.date) && isSlot(slot), 400, 'A date (YYYY-MM-DD) and slot (lunch or dinner) are required');
  need(Array.isArray(dishIds) && dishIds.length <= 60, 400, 'dishIds must be a list of dish ids');
  const ids = [...new Set(dishIds)];
  db.transaction(() => {
    ids.forEach(id => need(Number.isInteger(id) && db.prepare('SELECT 1 FROM dishes WHERE id=?').get(id), 404, `Dish ${id} not found`));
    db.prepare('DELETE FROM daily_menu WHERE date=? AND slot=?').run(req.params.date, slot);
    ids.forEach(id => db.prepare('INSERT INTO daily_menu (date,slot,dish_id) VALUES (?,?,?)').run(req.params.date, slot, id));
  })();
  res.json({ ok: true, dishes: ids.length });
});

// Menu management
router.post('/admin/dishes', (req, res) => {
  const d = req.body;
  need(d.name && d.category && Number.isInteger(d.price) && d.price > 0, 400, 'name, category and a whole-number price are required');
  const id = db.prepare('INSERT INTO dishes (name,category,price,calories,protein,carbs,fat,jain,no_onion_garlic) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(d.name, d.category, d.price, d.calories || 0, d.protein || 0, d.carbs || 0, d.fat || 0, d.jain ? 1 : 0, d.noOnionGarlic ? 1 : 0).lastInsertRowid;
  res.status(201).json({ id });
});
router.patch('/admin/dishes/:id', (req, res) => {
  const map = { name: 'name', category: 'category', price: 'price', calories: 'calories', protein: 'protein', carbs: 'carbs', fat: 'fat',
    jain: 'jain', noOnionGarlic: 'no_onion_garlic', available: 'available' };
  const sets = [], args = [];
  for (const [k, col] of Object.entries(map)) if (k in req.body) { sets.push(`${col}=?`); args.push(typeof req.body[k] === 'boolean' ? +req.body[k] : req.body[k]); }
  need(sets.length, 400, 'Nothing to update');
  const r = db.prepare(`UPDATE dishes SET ${sets.join(',')} WHERE id=?`).run(...args, req.params.id);
  need(r.changes, 404, 'Dish not found');
  res.json({ ok: true });
});

// ---- Skipped meals: every day a plan customer skipped, how many that week/month, and any fee ----
// ?from=&to= filter by the day that was skipped (default: this month onwards); ?over=1 shows only skips beyond the free allowance
router.get('/admin/skips', (req, res) => {
  const today = todayIST(), from = req.query.from || `${today.slice(0, 7)}-01`, to = req.query.to || addDays(today, 90);
  need(isDate(from) && isDate(to) && from <= to, 400, 'from and to must be YYYY-MM-DD dates');
  const rows = db.prepare(`SELECT k.id, k.date, k.slot, k.week_count, k.month_count, k.over_limit, k.over_reason, k.fee, k.fee_status, k.created_at,
      k.user_id, u.name customer, u.phone, p.name plan, z.area, k.subscription_id
    FROM skip_log k JOIN users u ON u.id=k.user_id JOIN subscriptions s ON s.id=k.subscription_id JOIN plans p ON p.id=s.plan_id
    JOIN addresses a ON a.id=s.address_id LEFT JOIN delivery_zones z ON z.pincode=a.pincode
    WHERE k.date BETWEEN ? AND ? ${req.query.over ? 'AND k.over_limit=1' : ''} ORDER BY k.date DESC, k.id DESC`).all(from, to)
    .map(r => ({ id: r.id, customer: r.customer, phone: r.phone, userId: r.user_id, plan: r.plan, area: r.area, subscriptionId: r.subscription_id,
      date: r.date, slot: r.slot, skippedAt: r.created_at.replace(' ', 'T') + 'Z', weekCount: r.week_count, monthCount: r.month_count,
      overLimit: !!r.over_limit, reason: r.over_reason, fee: r.fee, feeStatus: r.fee_status }));
  const byCustomer = {};
  rows.forEach(r => {
    const c = byCustomer[r.userId + r.slot] ??= { userId: r.userId, customer: r.customer, phone: r.phone, slot: r.slot, skips: 0, overLimit: 0, feesCharged: 0 };
    c.skips++; if (r.overLimit) c.overLimit++; if (r.feeStatus === 'charged') c.feesCharged += r.fee;
  });
  const rules = skipRules();
  res.json({ from, to, rules: { freePerWeek: rules.perWeek, freePerMonth: rules.perMonth, extraFee: rules.fee },
    totals: { skips: rows.length, overLimit: rows.filter(r => r.overLimit).length,
      feesCharged: rows.filter(r => r.feeStatus === 'charged').reduce((a, r) => a + r.fee, 0), feesWaived: rows.filter(r => r.feeStatus === 'waived').reduce((a, r) => a + r.fee, 0) },
    customers: Object.values(byCustomer).sort((a, b) => b.skips - a.skips), skips: rows });
});
// Owner decides to give the fee back (credited to the customer's wallet)
router.post('/admin/skips/:id/waive', (req, res) => {
  const k = db.prepare('SELECT * FROM skip_log WHERE id=?').get(req.params.id);
  need(k, 404, 'Skip not found');
  need(k.fee_status === 'charged', 409, 'There is no charged fee on this skip');
  db.transaction(() => {
    wallet.credit(k.user_id, k.fee, 'refund', `skip:${k.id}`);
    db.prepare("UPDATE skip_log SET fee_status='waived' WHERE id=?").run(k.id);
  })();
  res.json({ ok: true, refundedToWallet: k.fee });
});
// Charge the fee now for an over-limit skip that has no fee yet (for example when SKIP_EXTRA_FEE was 0 at the time)
router.post('/admin/skips/:id/charge', (req, res) => {
  const k = db.prepare('SELECT * FROM skip_log WHERE id=?').get(req.params.id);
  need(k, 404, 'Skip not found');
  need(k.over_limit && k.fee_status === 'none', 409, 'Only over-limit skips with no fee yet can be charged');
  const fee = req.body.amount === undefined ? skipRules().fee : req.body.amount;
  need(Number.isInteger(fee) && fee > 0 && fee <= 5000, 400, 'Give a whole-number fee greater than zero (set SKIP_EXTRA_FEE or send amount)');
  need(wallet.balance(k.user_id) >= fee, 402, `The customer's wallet has only ₹${wallet.balance(k.user_id)}`);
  db.transaction(() => {
    wallet.debit(k.user_id, fee, 'skip_fee', `skip:${k.id}`);
    db.prepare("UPDATE skip_log SET fee=?, fee_status='charged' WHERE id=?").run(fee, k.id);
  })();
  res.json({ ok: true, charged: fee });
});

// ---- Customers: find anyone by phone or name, then see everything about them in one place ----
const iso = t => (t ? t.replace(' ', 'T') + 'Z' : null);
router.get('/admin/customers', (req, res) => {
  const q = String(req.query.q ?? '').trim().slice(0, 40), like = `%${q}%`, month = todayIST().slice(0, 7);
  const rows = db.prepare(`SELECT u.id, u.name, u.phone, u.email, u.created_at,
      (SELECT COALESCE(SUM(amount),0) FROM wallet_txns w WHERE w.user_id=u.id) wallet,
      (SELECT COUNT(*) FROM orders o WHERE o.user_id=u.id AND o.status NOT IN ('cancelled','pending_payment')) orders,
      (SELECT COUNT(*) FROM subscriptions s WHERE s.user_id=u.id AND s.status='active' AND s.payment_status='paid') active_plans,
      (SELECT COUNT(*) FROM skip_log k WHERE k.user_id=u.id AND k.month=?) skips_month,
      (SELECT MAX(o.created_at) FROM orders o WHERE o.user_id=u.id) last_order
    FROM users u WHERE u.role='customer' AND (?='' OR u.phone LIKE ? OR COALESCE(u.name,'') LIKE ?)
    ORDER BY COALESCE(last_order, u.created_at) DESC LIMIT 200`).all(month, q, like, like);
  res.json({ total: db.prepare("SELECT COUNT(*) n FROM users WHERE role='customer'").get().n,
    customers: rows.map(r => ({ id: r.id, name: r.name, phone: r.phone, email: r.email, joined: iso(r.created_at), wallet: r.wallet, orders: r.orders,
      activePlans: r.active_plans, skipsThisMonth: r.skips_month, lastOrder: iso(r.last_order) })) });
});

router.get('/admin/customers/:id', (req, res) => {
  const u = db.prepare("SELECT id,name,phone,email,created_at FROM users WHERE id=? AND role='customer'").get(req.params.id);
  need(u, 404, 'Customer not found');
  const orders = db.prepare(`SELECT o.id, o.delivery_date, o.slot, o.total, o.status, o.payment_method, o.payment_status, o.created_at,
      (SELECT group_concat(name || ' x' || qty, ', ') FROM order_items WHERE order_id=o.id) items
    FROM orders o WHERE o.user_id=? ORDER BY o.id DESC LIMIT 30`).all(u.id)
    .map(o => ({ id: o.id, date: o.delivery_date, slot: o.slot, total: o.total, status: o.status, paymentMethod: o.payment_method, paymentStatus: o.payment_status,
      items: o.items, placedAt: iso(o.created_at), canCancel: !['delivered', 'cancelled'].includes(o.status) }));
  const cnt = st => `(SELECT COUNT(*) FROM subscription_deliveries d WHERE d.subscription_id=s.id AND d.status='${st}')`;
  const plans = db.prepare(`SELECT s.id, s.slot, s.meals, s.total, s.status, s.payment_status, s.created_at, p.name plan,
      ${cnt('delivered')} delivered, ${cnt('scheduled')} scheduled, ${cnt('skipped')} skipped,
      (SELECT MIN(date) FROM subscription_deliveries d WHERE d.subscription_id=s.id AND d.status='scheduled') next_date
    FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.user_id=? ORDER BY s.id DESC LIMIT 20`).all(u.id)
    .map(p => ({ id: p.id, plan: p.plan, slot: p.slot, meals: p.meals, total: p.total, status: p.status, paymentStatus: p.payment_status, delivered: p.delivered,
      scheduled: p.scheduled, skipped: p.skipped, nextDate: p.next_date, startedAt: iso(p.created_at), canCancel: p.status !== 'cancelled' }));
  const addresses = db.prepare(`SELECT a.id, a.label, a.line1, a.landmark, a.pincode, z.area FROM addresses a LEFT JOIN delivery_zones z ON z.pincode=a.pincode
    WHERE a.user_id=? AND a.is_deleted=0`).all(u.id);
  const txns = db.prepare('SELECT id, amount, reason, ref, created_at FROM wallet_txns WHERE user_id=? ORDER BY id DESC LIMIT 30').all(u.id)
    .map(t => ({ id: t.id, amount: t.amount, reason: t.reason, ref: t.ref, at: iso(t.created_at) }));
  const month = todayIST().slice(0, 7), k = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(over_limit),0) over FROM skip_log WHERE user_id=?').get(u.id);
  const actions = db.prepare(`SELECT a.id, a.action, a.target_type, a.target_id, a.amount, a.reason, a.created_at, x.name admin
    FROM admin_actions a LEFT JOIN users x ON x.id=a.admin_id WHERE a.user_id=? ORDER BY a.id DESC LIMIT 20`).all(u.id)
    .map(a => ({ id: a.id, action: a.action, targetType: a.target_type, targetId: a.target_id, amount: a.amount, reason: a.reason, admin: a.admin, at: iso(a.created_at) }));
  res.json({ customer: { id: u.id, name: u.name, phone: u.phone, email: u.email, joined: iso(u.created_at) },
    wallet: { balance: wallet.balance(u.id), txns }, addresses, orders, plans,
    skips: { total: k.n, overLimit: k.over, thisMonth: db.prepare('SELECT COUNT(*) n FROM skip_log WHERE user_id=? AND month=?').get(u.id, month).n }, actions });
});

// Give money back or take money off a customer's wallet by hand (always with a reason, always logged)
router.post('/admin/customers/:id/wallet', (req, res) => {
  const u = db.prepare("SELECT id FROM users WHERE id=? AND role='customer'").get(req.params.id);
  need(u, 404, 'Customer not found');
  const amount = req.body.amount;
  need(Number.isInteger(amount) && amount !== 0 && Math.abs(amount) <= 20000, 400, 'Give a whole-number amount other than zero (up to ₹20,000); use a minus sign to take money off');
  const reason = cleanReason(req.body.reason);
  db.transaction(() => {
    if (amount > 0) wallet.credit(u.id, amount, 'admin_credit', `admin:${req.user.id}`);
    else {
      need(wallet.balance(u.id) >= -amount, 402, `The wallet has only ₹${wallet.balance(u.id)}`);
      wallet.debit(u.id, -amount, 'admin_debit', `admin:${req.user.id}`);
    }
    logAction(req.user.id, amount > 0 ? 'wallet_credit' : 'wallet_debit', 'wallet', u.id, u.id, amount, reason);
  })();
  res.json({ ok: true, balance: wallet.balance(u.id) });
});

// ---- Orders list: every single order, with filters (?from= &to= by delivery day, ?status= ?payment= ?q= phone, name or order number) ----
router.get('/admin/orders', (req, res) => {
  const today = todayIST(), from = req.query.from || addDays(today, -7), to = req.query.to || addDays(today, 14);
  need(isDate(from) && isDate(to) && from <= to, 400, 'from and to must be YYYY-MM-DD dates');
  const where = ['o.delivery_date BETWEEN ? AND ?'], args = [from, to];
  const status = String(req.query.status || ''), payment = String(req.query.payment || ''), q = String(req.query.q || '').trim().slice(0, 40);
  if (status) { where.push('o.status=?'); args.push(status); }
  if (payment) { where.push('o.payment_method=?'); args.push(payment); }
  if (q) { where.push("(u.phone LIKE ? OR COALESCE(u.name,'') LIKE ? OR CAST(o.id AS TEXT)=?)"); args.push(`%${q}%`, `%${q}%`, q.replace(/^#/, '')); }
  const rows = db.prepare(`SELECT o.id, o.delivery_date, o.slot, o.total, o.status, o.payment_method, o.payment_status, o.created_at, o.user_id, u.name customer, u.phone, z.area,
      (SELECT group_concat(name || ' x' || qty, ', ') FROM order_items WHERE order_id=o.id) items
    FROM orders o JOIN users u ON u.id=o.user_id JOIN addresses a ON a.id=o.address_id LEFT JOIN delivery_zones z ON z.pincode=a.pincode
    WHERE ${where.join(' AND ')} ORDER BY o.delivery_date DESC, o.id DESC LIMIT 300`).all(...args)
    .map(o => ({ id: o.id, userId: o.user_id, customer: o.customer, phone: o.phone, area: o.area, date: o.delivery_date, slot: o.slot, items: o.items, total: o.total,
      status: o.status, paymentMethod: o.payment_method, paymentStatus: o.payment_status, placedAt: iso(o.created_at), canCancel: !['delivered', 'cancelled'].includes(o.status) }));
  const live = rows.filter(r => r.status !== 'cancelled' && r.status !== 'pending_payment');
  res.json({ from, to, totals: { orders: rows.length, cancelled: rows.filter(r => r.status === 'cancelled').length, value: live.reduce((a, r) => a + r.total, 0) }, orders: rows });
});

// Cancel any order that is not delivered yet, whatever the cutoff. A paid order is refunded to the wallet unless the owner says refund:false.
router.post('/admin/orders/:id/cancel', (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  need(o, 404, 'Order not found');
  need(!['delivered', 'cancelled'].includes(o.status), 409, 'This order is already delivered or cancelled');
  const reason = cleanReason(req.body.reason), refund = req.body.refund !== false;
  let refunded = 0;
  db.transaction(() => {
    db.prepare("UPDATE orders SET status='cancelled' WHERE id=?").run(o.id);
    db.prepare("INSERT INTO order_status_history (order_id,status) VALUES (?,'cancelled')").run(o.id);
    if (o.payment_status === 'paid' && refund) {
      wallet.credit(o.user_id, o.total, 'refund', `order:${o.id}`);
      db.prepare("UPDATE orders SET payment_status='refunded' WHERE id=?").run(o.id);
      refunded = o.total;
    } else if (o.payment_status !== 'paid') db.prepare("UPDATE orders SET payment_status='cancelled' WHERE id=?").run(o.id); // nothing was paid
    logAction(req.user.id, 'cancel_order', 'order', o.id, o.user_id, refunded, reason);
  })();
  res.json({ ok: true, refundedToWallet: refunded });
});

// Extras (add-ons) customers can buy on top of a meal
router.get('/admin/addons', (_req, res) => res.json(db.prepare('SELECT * FROM addons ORDER BY id').all()));
router.post('/admin/addons', (req, res) => {
  const { name, price } = req.body;
  need(name && Number.isInteger(price) && price > 0, 400, 'name and a whole-number price are required');
  res.status(201).json({ id: Number(db.prepare('INSERT INTO addons (name,price) VALUES (?,?)').run(String(name).trim(), price).lastInsertRowid) });
});
router.patch('/admin/addons/:id', (req, res) => {
  const sets = [], args = [];
  if ('name' in req.body) { sets.push('name=?'); args.push(String(req.body.name).trim()); }
  if ('price' in req.body) { need(Number.isInteger(req.body.price) && req.body.price > 0, 400, 'price must be a whole number'); sets.push('price=?'); args.push(req.body.price); }
  if ('active' in req.body) { sets.push('active=?'); args.push(req.body.active ? 1 : 0); }
  need(sets.length, 400, 'Nothing to update');
  need(db.prepare(`UPDATE addons SET ${sets.join(',')} WHERE id=?`).run(...args, req.params.id).changes, 404, 'Extra not found');
  res.json({ ok: true });
});

// Delivery zones
router.put('/admin/zones/:pincode', (req, res) => {
  const { area, deliveryCharge, active } = req.body;
  need(area && Number.isInteger(deliveryCharge), 400, 'area and deliveryCharge are required');
  db.prepare(`INSERT INTO delivery_zones (pincode,area,delivery_charge,active) VALUES (?,?,?,?)
    ON CONFLICT(pincode) DO UPDATE SET area=excluded.area, delivery_charge=excluded.delivery_charge, active=excluded.active`)
    .run(req.params.pincode, area, deliveryCharge, active === false ? 0 : 1);
  res.json({ ok: true });
});

// Manual wallet credit (goodwill, promo)
router.post('/admin/wallet/credit', (req, res) => {
  const { userId, amount, note } = req.body;
  need(Number.isInteger(amount) && amount > 0 && db.prepare('SELECT 1 FROM users WHERE id=?').get(userId), 400, 'userId and a positive amount are required');
  wallet.credit(userId, amount, 'admin_credit', note || null);
  res.json({ ok: true });
});

// Quick numbers for a dashboard
router.get('/admin/summary', (_req, res) => {
  const today = todayIST();
  const q = (sql, ...a) => db.prepare(sql).get(...a);
  res.json({
    customers: q("SELECT COUNT(*) c FROM users WHERE role='customer'").c,
    ordersToday: q(`SELECT COUNT(*) c FROM orders o WHERE o.delivery_date=? AND ${LIVE_ORDER}`, today).c,
    activeSubscriptions: q("SELECT COUNT(*) c FROM subscriptions WHERE status='active'").c,
    mealsToday: q(`SELECT COUNT(*) c FROM subscription_deliveries sd JOIN subscriptions s ON s.id=sd.subscription_id WHERE sd.date=? AND ${LIVE_SUB}`, today).c,
    cashToCollect: q("SELECT COALESCE(SUM(total),0) t FROM orders WHERE payment_method='cod' AND payment_status='cod_pending' AND status!='cancelled'").t,
    revenue: q("SELECT COALESCE(SUM(total),0) t FROM orders WHERE payment_status='paid'").t
      + q("SELECT COALESCE(SUM(total),0) t FROM subscriptions WHERE payment_status='paid'").t,
    skippedToday: q('SELECT COUNT(*) c FROM skip_log WHERE date=?', today).c, // plan meals the kitchen does not need to cook today
    skipFees: q("SELECT COALESCE(SUM(fee),0) t FROM skip_log WHERE fee_status='charged'").t, // fees charged for skips over the free allowance
  });
});

module.exports = router;


// ---- Inventory: stock levels and low-stock monitoring ----
router.get('/admin/inventory', (_req, res) => {
  const items = db.prepare('SELECT id,name,unit,quantity,reorder_level,updated_at updatedAt FROM inventory_items ORDER BY name').all();
  res.json({ items, lowStock: items.filter(x => x.quantity <= x.reorder_level).length });
});
router.post('/admin/inventory', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 100), unit = String(req.body.unit || 'kg').trim().slice(0, 20);
  const quantity = Number(req.body.quantity), reorder = Number(req.body.reorderLevel);
  need(name && unit && Number.isFinite(quantity) && quantity >= 0 && Number.isFinite(reorder) && reorder >= 0, 400, 'Give an item name, unit and valid stock levels');
  const id = db.prepare('INSERT INTO inventory_items (name,unit,quantity,reorder_level) VALUES (?,?,?,?)').run(name, unit, quantity, reorder).lastInsertRowid;
  res.status(201).json({ id });
});
router.patch('/admin/inventory/:id', (req, res) => {
  const fields = { name: 'name', unit: 'unit', quantity: 'quantity', reorderLevel: 'reorder_level' }, sets = [], args = [];
  for (const [key, col] of Object.entries(fields)) if (key in req.body) { sets.push(`${col}=?`); args.push(req.body[key]); }
  need(sets.length, 400, 'Nothing to update');
  if ('quantity' in req.body) need(Number.isFinite(Number(req.body.quantity)) && Number(req.body.quantity) >= 0, 400, 'Quantity must be zero or more');
  if ('reorderLevel' in req.body) need(Number.isFinite(Number(req.body.reorderLevel)) && Number(req.body.reorderLevel) >= 0, 400, 'Reorder level must be zero or more');
  sets.push("updated_at=datetime('now')");
  const result = db.prepare(`UPDATE inventory_items SET ${sets.join(',')} WHERE id=?`).run(...args, req.params.id);
  need(result.changes, 404, 'Inventory item not found'); res.json({ ok: true });
});
router.delete('/admin/inventory/:id', (req, res) => {
  const result = db.prepare('DELETE FROM inventory_items WHERE id=?').run(req.params.id);
  need(result.changes, 404, 'Inventory item not found'); res.json({ ok: true });
});
