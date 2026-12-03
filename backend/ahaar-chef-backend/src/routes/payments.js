const router = require('express').Router();
const crypto = require('crypto');
const db = require('../db');
const { requireAuth } = require('../auth');
const { need, HttpError, beforeCutoff } = require('../util');
const { isDev, hasRazorpayKeys } = require('../config');
const wallet = require('../wallet');

const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const safeEqual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const OPEN_ORDER = "status='pending_payment' AND payment_status='pending'";

// ---- Wallet ----
router.get('/wallet', requireAuth, (req, res) => {
  res.json({ balance: wallet.balance(req.user.id),
    transactions: db.prepare('SELECT amount,reason,ref,created_at FROM wallet_txns WHERE user_id=? ORDER BY id DESC LIMIT 50').all(req.user.id) });
});

// ---- Online payment (Razorpay) ----
// Step 1: create a payment for an order, a multi-date cart (batch), a subscription, or a wallet top-up
router.post('/payments/create', requireAuth, async (req, res) => {
  const { targetType } = req.body;
  let amount, tid = null;
  if (targetType === 'order') {
    const o = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.body.targetId ?? -1, req.user.id);
    need(o, 404, 'order not found');
    need(o.payment_status === 'pending' && o.status === 'pending_payment', 409, 'Nothing to pay for this one');
    need(beforeCutoff(o.delivery_date, o.slot), 422, 'The booking window for this meal has closed');
    amount = o.total; tid = o.id;
  } else if (targetType === 'batch') {
    const rows = db.prepare(`SELECT * FROM orders WHERE batch_id=? AND user_id=? AND ${OPEN_ORDER}`).all(req.body.targetId ?? -1, req.user.id);
    need(rows.length, 404, 'Nothing to pay for this cart');
    const open = rows.filter(o => beforeCutoff(o.delivery_date, o.slot));
    need(open.length, 422, 'The booking window has closed for these meals');
    amount = open.reduce((s, o) => s + o.total, 0); tid = Number(req.body.targetId);
  } else if (targetType === 'subscription') {
    const s = db.prepare('SELECT * FROM subscriptions WHERE id=? AND user_id=?').get(req.body.targetId ?? -1, req.user.id);
    need(s, 404, 'subscription not found');
    need(s.payment_status === 'pending' && s.status === 'pending_payment', 409, 'Nothing to pay for this one');
    amount = s.total; tid = s.id;
  } else if (targetType === 'wallet') {
    amount = Number(req.body.amount);
    need(Number.isInteger(amount) && amount >= 100 && amount <= 50000, 400, 'Top-up must be between 100 and 50000');
  } else need(false, 400, "targetType must be 'order', 'batch', 'subscription' or 'wallet'");

  let providerOrderId, mock = true;
  if (hasRazorpayKeys()) {
    const r = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        Authorization: 'Basic ' + Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64') },
      body: JSON.stringify({ amount: amount * 100, currency: 'INR', receipt: `${targetType}-${tid ?? 'topup'}-${Date.now()}` }),
    });
    if (!r.ok) throw new HttpError(502, 'Payment provider error, try again');
    providerOrderId = (await r.json()).id; mock = false;
  } else {
    need(isDev(), 500, 'Payments are not configured');
    providerOrderId = 'mock_' + crypto.randomBytes(8).toString('hex');
  }
  db.prepare('INSERT INTO payments (user_id,target_type,target_id,amount,provider_order_id) VALUES (?,?,?,?,?)')
    .run(req.user.id, targetType, tid, amount, providerOrderId);
  res.json({ providerOrderId, amount, currency: 'INR', keyId: process.env.RAZORPAY_KEY_ID || null, mock,
    hint: mock ? "Dev mode: call /api/payments/verify with razorpayPaymentId 'pay_test' and signature 'mock'" : undefined });
});

