/** Platform (super admin): reset a pump's CEO email / phone / password / PIN; delete a pump outright (backup first, other pumps untouched). */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pumpai-platform-"));
process.env.DB_PATH = path.join(dir, "test.db");
process.env.BACKUP_DIR = path.join(dir, "backups");
process.env.NODE_ENV = "test";
process.env.SAAS_MODE = "1";
process.env.PUBLIC_URL = "http://localhost:9999";
process.env.PLATFORM_ADMIN_EMAIL = "owner@petrolpumpai.pk";
process.env.PLATFORM_ADMIN_PASSWORD = "platform-pass-123";
process.env.ANTHROPIC_API_KEY = "";
process.env.WA_TOKEN = "";

let server: Server; let base = ""; let db: typeof import("../src/db.js");
async function call(token: string, method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}
const ok = (r: { status: number; data: any }, m: string) => { assert.equal(r.status, 200, `${m}: ${JSON.stringify(r.data)}`); return r.data; };
const signup = (name: string, email: string) => ({ business: { name, owner_name: "Owner " + name, owner_phone: "03001112233" }, admin: { name: "CEO " + name, email, password: "ceo-pass-123", pin: "1234" },
  stations: [{ name: name + " Station", tanks: [{ name: "T1", product: "HSD", capacity_l: 20000, current_l: 5000, nozzles: 2 }] }], prices: { HSD: 390, PMG: 380 }, modules: { wholesale: true } });

