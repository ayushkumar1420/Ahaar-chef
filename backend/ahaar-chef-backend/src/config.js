// Only NODE_ENV=development (or test) turns on the shortcuts: OTP shown in the API reply,
// mock payments, fallback JWT secret. Anything else, including an unset NODE_ENV, is production.
const isDev = () => process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
const hasRazorpayKeys = () => !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

// Production refuses to start until everything that protects money and logins is in place.
function assertProductionReady() {
  if (isDev()) return;
  const bad = [];
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 32 || secret.startsWith('change-this')) bad.push('JWT_SECRET must be a random string of at least 32 characters');
  const admin = process.env.ADMIN_PHONE || '';
  if (!/^[6-9]\d{9}$/.test(admin) || admin === '9999999999') bad.push('ADMIN_PHONE must be the owner\'s real 10-digit mobile number');
  if (!hasRazorpayKeys()) bad.push('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required');
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) bad.push('RAZORPAY_WEBHOOK_SECRET is required (set the same secret in the Razorpay dashboard webhook)');
  if (!process.env.CORS_ORIGIN || process.env.CORS_ORIGIN === '*') bad.push('CORS_ORIGIN must be your website address, not *');
  if (!require('./sms').isConfigured()) bad.push('No OTP sender: connect your SMS/WhatsApp provider in src/sms.js');
  if (bad.length) {
    throw new Error(`Ahaar Chef API will not start: NODE_ENV is "${process.env.NODE_ENV || ''}", so production rules apply (only NODE_ENV=development enables dev shortcuts).\n - ${bad.join('\n - ')}`);
  }
}
module.exports = { isDev, hasRazorpayKeys, assertProductionReady };