// Marks a confirmed payment as paid. Used by BOTH /payments/verify (browser) and the webhook (Razorpay),
// so whichever arrives first wins and the other changes nothing.
// Money is never lost: if the order, cart or subscription was cancelled meanwhile (or its booking window
// closed), it stays cancelled and the money goes to the customer's wallet instead.
function settle(p, providerPaymentId) {
  return db.transaction(() => {
    const claimed = db.prepare("UPDATE payments SET status='paid', provider_payment_id=? WHERE id=? AND status='created'").run(providerPaymentId || null, p.id);
    if (!claimed.changes) return { alreadyPaid: true, creditedToWallet: 0 };
    if (p.target_type === 'wallet') {
      wallet.credit(p.user_id, p.amount, 'topup', p.provider_order_id);
      return { alreadyPaid: false, creditedToWallet: 0, toppedUp: p.amount };
    }
    let due = 0;
    if (p.target_type === 'subscription') {
      const s = db.prepare('SELECT * FROM subscriptions WHERE id=? AND user_id=?').get(p.target_id, p.user_id);
      if (s && s.status === 'pending_payment' && s.payment_status === 'pending') {
        const first = db.prepare("SELECT MIN(date) d FROM subscription_deliveries WHERE subscription_id=? AND status='scheduled'").get(s.id).d;
        if (first && beforeCutoff(first, s.slot)) {
          db.prepare("UPDATE subscriptions SET payment_status='paid', status='active' WHERE id=?").run(s.id);
          due = s.total;
        } else { // paid too late for the first delivery: cancel and return the money
          db.prepare("UPDATE subscriptions SET status='cancelled', payment_status='cancelled' WHERE id=?").run(s.id);
          db.prepare("UPDATE subscription_deliveries SET status='cancelled' WHERE subscription_id=? AND status='scheduled'").run(s.id);
        }
      }
    } else {
      const rows = p.target_type === 'batch'
        ? db.prepare('SELECT * FROM orders WHERE batch_id=? AND user_id=?').all(p.target_id, p.user_id)
        : db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').all(p.target_id, p.user_id);
      for (const o of rows) {
        if (o.status !== 'pending_payment' || o.payment_status !== 'pending') continue; // cancelled or already settled: not revived
        if (beforeCutoff(o.delivery_date, o.slot)) {
          db.prepare("UPDATE orders SET payment_status='paid', status='placed' WHERE id=?").run(o.id);
          db.prepare("INSERT INTO order_status_history (order_id,status) VALUES (?,'placed')").run(o.id);
          due += o.total;
        } else {
          db.prepare("UPDATE orders SET status='cancelled', payment_status='cancelled' WHERE id=?").run(o.id);
          db.prepare("INSERT INTO order_status_history (order_id,status) VALUES (?,'cancelled')").run(o.id);
        }
      }
    }
    const extra = Math.max(p.amount - due, 0);
    if (extra > 0) wallet.credit(p.user_id, extra, 'refund', `payment:${p.provider_order_id}`);
    return { alreadyPaid: false, creditedToWallet: extra };
  })();
}

// Step 2: after the customer pays, the browser sends Razorpay's ids and signature here
router.post('/payments/verify', requireAuth, (req, res) => {
  const { providerOrderId, razorpayPaymentId, signature } = req.body;
  const p = db.prepare('SELECT * FROM payments WHERE provider_order_id=? AND user_id=?').get(providerOrderId ?? '', req.user.id);
  need(p, 404, 'Payment not found');
  if (p.status === 'paid') return res.json({ ok: true, alreadyPaid: true });

  if (hasRazorpayKeys()) {
    need(razorpayPaymentId && safeEqual(hmac(process.env.RAZORPAY_KEY_SECRET, `${providerOrderId}|${razorpayPaymentId}`), signature || ''), 400, 'Payment signature invalid');
  } else {
    need(isDev() && signature === 'mock', 400, 'Payment signature invalid');
  }
  res.json({ ok: true, ...settle(p, razorpayPaymentId) });
});

// Step 3 (safety net): Razorpay calls this by itself when a payment is captured, so an order is still
// confirmed if the customer closes the browser right after paying.
// Dashboard > Webhooks > URL: https://YOUR-API/api/payments/webhook, events: payment.captured, order.paid
router.post('/payments/webhook', (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  need(secret, 503, 'Webhook is not configured');
  need(req.rawBody && safeEqual(hmac(secret, req.rawBody), req.headers['x-razorpay-signature'] || ''), 400, 'Invalid signature');
  const ev = req.body;
  if (ev.event === 'payment.captured' || ev.event === 'order.paid') {
    const pay = ev.payload?.payment?.entity;
    const p = pay?.order_id && db.prepare('SELECT * FROM payments WHERE provider_order_id=?').get(pay.order_id);
    if (p && pay.currency === 'INR' && pay.amount === p.amount * 100) settle(p, pay.id);
    else if (p) console.error(`Webhook ignored for ${pay.order_id}: amount or currency does not match`);
  }
  res.json({ ok: true }); // always 200 for valid signatures, so Razorpay does not keep retrying
});

module.exports = router;