before(async () => {
  const { app } = await import("../src/index.js");
  db = await import("../src/db.js");
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(() => { server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test("CEO login reset: email, phone, password and PIN change; old password dead, old sessions out; other pump's CEO untouched", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  const a = ok(await call("", "POST", "/api/signup", signup("Pump A", "ceo-a@test.pk")), "signup A");
  const bb = ok(await call("", "POST", "/api/signup", signup("Pump B", "ceo-b@test.pk")), "signup B");
  const ta = a.user.tenant_id, tb = bb.user.tenant_id;
  const oldTok = a.token;
  ok(await call(oldTok, "GET", "/api/me"), "A's CEO signed in");
  const admins = ok(await call(p, "GET", `/api/platform/tenants/${ta}/admins`), "admins").admins;
  assert.equal(admins.length, 1); assert.equal(admins[0].email, "ceo-a@test.pk"); assert.equal(admins[0].has_pin, true);
  // another pump's email is refused
  assert.equal((await call(p, "POST", `/api/platform/tenants/${ta}/admin-reset`, { user_id: admins[0].id, email: "ceo-b@test.pk" })).status, 400, "email in use");
  // a tenant CEO cannot call the platform route
  assert.equal((await call(oldTok, "POST", `/api/platform/tenants/${ta}/admin-reset`, { user_id: admins[0].id, password: "hacked-pass-123" })).status, 401);
  const r = ok(await call(p, "POST", `/api/platform/tenants/${ta}/admin-reset`, { user_id: admins[0].id, email: "new-ceo-a@test.pk", phone: "03219998877", password: "fresh-pass-123", pin: "4321" }), "reset");
  assert.equal(r.user.email, "new-ceo-a@test.pk");
  assert.equal((await call(oldTok, "GET", "/api/me")).status, 401, "old session signed out");
  assert.equal((await call("", "POST", "/api/auth/login", { email: "ceo-a@test.pk", password: "ceo-pass-123" })).status, 401, "old email/password dead");
  assert.equal((await call("", "POST", "/api/auth/login", { email: "new-ceo-a@test.pk", password: "ceo-pass-123" })).status, 401, "old password dead");
  const fresh = ok(await call("", "POST", "/api/auth/login", { email: "new-ceo-a@test.pk", password: "fresh-pass-123" }), "new login works");
  assert.equal(fresh.user.tenant_id, ta);
  const byPhone = ok(await call("", "POST", "/api/auth/login", { email: "03219998877", password: "fresh-pass-123" }), "phone login works");
  assert.equal(byPhone.user.id, admins[0].id);
  // B untouched
  ok(await call("", "POST", "/api/auth/login", { email: "ceo-b@test.pk", password: "ceo-pass-123" }), "B's CEO still signs in");
  assert.ok(db.get("SELECT 1 x FROM audit_log WHERE tenant_id=? AND action='platform_admin_reset'", ta), "audited");
  assert.equal(tb > 0, true);
});

test("delete pump: exact name required; backup made; every row of that pump gone; the other pump and the platform still work", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  const tenants = ok(await call(p, "GET", "/api/platform/tenants"), "tenants").tenants;
  const A = tenants.find((t: any) => t.name === "Pump A"), B = tenants.find((t: any) => t.name === "Pump B");
  assert.ok(A && B);
  // some data on A: a sale, a customer with khata, an expense
  const ceo = ok(await call("", "POST", "/api/auth/login", { email: "new-ceo-a@test.pk", password: "fresh-pass-123" }), "A login").token;
  const st = ok(await call(ceo, "GET", "/api/stations"), "stations")[0].id;
  ok(await call(ceo, "POST", "/api/sales", { station_id: st, product: "HSD", litres: 10, payment_method: "cash" }), "sale");
  const cust = ok(await call(ceo, "POST", "/api/customers", { name: "Khata A", phone: "03005550001", type: "fleet", credit_limit: 50000 }), "customer");
  ok(await call(ceo, "POST", "/api/sales", { station_id: st, product: "HSD", litres: 5, payment_method: "khata", customer_id: cust.id ?? cust.customer?.id }), "khata sale");
  ok(await call(ceo, "POST", "/api/expenses", { category: "Tea & food", amount: 100, method: "cash", station_id: st }), "expense");
  const countA = (tbl: string, col = "tenant_id") => (db.get(`SELECT COUNT(*) n FROM ${tbl} WHERE ${col}=?`, A.id) as any).n as number;
  assert.ok(countA("users") >= 1 && countA("expenses") >= 1 && countA("customers") >= 1);
  const salesA = (db.get("SELECT COUNT(*) n FROM sales WHERE station_id IN (SELECT id FROM stations WHERE tenant_id=?)", A.id) as any).n;
  assert.ok(salesA >= 2, "sales on A");
  const usersB = (db.get("SELECT COUNT(*) n FROM users WHERE tenant_id=?", B.id) as any).n;
  const salesBefore = (db.get("SELECT COUNT(*) n FROM sales") as any).n;

  assert.equal((await call(p, "DELETE", `/api/platform/tenants/${A.id}`, { confirm: "pump" })).status, 400, "wrong name refused");
  assert.equal((await call(ceo, "DELETE", `/api/platform/tenants/${A.id}`, { confirm: "Pump A" })).status, 401, "not for a tenant user");
  const r = ok(await call(p, "DELETE", `/api/platform/tenants/${A.id}`, { confirm: "Pump A" }), "delete");
  assert.ok(r.backup?.name && fs.existsSync(path.join(process.env.BACKUP_DIR!, r.backup.name)), "backup file exists");
  assert.ok(r.rows > 10, "rows removed");
  // gone everywhere
  assert.equal(db.get("SELECT 1 x FROM tenants WHERE id=?", A.id), undefined);
  for (const tbl of ["users", "stations", "customers", "expenses", "settings", "expense_categories"]) assert.equal(countA(tbl), 0, `${tbl} emptied`);
  assert.equal((db.get("SELECT COUNT(*) n FROM sales WHERE station_id IN (SELECT id FROM stations WHERE tenant_id=?)", A.id) as any).n, 0);
  assert.equal((db.get("SELECT COUNT(*) n FROM sales") as any).n, salesBefore - salesA, "only A's sales went");
  // no orphans left behind for A's stations / tanks / customers
  assert.equal((db.get("SELECT COUNT(*) n FROM tanks WHERE station_id NOT IN (SELECT id FROM stations)") as any).n, 0, "no orphan tanks");
  assert.equal((db.get("SELECT COUNT(*) n FROM nozzles WHERE station_id NOT IN (SELECT id FROM stations)") as any).n, 0, "no orphan nozzles");
  assert.equal((db.get("SELECT COUNT(*) n FROM khata_ledger WHERE customer_id NOT IN (SELECT id FROM customers)") as any).n, 0, "no orphan khata rows");
  assert.equal((db.get("SELECT COUNT(*) n FROM meter_readings WHERE shift_id NOT IN (SELECT id FROM shifts)") as any).n, 0, "no orphan readings");
  // A's CEO is out; B works; the freed email can sign up again
  assert.equal((await call(ceo, "GET", "/api/me")).status, 401);
  assert.equal((db.get("SELECT COUNT(*) n FROM users WHERE tenant_id=?", B.id) as any).n, usersB);
  ok(await call("", "POST", "/api/auth/login", { email: "ceo-b@test.pk", password: "ceo-pass-123" }), "B still signs in");
  ok(await call("", "POST", "/api/signup", signup("Pump A again", "new-ceo-a@test.pk")), "email free again");
  assert.ok(!ok(await call(p, "GET", "/api/platform/tenants"), "tenants").tenants.some((t: any) => t.id === A.id));
});

test("plans: lifetime never expires; monthly / yearly end after paid_until (pump locked); back to trial; overview sums the fleet", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  const a = ok(await call("", "POST", "/api/signup", signup("Plan Pump A", "ceo-plan-a@test.pk")), "signup A");
  const bb = ok(await call("", "POST", "/api/signup", signup("Plan Pump B", "ceo-plan-b@test.pk")), "signup B");
  const tidA = db.get("SELECT tenant_id FROM users WHERE email='ceo-plan-a@test.pk'").tenant_id, tidB = db.get("SELECT tenant_id FROM users WHERE email='ceo-plan-b@test.pk'").tenant_id;
  // lifetime
  const life = ok(await call(p, "POST", `/api/platform/tenants/${tidA}/plan`, { plan: "lifetime", note: "paid cash" }), "lifetime");
  assert.equal(life.tenant.status, "active"); assert.equal(life.tenant.plan, "lifetime"); assert.equal(life.tenant.paid_until, null); assert.equal(life.state.locked, false); assert.equal(life.state.lifetime, true);
  assert.equal((await call(a.token, "GET", "/api/me")).status, 200, "lifetime pump works");
  // monthly: default a month from today
  const mo = ok(await call(p, "POST", `/api/platform/tenants/${tidB}/plan`, { plan: "monthly" }), "monthly");
  assert.equal(mo.tenant.plan, "monthly"); assert.ok(mo.tenant.paid_until > new Date().toISOString().slice(0, 10), "paid_until in the future");
  assert.equal(mo.state.locked, false);
  // expired yearly → locked
  ok(await call(p, "POST", `/api/platform/tenants/${tidB}/plan`, { plan: "yearly", paid_until: "2020-01-31" }), "expired yearly");
  const meB = await call(bb.token, "GET", "/api/customers");
  assert.equal(meB.status, 402, `expired plan locks the pump: ${JSON.stringify(meB.data)}`);
  // extend → open again
  const ext = ok(await call(p, "POST", `/api/platform/tenants/${tidB}/plan`, { plan: "yearly" }), "extend");
  assert.equal(ext.state.locked, false); assert.ok(ext.tenant.paid_until > new Date().toISOString().slice(0, 10));
  // back to trial
  const tr = ok(await call(p, "POST", `/api/platform/tenants/${tidB}/plan`, { plan: "trial" }), "trial");
  assert.equal(tr.tenant.status, "trial"); assert.equal(tr.tenant.plan, null);
  assert.ok(db.get("SELECT id FROM audit_log WHERE action='platform_plan' AND tenant_id=?", tidA), "audited");
  // overview
  const ov = ok(await call(p, "GET", "/api/platform/overview"), "overview");
  assert.ok(ov.kpis.pumps >= 2); assert.ok(ov.kpis.lifetime >= 1); assert.equal(ov.months.length, 6);
  const rowA = ov.tenants.find((t: any) => t.id === tidA);
  assert.equal(rowA.lifetime, true); assert.equal(rowA.locked, false); assert.ok(rowA.users >= 1); assert.ok(rowA.stations >= 1);
  assert.ok(typeof ov.kpis.sales_30d === "number" && typeof ov.kpis.db_bytes === "number");
  assert.equal((await call("", "GET", "/api/platform/overview")).status, 401, "platform login required");
});

test("server tab: status document, request metrics, error log capture and clear", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  assert.equal((await call("", "GET", "/api/platform/server")).status, 401);
  const s = ok(await call(p, "GET", "/api/platform/server"), "server");
  assert.ok(s.machine.node.startsWith("v")); assert.ok(s.cpu.cores >= 1); assert.ok(s.memory.total > 0);
  assert.ok(s.disk.db_bytes > 0, "db size"); assert.ok(Array.isArray(s.checks) && s.checks.length >= 6);
  assert.ok(s.requests.total_since_start > 0, "requests counted"); assert.ok(Array.isArray(s.requests.per_minute));
  assert.equal(s.fly.configured, false, "no Fly token in tests");
  assert.ok(s.db.tenants >= 1);
  // a 500 lands in the error log
  const { logServerError } = await import("../src/serverStatus.js");
  logServerError("error", "test boom", { stack: "Error: test boom\n at x", method: "GET", path: "/api/x", status: 500 });
  const logs = ok(await call(p, "GET", "/api/platform/server/logs?level=error"), "logs").logs;
  assert.ok(logs.some((l: any) => l.message === "test boom" && l.stack?.includes("at x")));
  const after = ok(await call(p, "GET", "/api/platform/server"), "server2");
  assert.ok(after.errors.last_24h >= 1);
  ok(await call(p, "POST", "/api/platform/server/logs/clear", {}), "clear");
  assert.equal(ok(await call(p, "GET", "/api/platform/server/logs"), "logs2").logs.length, 0);
});

