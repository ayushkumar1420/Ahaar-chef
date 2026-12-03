const { HttpError } = require('./util');

// Small per-IP limiter (in memory, fine for one server). Stops OTP/SMS spamming.
function limit(name, max, windowMs) {
  const hits = new Map();
  setInterval(() => { const t = Date.now() - windowMs; for (const [k, v] of hits) if (v[v.length - 1] < t) hits.delete(k); }, 60_000).unref();
  return (req, _res, next) => {
    const key = req.ip || 'unknown', now = Date.now();
    const list = (hits.get(key) || []).filter(t => t > now - windowMs);
    if (list.length >= max) throw new HttpError(429, 'Too many requests, please try again later');
    list.push(now); hits.set(key, list);
    next();
  };
}
module.exports = limit;
