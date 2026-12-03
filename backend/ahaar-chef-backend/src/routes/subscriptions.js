const router = require('express').Router();
const db = require('../db');
const { requireAuth, requireAdmin } = require('../auth');
const { logAction, cleanReason } = require('../audit');
const { need, isDate, isSlot, beforeCutoff, todayIST, addDays, generateDates, nextDeliveryDate, skipHours, deadlineFor, skipRules, weekStart } = require('../util');
const wallet = require('../wallet');

// How many days this customer has already skipped in a given week or month for this meal slot
// (counted per customer and slot, so renewing a plan does not reset the allowance)
const skipsInWeek = (userId, slot, wk) => db.prepare('SELECT COUNT(*) n FROM skip_log WHERE user_id=? AND slot=? AND week_start=?').get(userId, slot, wk).n;
const skipsInMonth = (userId, slot, mo) => db.prepare('SELECT COUNT(*) n FROM skip_log WHERE user_id=? AND slot=? AND month=?').get(userId, slot, mo).n;

function detail(s) {
  const plan = db.prepare('SELECT name,contents FROM plans WHERE id=?').get(s.plan_id);
  const paid = s.payment_status === 'paid';
  const rules = skipRules(), today = todayIST();
  const deliveries = db.prepare('SELECT id,date,status FROM subscription_deliveries WHERE subscription_id=? ORDER BY date').all(s.id).map(d => {
    const open = paid && d.status === 'scheduled';
    return { ...d,
      canSkip: open && beforeCutoff(d.date, s.slot, skipHours()), skipBy: deadlineFor(d.date, s.slot, skipHours()), // tell us before this time
      ...(open ? skipPreview(s, d.date, rules) : {}), // what skipping this day would cost
      canChangeExtras: open && beforeCutoff(d.date, s.slot),
      extras: db.prepare("SELECT id,name,qty,unit_price FROM delivery_extras WHERE delivery_id=? AND status='active'").all(d.id) };
  });
  const count = st => deliveries.filter(d => d.status === st).length;
  const live = deliveries.filter(d => d.status !== 'skipped' && d.status !== 'cancelled'); // days that still count towards the plan
  const cancellable = paid && s.status === 'active' ? deliveries.filter(d => d.status === 'scheduled' && beforeCutoff(d.date, s.slot)).length : 0;
  return { ...s, plan, deliveries, skipNoticeHours: skipHours(),
    skipPolicy: { freePerWeek: rules.perWeek, freePerMonth: rules.perMonth, extraFee: rules.fee,
      usedThisWeek: skipsInWeek(s.user_id, s.slot, weekStart(today)), usedThisMonth: skipsInMonth(s.user_id, s.slot, today.slice(0, 7)) }, remaining: deliveries.filter(d => d.status === 'scheduled').length,
    // what the customer sees: meals bought, received, skipped (added at the end), still to come
    summary: { total: s.meals, delivered: count('delivered'), skipped: count('skipped'), cancelled: count('cancelled'),
      left: live.filter(d => d.status !== 'delivered').length, startDate: live[0]?.date ?? null, endDate: live[live.length - 1]?.date ?? null },
    cancelRefund: Math.min(Math.floor(s.total / s.meals) * cancellable, s.total) }; // wallet refund if the whole plan were cancelled now
}
// If the customer skipped this day now: is it still free, and what would be charged?
function skipPreview(s, date, rules) {
  const week = skipsInWeek(s.user_id, s.slot, weekStart(date)), month = skipsInMonth(s.user_id, s.slot, date.slice(0, 7));
  const over = week >= rules.perWeek || month >= rules.perMonth;
  return { skipFee: over ? rules.fee : 0, skipIsFree: !over, skipWeekUsed: week, skipMonthUsed: month };
}
const own = (id, userId) => {
  const s = db.prepare('SELECT * FROM subscriptions WHERE id=? AND user_id=?').get(id, userId);
  need(s, 404, 'Subscription not found');
  return s;
};

