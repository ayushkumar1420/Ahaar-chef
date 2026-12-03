const router = require('express').Router();
const db = require('../db');
const { requireAuth } = require('../auth');
const { need, isDate, isSlot, beforeCutoff, todayIST } = require('../util');
const { calculateMeal } = require('./catalog');
const wallet = require('../wallet');

const METHODS = ['wallet', 'online', 'cod'];
const freeAbove = () => Number(process.env.FREE_DELIVERY_ABOVE || 500);
const codMax = () => Number(process.env.COD_MAX || 1000);

const checkMethod = m => need(METHODS.includes(m), 400, "paymentMethod must be 'wallet', 'online' or 'cod'");
const checkCod = (method, q) => {
  if (method === 'cod') need(q.total <= codMax(), 422, `Cash on delivery is only for orders up to ₹${codMax()}. Please pay online or from your wallet`);
};

// Extras the customer adds to a meal and pays for: [{ addonId, qty }]
function addonLines(list) {
  if (list == null) return [];
  need(Array.isArray(list) && list.length <= 10, 400, 'Invalid extras');
  const get = db.prepare('SELECT * FROM addons WHERE id=? AND active=1');
  return list.filter(x => Number(x?.qty ?? 1) > 0).map(x => {
    const qty = Number(x?.qty ?? 1);
    need(Number.isInteger(qty) && qty <= 10, 400, 'Extras quantity must be 1 to 10');
    const a = get.get(x?.addonId ?? -1);
    need(a, 404, 'That extra is not available');
    return { ...a, qty };
  });
}

// Works out items, delivery charge and total. Used by quotes, single orders and the multi-date cart.
function buildQuote(user, b) {
  need(b && typeof b === 'object', 400, 'Invalid order');
  need(isDate(b.deliveryDate) && b.deliveryDate >= todayIST(), 400, 'Choose a valid delivery date');
  need(isSlot(b.slot), 400, "slot must be 'lunch' or 'dinner'");
  need(beforeCutoff(b.deliveryDate, b.slot), 422, `Orders for this slot close ${process.env.CUTOFF_HOURS || 12} hours before delivery`);
  const addr = db.prepare(`SELECT a.*, z.delivery_charge, z.active FROM addresses a JOIN delivery_zones z ON z.pincode=a.pincode
    WHERE a.id=? AND a.user_id=? AND a.is_deleted=0`).get(b.addressId ?? -1, user.id);
  need(addr && addr.active, 422, 'Choose a saved address inside our delivery area');

  let items = [], subtotal = 0, nutrition = null;
  if (b.kind === 'plan') {
    const plan = db.prepare('SELECT * FROM plans WHERE id=? AND active=1').get(b.planId ?? -1);
    need(plan, 404, 'Plan not found');
    const qty = Number(b.qty ?? 1);
    need(Number.isInteger(qty) && qty >= 1 && qty <= 20, 400, 'Quantity must be 1-20');
    items = [{ type: 'plan', refId: plan.id, name: plan.name, qty, unitPrice: plan.price }];
    subtotal = plan.price * qty;
  } else if (b.kind === 'custom') {
    const m = calculateMeal(b.items, { date: b.deliveryDate, slot: b.slot });
    items = m.items.map(i => ({ type: 'dish', refId: i.dishId, name: i.name, qty: i.qty, unitPrice: i.unitPrice }));
    subtotal = m.subtotal;
    nutrition = { calories: m.calories, protein: m.protein, carbs: m.carbs, fat: m.fat };
  } else need(false, 400, "kind must be 'plan' or 'custom'");
  for (const a of addonLines(b.addons)) { // extras are charged on top of the meal
    items.push({ type: 'addon', refId: a.id, name: a.name, qty: a.qty, unitPrice: a.price });
    subtotal += a.price * a.qty;
  }

  const deliveryCharge = subtotal >= freeAbove() ? 0 : addr.delivery_charge;
  return { items, subtotal, deliveryCharge, total: subtotal + deliveryCharge, nutrition, addressId: addr.id };
}

