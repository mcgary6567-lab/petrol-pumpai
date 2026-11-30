/** Shop (lubricants / tuck shop), vehicle daily limits, paying with loyalty points, digital receipts. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pumpai-shop-"));
process.env.DB_PATH = path.join(dir, "test.db");
process.env.NODE_ENV = "test";
process.env.ANTHROPIC_API_KEY = "";
process.env.WA_TOKEN = "";

let server: Server;
let base = "";
let db: typeof import("../src/db.js");
const tokens: Record<string, string> = {};
async function call(who: string, method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}
const round2 = (n: number) => Math.round(n * 100) / 100;
const ok = (r: { status: number; data: any }, msg: string) => { assert.equal(r.status, 200, `${msg}: ${JSON.stringify(r.data)}`); return r.data; };
const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 0.05, `${msg ?? ""} ${a} ≈ ${b}`);

before(async () => {
  const { app } = await import("../src/index.js");
  db = await import("../src/db.js");
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const who of ["admin", "manager", "salesman"]) tokens[who] = (await call("", "POST", "/api/auth/login", { email: `${who}@pumpai.pk`, password: "demo1234" })).data.token;
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

let shift: any;
test("shop: scan a barcode, sell, stock goes down, cash goes in the shift bag, low stock alerts", async () => {
  shift = ok(await call("salesman", "POST", "/api/shifts/open", {}), "open");
  const [oil] = ok(await call("salesman", "GET", "/api/shop/items?barcode=8901234500011"), "scan");
  assert.equal(oil.cost, undefined, "salesman does not see cost");
  const water = ok(await call("salesman", "GET", "/api/shop/items?barcode=8901234500080"), "water")[0];
  const before = ok(await call("salesman", "GET", "/api/pos/today"), "today").shift.summary;
  const sale = ok(await call("salesman", "POST", "/api/shop/sales", { station_id: 1, payment_method: "cash", lines: [{ item_id: oil.id, qty: 1 }, { item_id: water.id, qty: 3 }] }), "sale");
  near(sale.total, oil.price + 3 * water.price);
  assert.match(sale.receipt_url, /\/r\//);
  near(sale.shift_summary.cash_expected - before.cash_expected, sale.total, "shop cash in the bag");
  near(sale.shift_summary.shop.total, sale.total);
  const after = ok(await call("manager", "GET", "/api/shop/items?station_id=1"), "items").find((i: any) => i.id === oil.id);
  near(after.stock, oil.stock - 1);
  assert.equal((await call("salesman", "POST", "/api/shop/sales", { station_id: 1, payment_method: "cash", lines: [{ item_id: oil.id, qty: 999 }] })).status, 400, "not enough stock");
  // sell down to the reorder level → alert
  ok(await call("manager", "POST", `/api/shop/items/${oil.id}/adjust`, { counted: 7, reason: "count" }), "adjust");
  ok(await call("salesman", "POST", "/api/shop/sales", { station_id: 1, payment_method: "easypaisa", lines: [{ item_id: oil.id, qty: 1 }] }), "sale 2");
  assert.ok(db.get("SELECT id FROM alerts WHERE type='shop_low_stock'"), "low-stock alert");
  const path = sale.receipt_url.replace(/^https?:\/\/[^/]+/, base);
  const html = await (await fetch(path)).text();
  assert.match(html, /Shell Helix/); assert.match(html, /Total/);
  // thermal print: narrow 58 mm roll + auto-open the printer
  const thermal = await (await fetch(`${path}?print=1&w=58`)).text();
  assert.match(thermal, /58mm auto/); assert.match(thermal, /window\.print\(\)/);
});

test("shop: stock-in updates average cost; undo returns stock; khata sale goes on the ledger; profit in reports", async () => {
  const [filter] = ok(await call("manager", "GET", "/api/shop/items?barcode=8901234500059&station_id=1"), "filter");
  const r = ok(await call("manager", "POST", `/api/shop/items/${filter.id}/stock-in`, { qty: filter.stock, cost: filter.cost + 100, supplier: "Auto parts" }), "stock in");
  near(r.cost, filter.cost + 50, "average cost");
  const acct = ok(await call("salesman", "GET", "/api/pos/khata-accounts"), "accts").find((a: any) => a.status === "ok");
  const bal0 = ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance;
  const s = ok(await call("salesman", "POST", "/api/shop/sales", { station_id: 1, payment_method: "khata", customer_id: acct.id, lines: [{ item_id: filter.id, qty: 2 }] }), "khata");
  near(ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance, bal0 + s.total);
  ok(await call("salesman", "POST", `/api/shop/sales/${s.id}/undo`, {}), "undo");
  near(ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance, bal0, "khata reversed");
  near(ok(await call("manager", "GET", "/api/shop/items?station_id=1"), "items").find((i: any) => i.id === filter.id).stock, r.stock, "stock back");
  const sum = ok(await call("manager", "GET", "/api/shop/summary"), "summary");
  assert.ok(sum.sales > 0 && sum.profit > 0 && sum.stock_value > 0);
  const day = ok(await call("admin", "GET", "/api/dashboard"), "dash").day;
  near(day.sales.shop, sum.sales, "shop sales in today's book");
});

test("shop khata parchi cash: items name the parchi, khata debited, no stock move, cash leaves the bag, khareed = value − cash; undo; books tally", async () => {
  const items = ok(await call("manager", "GET", "/api/shop/items?station_id=1"), "items");
  const oil = items.find((i: any) => i.stock > 0)!;
  const acct = ok(await call("salesman", "GET", "/api/pos/khata-accounts"), "accts").find((a: any) => a.status === "ok");
  const bal0 = ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance as number;
  const sum0 = ok(await call("manager", "GET", "/api/shop/summary"), "summary0");
  const sh0 = ok(await call("salesman", "GET", "/api/pos/today"), "today").shift.summary;
  const qty = 3, value = round2(qty * oil.price), cash = round2(value - 500);
  // not on a cash method; cash cannot exceed the parchi value
  assert.equal((await call("salesman", "POST", "/api/shop/sales", { station_id: 1, payment_method: "cash", parchi_cash: true, lines: [{ item_id: oil.id, qty }] })).status, 400);
  assert.equal((await call("salesman", "POST", "/api/shop/sales", { station_id: 1, payment_method: "khata", customer_id: acct.id, parchi_cash: true, cash_back: value + 1, lines: [{ item_id: oil.id, qty }] })).status, 400);
  // more than the shelf holds is fine: nothing leaves the shelf
  const s = ok(await call("salesman", "POST", "/api/shop/sales", { station_id: 1, payment_method: "khata", customer_id: acct.id, parchi_cash: true, cash_back: cash, slip_no: "P-77",
    lines: [{ item_id: oil.id, qty: oil.stock + qty }] }), "parchi cash");
  const total = round2((oil.stock + qty) * oil.price);
  assert.equal(s.kind, "parchi_cash"); near(s.total, total); near(s.cash_back, cash); near(s.khareed, total - cash); near(s.cost_total, 0);
  near(ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance, bal0 + total, "khata debited the parchi value");
  near(ok(await call("manager", "GET", "/api/shop/items?station_id=1"), "items").find((i: any) => i.id === oil.id).stock, oil.stock, "stock untouched");
  assert.ok(!db.get("SELECT 1 x FROM shop_moves WHERE ref=? AND created_at >= ?", `shop:${s.id}`, s.created_at), "no stock move");
  const led = db.get("SELECT note FROM khata_ledger WHERE ref=?", `SHOP-${s.id}`)!;
  assert.equal(String(led.note), `${oil.stock + qty} × ${oil.name} · slip P-77`, "statement shows the items + slip");
  const sum1 = ok(await call("manager", "GET", "/api/shop/summary"), "summary1");
  near(sum1.sales, sum0.sales, "not a shop sale"); near(sum1.profit, sum0.profit, "no shop profit");
  const sh1 = ok(await call("salesman", "GET", "/api/pos/today"), "today").shift.summary;
  near(sh1.cash_expected, sh0.cash_expected - cash, "cash left the bag");
  near(sh1.khata_cashback - sh0.khata_cashback, cash); near(sh1.khareed - sh0.khareed, total - cash); near(sh1.shop.total, sh0.shop.total, "shop bucket unchanged");
  assert.ok(db.get("SELECT 1 x FROM alerts WHERE tenant_id=1 AND type='khata_cashback' AND title LIKE 'Khata parchi cash (shop)%'"), "owner alert");
  assert.equal((await call("admin", "POST", `/api/shop/sales/${s.id}/edit`, { reason: "test", payment_method: "cash" })).status, 400, "no money re-routing on a parchi");
  const b = ok(await call("admin", "GET", "/api/books/check"), "books"); assert.equal(b.ok, true, JSON.stringify(b.checks.filter((c: any) => !c.ok)));
  ok(await call("salesman", "POST", `/api/shop/sales/${s.id}/undo`, {}), "undo");
  near(ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance, bal0, "khata reversed");
  near(ok(await call("manager", "GET", "/api/shop/items?station_id=1"), "items").find((i: any) => i.id === oil.id).stock, oil.stock, "stock still untouched after undo");
  near(ok(await call("salesman", "GET", "/api/pos/today"), "today").shift.summary.cash_expected, sh0.cash_expected, "cash back in the bag");
});

test("vehicle daily limit and registered fuel are enforced; manager can allow more", async () => {
  const acct = ok(await call("salesman", "GET", "/api/pos/khata-accounts"), "accts").find((a: any) => a.status === "ok");
  ok(await call("manager", "POST", `/api/customers/${acct.id}/vehicles`, { plate_no: "LIM-100", fuel: "HSD", daily_limit_l: 40 }), "vehicle");
  const sale = (who: string, litres: number, extra: any = {}) => call(who, "POST", "/api/sales", { station_id: 1, product: "HSD", litres, payment_method: "khata", customer_id: acct.id, vehicle_no: "LIM-100", ...extra });
  ok(await sale("salesman", 30), "30 L");
  const over = await sale("salesman", 15);
  assert.equal(over.status, 400); assert.match(over.data.error, /Daily limit for LIM-100 is 40 L; 30 L already given today \(10 L left\)/);
  assert.equal((await sale("salesman", 15, { override_limit: true })).status, 403, "salesman cannot override");
  ok(await sale("manager", 15, { override_limit: true }), "manager allows");
  const wrong = await call("salesman", "POST", "/api/sales", { station_id: 1, product: "PMG", litres: 5, payment_method: "khata", customer_id: acct.id, vehicle_no: "LIM-100" });
  assert.equal(wrong.status, 400); assert.match(wrong.data.error, /registered for HSD/);
});

test("loyalty: a customer pays with points; not cash in the bag; undo gives the points back", async () => {
  const c = db.get("SELECT * FROM customers WHERE loyalty_points >= 600 ORDER BY loyalty_points DESC LIMIT 1");
  const before = ok(await call("salesman", "GET", "/api/pos/today"), "today").shift.summary;
  const s = ok(await call("salesman", "POST", "/api/sales", { station_id: 1, product: "PMG", amount: 500, payment_method: "loyalty", customer_id: c.id }), "points sale");
  assert.equal(db.get("SELECT loyalty_points p FROM customers WHERE id=?", c.id).p, c.loyalty_points - 500);
  const after = ok(await call("salesman", "GET", "/api/pos/today"), "today").shift.summary;
  near(after.cash_expected, before.cash_expected, "points are not cash"); near(after.points - before.points, 500);
  assert.equal((await call("salesman", "POST", "/api/sales", { station_id: 1, product: "PMG", amount: c.loyalty_points + 1000, payment_method: "loyalty", customer_id: c.id })).status, 400, "not enough points");
  ok(await call("salesman", "POST", `/api/sales/${s.id}/undo`, {}), "undo");
  assert.equal(db.get("SELECT loyalty_points p FROM customers WHERE id=?", c.id).p, c.loyalty_points, "points back");
});

test("CEO edits a shop sale's payment routing: cash → khata and back; balance follows, books tally", async () => {
  const { tallyBooks } = await import("./helpers/tally.js");
  const [oil] = ok(await call("salesman", "GET", "/api/shop/items?barcode=8901234500011"), "scan");
  const acct = ok(await call("salesman", "GET", "/api/pos/khata-accounts"), "accts").find((a: any) => a.status === "ok");
  const bal0 = ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance;
  const sale = ok(await call("salesman", "POST", "/api/shop/sales", { station_id: 1, payment_method: "cash", lines: [{ item_id: oil.id, qty: 1 }] }), "cash shop sale");
  await tallyBooks("after cash shop sale");
  ok(await call("admin", "POST", `/api/shop/sales/${sale.id}/edit`, { reason: "it was on khata", payment_method: "khata", customer_id: acct.id }), "edit cash→khata");
  near(ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance, bal0 + sale.total, "customer charged the total");
  await tallyBooks("after shop edit → khata");
  ok(await call("admin", "POST", `/api/shop/sales/${sale.id}/edit`, { reason: "actually cash", payment_method: "cash" }), "edit khata→cash");
  near(ok(await call("admin", "GET", `/api/customers/${acct.id}`), "c").balance, bal0, "balance restored");
  await tallyBooks("after shop edit → cash");
  assert.equal((await call("salesman", "POST", `/api/shop/sales/${sale.id}/edit`, { reason: "no", payment_method: "khata", customer_id: acct.id })).status, 403, "non-CEO refused");
});

test("shop stock-in books the money side: cash → cash book down, supplier → payable up, 'none' → stock only; books tally", async () => {
  const { tallyBooks } = await import("./helpers/tally.js");
  const items = ok(await call("manager", "GET", "/api/shop/items?station_id=1"), "items");
  const it = items.find((i: any) => i.cost > 0) ?? items[0];
  const cash0 = ok(await call("admin", "GET", "/api/cash"), "cash0").cash_in_hand;
  ok(await call("manager", "POST", `/api/shop/items/${it.id}/stock-in`, { qty: 10, cost: 100, paid_by: "cash" }), "cash stock-in");
  near(ok(await call("admin", "GET", "/api/cash"), "cash1").cash_in_hand, cash0 - 1000, "Rs 1,000 left the counter for the goods");
  await tallyBooks("after cash shop purchase");
  const sup = ok(await call("admin", "GET", "/api/suppliers"), "sup")[0];
  const owed0 = sup.owed;
  ok(await call("manager", "POST", `/api/shop/items/${it.id}/stock-in`, { qty: 5, cost: 200, paid_by: "supplier", supplier_id: sup.id }), "supplier stock-in");
  near(ok(await call("admin", "GET", "/api/suppliers"), "sup2").find((s: any) => s.id === sup.id).owed, owed0 + 1000, "supplier payable up by the goods");
  await tallyBooks("after supplier shop purchase");
  const cash2 = ok(await call("admin", "GET", "/api/cash"), "cash2").cash_in_hand;
  ok(await call("manager", "POST", `/api/shop/items/${it.id}/stock-in`, { qty: 3, cost: 50, paid_by: "none" }), "no-money stock-in");
  near(ok(await call("admin", "GET", "/api/cash"), "cash3").cash_in_hand, cash2, "no money moved");
  assert.equal((await call("manager", "POST", `/api/shop/items/${it.id}/stock-in`, { qty: 1, cost: 50, paid_by: "supplier" })).status, 400, "supplier required");
  await tallyBooks("after no-money stock-in");
  assert.equal(ok(await call("admin", "GET", "/api/books/check"), "books").ok, true);
});

test("shop invoice: one supplier bill, many items — stock per line, one khata debit, optional payment credit, books tally", async () => {
  const { tallyBooks } = await import("./helpers/tally.js");
  const items = ok(await call("manager", "GET", "/api/shop/items?station_id=1"), "items");
  const a = items[0], b = items[1];
  const stockA0 = Number(a.stock), stockB0 = Number(b.stock);
  const sup = ok(await call("admin", "GET", "/api/suppliers"), "sup")[0];
  const owed0 = sup.owed;

  // udhaar invoice (no payment): two lines, one khata debit = total
  const inv1 = ok(await call("manager", "POST", "/api/shop/invoice", { supplier_id: sup.id, ref: "INV-T1",
    lines: [{ item_id: a.id, qty: 5, cost: 100 }, { item_id: b.id, qty: 3, cost: 200 }] }), "invoice udhaar");
  assert.equal(inv1.invoice.total, 1100, "invoice total = 5×100 + 3×200");
  const after1 = ok(await call("manager", "GET", "/api/shop/items?station_id=1"), "items2");
  near(Number(after1.find((i: any) => i.id === a.id).stock), stockA0 + 5, "item A stock +5");
  near(Number(after1.find((i: any) => i.id === b.id).stock), stockB0 + 3, "item B stock +3");
  near(ok(await call("admin", "GET", "/api/suppliers"), "sup2").find((s: any) => s.id === sup.id).owed, owed0 + 1100, "payable up by invoice total");
  await tallyBooks("after udhaar shop invoice");

  // invoice with a partial cash payment: payable up by (total − payment)
  const owed1 = ok(await call("admin", "GET", "/api/suppliers"), "sup3").find((s: any) => s.id === sup.id).owed;
  const inv2 = ok(await call("manager", "POST", "/api/shop/invoice", { supplier_id: sup.id, ref: "INV-T2",
    lines: [{ item_id: a.id, qty: 2, cost: 150 }], payment: { amount: 200, method: "cash" } }), "invoice + cash pay");
  assert.equal(inv2.invoice.total, 300, "second invoice total = 2×150");
  near(ok(await call("admin", "GET", "/api/suppliers"), "sup4").find((s: any) => s.id === sup.id).owed, owed1 + 300 - 200, "payable up by net of payment");
  await tallyBooks("after shop invoice with payment");
  assert.equal(ok(await call("admin", "GET", "/api/books/check"), "books").ok, true);
});

test("a stock count that only fixes a typing mistake stays out of the P&L; the CEO can mark an old one as a correction", async () => {
  const st = (await call("admin", "GET", "/api/shop/items?station_id=1")).data;
  const it = st.find((i: any) => i.stock > 2 && i.cost > 0);
  const near1 = (a: number, b: number, m: string) => assert.ok(Math.abs(a - b) <= 1, `${m} ${a} ≈ ${b}`);
  const lossOf = async () => {
    const ov = ok(await call("admin", "GET", "/api/owner/overview"), "overview");
    return (ov.month.expense_parts ?? []).filter((x: any) => /shop stock loss/i.test(x.category)).reduce((a: number, x: any) => a + x.amount, 0);
  };
  const l0 = await lossOf();
  // a real loss: counted 1 fewer
  ok(await call("manager", "POST", `/api/shop/items/${it.id}/adjust`, { counted: it.stock - 1, reason: "Damaged" }), "real loss");
  const l1 = await lossOf();
  near1(l1 - l0, it.cost, "one unit lost at cost");
  // a correction: counted 1 fewer again, but marked as fixing a mistake → no new loss
  ok(await call("manager", "POST", `/api/shop/items/${it.id}/adjust`, { counted: it.stock - 2, reason: "typo", correction: true }), "correction");
  near1(await lossOf(), l1, "a correction is not a loss");
  const adj = ok(await call("admin", "GET", "/api/shop/adjustments"), "adjustments");
  const real = adj.rows.find((r: any) => r.note === "Damaged" && !r.correction);
  assert.ok(real && adj.rows.some((r: any) => r.correction), "both counts listed");
  // only the CEO may re-mark; once marked the loss goes away
  assert.equal((await call("manager", "POST", `/api/shop/moves/${real.id}/correction`, { on: true })).status, 403);
  ok(await call("admin", "POST", `/api/shop/moves/${real.id}/correction`, { on: true }), "mark");
  near1(await lossOf(), l0, "marked as correction → out of the loss");
  ok(await call("admin", "POST", `/api/shop/moves/${real.id}/correction`, { on: false }), "unmark");
  near1(await lossOf(), l1, "back as a loss");
  assert.equal(ok(await call("admin", "GET", "/api/books/check"), "books").ok, true);
});