test("master shop catalog: seeded starter list; paste, copy from a pump and an old backup .db all upsert; a pump pulls items into its shop once", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  const cat0 = ok(await call(p, "GET", "/api/platform/catalog"), "catalog").items as any[];
  assert.ok(cat0.some((x) => x.name === "Guard Filters 206" && x.price === 650), "starter Guard filter");
  assert.equal((await call("", "GET", "/api/platform/catalog")).status, 401);
  // paste from Excel (header row, tab separated)
  const pasted = ok(await call(p, "POST", "/api/platform/catalog/bulk", { text: "name\tcategory\tcost\tprice\tbrand\nZIC X5 1L\tlubricant\t1500\t1800\tZIC\nGuard Filters 206\tfilter\t500\t700\tGuard\n" }), "bulk");
  assert.equal(pasted.added, 1); assert.equal(pasted.updated, 1);
  assert.equal(pasted.items.find((x: any) => x.name === "Guard Filters 206").price, 700, "price refreshed by paste");
  // a pump with its own shop items → copied into the master list
  const a = ok(await call("", "POST", "/api/signup", signup("Catalog Pump", "ceo-cat@test.pk")), "signup");
  const st = ok(await call(a.token, "GET", "/api/stations"), "stations")[0];
  ok(await call(a.token, "POST", "/api/shop/items", { station_id: st.id, name: "Local Special Oil 1L", category: "lubricant", cost: 900, price: 1100 }), "own item");
  const tidA = db.get("SELECT tenant_id FROM users WHERE email='ceo-cat@test.pk'").tenant_id;
  const fromT = ok(await call(p, "POST", `/api/platform/catalog/from-tenant/${tidA}`, {}), "from tenant");
  assert.ok(fromT.added >= 1 && fromT.items.some((x: any) => x.name === "Local Special Oil 1L"));
  // an old PumpAI backup: a copy of this very database works as one
  const src = db.db as any; src.exec("PRAGMA wal_checkpoint(FULL)");
  const tmp = path.join(dir, "old-backup.db"); fs.copyFileSync(process.env.DB_PATH!, tmp);
  const bin = fs.readFileSync(tmp);
  const up = await fetch(base + "/api/platform/catalog/from-backup", { method: "POST", headers: { authorization: `Bearer ${p}`, "content-type": "application/octet-stream" }, body: bin });
  const upJ = await up.json() as any;
  assert.equal(up.status, 200, JSON.stringify(upJ)); assert.ok(upJ.rows >= 1, "shop_items read from the backup");
  const bad = await fetch(base + "/api/platform/catalog/from-backup", { method: "POST", headers: { authorization: `Bearer ${p}`, "content-type": "application/octet-stream" }, body: Buffer.from("not a database at all, really not") });
  assert.equal(bad.status, 400);
  // the pump pulls items from the catalog: once, with its own price where it says so; 0-price rows need a price
  const view = ok(await call(a.token, "GET", `/api/catalog?station_id=${st.id}`), "catalog view").items as any[];
  assert.ok(view.find((x) => x.name === "Local Special Oil 1L").in_shop, "own item flagged as already in shop");
  const g206 = view.find((x) => x.name === "Guard Filters 206"), noPrice = view.find((x) => x.price === 0), zic = view.find((x) => x.name === "ZIC X5 1L"), own = view.find((x) => x.name === "Local Special Oil 1L");
  const imp = ok(await call(a.token, "POST", "/api/catalog/import", { station_id: st.id, rows: [{ id: g206.id, price: 750 }, { id: noPrice.id }, { id: zic.id }, { id: own.id }] }), "import");
  assert.equal(imp.added, 2); assert.equal(imp.skipped, 1); assert.equal(imp.no_price, 1);
  const items = ok(await call(a.token, "GET", `/api/shop/items?station_id=${st.id}`), "shop items") as any[];
  assert.equal(items.find((x) => x.name === "Guard Filters 206").price, 750, "pump's own price kept");
  assert.equal(items.find((x) => x.name === "ZIC X5 1L").stock, 0, "stock starts at 0");
  assert.ok(db.get("SELECT id FROM lookups WHERE tenant_id=? AND kind='shop_category' AND key='filter'", tidA), "category exists on the pump");
  const again = ok(await call(a.token, "POST", "/api/catalog/import", { station_id: st.id, rows: [{ id: g206.id }] }), "import again");
  assert.equal(again.added, 0); assert.equal(again.skipped, 1, "never duplicated");
  assert.equal((await call(a.token, "GET", "/api/platform/catalog")).status, 401, "pump CEO cannot touch the master list");
});

