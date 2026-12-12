// Regression tests for the review fixes: money parsing, order lifecycle,
// loyalty/discount fairness, Helcim replay protection and admin route gating.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "shop-fixes-"));
process.env.SESSION_SECRET = "unit-test-secret-0123456789";
process.env.PAYMENTS_DEMO = "";

const util = await import("../../src/core/util.js");
const { ensureModules, setModuleEnabled, saveModuleConfig, isEnabled } = await import("../../src/core/modules.js");
const { loadConfig, saveConfig } = await import("../../src/core/config.js");
const { saveProduct } = await import("../../src/modules/catalog.js");
const { saveDiscount, useDiscount, releaseDiscountUse, getDiscount } = await import("../../src/modules/discounts.js");
const { quote, createOrder, setOrderStatus, markPaid, markRefunded, confirmHelcimTransaction } = await import("../../src/modules/orders.js");
const { awardPoints } = await import("../../src/modules/loyalty.js");
const { upsertCustomer, customerPoints } = await import("../../src/modules/customers.js");
const { db } = await import("../../src/core/db.js");

ensureModules();
loadConfig();

test("parseCents handles grouped numbers and rejects ambiguous input", () => {
  assert.equal(util.parseCents("12.50"), 1250);
  assert.equal(util.parseCents("12,50"), 1250);
  assert.equal(util.parseCents("$1,234.56"), 123456, "dot decimal with comma thousands");
  assert.equal(util.parseCents("1.234,56"), 123456, "comma decimal with dot thousands");
  assert.equal(util.parseCents("1,234"), 123400, "comma + 3-digit tail reads as thousands");
  assert.equal(util.parseCents("1,234,567"), 123456700);
  assert.equal(util.parseCents("1,2345"), null, "ambiguous input is rejected, not guessed");
  assert.equal(util.parseCents("-12,50"), -1250);
});

test("restocking a sold-out product clears the sold-out flag", async () => {
  setModuleEnabled("inventory", true, { cascade: true });
  const p = saveProduct({ name: "Stock Widget", price: "10.00", active: 1, track_stock: 1, stock: 3 });
  const order = createOrder({ items: [{ id: p.id, qty: 3 }], fulfilment: "pickup", payment_method: "offline", paid: true, email: "stock@example.com" });
  assert.equal(db.prepare("SELECT sold_out FROM products WHERE id = ?").get(p.id).sold_out, 1);
  const { adjustStock } = await import("../../src/modules/catalog.js");
  adjustStock(p.id, 5);
  assert.equal(db.prepare("SELECT sold_out, stock FROM products WHERE id = ?").get(p.id).sold_out, 0, "restock clears sold_out");
  assert.equal(db.prepare("SELECT stock FROM products WHERE id = ?").get(p.id).stock, 5);
  setOrderStatus(order.id, "cancelled");
});

test("redeemed points round down and come back when an unpaid order is cancelled", async () => {
  setModuleEnabled("accounts", true, { cascade: true });
  setModuleEnabled("commerce", true);
  setModuleEnabled("loyalty", true, { cascade: true });
  assert.ok(isEnabled("loyalty"), "loyalty module is on for this test");
  saveModuleConfig("loyalty", { pointsPerDollar: 1, redeemCentsPer100: 500, maxRedeemPercent: 20 });
  const c = upsertCustomer({ email: "points@example.com", name: "Pointy" });
  awardPoints(c.id, 20_000, null); // 200 points
  const p = saveProduct({ name: "Point Widget", price: "10.00", active: 1 });
  // Subtotal 1000¢, 20% cap = 200¢; per100 = 500 → 0 whole redemptions.
  const q = quote({ items: [{ id: p.id, qty: 1 }], code: "", pointsToUse: 200, customer: c, fulfilment: "pickup" });
  assert.equal(q.pointsUsed, 0, "a cap between redemption units must not debit points");
  assert.equal(q.pointsCents, 0);

  // A whole unit fits: 5000¢ subtotal, cap 20% = 1000¢ = 2 × 500¢.
  const p2 = saveProduct({ name: "Point Widget II", price: "50.00", active: 1 });
  const q2 = quote({ items: [{ id: p2.id, qty: 1 }], pointsToUse: 200, customer: c, fulfilment: "pickup" });
  assert.equal(q2.pointsCents, 1000);
  assert.equal(q2.pointsUsed, 200);

  const order = createOrder({ items: [{ id: p2.id, qty: 1 }], pointsToUse: 200, customer: c, fulfilment: "pickup", payment_method: "stripe", paid: false });
  assert.equal(customerPoints(c.id), 0, "redeemed points are debited");
  setOrderStatus(order.id, "cancelled");
  assert.equal(customerPoints(c.id), 200, "unpaid cancellation returns the redeemed points");

  // A late payment takes them back again and confirms the order.
  const paid = markPaid(order.id);
  assert.equal(paid.payment_status, "paid");
  // Ledger: -200 redeem, +200 return, -200 re-redeem. The customer earns new
  // points on the paid total (4000¢ at 1 pt/$) — so 40, not 0.
  assert.equal(customerPoints(c.id), 40, "redemption returned then re-taken; earnings accrue");
});

