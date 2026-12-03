const db = require('./db');
const { need } = require('./util');

// Every manual change the owner makes (cancel, refund, wallet adjustment) is written here with a reason
const logAction = (adminId, action, targetType, targetId, userId, amount, reason) =>
  db.prepare('INSERT INTO admin_actions (admin_id,action,target_type,target_id,user_id,amount,reason) VALUES (?,?,?,?,?,?,?)')
    .run(adminId, action, targetType, targetId, userId, amount ?? 0, reason ?? null);

const cleanReason = r => {
  const t = String(r ?? '').trim();
  need(t.length >= 3 && t.length <= 200, 400, 'Please give a short reason (3 to 200 characters)');
  return t;
};
module.exports = { logAction, cleanReason };
