// Loyalty points: earned on paid orders, redeemed at checkout.
// 100 points = $5 by default; both knobs live in module config.

import { db } from "../core/db.js";
import { moduleConfig, isEnabled } from "../core/modules.js";
import { addPoints } from "./customers.js";

export function loyaltySettings() {
  const c = moduleConfig("loyalty");
  return {
    pointsPerDollar: Number(c.pointsPerDollar ?? 1),
    redeemCentsPer100: Number(c.redeemCentsPer100 ?? 500),
    maxRedeemPercent: Number(c.maxRedeemPercent ?? 50)
  };
}

export function awardPoints(customerId, totalCents, orderId) {
  if (!isEnabled("loyalty") || !customerId) return 0;
  const { pointsPerDollar } = loyaltySettings();
  // Integer path: cents × points-per-dollar, then one floor — no float cents.
  const points = Math.floor(Math.round(totalCents * Math.max(0, pointsPerDollar)) / 100);
  if (points > 0) addPoints(customerId, points, `Earned on order`, orderId);
  return points;
}

// Reverses the points earned by one order (refund, cancellation after payment).
export function revokePointsForOrder(orderId) {
  const earned = db.prepare(
    "SELECT COALESCE(SUM(points),0) AS n FROM loyalty_ledger WHERE order_id = ? AND points > 0"
  ).get(orderId).n;
  if (earned <= 0) return 0;
  const row = db.prepare("SELECT customer_id FROM loyalty_ledger WHERE order_id = ? AND points > 0").get(orderId);
  if (!row) return 0;
  addPoints(row.customer_id, -earned, "Reversed on refund", orderId);
  return earned;
}

const REDEEM_REASON = "Redeemed at checkout";
const RETURN_REASON = "Returned: order cancelled before payment";
const REDEBIT_REASON = "Re-redeemed: late payment after cancellation";

// The original redemption row is identified by its reason, so compensating
// rows never match these lookups and the helpers stay idempotent.
const redemptionRow = (orderId) =>
  db.prepare(
    "SELECT id, customer_id, points FROM loyalty_ledger WHERE order_id = ? AND points < 0 AND reason = ? ORDER BY id LIMIT 1"
  ).get(orderId, REDEEM_REASON);

/**
 * Redeemed points come back when an order is cancelled before payment; the
 * goods were never supplied. Called at most once per order (idempotent).
 */
export function returnRedeemedPoints(orderId) {
  const row = redemptionRow(orderId);
  if (!row) return 0;
  const already = db.prepare("SELECT 1 FROM loyalty_ledger WHERE order_id = ? AND reason = ?").get(orderId, RETURN_REASON);
  if (already) return 0;
  addPoints(row.customer_id, -row.points, RETURN_REASON, orderId);
  return -row.points;
}

// If a cancelled order is paid late anyway (money arrived), the returned
// redemption is taken back again so the ledger stays consistent.
export function reRedeemPoints(orderId) {
  const row = redemptionRow(orderId);
  if (!row) return 0;
  const already = db.prepare("SELECT 1 FROM loyalty_ledger WHERE order_id = ? AND reason = ?").get(orderId, REDEBIT_REASON);
  if (already) return 0;
  addPoints(row.customer_id, row.points, REDEBIT_REASON, orderId);
  return -row.points;
}

export function redeemable(customerId, subtotalCents) {
  if (!isEnabled("loyalty") || !customerId) return { points: 0, cents: 0 };
  const { redeemCentsPer100, maxRedeemPercent } = loyaltySettings();
  // Guard against a zero/negative cents-per-100 setting (divide-by-zero would
  // produce Infinity); clamp like the checkout quote path does.
  const per100 = Math.max(1, Math.round(redeemCentsPer100 || 500));
  const available = db.prepare("SELECT COALESCE(SUM(points),0) AS n FROM loyalty_ledger WHERE customer_id = ?").get(customerId).n;
  const cap = Math.floor((subtotalCents * Math.min(100, Math.max(0, maxRedeemPercent))) / 100);
  const points = Math.floor(Math.min(cap, Math.floor(available / 100) * per100) / per100) * 100;
  return { points, cents: (points / 100) * per100, available };
}