test("platform pushes the catalog into a pump's shop: priced items created once at stock 0, category filter works", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  const a = ok(await call("", "POST", "/api/signup", signup("Push Pump", "ceo-push@test.pk")), "signup");
  const tidP = db.get("SELECT tenant_id FROM users WHERE email='ceo-push@test.pk'").tenant_id;
  const r1 = ok(await call(p, "POST", `/api/platform/catalog/to-tenant/${tidP}`, { category: "filter" }), "push filters");
  assert.ok(r1.added >= 15, `filters added: ${JSON.stringify(r1)}`); assert.equal(r1.skipped, 0);
  const st = ok(await call(a.token, "GET", "/api/stations"), "stations")[0];
  const items = ok(await call(a.token, "GET", `/api/shop/items?station_id=${st.id}`), "items") as any[];
  assert.ok(items.every((x) => x.category === "filter" && x.stock === 0), "only filters, stock 0");
  assert.ok(items.some((x) => x.name === "Guard Filters 206" && x.price > 0), "catalog price carried");
  const r2 = ok(await call(p, "POST", `/api/platform/catalog/to-tenant/${tidP}`, {}), "push all");
  assert.equal(r2.skipped, r1.added, "filters not duplicated"); assert.ok(r2.added > 0, "oils and parts added"); assert.ok(r2.unpriced > 0, "unpriced rows reported, not created");
  const again = ok(await call(a.token, "GET", `/api/shop/items?station_id=${st.id}`), "items2") as any[];
  assert.equal(new Set(again.map((x) => x.name.toLowerCase())).size, again.length, "no duplicates");
  assert.ok(again.some((x) => x.name === "Zic X7 4 ltr" && x.price === 8000));
});

