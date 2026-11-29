/** Tanker tracking: a trip, the driver's no-login link sending locations, km / stopped / silent, and the alerts. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { Server } from "node:http";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pumpai-tanker-"));
process.env.DB_PATH = path.join(dir, "test.db");
process.env.NODE_ENV = "test";
process.env.ANTHROPIC_API_KEY = "";
process.env.WA_TOKEN = "";

let server: Server;
let base = "";
const tokens: Record<string, string> = {};
async function call(who: string, method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}
const ok = (r: { status: number; data: any }, what: string) => { assert.equal(r.status, 200, `${what}: ${JSON.stringify(r.data)}`); return r.data; };

before(async () => {
  const { app } = await import("../src/index.js");
  await new Promise<void>((r) => { server = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const who of ["admin", "manager", "salesman"]) tokens[who] = (await call("", "POST", "/api/auth/login", { email: `${who}@pumpai.pk`, password: "demo1234" })).data.token;
});
after(() => server?.close());

test("tanker tracking: trip → driver link → locations (km, moving / stopped / silent) → alerts → arrived", async () => {
  const db = await import("../src/db.js");
  const { tankerWatch } = await import("../src/routes/tankerTrack.js");
  assert.equal((await call("salesman", "GET", "/api/tanker-trips")).status, 403, "manager / CEO only");
  assert.equal((await call("manager", "POST", "/api/tanker-trips", { tanker_no: "" })).status, 400, "tanker number needed");
  const trip = ok(await call("manager", "POST", "/api/tanker-trips", { tanker_no: "tlr-5820", driver_name: "Aslam", driver_phone: "03001234567", from_place: "Machike depot", to_place: "Pump", product: "HSD", litres: 25000 }), "create");
  assert.equal(trip.tanker_no, "TLR-5820");
  assert.equal(trip.status, "planned");
  assert.ok(trip.link_token && trip.link_token.length >= 20 && trip.token === undefined);
  assert.equal((await call("manager", "POST", "/api/tanker-trips", { tanker_no: "TLR-5820" })).status, 400, "one running trip per tanker");
  const T = trip.link_token;

  // the driver's link needs no login; a wrong link is refused
  assert.equal((await call("", "GET", "/api/track/not-a-real-token-1234")).status, 404);
  const pub = ok(await call("", "GET", `/api/track/${T}`), "driver view");
  assert.equal(pub.tanker_no, "TLR-5820"); assert.equal(pub.status, "planned"); assert.equal(pub.driver_phone, undefined);
  assert.equal(ok(await call("", "POST", `/api/track/${T}/start`, {}), "start").status, "running");

  // two hours ago → now: about 11 km of road, then standing still for 70 minutes
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  db.run("UPDATE tanker_trips SET created_at=? WHERE token=?", at(200), T);
  const pts = [
    { lat: 31.5000, lng: 74.3000, acc: 10, speed: 12, at: at(120) },
    { lat: 31.5000, lng: 74.3000, acc: 10, at: at(119.9) }, // 6 s later — dropped
    { lat: 31.5500, lng: 74.3000, acc: 10, speed: 14, at: at(110) },
    { lat: 31.6000, lng: 74.3000, acc: 15, speed: 13, at: at(100) },
    { lat: 31.6001, lng: 74.3001, acc: 12, speed: 0, at: at(70) },
    { lat: 31.6002, lng: 74.3000, acc: 9000, at: at(65) }, // a cell-tower guess — not a position
    { lat: 31.6001, lng: 74.3000, acc: 12, speed: 0, at: at(10) },
  ];
  const r1 = ok(await call("", "POST", `/api/track/${T}/ping`, { points: pts }), "ping");
  assert.equal(r1.kept, 5);
  const list = ok(await call("manager", "GET", "/api/tanker-trips"), "list");
  const v = list.active.find((x: any) => x.tanker_no === "TLR-5820");
  assert.ok(Math.abs(v.km - 11.1) < 0.3, `km ${v.km}`);
  assert.equal(v.state, "stopped");
  assert.ok(v.stopped_min >= 99, "stopped since it last moved 150 m");
  assert.equal(v.link_token, T);
  const live = ok(await call("manager", "GET", "/api/tanker-trips/live"), "live");
  assert.ok(live.active.some((x: any) => x.id === v.id && x.state === "stopped" && x.token === undefined), "dashboard card list");
  assert.equal((await call("salesman", "GET", "/api/tanker-trips/live")).status, 403);
  const route = ok(await call("manager", "GET", `/api/tanker-trips/${v.id}`), "route");
  assert.equal(route.points.length, 5);

  // the watch job: stood still > 60 min → alert (once)
  const before = db.get("SELECT COUNT(*) n FROM alerts WHERE type='tanker_stopped'")!.n as number;
  await tankerWatch(1); await tankerWatch(1);
  assert.equal((db.get("SELECT COUNT(*) n FROM alerts WHERE type='tanker_stopped'")!.n as number) - before, 1, "one stopped alert");

  // location stops coming for 40 minutes → silent alert
  db.run("UPDATE tanker_trips SET last_at=? WHERE id=?", at(40), v.id);
  assert.equal(ok(await call("manager", "GET", "/api/tanker-trips"), "list2").active.find((x: any) => x.id === v.id).state, "silent");
  await tankerWatch(1);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='tanker_silent' AND title LIKE '%TLR-5820%'"), "silent alert");

  // the driver taps "Pohanch gaya": trip closed, managers told, further pings ignored, the link shows it is over
  ok(await call("", "POST", `/api/track/${T}/arrive`, {}), "arrive");
  assert.ok(db.get("SELECT id FROM notifications WHERE type='tanker_arrived'"), "managers notified");
  assert.equal(ok(await call("", "POST", `/api/track/${T}/ping`, { points: [{ lat: 31.7, lng: 74.3 }] }), "late ping").kept, 0);
  const after2 = ok(await call("manager", "GET", "/api/tanker-trips"), "list3");
  assert.ok(after2.done.some((x: any) => x.id === v.id && x.status === "arrived"));
  assert.equal((await call("manager", "POST", `/api/tanker-trips/${v.id}/cancel`, {})).status, 400, "already closed");

  // a new link makes the old one stop working; a trip can be cancelled by the manager
  const t2 = ok(await call("manager", "POST", "/api/tanker-trips", { tanker_no: "LES-777" }), "trip 2");
  const t2b = ok(await call("manager", "POST", `/api/tanker-trips/${t2.id}/new-link`, {}), "new link");
  assert.notEqual(t2b.link_token, t2.link_token);
  assert.equal((await call("", "GET", `/api/track/${t2.link_token}`)).status, 404);
  assert.equal(ok(await call("manager", "POST", `/api/tanker-trips/${t2.id}/cancel`, {}), "cancel").status, "cancelled");
  assert.equal(ok(await call("", "GET", `/api/track/${t2b.link_token}`), "cancelled view").status, "cancelled");
});

test("Traccar Client: a tanker's device code — OsmAnd and JSON formats feed its open trip, in the background", async () => {
  const db = await import("../src/db.js");
  const tk = db.get("SELECT id, number FROM tankers WHERE tenant_id=1 AND active=1 ORDER BY id LIMIT 1") as any
    ?? { id: (db.run("INSERT INTO tankers (tenant_id,number,created_at) VALUES (1,'TRC-100',?)", new Date().toISOString()) as any).id, number: "TRC-100" };
  assert.equal((await call("salesman", "POST", `/api/tankers/${tk.id}/tracker-code`, {})).status, 403);
  const c1 = ok(await call("manager", "POST", `/api/tankers/${tk.id}/tracker-code`, {}), "code");
  assert.ok(/^[A-Z0-9]{8}$/.test(c1.tracker_code));
  assert.equal(ok(await call("manager", "POST", `/api/tankers/${tk.id}/tracker-code`, {}), "same").tracker_code, c1.tracker_code, "made once");
  const code = c1.tracker_code;
  const get = (q: string) => fetch(`${base}/api/traccar?${q}`).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));

  // unknown device / no trip yet: refused / just marks the phone connected
  assert.equal((await get("id=NOPE1234&lat=31.5&lon=74.3")).status, 404);
  const idle = ok(await get(`id=${code.toLowerCase()}&lat=31.5&lon=74.3&timestamp=${Math.floor(Date.now() / 1000)}`), "no trip");
  assert.equal(idle.kept, 0);
  assert.ok(db.get("SELECT tracker_seen FROM tankers WHERE id=?", tk.id)!.tracker_seen, "phone seen");

  // a trip for that tanker: the first point starts it (no button on the phone needed)
  const trip = ok(await call("manager", "POST", "/api/tanker-trips", { tanker_id: tk.id, to_place: "Pump" }), "trip");
  db.run("UPDATE tanker_trips SET created_at=? WHERE id=?", new Date(Date.now() - 3600_000).toISOString(), trip.id); // made an hour ago
  const t0 = Math.floor(Date.now() / 1000) - 600;
  const r1 = ok(await get(`id=${code}&lat=31.5&lon=74.3&timestamp=${t0}&speed=20&accuracy=8`), "osmand");
  assert.equal(r1.trip, trip.id); assert.equal(r1.kept, 1);
  // form POST (older app) and the JSON format (newer app), seconds apart → one kept per 20 s
  const form = await fetch(`${base}/api/traccar`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `id=${code}&lat=31.52&lon=74.3&timestamp=${t0 + 120}` });
  assert.equal(form.status, 200);
  const js = await fetch(`${base}/api/traccar`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_id: code, location: { timestamp: new Date((t0 + 240) * 1000).toISOString(), coords: { latitude: 31.54, longitude: 74.3, speed: 11, accuracy: 6 } } }) });
  assert.equal(js.status, 200, await js.text());
  const v = ok(await call("manager", "GET", "/api/tanker-trips"), "list").active.find((x: any) => x.id === trip.id);
  assert.equal(v.status, "running");
  assert.ok(Math.abs(v.km - 4.45) < 0.2, `km ${v.km}`);
  assert.ok(Math.abs(v.last_speed - 11) < 0.01, "JSON speed is m/s");
  const pts = ok(await call("manager", "GET", `/api/tanker-trips/${trip.id}`), "route").points;
  assert.equal(pts.length, 3);
  assert.ok(Math.abs(pts[0].speed - 20 * 0.514444) < 0.01, "OsmAnd speed is knots");
  // a fresh code: the old phone no longer counts
  const c2 = ok(await call("manager", "POST", `/api/tankers/${tk.id}/tracker-code`, { renew: true }), "renew");
  assert.notEqual(c2.tracker_code, code);
  assert.equal((await get(`id=${code}&lat=31.6&lon=74.3`)).status, 404);
  ok(await call("manager", "POST", `/api/tanker-trips/${trip.id}/arrive`, {}), "close");
});