// Checks a plan request and works out the dates and price (used for both the preview and the real booking)
function checkSubscription(user, b) {
  need(isSlot(b.slot), 400, "slot must be 'lunch' or 'dinner'");
  need(isDate(b.startDate) && b.startDate >= todayIST(), 400, 'Choose a valid start date');
  const skipSunday = b.skipSunday === false ? 0 : 1;
  const weekdaysOnly = b.weekdaysOnly === true ? 1 : 0; // Monday to Friday only
  const option = db.prepare('SELECT * FROM subscription_options WHERE meals=?').get(b.meals);
  need(option, 400, 'Choose a valid subscription length');
  const plan = db.prepare('SELECT * FROM plans WHERE id=? AND active=1').get(b.planId);
  need(plan, 404, 'Plan not found');
  const addr = db.prepare(`SELECT a.id FROM addresses a JOIN delivery_zones z ON z.pincode=a.pincode AND z.active=1
    WHERE a.id=? AND a.user_id=? AND a.is_deleted=0`).get(b.addressId, user.id);
  need(addr, 422, 'Choose a saved address inside our delivery area');
  const dates = generateDates(b.startDate, option.meals, !!skipSunday, !!weekdaysOnly);
  need(beforeCutoff(dates[0], b.slot), 422, 'First delivery is too soon, choose a later start date');
  const total = Math.round(plan.price * option.meals * (100 - option.discount_percent) / 100); // delivery is free on subscriptions
  return { plan, option, addr, dates, total, skipSunday, weekdaysOnly };
}

// Preview shown before paying: every delivery date, the price and the skip rule
router.post('/subscriptions/quote', requireAuth, (req, res) => {
  const c = checkSubscription(req.user, req.body);
  res.json({ plan: c.plan.name, contents: c.plan.contents, meals: c.option.meals, slot: req.body.slot, weekdaysOnly: !!c.weekdaysOnly,
    discountPercent: c.option.discount_percent, pricePerMeal: c.plan.price, total: c.total, dates: c.dates,
    firstDelivery: c.dates[0], lastDelivery: c.dates[c.dates.length - 1], skipNoticeHours: skipHours() });
});