test("platform login: 5 wrong passwords lock the account for 15 minutes; even the right password waits", async () => {
  for (let i = 0; i < 4; i++) assert.equal((await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "wrong-" + i })).status, 401);
  assert.equal((await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "wrong-5" })).status, 429, "5th wrong locks");
  assert.equal((await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" })).status, 429, "locked even with the right password");
  const { run } = await import("../src/db.js");
  run("UPDATE platform_admins SET locked_until=NULL, login_fails=0");
  ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "unlocked after the wait");
});

test("modules per pump: the super-admin turns Investors (and Wholesale) on/off; the list shows both flags; the pump's API follows", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  const a = ok(await call("", "POST", "/api/signup", signup("Pump M", "ceo-m@test.pk")), "signup M");
  const t = a.user.tenant_id, ceo = a.token;
  const row = async () => ok(await call(p, "GET", "/api/platform/tenants"), "tenants").tenants.find((x: any) => x.id === t);
  assert.equal((await row()).module_investors, false, "a new pump starts with investors OFF");
  assert.equal((await call(ceo, "GET", "/api/investors")).status, 403, "CEO blocked while off");
  ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "investors", on: true }), "turn on");
  assert.equal((await row()).module_investors, true);
  ok(await call(ceo, "GET", "/api/investors"), "CEO can use it now");
  assert.equal(ok(await call(ceo, "GET", "/api/me"), "me").modules.investors, true);
  ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "investors", on: false }), "turn off");
  assert.equal((await call(ceo, "GET", "/api/investors")).status, 403, "off again");
  assert.equal((await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "bogus", on: true })).status, 400, "unknown module");
});

