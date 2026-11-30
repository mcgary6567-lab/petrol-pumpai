/** Licences with expiry reminders, daily checklist with readings and photos, attendance, leave and payroll. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pumpai-compliance-"));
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
const ok = (r: { status: number; data: any }, msg: string) => { assert.equal(r.status, 200, `${msg}: ${JSON.stringify(r.data)}`); return r.data; };
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

before(async () => {
  const { app } = await import("../src/index.js");
  db = await import("../src/db.js");
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const who of ["admin", "manager", "salesman"]) tokens[who] = (await call("", "POST", "/api/auth/login", { email: `${who}@pumpai.pk`, password: "demo1234" })).data.token;
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test("licences: reminders before expiry go to managers and the owner; renewing moves the date", async () => {
  const add = (days: number) => db.pkDate(Date.now() + days * 86_400_000);
  const l = ok(await call("manager", "POST", "/api/licences", { name: "Test calibration certificate", number: "WM-1", authority: "Weights & Measures", expires_on: add(7) }), "add");
  const list = ok(await call("manager", "GET", "/api/licences"), "list");
  assert.equal(list.find((x: any) => x.id === l.id).days_left, 7);
  const { runJob } = await import("../src/automation/scheduler.js");
  assert.match(await runJob(1, "licence_watch"), /\d+ reminders/);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='licence_expiry' AND title LIKE '%Test calibration certificate expires in 7 days%'"));
  assert.ok(db.get("SELECT id FROM outbox WHERE kind='licence_expiry' AND text LIKE '%Test calibration%'"), "owner WhatsApp");
  ok(await call("manager", "PATCH", `/api/licences/${l.id}`, { expires_on: add(365) }), "renew");
  assert.equal(ok(await call("manager", "GET", "/api/licences"), "list").find((x: any) => x.id === l.id).days_left, 365);
  assert.equal((await call("salesman", "GET", "/api/licences")).status, 403);
});

test("checklist: salesman ticks checks; a reading out of range or a missing photo is handled; missing checks are reported", async () => {
  const c = ok(await call("salesman", "GET", "/api/checklist"), "checklist");
  assert.ok(c.total >= 8); assert.equal(c.done, 0);
  const water = c.items.find((i: any) => i.title.startsWith("Water in tanks"));
  assert.equal((await call("salesman", "POST", `/api/checklist/${water.id}`, { value: 2 })).status, 400, "photo needed");
  const photo = ok(await call("salesman", "POST", "/api/ai/read-photo", { kind: "proof", image: PNG }), "photo");
  assert.equal(photo.message, null);
  assert.equal(ok(await call("salesman", "POST", `/api/checklist/${water.id}`, { value: 2, photo_id: photo.photo_id }), "water").ok, true);
  const measure = c.items.find((i: any) => i.title.startsWith("5-litre"));
  const bad = ok(await call("salesman", "POST", `/api/checklist/${measure.id}`, { value: -60, note: "nozzle PMG-11" }), "measure");
  assert.equal(bad.ok, false);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='checklist_fail' AND title LIKE '%5-litre%'"), "calibration alert");
  const after = ok(await call("salesman", "GET", "/api/checklist"), "after");
  assert.equal(after.done, 2);
  const { runJob } = await import("../src/automation/scheduler.js");
  assert.match(await runJob(1, "checklist_watch"), /stations with missing checks/);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='checklist_missing'"));
});

test("attendance: live selfie + live location are mandatory; lateness; leave; salary cut for absences", async () => {
  const imran = db.get("SELECT * FROM users WHERE email='salesman@pumpai.pk'");
  db.run("DELETE FROM attendance WHERE user_id=? AND day=?", imran.id, db.pkDate());
  // opening a shift no longer marks attendance by itself
  const shift = ok(await call("salesman", "POST", "/api/shifts/open", {}), "open");
  assert.equal(shift.attendance_missing, true);
  assert.equal(ok(await call("salesman", "GET", "/api/attendance/me"), "me").today, null);
  const selfie = async (who: string) => ok(await call(who, "POST", "/api/ai/read-photo", { kind: "selfie", image: PNG }), "selfie").photo_id as number;
  // no selfie, no location, someone else's selfie, an old selfie, a non-selfie photo: all refused
  assert.match((await call("salesman", "POST", "/api/attendance/check-in", { lat: 31.6, lng: 74.4 })).data.error, /selfie/i);
  assert.match((await call("salesman", "POST", "/api/attendance/check-in", { photo_id: await selfie("salesman") })).data.error, /location/i);
  assert.equal((await call("salesman", "POST", "/api/attendance/check-in", { photo_id: await selfie("manager"), lat: 31.6, lng: 74.4 })).status, 400);
  const old = await selfie("salesman");
  db.run("UPDATE photos SET created_at=? WHERE id=?", new Date(Date.now() - 10 * 60_000).toISOString(), old);
  assert.match((await call("salesman", "POST", "/api/attendance/check-in", { photo_id: old, lat: 31.6, lng: 74.4 })).data.error, /too old/);
  const meter = ok(await call("salesman", "POST", "/api/ai/read-photo", { kind: "proof", image: PNG }), "proof").photo_id;
  assert.equal((await call("salesman", "POST", "/api/attendance/check-in", { photo_id: meter, lat: 31.6, lng: 74.4 })).status, 400);
  // live selfie + location: checked in
  const live = await selfie("salesman");
  const ci = ok(await call("salesman", "POST", "/api/attendance/check-in", { photo_id: live, lat: 31.6, lng: 74.4, accuracy: 12 }), "check in");
  assert.equal(ci.in_photo_id, live); assert.equal(ci.in_lat, 31.6); assert.equal(ci.in_acc, 12); assert.equal(ci.source, "app");
  // the same selfie cannot be used again
  assert.match((await call("salesman", "POST", "/api/attendance/check-out", { photo_id: live, lat: 31.6, lng: 74.4 })).data.error, /already used/);
  const me = ok(await call("salesman", "GET", "/api/attendance/me"), "me");
  assert.ok(me.today); assert.equal(me.month.tracked, true);
  assert.ok(me.month.present > 0, "past days present");
  const sl = ok(await call("salesman", "GET", `/api/shifts/${shift.id}/live`), "live");
  const closed = ok(await call("salesman", "POST", `/api/shifts/${shift.id}/close`, { readings: Object.fromEntries(sl.readings.map((r: any) => [r.nozzle_id, r.opening])), cash_actual: 0 }), "close");
  // closing the shift does not check out: that also needs a live selfie + location
  assert.equal(closed.checkout_missing, true);
  assert.equal(ok(await call("salesman", "GET", "/api/attendance/me"), "me").today.check_out, null);
  assert.match((await call("salesman", "POST", "/api/attendance/check-out", { photo_id: await selfie("salesman") })).data.error, /location/i);
  assert.match((await call("salesman", "POST", "/api/attendance/check-out", { lat: 31.6, lng: 74.4 })).data.error, /selfie/i);
  const out = ok(await call("salesman", "POST", "/api/attendance/check-out", { photo_id: await selfie("salesman"), lat: 31.6, lng: 74.4 }), "check out");
  assert.ok(out.check_out); assert.ok(out.out_photo_id); assert.equal(out.out_lat, 31.6);
  // the manager is exempt from selfie-location attendance — self check-in is refused
  assert.equal((await call("manager", "POST", "/api/attendance/check-in", { photo_id: await selfie("manager"), lat: 31.60, lng: 74.40 })).status, 403);
  // leave request and approval
  const tomorrow = db.pkDate(Date.now() + 86_400_000);
  const lv = ok(await call("salesman", "POST", "/api/leaves", { from_day: tomorrow, to_day: tomorrow, type: "unpaid", reason: "sick child" }), "leave");
  assert.equal(lv.status, "pending");
  ok(await call("manager", "POST", `/api/leaves/${lv.id}/approve`, {}), "approve");
  const board = ok(await call("manager", "GET", "/api/attendance"), "board");
  assert.ok(board.present_today.length >= 1);
  assert.equal((await call("salesman", "GET", "/api/attendance")).status, 403);
  // an absent day is cut from the salary
  const yesterday = db.pkDate(Date.now() - 86_400_000);
  db.run("DELETE FROM attendance WHERE user_id=? AND day=?", imran.id, yesterday);
  // joined well before this month, so yesterday counts even on the 1st/2nd (the summary starts at the join date)
  db.run("UPDATE users SET weekly_off=NULL, created_at=? WHERE id=?", new Date(Date.now() - 45 * 86_400_000).toISOString(), imran.id);
  const month = db.pkDate().slice(0, 7);
  const sum = ok(await call("manager", "GET", `/api/staff/${imran.id}`), "staff").attendance;
  if (yesterday.slice(0, 7) === month) {
    assert.ok(sum.absent >= 1);
    const paid = ok(await call("manager", "POST", `/api/staff/${imran.id}/pay-salary`, { photo_ids: await salaryProof() }), "pay");
    assert.ok(Math.abs(paid.absence_cut - (imran.salary / 30) * sum.unpaid_days) < 0.02, "salary / 30 per unpaid day");
  }
});

test("attendance calendar: a manager hand-marks a non-login staff member day by day", async () => {
  const month = db.pkDate().slice(0, 7);
  const today = db.pkDate();
  // a non-login staff member (night guard) — no phone, no login
  const guard = ok(await call("manager", "POST", "/api/staff/members", { name: "Night Guard Akbar", job_title: "Chowkidar (night)", salary: 25000 }), "add guard");
  // the calendar lists non-login staff by default, with a full month of day cells
  const cal = ok(await call("manager", "GET", `/api/attendance/calendar?month=${month}`), "calendar");
  assert.equal(cal.month, month);
  const row = cal.staff.find((s: any) => s.id === guard.id);
  assert.ok(row, "guard is in the non-login calendar");
  assert.equal(cal.days.length, new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate());
  assert.equal(row.marks[today], "absent", "unmarked today reads absent");
  // mark present, then it flips; the summary count follows
  ok(await call("manager", "POST", "/api/attendance/mark", { user_id: guard.id, day: today, present: true }), "mark present");
  const cal2 = ok(await call("manager", "GET", `/api/attendance/calendar?month=${month}`), "calendar 2");
  const row2 = cal2.staff.find((s: any) => s.id === guard.id);
  assert.equal(row2.marks[today], "present");
  assert.equal(row2.present, 1);
  // unmark → back to absent
  ok(await call("manager", "POST", "/api/attendance/mark", { user_id: guard.id, day: today, present: false }), "unmark");
  const row3 = ok(await call("manager", "GET", `/api/attendance/calendar?month=${month}`), "calendar 3").staff.find((s: any) => s.id === guard.id);
  assert.equal(row3.marks[today], "absent");
  // a salesman cannot see the calendar
  assert.equal((await call("salesman", "GET", "/api/attendance/calendar")).status, 403);
});

test("attendance: CEO marks a forgotten past day present for a munshi / cashier with a duty time — no salary cut", async () => {
  const cashier = db.get("SELECT id, name FROM users WHERE tenant_id=1 AND role='cashier' AND active=1 LIMIT 1")!;
  db.run("UPDATE users SET salary=30000, created_at=? WHERE id=?", new Date(Date.now() - 40 * 86_400_000).toISOString(), cashier.id);
  db.run("DELETE FROM attendance WHERE user_id=?", cashier.id);
  // no duty time: not tracked, cannot be marked
  db.run("UPDATE users SET duty_start=NULL, weekly_off=NULL WHERE id=?", cashier.id); // no weekly off: the test must pass on any day of the week
  const yest = new Date(Date.parse(`${db.pkDate()}T12:00:00+05:00`) - 86_400_000).toISOString().slice(0, 10);
  assert.equal((await call("admin", "POST", "/api/attendance/mark", { user_id: cashier.id, day: yest })).status, 404);
  // with a duty time the munshi's unmarked days are cut — so he is listed and can be marked
  ok(await call("admin", "PATCH", `/api/staff/${cashier.id}/duty`, { duty_start: "09:00" }), "duty");
  const month = yest.slice(0, 7);
  const before = ok(await call("admin", "GET", `/api/attendance?month=${month}`), "att").staff.find((s: any) => s.user.id === cashier.id);
  assert.ok(before, "munshi with a duty time is on the attendance list");
  assert.equal(before.days.find((d: any) => d.day === yest).status, "absent");
  const cut0 = before.salary_cut;
  assert.ok(cut0 >= 1000);
  ok(await call("admin", "POST", "/api/attendance/mark", { user_id: cashier.id, day: yest, present: true, note: "bhool gaya" }), "mark");
  const row = db.get("SELECT * FROM attendance WHERE user_id=? AND day=?", cashier.id, yest)!;
  assert.equal(row.source, "manual");
  assert.equal(row.note, "bhool gaya");
  assert.ok(row.marked_by);
  assert.equal(row.check_in, new Date(`${yest}T09:00:00+05:00`).toISOString(), "past day: check-in at duty start, not now");
  const after = ok(await call("admin", "GET", `/api/attendance?month=${month}`), "att2").staff.find((s: any) => s.user.id === cashier.id);
  const d = after.days.find((x: any) => x.day === yest);
  assert.equal(d.status, "present");
  assert.ok(d.by);
  assert.equal(after.salary_cut, Math.round((cut0 - 1000) * 100) / 100, "one day (30000 / 30) less cut");
  assert.ok(db.get("SELECT id FROM audit_log WHERE action='attendance.present' AND ref=?", `user:${cashier.id}`), "audited");
  // a future day cannot be marked
  const tomorrow = new Date(Date.parse(`${db.pkDate()}T12:00:00+05:00`) + 86_400_000).toISOString().slice(0, 10);
  assert.equal((await call("admin", "POST", "/api/attendance/mark", { user_id: cashier.id, day: tomorrow })).status, 400);
  // the owner (admin) is never on the list
  assert.equal(after && ok(await call("admin", "GET", `/api/attendance?month=${month}`), "att3").staff.some((s: any) => s.user.id === db.get("SELECT id FROM users WHERE tenant_id=1 AND role='admin' LIMIT 1")!.id), false);
  db.run("UPDATE users SET duty_start=NULL, salary=NULL WHERE id=?", cashier.id);
});

/** Salary needs a photo of the signed salary sheet. */
async function salaryProof() {
  const r = await call("manager", "POST", "/api/ai/read-photo", { kind: "proof", image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" });
  return [r.data.photo_id as number];
}

test("attendance kiosk: only the CEO may check someone in / out without a selfie; it is saved as manual with his name", async () => {
  const kiosk = ok(await call("admin", "GET", "/api/attendance/kiosk"), "kiosk");
  const p = kiosk.find((u: any) => !u.checked_in);
  assert.ok(p, "someone not checked in");
  assert.equal((await call("manager", "POST", "/api/attendance/kiosk/manual", { user_id: p.id, kind: "in" })).status, 403, "manager still needs the selfie");
  const a = ok(await call("admin", "POST", "/api/attendance/kiosk/manual", { user_id: p.id, kind: "in", note: "camera kharab" }), "manual in");
  assert.equal(a.source, "manual"); assert.equal(a.note, "camera kharab"); assert.ok(a.marked_by);
  assert.equal(ok(await call("admin", "GET", "/api/attendance/kiosk"), "k2").find((u: any) => u.id === p.id).checked_in, true);
  const out = ok(await call("admin", "POST", "/api/attendance/kiosk/manual", { user_id: p.id, kind: "out" }), "manual out");
  assert.ok(out.check_out);
  assert.equal((await call("admin", "POST", "/api/attendance/kiosk/manual", { user_id: 1, kind: "in" })).status, 400, "not for the CEO / manager themselves");
});
