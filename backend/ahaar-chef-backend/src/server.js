require('dotenv').config({ quiet: true });
const { assertProductionReady } = require('./config');
assertProductionReady();

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const seed = require('./seed');

seed();
const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY); // set when behind nginx / a load balancer
app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
// rawBody is kept so the Razorpay webhook signature can be checked
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
// Express 5 leaves req.body undefined when a request has no body; routes expect an object
app.use((req, _res, next) => { if (req.body === undefined) req.body = {}; next(); });

app.get('/health', (_req, res) => res.json({ ok: true }));
app.use('/api', require('./routes/auth'));
app.use('/api', require('./routes/catalog'));
app.use('/api', require('./routes/orders'));
app.use('/api', require('./routes/subscriptions'));
app.use('/api', require('./routes/payments'));
app.use('/api', require('./routes/admin'));

// If the website folder sits next to the backend folder (AhaarChef/frontend), serve it too,
// so one address (http://localhost:4000) opens the whole site and no second server is needed.
const siteDir = path.resolve(__dirname, '../../../frontend');
if (fs.existsSync(path.join(siteDir, 'index.html'))) app.use(express.static(siteDir));

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err.status) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

const port = process.env.PORT || 4000;
function startFailed(e) {
  console.error(e.code === 'EADDRINUSE'
    ? `The backend did NOT start: port ${port} is already in use. An older copy is probably still running in another terminal. Close it (click the bin icon on that terminal, or press Ctrl+C in it) and run npm start again.`
    : e);
  process.exit(1);
}
if (require.main === module) {
  const server = app.listen(port, err => (err ? startFailed(err) : console.log(`Ahaar Chef API running on http://localhost:${port}`)));
  server.on('error', startFailed);
}
module.exports = app;