test("Tanker tracking module: OFF for a new pump (paid add-on); the super-admin turns it on/off; screens, links and devices follow", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  const a = ok(await call("", "POST", "/api/signup", signup("Pump T", "ceo-t@test.pk")), "signup T");
  const t = a.user.tenant_id, ceo = a.token;
  const row = async () => ok(await call(p, "GET", "/api/platform/tenants"), "tenants").tenants.find((x: any) => x.id === t);
  assert.equal((await row()).module_tankers, false, "a new pump starts with tanker tracking OFF");
  assert.equal(ok(await call(ceo, "GET", "/api/me"), "me").modules.tankers, false);
  assert.equal((await call(ceo, "GET", "/api/tanker-trips")).status, 403, "CEO blocked while off");
  assert.equal((await call(ceo, "GET", "/api/tanker-trips/live")).status, 403, "live map blocked too");
  // other /api routes are not touched by the guard
  ok(await call(ceo, "GET", "/api/me"), "rest of the app works");
  ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "tankers", on: true }), "turn on");
  assert.equal((await row()).module_tankers, true);
  assert.equal(ok(await call(ceo, "GET", "/api/me"), "me").modules.tankers, true);
  // Wholesale is off on this pump, yet its tankers and drivers can be put on file from Tanker tracking
  assert.equal((await call(ceo, "POST", "/api/wholesale/tankers", { number: "TT-1" })).status, 403, "wholesale fleet is off");
  const dr = ok(await call(ceo, "POST", "/api/tanker-fleet/drivers", { name: "Aslam", phone: "03001234567" }), "driver");
  const tk = ok(await call(ceo, "POST", "/api/tanker-fleet/tankers", { number: "tt-200", capacity_l: 25000, driver_id: dr.id }), "tanker");
  assert.equal(tk.number, "TT-200");
  assert.equal((await call(ceo, "POST", "/api/tanker-fleet/tankers", { number: "TT-200" })).status, 400, "no duplicate");
  const list = ok(await call(ceo, "GET", "/api/tanker-trips"), "list");
  assert.ok(list.tankers.some((x: any) => x.id === tk.id && x.driver_name === "Aslam"), "on the tanker list with its driver");
  ok(await call(ceo, "POST", `/api/tankers/${tk.id}/tracker-code`, {}), "Traccar code for it");
  ok(await call(ceo, "PATCH", `/api/tanker-fleet/tankers/${tk.id}`, { active: false }), "remove");
  assert.ok(!ok(await call(ceo, "GET", "/api/tanker-trips"), "l2").tankers.some((x: any) => x.id === tk.id), "gone from the list");
  ok(await call(ceo, "POST", "/api/tanker-fleet/tankers", { number: "TT-200" }), "added again → back on");
  const trip = ok(await call(ceo, "POST", "/api/tanker-trips", { tanker_no: "TT-100", to_place: "Pump" }), "trip while on");
  ok(await call("", "GET", `/api/track/${trip.link_token}`), "driver link works while on");
  ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "tankers", on: false }), "turn off");
  assert.equal((await call(ceo, "GET", "/api/tanker-trips")).status, 403, "off again");
  assert.equal((await call("", "GET", `/api/track/${trip.link_token}`)).status, 403, "driver link refused while off");
  assert.equal((await call("", "POST", `/api/track/${trip.link_token}/ping`, { points: [{ lat: 31.5, lng: 74.3 }] })).status, 403, "no location taken while off");
});

