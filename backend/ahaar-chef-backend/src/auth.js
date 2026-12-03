const jwt = require('jsonwebtoken');
const db = require('./db');
const { HttpError } = require('./util');
const { isDev } = require('./config');

const secret = () => {
  const s = process.env.JWT_SECRET;
  if (s && !s.startsWith('change-this')) return s;
  if (isDev()) return 'dev-only-secret';
  throw new Error('JWT_SECRET is not set');
};
const signToken = user => jwt.sign({ uid: user.id, role: user.role }, secret(), { expiresIn: '30d' });

function requireAuth(req, _res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) throw new HttpError(401, 'Login required');
  let payload;
  try { payload = jwt.verify(h.slice(7), secret()); } catch { throw new HttpError(401, 'Session expired, please log in again'); }
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(payload.uid);
  if (!user) throw new HttpError(401, 'Account not found');
  req.user = user;
  next();
}
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'admin') throw new HttpError(403, 'Admin only');
    next();
  });
}
module.exports = { signToken, requireAuth, requireAdmin, secret };
