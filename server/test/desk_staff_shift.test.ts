/** Wholesale entries are findable and reversible: IDs for every entry, own-tank unload vouchers, clear full-tank refusal, cascade reversal. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pumpai-desk4-"));
process.env.DB_PATH = path.join(dir, "test.db");
process.env.NODE_ENV = "test";
process.env.ANTHROPIC_API_KEY = "";
process.env.WA_TOKEN = "";

let server: Server; let base = ""; let db: typeof import("../src/db.js");
const tokens: Record<string, string> = {};
async function call(who: string, method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}
const ok = (r: { status: number; data: any }, m: string) => { assert.equal(r.status, 200, `${m}: ${JSON.stringify(r.data)}`); return r.data; };
const near = (a: number, b: number, m?: string) => assert.ok(Math.abs(a - b) < 0.05, `${m ?? ""} ${a} ≈ ${b}`);
const round2 = (n: number) => Math.round(n * 100) / 100;
const books = async () => { const b = ok(await call("admin", "GET", "/api/books/check"), "books"); assert.equal(b.ok, true, JSON.stringify(b.checks.filter((c: any) => !c.ok))); };
const cashNow = async () => ok(await call("admin", "GET", "/api/cash"), "cash").cash_in_hand as number;
const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000 + 5 * 3600_000).toISOString().slice(0, 10);

before(async () => {
  const { app } = await import("../src/index.js");
  db = await import("../src/db.js");
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const who of ["admin", "manager", "salesman", "wholesale"]) tokens[who] = (await call("", "POST", "/api/auth/login", { email: `${who}@pumpai.pk`, password: "demo1234" })).data.token;
});
after(() => { server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test("dashboard: a salesman on an open shift counts as on duty (no duty time / attendance needed); the overdue-shift alert names its start and stays current", async () => {
  const t = db.get("SELECT id FROM tenants ORDER BY id LIMIT 1")!.id as number;
  // no duty times set and no attendance today (as at a pump that never set up the staff page)
  db.run("UPDATE users SET duty_start=NULL WHERE tenant_id=?", t);
  db.run("DELETE FROM attendance");
  for (const s of db.all("SELECT id FROM shifts WHERE status='open'")) db.run("UPDATE shifts SET status='closed', closed_at=? WHERE id=?", new Date().toISOString(), s.id);
  let d = ok(await call("admin", "GET", "/api/dashboard/desk"), "desk");
  assert.equal(d.staff_summary.on_duty, 0); assert.equal(d.staff_summary.total, 0);
  const st = db.get("SELECT id FROM stations WHERE tenant_id=? ORDER BY id LIMIT 1", t)!.id;
  const sh = ok(await call("admin", "POST", "/api/shifts/open", { station_id: st, attendant: "Sajjad" }), "open");
  d = ok(await call("admin", "GET", "/api/dashboard/desk"), "desk");
  assert.equal(d.staff_summary.on_duty, 1, "the man on the open shift is on duty"); assert.equal(d.staff_summary.total, 1); assert.equal(d.staff_summary.on_shift, 1);
  // 25.5 h open (past the 24 h shift): the overdue job writes an alert with the hours and the start time, and keeps it current
  db.run("UPDATE shifts SET opened_at=? WHERE id=?", new Date(Date.now() - 25.5 * 3600_000).toISOString(), sh.id);
  const { JOBS } = await import("../src/automation/jobs.js") as any;
  const job = (JOBS ?? []).find((j: any) => j.key === "shift_watch") ?? (await import("../src/automation/jobs.js") as any).jobs?.find((j: any) => j.key === "shift_watch");
  if (job) {
    await job.run(t);
    const a = db.get("SELECT * FROM alerts WHERE dedupe_key=?", `shift-overdue-${sh.id}`)!;
    assert.match(a.title, /Shift still open: Sajjad \(25 h, since \d\d-[A-Z][a-z]{2} \d{1,2}:\d\d (am|pm)\)/);
    db.run("UPDATE shifts SET opened_at=? WHERE id=?", new Date(Date.now() - 30.2 * 3600_000).toISOString(), sh.id);
    await job.run(t);
    assert.match(db.get("SELECT title FROM alerts WHERE id=?", a.id)!.title, /\(30 h,/, "the same alert now says 30 h");
    assert.equal(db.get("SELECT COUNT(*) n FROM alerts WHERE dedupe_key=?", `shift-overdue-${sh.id}`)!.n, 1, "still one alert");
    // the bell's copy says the same live hours as the Alerts page
    const ns = db.all("SELECT title, read_at FROM notifications WHERE type='shift_overdue' AND json_extract(data,'$.shift_id')=?", sh.id);
    assert.ok(ns.length > 0); for (const n of ns) assert.match(n.title, /\(30 h,/, "bell notification updated too");
  } else assert.fail("shift_overdue job not found");
});

test("POS recent list: a manager sees today's station sales outside the open shift; dashboard money-in parts; day feed shows shift cash", async () => {
  const t = db.get("SELECT id FROM tenants ORDER BY id LIMIT 1")!.id as number;
  const st = db.get("SELECT id FROM stations WHERE tenant_id=? ORDER BY id LIMIT 1", t)!.id as number;
  for (const s of db.all("SELECT id FROM shifts WHERE status='open'")) db.run("UPDATE shifts SET status='closed', closed_at=? WHERE id=?", new Date().toISOString(), s.id);
  // a counter sale with no shift, then a salesman's shift opens
  const sale = db.run("INSERT INTO sales (station_id,product,litres,rate,amount,payment_method,created_at) VALUES (?,?,?,?,?,?,?)", st, "HSD", 50, 355, 17750, "cash", new Date().toISOString()) as any;
  const sh = ok(await call("admin", "POST", "/api/shifts/open", { station_id: st, attendant: "Sajjad" }), "open");
  const mgr = ok(await call("admin", "GET", `/api/pos/today?station_id=${st}`), "pos today");
  assert.ok(mgr.recent.some((r: any) => r.id === sale.id), "the no-shift sale is in the manager's recent list");
  // a closed shift whose cash reaches the office today shows in money-in parts and (neutral) in the day feed
  db.run("UPDATE shifts SET status='closed', closed_at=?, cash_actual=210000 WHERE id=?", new Date().toISOString(), sh.id);
  const feed = ok(await call("admin", "GET", "/api/day-feed"), "feed");
  const row = feed.rows.find((r: any) => r.id === `shc-${sh.id}`);
  assert.ok(row && row.dir === "neutral" && row.amount === 210000, "shift cash row, not counted as credit");
  // on the cashier's own list (no sale rows there) the same cash is money the counter received: a Credit, in the totals
  const cfeed = ok(await call("admin", "GET", "/api/day-feed?scope=cashier"), "cashier feed");
  const crow = cfeed.rows.find((r: any) => r.id === `shc-${sh.id}`);
  assert.ok(crow && crow.dir === "in" && crow.amount === 210000, "cashier list: shift cash is a credit");
  assert.ok(cfeed.totals.received >= 210000, "and it is in the cashier list's received total");
  const ov = ok(await call("admin", "GET", "/api/owner/overview"), "overview");
  assert.ok(Array.isArray(ov.today.money_in.parts));
  // "with salesmen" comes with the names behind it, and the parts add up to the number on the dashboard
  assert.ok(Array.isArray(ov.money.with_salesmen_parts));
  assert.ok(Math.abs(ov.money.with_salesmen_parts.reduce((x: number, p: any) => x + p.amount, 0) - ov.money.with_salesmen) < 1, "salesmen parts add up");
  // the month's expenses come with their parts (every Expense account), which add up to the total
  assert.ok(Array.isArray(ov.month.expense_parts));
  assert.ok(Math.abs(ov.month.expense_parts.reduce((x: number, e: any) => x + e.amount, 0) - ov.month.expenses) < 2 * Math.max(1, ov.month.expense_parts.length), "parts add up");
});
