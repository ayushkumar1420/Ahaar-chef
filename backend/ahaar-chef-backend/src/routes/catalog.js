const router = require('express').Router();
const db = require('../db');
const { need, isDate, isSlot, todayIST, addDays, cutoffHours, skipHours, skipRules } = require('../util');

const flag = v => (v === '1' || v === 'true');

router.get('/dishes', (req, res) => {
  let sql = 'SELECT * FROM dishes WHERE available=1'; const args = [];
  if (req.query.category) { sql += ' AND category=?'; args.push(req.query.category); }
  if (flag(req.query.jain)) sql += ' AND jain=1';
  if (flag(req.query.noOnionGarlic)) sql += ' AND no_onion_garlic=1';
  res.json(db.prepare(sql + ' ORDER BY category, name').all(...args));
});
router.get('/plans', (_req, res) => res.json(db.prepare('SELECT * FROM plans WHERE active=1 ORDER BY price').all()));
router.get('/addons', (_req, res) => res.json(db.prepare('SELECT id,name,price FROM addons WHERE active=1 ORDER BY id').all()));
// How early customers must tell us (shown on the website)
router.get('/rules', (_req, res) => res.json({ orderCutoffHours: cutoffHours(), skipCutoffHours: skipHours(), skipFreePerWeek: skipRules().perWeek, skipFreePerMonth: skipRules().perMonth, skipExtraFee: skipRules().fee }));
router.get('/subscription-options', (_req, res) => res.json(db.prepare('SELECT * FROM subscription_options ORDER BY meals').all()));

// Daily menu: what the kitchen cooks on each date and slot (uploaded by admin, up to month end)
router.get('/menu', (req, res) => {
  const from = req.query.from || todayIST();
  const to = req.query.to || addDays(from, 30);
  need(isDate(from) && isDate(to) && from <= to, 400, 'from and to must be YYYY-MM-DD dates');
  need(to <= addDays(from, 62), 400, 'Ask for at most 62 days at a time');
  const rows = db.prepare(`SELECT m.date, m.slot, d.* FROM daily_menu m JOIN dishes d ON d.id=m.dish_id
    WHERE m.date BETWEEN ? AND ? AND d.available=1 ORDER BY m.date, m.slot, d.category, d.name`).all(from, to);
  const days = {};
  for (const r of rows) {
    const { date, slot, ...dish } = r;
    (days[date] ||= { date, lunch: [], dinner: [] })[slot].push(dish);
  }
  res.json(Object.values(days));
});

// Dishes allowed on a date and slot, or null when no menu has been uploaded for it yet
function menuIds(date, slot) {
  const rows = db.prepare('SELECT dish_id FROM daily_menu WHERE date=? AND slot=?').all(date, slot);
  return rows.length ? new Set(rows.map(r => r.dish_id)) : null;
}

// Build-your-own-meal: live price + nutrition for the chosen dishes.
// With a date and slot, dishes must be on that day's menu (when a menu has been uploaded).
function calculateMeal(items, when) {
  need(Array.isArray(items) && items.length > 0, 400, 'Pick at least one dish');
  const menu = when && isDate(when.date) && isSlot(when.slot) ? menuIds(when.date, when.slot) : null;
  const get = db.prepare('SELECT * FROM dishes WHERE id=? AND available=1');
  const lines = []; const t = { subtotal: 0, calories: 0, protein: 0, carbs: 0, fat: 0 };
  for (const it of items) {
    const qty = Number(it?.qty ?? 1);
    need(Number.isInteger(qty) && qty >= 1 && qty <= 20, 400, 'Quantity must be between 1 and 20');
    const d = get.get(it?.dishId);
    need(d, 404, `Dish ${it?.dishId} is not available`);
    need(!menu || menu.has(d.id), 422, `${d.name} is not on the menu for ${when.date} ${when.slot}`);
    lines.push({ dishId: d.id, name: d.name, qty, unitPrice: d.price, lineTotal: d.price * qty });
    t.subtotal += d.price * qty; t.calories += d.calories * qty;
    t.protein += d.protein * qty; t.carbs += d.carbs * qty; t.fat += d.fat * qty;
  }
  for (const k of ['protein', 'carbs', 'fat']) t[k] = Math.round(t[k] * 10) / 10;
  return { items: lines, ...t };
}
router.post('/meals/calculate', (req, res) => res.json(calculateMeal(req.body.items, { date: req.body.date, slot: req.body.slot })));

// Homepage "Do we deliver to you?" box
router.get('/delivery/check', (req, res) => {
  const z = db.prepare('SELECT pincode,area,delivery_charge FROM delivery_zones WHERE pincode=? AND active=1').get(String(req.query.pincode || ''));
  res.json(z ? { deliverable: true, area: z.area, deliveryCharge: z.delivery_charge, freeAbove: Number(process.env.FREE_DELIVERY_ABOVE || 500) } : { deliverable: false });
});
router.get('/delivery/zones', (_req, res) => res.json(db.prepare('SELECT pincode,area,delivery_charge FROM delivery_zones WHERE active=1 ORDER BY area').all()));

module.exports = router;
module.exports.calculateMeal = calculateMeal;