function createSubscription(user, b) {
  need(b.paymentMethod === 'wallet' || b.paymentMethod === 'online', 400, "paymentMethod must be 'wallet' or 'online'");
  const { plan, option, addr, dates, total, skipSunday, weekdaysOnly } = checkSubscription(user, b);
  return db.transaction(() => {    const paidNow = b.paymentMethod === 'wallet';
    const id = db.prepare(`INSERT INTO subscriptions (user_id,plan_id,address_id,slot,meals,skip_sunday,weekdays_only,discount_percent,total,payment_method,payment_status,status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(user.id, plan.id, addr.id, b.slot, option.meals, skipSunday, weekdaysOnly, option.discount_percent, total,
      b.paymentMethod, paidNow ? 'paid' : 'pending', paidNow ? 'active' : 'pending_payment').lastInsertRowid;
    const ins = db.prepare('INSERT INTO subscription_deliveries (subscription_id,date) VALUES (?,?)');
    dates.forEach(d => ins.run(id, d));
    if (paidNow) wallet.debit(user.id, total, 'subscription', `subscription:${id}`);
    return { id, total, discountPercent: option.discount_percent, firstDelivery: dates[0], lastDelivery: dates[dates.length - 1] };
  })();
}

router.post('/subscriptions', requireAuth, (req, res) => res.status(201).json(createSubscription(req.user, req.body)));
router.get('/subscriptions', requireAuth, (req, res) =>
  res.json(db.prepare('SELECT * FROM subscriptions WHERE user_id=? ORDER BY id DESC').all(req.user.id).map(detail)));
router.get('/subscriptions/:id', requireAuth, (req, res) => res.json(detail(own(req.params.id, req.user.id))));

// Extras bought for one day are returned to the wallet if that day is skipped or cancelled
function refundExtras(deliveryId, userId) {
  const rows = db.prepare("SELECT * FROM delivery_extras WHERE delivery_id=? AND status='active'").all(deliveryId);
  rows.forEach(x => { wallet.credit(userId, x.qty * x.unit_price, 'refund', `extra:${x.id}`); db.prepare("UPDATE delivery_extras SET status='refunded' WHERE id=?").run(x.id); });
}

// Skip days: the plan is extended by the same number of meals, so nothing is lost
function skipDates(s, dates) {
  need(Array.isArray(dates) && dates.length > 0, 400, 'Give at least one date');
  need(s.payment_status === 'paid', 409, 'Subscription is not active');
  need(dates.every(isDate), 400, 'Dates must look like 2026-01-31');
  const rules = skipRules();
  return db.transaction(() => {
    for (const d of [...new Set(dates)].sort()) {
      const row = db.prepare("SELECT * FROM subscription_deliveries WHERE subscription_id=? AND date=? AND status='scheduled'").get(s.id, d);
      need(row, 404, `No scheduled delivery on ${d}`);
      need(beforeCutoff(d, s.slot, skipHours()), 422, `Too late to skip ${d}: please tell us at least ${skipHours()} hours before delivery`);
      // Free allowance: rules.perWeek per week (Mon-Sun) and rules.perMonth per month. Going over is allowed but costs a fee.
      const wk = weekStart(d), mo = d.slice(0, 7);
      const weekCount = skipsInWeek(s.user_id, s.slot, wk) + 1, monthCount = skipsInMonth(s.user_id, s.slot, mo) + 1;
      const reasons = [];
      if (weekCount > rules.perWeek) reasons.push(`skip no. ${weekCount} this week (free: ${rules.perWeek} a week)`);
      if (monthCount > rules.perMonth) reasons.push(`skip no. ${monthCount} this month (free: ${rules.perMonth} a month)`);
      const over = reasons.length > 0, fee = over ? rules.fee : 0;
      if (fee > 0) need(wallet.balance(s.user_id) >= fee, 402,
        `${d} is over your free skips (${reasons.join(' and ')}). A fee of ₹${fee} is charged from your wallet, which has ₹${wallet.balance(s.user_id)}. Please add money to your wallet first.`);
      const logId = Number(db.prepare(`INSERT INTO skip_log (subscription_id,delivery_id,user_id,date,slot,week_start,month,week_count,month_count,over_limit,over_reason,fee,fee_status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(s.id, row.id, s.user_id, d, s.slot, wk, mo, weekCount, monthCount, over ? 1 : 0, over ? reasons.join('; ') : null, fee, fee > 0 ? 'charged' : 'none').lastInsertRowid);
      if (fee > 0) wallet.debit(s.user_id, fee, 'skip_fee', `skip:${logId}`);
      refundExtras(row.id, s.user_id);
      db.prepare("UPDATE subscription_deliveries SET status='skipped', updated_at=datetime('now') WHERE id=?").run(row.id);
      const last = db.prepare('SELECT MAX(date) d FROM subscription_deliveries WHERE subscription_id=?').get(s.id).d;
      db.prepare('INSERT INTO subscription_deliveries (subscription_id,date) VALUES (?,?)').run(s.id, nextDeliveryDate(addDays(last, 1), !!s.skip_sunday, !!s.weekdays_only));
    }
    return detail(db.prepare('SELECT * FROM subscriptions WHERE id=?').get(s.id));
  })();
}
router.post('/subscriptions/:id/skip', requireAuth, (req, res) => res.json(skipDates(own(req.params.id, req.user.id), req.body.dates)));
router.post('/subscriptions/:id/pause', requireAuth, (req, res) => {
  const s = own(req.params.id, req.user.id);
  const { from, to } = req.body;
  need(isDate(from) && isDate(to) && from <= to, 400, 'Give a valid from/to date range');
  const dates = db.prepare("SELECT date FROM subscription_deliveries WHERE subscription_id=? AND status='scheduled' AND date BETWEEN ? AND ? ORDER BY date")
    .all(s.id, from, to).map(r => r.date);
  res.json(skipDates(s, dates));
});

// Cancel: refunds the meals that are still before the cutoff, as wallet credit
router.post('/subscriptions/:id/cancel', requireAuth, (req, res) => {
  const s = own(req.params.id, req.user.id);
  need(s.status !== 'cancelled', 409, 'Already cancelled');
  const result = db.transaction(() => {
    let refund = 0;
    if (s.payment_status === 'paid') {
      const perMeal = Math.floor(s.total / s.meals);
      const rows = db.prepare("SELECT * FROM subscription_deliveries WHERE subscription_id=? AND status='scheduled'").all(s.id);
      const eligible = rows.filter(r => beforeCutoff(r.date, s.slot));
      eligible.forEach(r => { refundExtras(r.id, s.user_id); db.prepare("UPDATE subscription_deliveries SET status='cancelled', updated_at=datetime('now') WHERE id=?").run(r.id); });
      refund = Math.min(perMeal * eligible.length, s.total);
      if (refund > 0) wallet.credit(s.user_id, refund, 'refund', `subscription:${s.id}`);
    } else {
      db.prepare("UPDATE subscription_deliveries SET status='cancelled' WHERE subscription_id=? AND status='scheduled'").run(s.id);
    }
    db.prepare("UPDATE subscriptions SET status='cancelled' WHERE id=?").run(s.id);
    return refund;
  })();
  res.json({ ok: true, refundedToWallet: result });
});