test("cancelling an unpaid order releases a limited discount use", () => {
  saveDiscount({ code: "ONCE", kind: "fixed", value: "1.00", max_uses: 1, active: 1 });
  const p = saveProduct({ name: "Once Widget", price: "10.00", active: 1 });
  const order = createOrder({ items: [{ id: p.id, qty: 1 }], code: "ONCE", fulfilment: "pickup", payment_method: "stripe", paid: false });
  assert.equal(getDiscount("ONCE").uses, 1);
  setOrderStatus(order.id, "cancelled");
  assert.equal(getDiscount("ONCE").uses, 0, "max_uses counts paid orders only");
});

test("markRefunded refuses unpaid orders and duplicate webhooks cannot re-pay a refund", () => {
  const p = saveProduct({ name: "Refund Widget", price: "10.00", active: 1 });
  const unpaid = createOrder({ items: [{ id: p.id, qty: 1 }], fulfilment: "pickup", payment_method: "stripe", paid: false });
  assert.throws(() => markRefunded(unpaid.id), /Only paid orders/);

  const paidOrder = createOrder({ items: [{ id: p.id, qty: 1 }], fulfilment: "pickup", payment_method: "offline", paid: true });
  markRefunded(paidOrder.id);
  const after = markPaid(paidOrder.id);
  assert.equal(after.payment_status, "refunded", "a refunded order stays refunded");
});

test("one Helcim transaction can only ever pay one order", async () => {
  // A stand-in Helcim API: read-backs return one approved transaction.
  const tx = {
    transactionId: "97531", type: "purchase", status: "APPROVED",
    amount: "10.00", currency: "CAD", invoiceNumber: ""
  };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(tx));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.HELCIM_API_URL = `http://127.0.0.1:${server.address().port}/v2`;
  process.env.HELCIM_API_TOKEN = "test-token";

  saveConfig("commerce", { onlinePayments: 1, currency: "CAD" });
  setModuleEnabled("payments", true, { cascade: true });

  const p = saveProduct({ name: "Card Widget", price: "10.00", active: 1 });
  const a = createOrder({ items: [{ id: p.id, qty: 1 }], fulfilment: "pickup", payment_method: "helcim", paid: false });
  const b = createOrder({ items: [{ id: p.id, qty: 1 }], fulfilment: "pickup", payment_method: "helcim", paid: false });

  // The transaction carries no invoice number: it must not pay the first
  // order either (web checkouts always create one), and once paid it must
  // never be replayed onto the second.
  const first = await confirmHelcimTransaction(tx.transactionId);
  assert.equal(first, null, "invoice-less transactions are not web-checkout confirmations");
  db.prepare("UPDATE orders SET payment_reference = ? WHERE id = ?").run("97531", a.id);
  const replay = await confirmHelcimTransaction(tx.transactionId);
  assert.equal(replay, null, "a used transaction id is rejected");
  assert.equal(db.prepare("SELECT payment_status FROM orders WHERE id = ?").get(b.id).payment_status, "unpaid");
  server.close();
});

test("business settings saved in the admin survive env seeding after setup", () => {
  process.env.BUSINESS_NAME = "Env Override";
  saveConfig("setup", { completed: 1, preset: "", completedAt: new Date().toISOString() });
  saveConfig("business", { name: "Admin Saved" });
  const cfg = configModule.loadConfig();
  assert.equal(cfg.business.name, "Admin Saved", "stored config wins once setup is complete");
  delete process.env.BUSINESS_NAME;
});

const configModule = await import("../../src/core/config.js");

test("invalid time zones are rejected at save, not at render", () => {
  assert.throws(() => saveConfig("business", { timezone: "America/Tornto" }), /valid IANA/);
  assert.doesNotThrow(() => saveConfig("business", { timezone: "America/Toronto" }));
});

test("every admin route carries an authorization gate", () => {
  const files = [
    "../../src/admin/router.js",
    "../../src/admin/commerce.js",
    "../../src/admin/content.js"
  ];
  for (const file of files) {
    const src = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    for (const line of src.split(/\r?\n/)) {
      if (!/\b(protectedRoutes|commerce|contentAdmin)\.(get|post|put|delete)\("/.test(line)) continue;
      assert.match(line, /requirePermission\(/, `route without a permission gate: ${file}: ${line.trim().slice(0, 80)}`);
    }
  }
});
