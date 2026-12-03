class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const need = (cond, status, msg) => { if (!cond) throw new HttpError(status, msg); };

const IST = '+05:30';
const slotTimes = () => ({ lunch: process.env.LUNCH_TIME || '12:30', dinner: process.env.DINNER_TIME || '19:30' });
const cutoffHours = () => Number(process.env.CUTOFF_HOURS || 12);

const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T00:00:00Z'));
const todayIST = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const addDays = (date, n) => { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = date => new Date(date + 'T00:00:00Z').getUTCDay(); // 0 = Sunday
const slotStart = (date, slot) => new Date(`${date}T${slotTimes()[slot]}:00${IST}`);
// Skipping a day can need a longer notice than ordering: set SKIP_CUTOFF_HOURS (defaults to CUTOFF_HOURS)
const skipHours = () => Number(process.env.SKIP_CUTOFF_HOURS || cutoffHours());
const beforeCutoff = (date, slot, hours = cutoffHours()) => slotStart(date, slot).getTime() - hours * 3600e3 > Date.now();
const deadlineFor = (date, slot, hours = cutoffHours()) => new Date(slotStart(date, slot).getTime() - hours * 3600e3).toISOString();
// Skip allowance for plan customers: free skips per calendar week (Mon-Sun) and month; extra skips carry a fee
const skipRules = () => ({
  perWeek: Number(process.env.SKIP_FREE_PER_WEEK || 2),
  perMonth: Number(process.env.SKIP_FREE_PER_MONTH || 5),
  fee: Number(process.env.SKIP_EXTRA_FEE || 50),
});
const weekStart = date => addDays(date, -((weekday(date) + 6) % 7)); // the Monday of that date's week
const isSlot = s => s === 'lunch' || s === 'dinner';

// Days that get no delivery: Sundays (default) or both weekend days when weekdaysOnly is set
const isOff = (d, skipSunday, weekdaysOnly) => (weekdaysOnly ? [0, 6].includes(weekday(d)) : skipSunday && weekday(d) === 0);
function nextDeliveryDate(from, skipSunday, weekdaysOnly) {
  let d = from;
  while (isOff(d, skipSunday, weekdaysOnly)) d = addDays(d, 1);
  return d;
}
function generateDates(start, count, skipSunday, weekdaysOnly) {
  const out = []; let d = nextDeliveryDate(start, skipSunday, weekdaysOnly);
  while (out.length < count) { out.push(d); d = nextDeliveryDate(addDays(d, 1), skipSunday, weekdaysOnly); }
  return out;
}
module.exports = { skipRules, weekStart, skipHours, cutoffHours, deadlineFor, HttpError, need, isDate, todayIST, addDays, weekday, beforeCutoff, isSlot, nextDeliveryDate, generateDates, slotStart };
