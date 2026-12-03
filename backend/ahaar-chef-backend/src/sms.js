const { isDev } = require('./config');

// Connect your SMS / WhatsApp provider (MSG91, Twilio, Gupshup...) inside sendOtp,
// then change isConfigured() to return true. Production will not start until you do.
async function sendOtp(phone, code) {
  if (isDev()) { console.log(`[DEV] OTP for ${phone}: ${code}`); return; }
  // Example shape: await fetch('https://your-provider/send', { method: 'POST', headers: {...}, body: JSON.stringify({ to: '91' + phone, text: `Your Ahaar Chef OTP is ${code}` }) });
  throw new Error('No SMS provider connected in src/sms.js');
}
const isConfigured = () => false;

module.exports = { sendOtp, isConfigured };
