const router = require('express').Router();
const crypto = require('crypto');
const db = require('../db');
const { signToken, requireAuth, secret } = require('../auth');
const { need, HttpError } = require('../util');
const { isDev } = require('../config');
const sms = require('../sms');
const limit = require('../ratelimit');
const wallet = require('../wallet');

const PHONE = /^[6-9]\d{9}$/; // Indian mobile numbers
const hash = (phone, code) => crypto.createHash('sha256').update(phone + code + secret()).digest('hex');

// Step 1: ask for an OTP (limited per IP so nobody can run up the SMS bill)
router.post('/auth/request-otp', limit('otp', Number(process.env.OTP_IP_LIMIT || 20), 3600_000), async (req, res) => {
  const phone = String(req.body.phone || '').replace(/\s|^\+91/g, '');
  need(PHONE.test(phone), 400, 'Enter a valid 10-digit mobile number');
  const row = db.prepare('SELECT last_sent FROM otps WHERE phone=?').get(phone);
  need(!row || Date.now() - row.last_sent > 30_000, 429, 'Please wait 30 seconds before asking for another OTP');
  const code = String(crypto.randomInt(100000, 1000000));
  db.prepare(`INSERT INTO otps (phone,code_hash,expires_at,attempts,last_sent) VALUES (?,?,?,0,?)
    ON CONFLICT(phone) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, attempts=0, last_sent=excluded.last_sent`)
    .run(phone, hash(phone, code), Date.now() + 5 * 60_000, Date.now());
  try { await sms.sendOtp(phone, code); }
  catch (e) {
    console.error('OTP send failed:', e.message);
    db.prepare('DELETE FROM otps WHERE phone=?').run(phone); // let the customer try again straight away
    throw new HttpError(502, 'Could not send the OTP, please try again');
  }
  const out = { message: 'OTP sent' };
  if (isDev()) out.devOtp = code; // never returned in production
  res.json(out);
});

// Step 2: verify the OTP; creates the account on first login
router.post('/auth/verify-otp', limit('verify', 60, 3600_000), (req, res) => {
  const phone = String(req.body.phone || '').replace(/\s|^\+91/g, '');
  const code = String(req.body.code || '');
  const row = db.prepare('SELECT * FROM otps WHERE phone=?').get(phone);
  need(row, 400, 'Request an OTP first');
  need(row.attempts < 5, 429, 'Too many wrong attempts, request a new OTP');
  need(Date.now() < row.expires_at, 400, 'OTP expired, request a new one');
  if (hash(phone, code) !== row.code_hash) {
    db.prepare('UPDATE otps SET attempts=attempts+1 WHERE phone=?').run(phone);
    need(false, 400, 'Wrong OTP');
  }
  db.prepare('DELETE FROM otps WHERE phone=?').run(phone);
  let user = db.prepare('SELECT * FROM users WHERE phone=?').get(phone);
  const isNew = !user;
  if (!user) {
    const role = phone === process.env.ADMIN_PHONE ? 'admin' : 'customer';
    const id = db.prepare('INSERT INTO users (phone,name,role) VALUES (?,?,?)').run(phone, req.body.name || null, role).lastInsertRowid;
    user = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  }
  res.json({ token: signToken(user), isNew, user: { id: user.id, phone: user.phone, name: user.name, role: user.role } });
});

router.get('/me', requireAuth, (req, res) => {
  const { id, phone, name, email, role } = req.user;
  res.json({ id, phone, name, email, role, walletBalance: wallet.balance(id) });
});
router.patch('/me', requireAuth, (req, res) => {
  const name = req.body.name?.toString().trim() || req.user.name;
  const email = req.body.email?.toString().trim() || req.user.email;
  need(!email || /^\S+@\S+\.\S+$/.test(email), 400, 'Invalid email');
  db.prepare('UPDATE users SET name=?, email=? WHERE id=?').run(name, email, req.user.id);
  res.json({ ok: true });
});

// Saved addresses (must be inside a delivery zone)
router.get('/addresses', requireAuth, (req, res) => {
  res.json(db.prepare(`SELECT a.id,a.label,a.line1,a.landmark,a.pincode,z.area FROM addresses a JOIN delivery_zones z ON z.pincode=a.pincode
    WHERE a.user_id=? AND a.is_deleted=0`).all(req.user.id));
});
router.post('/addresses', requireAuth, (req, res) => {
  const { label, line1, landmark, pincode } = req.body;
  need(line1 && pincode, 400, 'line1 and pincode are required');
  const zone = db.prepare('SELECT * FROM delivery_zones WHERE pincode=? AND active=1').get(String(pincode));
  need(zone, 422, 'Sorry, we do not deliver to this pincode yet');
  const id = db.prepare('INSERT INTO addresses (user_id,label,line1,landmark,pincode) VALUES (?,?,?,?,?)')
    .run(req.user.id, label || 'Home', line1, landmark || null, String(pincode)).lastInsertRowid;
  res.status(201).json({ id, area: zone.area });
});
router.delete('/addresses/:id', requireAuth, (req, res) => {
  db.prepare('UPDATE addresses SET is_deleted=1 WHERE id=? AND user_id=?').run(req.params.id, req.user.id);
  res.json({ ok: true });
});
module.exports = router;
