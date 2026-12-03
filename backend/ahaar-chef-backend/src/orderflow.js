const db = require('./db');

// One place that moves an order along its status flow.
// A cash-on-delivery order counts as paid once it is delivered.
function setStatus(orderId, status) {
  db.prepare('UPDATE orders SET status=? WHERE id=?').run(status, orderId);
  db.prepare('INSERT INTO order_status_history (order_id,status) VALUES (?,?)').run(orderId, status);
  if (status === 'delivered') {
    db.prepare("UPDATE orders SET payment_status='paid' WHERE id=? AND payment_method='cod' AND payment_status='cod_pending'").run(orderId);
  }
}
module.exports = { setStatus };
