const db = require('./db');
const { HttpError } = require('./util');

const balance = userId => db.prepare('SELECT COALESCE(SUM(amount),0) b FROM wallet_txns WHERE user_id=?').get(userId).b;
const credit = (userId, amount, reason, ref) =>
  db.prepare('INSERT INTO wallet_txns (user_id,amount,reason,ref) VALUES (?,?,?,?)').run(userId, amount, reason, ref ?? null);
function debit(userId, amount, reason, ref) {
  if (balance(userId) < amount) throw new HttpError(402, 'Insufficient wallet balance');
  db.prepare('INSERT INTO wallet_txns (user_id,amount,reason,ref) VALUES (?,?,?,?)').run(userId, -amount, reason, ref ?? null);
}
module.exports = { balance, credit, debit };