// Owner cancels a whole plan at any time: every meal still to come is refunded to the wallet (unless refund:false)
router.post('/admin/subscriptions/:id/cancel', requireAuth, requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM subscriptions WHERE id=?').get(req.params.id);
  need(s, 404, 'Plan not found');
  need(s.status !== 'cancelled', 409, 'Already cancelled');
  const reason = cleanReason(req.body.reason), refund = req.body.refund !== false;
  const refunded = db.transaction(() => {
    const rows = db.prepare("SELECT * FROM subscription_deliveries WHERE subscription_id=? AND status='scheduled'").all(s.id);
    let amount = 0;
    if (s.payment_status === 'paid' && refund) {
      rows.forEach(r => refundExtras(r.id, s.user_id));
      amount = Math.min(Math.floor(s.total / s.meals) * rows.length, s.total);
      if (amount > 0) wallet.credit(s.user_id, amount, 'refund', `subscription:${s.id}`);
    }
    db.prepare("UPDATE subscription_deliveries SET status='cancelled', updated_at=datetime('now') WHERE subscription_id=? AND status='scheduled'").run(s.id);
    db.prepare("UPDATE subscriptions SET status='cancelled' WHERE id=?").run(s.id);
    logAction(req.user.id, 'cancel_plan', 'subscription', s.id, s.user_id, amount, reason);
    return amount;
  })();
  res.json({ ok: true, refundedToWallet: refunded });
});

// Extras on a plan day (for example a sweet or extra phulka): paid from the wallet, removable before the cutoff
router.post('/subscriptions/:id/extras', requireAuth, (req, res) => {
  const s = own(req.params.id, req.user.id);
  const { date, addonId } = req.body, qty = Number(req.body.qty ?? 1);
  need(s.payment_status === 'paid' && s.status === 'active', 409, 'Subscription is not active');
  need(isDate(date) && Number.isInteger(qty) && qty >= 1 && qty <= 10, 400, 'Choose a date and a quantity from 1 to 10');
  const d = db.prepare("SELECT * FROM subscription_deliveries WHERE subscription_id=? AND date=? AND status='scheduled'").get(s.id, date);
  need(d, 404, `No scheduled delivery on ${date}`);
  need(beforeCutoff(date, s.slot), 422, 'Too late to add extras for this day');
  const a = db.prepare('SELECT * FROM addons WHERE id=? AND active=1').get(addonId ?? -1);
  need(a, 404, 'That extra is not available');
  const id = db.transaction(() => {
    const id = Number(db.prepare('INSERT INTO delivery_extras (delivery_id,addon_id,name,qty,unit_price) VALUES (?,?,?,?,?)').run(d.id, a.id, a.name, qty, a.price).lastInsertRowid);
    wallet.debit(req.user.id, qty * a.price, 'extra', `extra:${id}`);
    return id;
  })();
  res.status(201).json({ id, charged: qty * a.price });
});
router.delete('/subscriptions/:id/extras/:extraId', requireAuth, (req, res) => {
  const s = own(req.params.id, req.user.id);
  const x = db.prepare(`SELECT de.*, sd.date FROM delivery_extras de JOIN subscription_deliveries sd ON sd.id=de.delivery_id
    WHERE de.id=? AND sd.subscription_id=? AND de.status='active'`).get(req.params.extraId, s.id);
  need(x, 404, 'Extra not found');
  need(beforeCutoff(x.date, s.slot), 422, 'Too late to remove this extra');
  db.transaction(() => { wallet.credit(req.user.id, x.qty * x.unit_price, 'refund', `extra:${x.id}`); db.prepare("UPDATE delivery_extras SET status='refunded' WHERE id=?").run(x.id); })();
  res.json({ ok: true, refundedToWallet: x.qty * x.unit_price });
});

// Renew: same plan, slot and address, starting the day after the last delivery
router.post('/subscriptions/:id/renew', requireAuth, (req, res) => {
  const s = own(req.params.id, req.user.id);
  const last = db.prepare("SELECT MAX(date) d FROM subscription_deliveries WHERE subscription_id=? AND status!='cancelled'").get(s.id).d || todayIST();
  const start = last < todayIST() ? addDays(todayIST(), 2) : addDays(last, 1);
  const out = createSubscription(req.user, { planId: s.plan_id, addressId: s.address_id, slot: s.slot, meals: req.body.meals || s.meals,
    startDate: start, skipSunday: !!s.skip_sunday, weekdaysOnly: !!s.weekdays_only, paymentMethod: req.body.paymentMethod || 'wallet' });
  res.status(201).json(out);
});

module.exports = router;