test("POS and Customers & khata modules: ON for a new pump; the super-admin switches each off/on and the pump's API follows", async () => {
  const p = ok(await call("", "POST", "/api/platform/login", { email: "owner@petrolpumpai.pk", password: "platform-pass-123" }), "platform login").token;
  const a = ok(await call("", "POST", "/api/signup", signup("Pump K", "ceo-k@test.pk")), "signup K");
  const t = a.user.tenant_id, ceo = a.token;
  const row = async () => ok(await call(p, "GET", "/api/platform/tenants"), "tenants").tenants.find((x: any) => x.id === t);
  const r0 = await row();
  assert.equal(r0.module_pos, true, "POS on by default"); assert.equal(r0.module_khata, true, "khata on by default");
  const me0 = ok(await call(ceo, "GET", "/api/me"), "me0");
  assert.equal(me0.modules.pos, true); assert.equal(me0.modules.khata, true);
  ok(await call(ceo, "GET", "/api/customers"), "customers while on");
  ok(await call(ceo, "GET", "/api/bookings"), "bookings while on");

  // khata off: customers / khata APIs closed even for the CEO, permissions gone, cashier offers no khata party
  // first a warning (nothing is switched yet), with how much is still on the khata
  ok(await call(ceo, "POST", "/api/customers", { name: "Udhaar Wala", phone: "03001234500", credit_limit: 50000 }), "customer");
  const cid = ok(await call(ceo, "GET", "/api/customers"), "list").find((c: any) => c.name === "Udhaar Wala").id;
  db.run("UPDATE customers SET balance=12500 WHERE id=?", cid);
  const warn = ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "khata", on: false }), "khata off ask");
  assert.equal(warn.needs_confirm, true); assert.equal(warn.open.owe_n, 1); assert.equal(warn.open.owe, 12500);
  assert.match(warn.message, /12,500/, "amount shown");
  assert.equal((await row()).module_khata, true, "not switched before the confirm");
  ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "khata", on: false, force: true }), "khata off");
  assert.equal((await row()).module_khata, false);
  const me1 = ok(await call(ceo, "GET", "/api/me"), "me1");
  assert.equal(me1.modules.khata, false);
  assert.ok(!me1.permissions.includes("khata.manage") && !me1.permissions.includes("customers.edit"), "khata permissions gone");
  assert.equal((await call(ceo, "GET", "/api/customers")).status, 403, "customers closed");
  assert.deepEqual(ok(await call(ceo, "GET", "/api/cashier/parties?kind=khata"), "parties").khata, [], "no khata parties");
  assert.equal((await call(ceo, "POST", "/api/cashier/receive", { party_type: "khata", party_id: 1, amount: 100, method: "Cash" })).status, 403, "no khata receipt");
  assert.equal((await call(ceo, "POST", "/api/other-entries", { kind: "income", party_type: "khata", party_id: 1, reason: "test", amount: 100, method: "cash" })).status, 403, "no khata other entry");
  ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "khata", on: true }), "khata on");
  ok(await call(ceo, "GET", "/api/customers"), "customers back");

  // POS off: counter sales and bookings closed; the rest of the pump keeps working
  ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "pos", on: false }), "pos off");
  assert.equal(ok(await call(ceo, "GET", "/api/me"), "me2").modules.pos, false);
  assert.equal((await call(ceo, "POST", "/api/sales", { product: "HSD", amount: 1000, payment_method: "cash" })).status, 403, "no counter sale");
  assert.equal((await call(ceo, "GET", "/api/bookings")).status, 403, "bookings closed");
  ok(await call(ceo, "GET", "/api/customers"), "khata unaffected");
  ok(await call(p, "POST", `/api/platform/tenants/${t}/module`, { module: "pos", on: true }), "pos on");
  ok(await call(ceo, "GET", "/api/bookings"), "bookings back");
});
