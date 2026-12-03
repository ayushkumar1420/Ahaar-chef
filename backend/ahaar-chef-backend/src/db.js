const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const os = require('os');
const fs = require('fs');

// Keep the database OUTSIDE the project folder, so editor tools such as VS Code
// "Live Server" do not reload the page every time the database file changes.
const dataDir = path.join(os.homedir(), 'AhaarChef-data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(process.env.DB_FILE || path.join(dataDir, 'ahaar.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

// Keep the small synchronous database interface used by the routes.
// Node's built-in SQLite avoids a separately compiled native npm module.
db.transaction = (callback) => (...args) => {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = callback(...args);
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw error;
  }
};

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, phone TEXT UNIQUE NOT NULL, name TEXT, email TEXT,
  role TEXT NOT NULL DEFAULT 'customer', created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS otps (
  phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, last_sent INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery_zones (
  pincode TEXT PRIMARY KEY, area TEXT NOT NULL, delivery_charge INTEGER NOT NULL DEFAULT 30, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS addresses (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), label TEXT, line1 TEXT NOT NULL,
  landmark TEXT, pincode TEXT NOT NULL REFERENCES delivery_zones(pincode), is_deleted INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS dishes (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, price INTEGER NOT NULL,
  calories INTEGER NOT NULL, protein REAL NOT NULL, carbs REAL NOT NULL, fat REAL NOT NULL,
  jain INTEGER NOT NULL DEFAULT 0, no_onion_garlic INTEGER NOT NULL DEFAULT 0, available INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, contents TEXT NOT NULL, kcal_min INTEGER, kcal_max INTEGER,
  price INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS subscription_options (
  meals INTEGER PRIMARY KEY, label TEXT NOT NULL, discount_percent INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), address_id INTEGER NOT NULL REFERENCES addresses(id),
  delivery_date TEXT NOT NULL, slot TEXT NOT NULL, subtotal INTEGER NOT NULL, delivery_charge INTEGER NOT NULL, total INTEGER NOT NULL,
  payment_method TEXT NOT NULL, payment_status TEXT NOT NULL DEFAULT 'pending',
  status TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), batch_id INTEGER
);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), item_type TEXT NOT NULL,
  ref_id INTEGER NOT NULL, name TEXT NOT NULL, qty INTEGER NOT NULL, unit_price INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS order_status_history (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), status TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), plan_id INTEGER NOT NULL REFERENCES plans(id),
  address_id INTEGER NOT NULL REFERENCES addresses(id), slot TEXT NOT NULL, meals INTEGER NOT NULL, skip_sunday INTEGER NOT NULL DEFAULT 1, weekdays_only INTEGER NOT NULL DEFAULT 0,
  discount_percent INTEGER NOT NULL, total INTEGER NOT NULL, payment_method TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'pending', status TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS subscription_deliveries (
  id INTEGER PRIMARY KEY, subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'scheduled', updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (subscription_id, date)
);
CREATE TABLE IF NOT EXISTS wallet_txns (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL,
  reason TEXT NOT NULL, ref TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), target_type TEXT NOT NULL, target_id INTEGER,
  amount INTEGER NOT NULL, provider_order_id TEXT UNIQUE NOT NULL, provider_payment_id TEXT,
  status TEXT NOT NULL DEFAULT 'created', created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS addons (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS inventory_items (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'kg', quantity REAL NOT NULL DEFAULT 0,
  reorder_level REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS delivery_extras (
  id INTEGER PRIMARY KEY, delivery_id INTEGER NOT NULL REFERENCES subscription_deliveries(id), addon_id INTEGER NOT NULL,
  name TEXT NOT NULL, qty INTEGER NOT NULL, unit_price INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- One row for every day a plan customer skips: who, which day, when, how many that week/month, and any fee charged
CREATE TABLE IF NOT EXISTS skip_log (
  id INTEGER PRIMARY KEY, subscription_id INTEGER NOT NULL REFERENCES subscriptions(id), delivery_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id), date TEXT NOT NULL, slot TEXT NOT NULL,
  week_start TEXT NOT NULL, month TEXT NOT NULL, week_count INTEGER NOT NULL, month_count INTEGER NOT NULL,
  over_limit INTEGER NOT NULL DEFAULT 0, over_reason TEXT, fee INTEGER NOT NULL DEFAULT 0,
  fee_status TEXT NOT NULL DEFAULT 'none', created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Audit trail of the owner's manual actions: who did what to which order, plan or wallet, how much, and why
CREATE TABLE IF NOT EXISTS admin_actions (
  id INTEGER PRIMARY KEY, admin_id INTEGER NOT NULL REFERENCES users(id), action TEXT NOT NULL, target_type TEXT NOT NULL, target_id INTEGER,
  user_id INTEGER REFERENCES users(id), amount INTEGER NOT NULL DEFAULT 0, reason TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS daily_menu (
  date TEXT NOT NULL, slot TEXT NOT NULL, dish_id INTEGER NOT NULL REFERENCES dishes(id),
  PRIMARY KEY (date, slot, dish_id)
);
CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(delivery_date, slot);
CREATE INDEX IF NOT EXISTS idx_subdel_date ON subscription_deliveries(date);
`);

// Databases created by the first version have no batch_id column yet
if (!db.prepare('PRAGMA table_info(orders)').all().some(c => c.name === 'batch_id')) db.exec('ALTER TABLE orders ADD COLUMN batch_id INTEGER');
if (!db.prepare('PRAGMA table_info(subscriptions)').all().some(c => c.name === 'weekdays_only')) db.exec('ALTER TABLE subscriptions ADD COLUMN weekdays_only INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_batch ON orders(batch_id)');

module.exports = db;