// wallet: paid now. cod: placed, cash collected at the door. online: waits for payment.
function insertOrder(userId, q, o, method, batchId) {
  const status = method === 'online' ? 'pending_payment' : 'placed';
  const payStatus = method === 'wallet' ? 'paid' : method === 'cod' ? 'cod_pending' : 'pending';
  const id = db.prepare(`INSERT INTO orders (user_id,address_id,delivery_date,slot,subtotal,delivery_charge,total,payment_method,payment_status,status,batch_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(userId, q.addressId, o.deliveryDate, o.slot, q.subtotal, q.deliveryCharge, q.total, method, payStatus, status, batchId).lastInsertRowid;
  const ins = db.prepare('INSERT INTO order_items (order_id,item_type,ref_id,name,qty,unit_price) VALUES (?,?,?,?,?,?)');
  q.items.forEach(i => ins.run(id, i.type, i.refId, i.name, i.qty, i.unitPrice));
  db.prepare('INSERT INTO order_status_history (order_id,status) VALUES (?,?)').run(id, status);
  return Number(id);
}

// Show the full price (including delivery) before the customer commits
router.post('/orders/quote', requireAuth, (req, res) => {
  const q = buildQuote(req.user, req.body);
  res.json({ ...q, freeDeliveryAbove: freeAbove() });
});

router.post('/orders', requireAuth, (req, res) => {
  const b = req.body;
  checkMethod(b.paymentMethod);
  const q = buildQuote(req.user, b);
  checkCod(b.paymentMethod, q);
  const id = db.transaction(() => {
    const id = insertOrder(req.user.id, q, b, b.paymentMethod, null);
    if (b.paymentMethod === 'wallet') wallet.debit(req.user.id, q.total, 'order', `order:${id}`);
    return id;
  })();
  res.status(201).json({ id, total: q.total, status: b.paymentMethod === 'online' ? 'pending_payment' : 'placed',
    next: b.paymentMethod === 'online' ? 'POST /api/payments/create with {targetType:"order", targetId}' : undefined });
});

// Multi-date cart: book many days in one go, like Yummy's "My meals".
// Body: { addressId, paymentMethod, orders: [{ deliveryDate, slot, kind, planId|items, qty }, ...] }
function buildBatch(user, b) {
  need(Array.isArray(b.orders) && b.orders.length >= 1 && b.orders.length <= 31, 400, 'Add 1 to 31 meals to your cart');
  return b.orders.map((o, i) => {
    try {
      need(o && typeof o === 'object', 400, 'Invalid meal');
      return { o, q: buildQuote(user, { ...o, addressId: o.addressId ?? b.addressId }) };
    } catch (e) { if (e.status) e.message = `Meal ${i + 1}: ${e.message}`; throw e; }
  });
}
router.post('/orders/batch/quote', requireAuth, (req, res) => {
  const lines = buildBatch(req.user, req.body);
  const sum = k => lines.reduce((s, { q }) => s + q[k], 0);
  res.json({ orders: lines.map(({ o, q }) => ({ deliveryDate: o.deliveryDate, slot: o.slot, ...q })),
    subtotal: sum('subtotal'), deliveryCharge: sum('deliveryCharge'), total: sum('total'), freeDeliveryAbove: freeAbove() });
});
router.post('/orders/batch', requireAuth, (req, res) => {
  const b = req.body;
  checkMethod(b.paymentMethod);
  const lines = buildBatch(req.user, b);
  lines.forEach(({ q }, i) => { try { checkCod(b.paymentMethod, q); } catch (e) { e.message = `Meal ${i + 1}: ${e.message}`; throw e; } });
  const total = lines.reduce((s, { q }) => s + q.total, 0);
  const { batchId, ids } = db.transaction(() => { // all meals are booked, or none
    let batchId = null; const ids = [];
    for (const { o, q } of lines) {
      const id = insertOrder(req.user.id, q, o, b.paymentMethod, batchId);
      if (batchId === null) { batchId = id; db.prepare('UPDATE orders SET batch_id=? WHERE id=?').run(id, id); }
      ids.push(id);
    }
    if (b.paymentMethod === 'wallet') wallet.debit(req.user.id, total, 'order', `batch:${batchId}`);
    return { batchId, ids };
  })();
  res.status(201).json({ batchId, total, status: b.paymentMethod === 'online' ? 'pending_payment' : 'placed',
    orders: ids.map((id, i) => ({ id, deliveryDate: lines[i].o.deliveryDate, slot: lines[i].o.slot, total: lines[i].q.total })),
    next: b.paymentMethod === 'online' ? 'POST /api/payments/create with {targetType:"batch", targetId: batchId}' : undefined });
});

function orderDetail(o) {
  return {
    ...o,
    batchId: o.batch_id,
    cashToCollect: o.payment_method === 'cod' && o.payment_status === 'cod_pending' && o.status !== 'cancelled' ? o.total : 0,
    items: db.prepare('SELECT item_type,name,qty,unit_price FROM order_items WHERE order_id=?').all(o.id),
    timeline: db.prepare('SELECT status,at FROM order_status_history WHERE order_id=? ORDER BY id').all(o.id),
    canCancel: o.status === 'placed' && beforeCutoff(o.delivery_date, o.slot),
  };
}
router.get('/orders', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC LIMIT 50').all(req.user.id).map(orderDetail));
});
router.get('/orders/:id', requireAuth, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  need(o, 404, 'Order not found');
  res.json(orderDetail(o));
});

// Cancel before the cutoff: paid orders are refunded to the Ahaar Chef wallet.
// A cancelled order can never be revived by a late payment (see settle() in payments.js).
router.post('/orders/:id/cancel', requireAuth, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  need(o, 404, 'Order not found');
  need(o.status === 'placed' || o.status === 'pending_payment', 409, 'This order can no longer be cancelled');
  need(o.status === 'pending_payment' || beforeCutoff(o.delivery_date, o.slot), 422, 'Cancellation window has closed for this order');
  db.transaction(() => {
    db.prepare("UPDATE orders SET status='cancelled' WHERE id=?").run(o.id);
    db.prepare("INSERT INTO order_status_history (order_id,status) VALUES (?,'cancelled')").run(o.id);
    if (o.payment_status === 'paid') {
      wallet.credit(o.user_id, o.total, 'refund', `order:${o.id}`);
      db.prepare("UPDATE orders SET payment_status='refunded' WHERE id=?").run(o.id);
    } else {
      db.prepare("UPDATE orders SET payment_status='cancelled' WHERE id=?").run(o.id); // unpaid online or cash order: nothing to refund
    }
  })();
  res.json({ ok: true, refundedToWallet: o.payment_status === 'paid' ? o.total : 0 });
});

module.exports = router;
