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

test("Tanker tracking extras: places + auto arrive, depot wait, stops, over-speed, night, battery, ETA, client link, no-trip, report, live, cleanup, suspect", async () => {
  const db = await import("../src/db.js");
  const tt = await import("../src/routes/tankerTrack.js");
  const T = 1;
  // places: depot, the pump (destination), a client
  const depot = ok(await call("manager", "POST", "/api/tanker-places", { name: "Machike depot", kind: "depot", lat: 31.40, lng: 74.20, radius_m: 300 }), "depot");
  const pump = ok(await call("manager", "POST", "/api/tanker-places", { name: "Apna pump", kind: "pump", lat: 31.60, lng: 74.20, radius_m: 300 }), "pump");
  assert.equal((await call("salesman", "POST", "/api/tanker-places", { name: "X", lat: 1, lng: 1 })).status, 403);
  // night window = the current Pakistan hour, so this trip "drives at night"
  // (from the hour of 70 min ago to the next hour — so it holds whatever minute the test runs at)
  const hr = new Date(Date.now() + 5 * 3600_000 - 70 * 60_000).getUTCHours();
  ok(await call("manager", "PUT", "/api/tanker-settings", { speed: 60, nightFrom: hr, nightTo: (new Date(Date.now() + 5 * 3600_000).getUTCHours() + 1) % 24, stopMin: 20 }), "settings");
  const tk = db.get("SELECT id, number FROM tankers WHERE tenant_id=1 AND active=1 ORDER BY id DESC LIMIT 1") as any;
  db.run("UPDATE tanker_trips SET status='cancelled' WHERE tenant_id=1 AND status IN ('planned','running')");
  const trip = ok(await call("manager", "POST", "/api/tanker-trips", { tanker_id: tk.id, from_place_id: depot.id, to_place_id: pump.id, client_name: "Okara client", client_phone: "03001112223" }), "trip");
  assert.equal(trip.to_place, "Apna pump"); assert.ok(trip.client_link_token);
  db.run("UPDATE tanker_trips SET created_at=? WHERE id=?", new Date(Date.now() - 4 * 3600_000).toISOString(), trip.id);
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  const send = (points: any[], battery?: number) => call("", "POST", `/api/track/${trip.link_token}/ping`, { points, battery });

  // waits 50 min at the depot, then drives fast (over the 60 km/h limit), halts 30 min at a place that is nowhere known
  ok(await send([{ lat: 31.4000, lng: 74.2000, acc: 10, speed: 0, at: at(120) }, { lat: 31.4001, lng: 74.2001, acc: 10, speed: 0, at: at(70) },
    { lat: 31.4400, lng: 74.2000, acc: 10, speed: 25, at: at(65) }, { lat: 31.5000, lng: 74.2000, acc: 10, speed: 22, at: at(55) },
    { lat: 31.5001, lng: 74.2001, acc: 10, speed: 0, at: at(50) }, { lat: 31.5002, lng: 74.2000, acc: 10, speed: 0, at: at(25) },
    { lat: 31.5300, lng: 74.2000, acc: 10, speed: 14, at: at(5) }], 12), "drive");
  let v = ok(await call("manager", "GET", "/api/tanker-trips"), "list").active.find((x: any) => x.id === trip.id);
  assert.equal(v.state, "moving");
  assert.ok(v.depot_wait_min >= 50 && v.depot_wait_min <= 60, `depot wait ${v.depot_wait_min}`);
  assert.ok(v.flags.overspeed >= 1, "over-speed");
  assert.ok(v.flags.night >= 1, "night");
  assert.ok(v.eta_min > 0 && v.left_km > 8 && v.left_km < 10, `eta ${v.eta_min} left ${v.left_km}`);
  const det = ok(await call("manager", "GET", `/api/tanker-trips/${trip.id}`), "detail");
  assert.ok(det.visits.some((x: any) => x.place_name === "Machike depot" && x.out_at), "depot visit with out time");
  const unknown = det.stops.find((s: any) => s.place_id == null);
  assert.ok(unknown && unknown.minutes >= 19, `unknown stop ${JSON.stringify(det.stops)}`);
  assert.ok(det.stops.some((s: any) => s.place_id === depot.id), "depot halt is a known stop");

  // watch: low battery alert; the client ETA message once
  db.run("UPDATE tanker_trips SET last_at=? WHERE id=?", at(5), trip.id);
  db.run("UPDATE tanker_trips SET to_lat=?, to_lng=? WHERE id=?", 31.54, 74.20, trip.id); // nearly there → ETA under 30 min
  await tt.tankerWatch(T); await tt.tankerWatch(T);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='tanker_battery'"), "battery alert");
  assert.equal(db.get("SELECT COUNT(*) n FROM outbox WHERE kind='tanker_eta' AND ref=?", `trip:${trip.id}`)!.n, 1, "client told once");
  // the client's live link (no login) — no driver phone / token in it
  const cv = ok(await call("", "GET", `/api/track-view/${trip.client_link_token}`), "client view");
  assert.equal(cv.tanker_no, String(tk.number).toUpperCase()); assert.equal(cv.status, "running"); assert.equal(cv.driver_phone, undefined); assert.ok(cv.eta_min != null);
  assert.equal((await call("", "GET", "/api/track-view/nope-nope-nope-nope")).status, 404);

  // live long-poll: a screen waiting on the current version is answered as soon as a point comes
  const v0 = ok(await call("manager", "GET", "/api/tanker-trips/live"), "live").version;
  const t0 = Date.now();
  const waiting = call("manager", "GET", `/api/tanker-trips/live?v=${v0}`);
  await new Promise((r) => setTimeout(r, 300));
  db.run("UPDATE tanker_trips SET to_lat=?, to_lng=? WHERE id=?", 31.60, 74.20, trip.id);
  // drives into the pump's circle → the trip closes by itself
  ok(await send([{ lat: 31.5990, lng: 74.2000, acc: 10, speed: 8, at: at(1) }]), "arrive");
  const lv = ok(await waiting, "woken");
  assert.ok(Date.now() - t0 < 5000 && lv.version > v0, "answered at once");
  const closed = db.get("SELECT status, arrived_auto FROM tanker_trips WHERE id=?", trip.id)!;
  assert.deepEqual([closed.status, closed.arrived_auto], ["arrived", 1]);
  assert.ok(db.get("SELECT id FROM notifications WHERE type='tanker_arrived' AND body LIKE '%receive%'"), "pump arrival offers the delivery");

  // a short delivery from the same tanker after a trip with an unknown stop → suspect alert
  const tank = db.get("SELECT k.id FROM tanks k JOIN stations s ON s.id=k.station_id WHERE s.tenant_id=1 LIMIT 1")!;
  db.run("INSERT INTO deliveries (tank_id,supplier,tanker_no,invoice_l,received_l,shortage_pct,created_at) VALUES (?,?,?,?,?,?,?)", tank.id, "x", tk.number, 10000, 9900, 1, new Date().toISOString());
  await tt.tankerWatch(T);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='tanker_suspect'"), "suspect alert");

  // Traccar phone moving with no trip → alert
  const code = ok(await call("manager", "POST", `/api/tankers/${tk.id}/tracker-code`, {}), "code").tracker_code;
  const g = (q: string) => fetch(`${base}/api/traccar?${q}`).then((r) => r.status);
  assert.equal(await g(`id=${code}&lat=31.60&lon=74.20&batt=80`), 200);
  assert.equal(await g(`id=${code}&lat=31.62&lon=74.20`), 200);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='tanker_no_trip'"), "no-trip alert");
  assert.equal(db.get("SELECT battery FROM tankers WHERE id=?", tk.id)!.battery, 80);

  // report: tanker / driver scorecard / days / idle
  const rep = ok(await call("manager", "GET", "/api/tanker-report"), "report");
  const row = rep.tankers.find((x: any) => x.name === String(tk.number).toUpperCase());
  assert.ok(row && row.trips >= 1 && row.km > 20 && row.overspeed >= 1 && row.unknown_stops >= 1 && row.auto_arrived >= 1, JSON.stringify(row));
  assert.ok(row.drive_min > 20 && row.stop_min >= 70, `drive ${row.drive_min} stop ${row.stop_min}`);
  assert.ok(rep.drivers.every((d: any) => d.score <= 100 && d.score >= 0));
  assert.ok(Array.isArray(rep.idle) && Array.isArray(rep.days));

  // cleanup: points of a trip closed long ago go; the trip and its stops stay
  db.run("UPDATE tanker_trips SET arrived_at=? WHERE id=?", new Date(Date.now() - 200 * 86_400_000).toISOString(), trip.id);
  assert.ok(tt.tankerCleanup(T) >= 5);
  assert.equal(db.get("SELECT COUNT(*) n FROM tanker_pings WHERE trip_id=?", trip.id)!.n, 0);
  assert.ok(db.get("SELECT COUNT(*) n FROM tanker_stops WHERE trip_id=?", trip.id)!.n >= 2);
  ok(await call("manager", "DELETE", `/api/tanker-places/${depot.id}`), "remove place");
});

test("Tanker history: filters (dates, tanker, driver, status, flagged, search), totals, pages, one tanker's day", async () => {
  const day = (n: number) => new Date(Date.now() + 5 * 3600_000 - n * 86_400_000).toISOString().slice(0, 10);
  assert.equal((await call("salesman", "GET", "/api/tanker-history")).status, 403);
  const all = ok(await call("manager", "GET", `/api/tanker-history?from=${day(30)}&to=${day(0)}&size=500`), "all");
  assert.ok(all.totals.trips >= 4, `trips ${all.totals.trips}`);
  assert.equal(all.rows.length, all.totals.trips);
  assert.ok(all.tankers.includes("TLR-5820") && all.drivers.includes("Aslam"));
  // tanker filter (loose spelling), driver filter, status, search
  const one = ok(await call("manager", "GET", "/api/tanker-history?tanker=tlr%205820"), "tanker");
  assert.ok(one.rows.length >= 1 && one.rows.every((r: any) => r.tanker_no === "TLR-5820"));
  assert.ok(ok(await call("manager", "GET", "/api/tanker-history?driver=aslam"), "driver").rows.every((r: any) => r.driver_name === "Aslam"));
  const canc = ok(await call("manager", "GET", "/api/tanker-history?status=cancelled"), "cancelled");
  assert.ok(canc.rows.length >= 1 && canc.rows.every((r: any) => r.status === "cancelled"));
  assert.ok(ok(await call("manager", "GET", "/api/tanker-history?q=machike"), "search").rows.length >= 1);
  // only trips with an alert: the extras trip had over-speed / unknown stop
  const fl = ok(await call("manager", "GET", "/api/tanker-history?flagged=1"), "flagged");
  assert.ok(fl.rows.length >= 1 && fl.rows.every((r: any) => r.unknown_stops || r.overspeed || r.night || r.low_battery));
  assert.ok(fl.rows.some((r: any) => r.depot_min >= 50 && r.unknown_stops >= 1 && r.km > 20 && r.overspeed >= 1));
  assert.ok(fl.rows.every((r: any) => r.minutes >= 0), "never a negative trip time");
  // pages
  const p1 = ok(await call("manager", "GET", "/api/tanker-history?size=2&page=1"), "p1"), p2 = ok(await call("manager", "GET", "/api/tanker-history?size=2&page=2"), "p2");
  assert.equal(p1.rows.length, 2); assert.ok(p1.pages >= 2); assert.notEqual(p1.rows[0].id, p2.rows[0].id);
  // nothing in a range long ago
  assert.equal(ok(await call("manager", "GET", "/api/tanker-history?from=2020-01-01&to=2020-01-31"), "old").totals.trips, 0);
  // one tanker's day: its trips with routes
  const d = ok(await call("manager", "GET", `/api/tanker-history/day?tanker=TLR-5820&date=${day(0)}`), "day");
  assert.ok(d.trips.length >= 1 && d.trips.every((x: any) => x.trip.tanker_no === "TLR-5820"));
});

test("One-click trips: usual routes, Dobara (repeat), and the automatic trip when a Traccar tanker leaves a saved place", async () => {
  const db = await import("../src/db.js");
  const at = new Date().toISOString();
  const tk = { id: (db.run("INSERT INTO tankers (tenant_id,number,created_at) VALUES (1,'RPT-777',?)", at) as any).id, no: "RPT-777" };
  const A = ok(await call("manager", "POST", "/api/tanker-places", { name: "Rpt depot", kind: "depot", lat: 30.10, lng: 73.10, radius_m: 300 }), "A");
  const B = ok(await call("manager", "POST", "/api/tanker-places", { name: "Rpt pump", kind: "pump", lat: 30.30, lng: 73.10, radius_m: 300 }), "B");
  // three trips A → B, one elsewhere
  for (let i = 0; i < 3; i++) {
    const t = ok(await call("manager", "POST", "/api/tanker-trips", { tanker_id: tk.id, driver_name: "Rafiq", from_place_id: A.id, to_place_id: B.id, product: "HSD", litres: 20000 + i }), "trip");
    ok(await call("manager", "POST", `/api/tanker-trips/${t.id}/arrive`, {}), "arrive");
  }
  const o = ok(await call("manager", "POST", "/api/tanker-trips", { tanker_id: tk.id, from_place_id: A.id, to_place: "Kahin aur" }), "other");
  ok(await call("manager", "POST", `/api/tanker-trips/${o.id}/arrive`, {}), "arrive");

  assert.equal((await call("salesman", "GET", "/api/tanker-quick")).status, 403);
  const q = ok(await call("manager", "GET", "/api/tanker-quick"), "quick").filter((r: any) => r.tanker_no === tk.no);
  assert.equal(q[0].times, 3); assert.equal(q[0].from_place, "Rpt depot"); assert.equal(q[0].to_place, "Rpt pump");
  assert.equal(q[0].litres, 20002, "latest trip's litres"); assert.equal(q[0].busy, false);

  // Dobara: one click → same tanker / driver / route / fuel, a fresh driver link
  const r = ok(await call("manager", "POST", `/api/tanker-trips/${q[0].trip_id}/repeat`, {}), "repeat");
  assert.deepEqual([r.tanker_no, r.driver_name, r.from_place, r.to_place, r.product, r.litres, r.status], [tk.no, "Rafiq", "Rpt depot", "Rpt pump", "HSD", 20002, "planned"]);
  assert.ok(r.link_token);
  assert.equal((await call("manager", "POST", `/api/tanker-trips/${q[0].trip_id}/repeat`, {})).status, 400, "already on a trip");
  assert.equal(ok(await call("manager", "GET", "/api/tanker-quick"), "busy").find((x: any) => x.tanker_no === tk.no), undefined, "a tanker on the road is not offered");
  ok(await call("manager", "POST", `/api/tanker-trips/${r.id}/cancel`, {}), "cancel");

  // the automatic trip: off by default → only the no-trip alert
  const code = ok(await call("manager", "POST", `/api/tankers/${tk.id}/tracker-code`, {}), "code").tracker_code;
  const g = (lat: number) => fetch(`${base}/api/traccar?id=${code}&lat=${lat}&lon=73.10`).then((x) => x.json());
  await g(30.10); await g(30.12);
  assert.equal(db.get("SELECT COUNT(*) n FROM tanker_trips WHERE tanker_no=? AND status IN ('planned','running')", tk.no)!.n, 0, "off by default");
  // switched on: parked at the depot, then leaves it → its usual trip (depot → pump) starts by itself and is tracked
  ok(await call("manager", "PUT", "/api/tanker-settings", { autoTrip: 1 }), "on");
  assert.equal(ok(await call("manager", "GET", "/api/tanker-trips"), "s").settings.autoTrip, 1);
  db.run("UPDATE tankers SET anchor_lat=NULL, anchor_lng=NULL WHERE id=?", tk.id);
  await g(30.10);
  const res = await g(30.12);
  assert.equal(res.auto, true);
  const auto = db.get("SELECT * FROM tanker_trips WHERE id=?", res.trip)!;
  assert.deepEqual([auto.status, auto.from_place, auto.to_place, auto.driver_name, auto.created_by], ["running", "Rpt depot", "Rpt pump", "Rafiq", "Auto (Traccar)"]);
  assert.ok(db.get("SELECT id FROM notifications WHERE type='tanker_auto_trip'"), "managers told");
  assert.equal(db.get("SELECT COUNT(*) n FROM tanker_pings WHERE trip_id=?", auto.id)!.n, 1, "the point is on the trip");
  // a tanker leaving somewhere unknown: no trip made
  ok(await call("manager", "POST", `/api/tanker-trips/${auto.id}/cancel`, {}), "cancel auto");
  db.run("UPDATE tankers SET anchor_lat=NULL, anchor_lng=NULL WHERE id=?", tk.id);
  await g(29.50); assert.equal((await g(29.52)).auto, undefined);
  ok(await call("manager", "PUT", "/api/tanker-settings", { autoTrip: 0 }), "off");
});

test("Hardware GPS tracker: bind IMEI, OsmAnd + Traccar Server forward, ignition / power, power-cut + SOS alerts", async () => {
  const db = await import("../src/db.js");
  const at = new Date().toISOString();
  const tk = { id: (db.run("INSERT INTO tankers (tenant_id,number,created_at) VALUES (1,'HW-9001',?)", at) as any).id, no: "HW-9001" };
  const IMEI = "359633100000077";
  // bind: manager only, validated, one device per tanker
  assert.equal((await call("salesman", "POST", `/api/tankers/${tk.id}/device-imei`, { imei: IMEI })).status, 403);
  assert.equal((await call("manager", "POST", `/api/tankers/${tk.id}/device-imei`, { imei: "12" })).status, 400, "too short");
  assert.equal(ok(await call("manager", "POST", `/api/tankers/${tk.id}/device-imei`, { imei: ` ${IMEI} ` }), "bind").device_imei, IMEI, "spaces trimmed");
  const other = (db.run("INSERT INTO tankers (tenant_id,number,created_at) VALUES (1,'HW-9002',?)", at) as any).id;
  assert.equal((await call("manager", "POST", `/api/tankers/${other}/device-imei`, { imei: IMEI })).status, 400, "already on another tanker");

  const g = (q: string) => fetch(`${base}/api/traccar?${q}`).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));
  // OsmAnd from the device, by its IMEI: ignition on, vehicle power connected
  assert.equal((await g(`id=${IMEI}&lat=30.70&lon=73.70&ignition=true&charge=true`)).status, 200);
  let row = db.get("SELECT ignition, power, tracker_seen FROM tankers WHERE id=?", tk.id)!;
  assert.deepEqual([row.ignition, row.power], [1, 1]); assert.ok(row.tracker_seen, "device seen");
  // the shown list carries the device state
  const shown = ok(await call("manager", "GET", "/api/tanker-trips"), "list").tankers.find((x: any) => x.id === tk.id);
  assert.deepEqual([shown.device_imei, shown.ignition, shown.power], [IMEI, 1, 1]);

  // power cut (taar kaati): connected → cut raises an alert
  assert.equal(db.get("SELECT COUNT(*) n FROM alerts WHERE type='tanker_power_cut'")!.n, 0);
  await g(`id=${IMEI}&lat=30.70&lon=73.70&charge=false`);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='tanker_power_cut'"), "power-cut alert");
  assert.ok(db.get("SELECT id FROM tanker_events WHERE kind='power_cut' AND tanker_id=?", tk.id), "power-cut event");
  assert.equal(db.get("SELECT power FROM tankers WHERE id=?", tk.id)!.power, 0);
  // a phone (no power field) never trips it
  db.run("UPDATE tankers SET power=1 WHERE id=?", tk.id);
  await g(`id=${IMEI}&lat=30.70&lon=73.70`);
  assert.equal(db.get("SELECT power FROM tankers WHERE id=?", tk.id)!.power, 1, "no field → unchanged");

  // SOS alarm
  await g(`id=${IMEI}&lat=30.70&lon=73.70&alarm=sos`);
  assert.ok(db.get("SELECT id FROM alerts WHERE type='tanker_sos'"), "SOS alert");

  // a trip: Traccar Server "forward" JSON (position in knots, device.uniqueId) lands on it
  const trip = ok(await call("manager", "POST", "/api/tanker-trips", { tanker_id: tk.id, to_place: "Pump" }), "trip");
  db.run("UPDATE tanker_trips SET created_at=? WHERE id=?", new Date(Date.now() - 3600_000).toISOString(), trip.id);
  const fwd = (lat: number, minAgo: number, knots: number, attrs: any = {}) => fetch(`${base}/api/traccar`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ device: { uniqueId: IMEI, name: tk.no }, position: { latitude: lat, longitude: 73.70, speed: knots, fixTime: new Date(Date.now() - minAgo * 60_000).toISOString(), attributes: { ignition: true, charge: true, ...attrs } } }) });
  assert.equal((await fwd(30.70, 10, 20)).status, 200);
  assert.equal((await fwd(30.75, 5, 22)).status, 200);
  const v = ok(await call("manager", "GET", "/api/tanker-trips"), "l").active.find((x: any) => x.id === trip.id);
  assert.equal(v.status, "running", "a forwarded point starts the trip");
  const pts = ok(await call("manager", "GET", `/api/tanker-trips/${trip.id}`), "route").points;
  assert.equal(pts.length, 2);
  assert.ok(Math.abs(pts[0].speed - 20 * 0.514444) < 0.01, "forward speed is knots");
  ok(await call("manager", "POST", `/api/tanker-trips/${trip.id}/arrive`, {}), "close");

  // clear the IMEI → the device is no longer known
  assert.equal(ok(await call("manager", "POST", `/api/tankers/${tk.id}/device-imei`, { imei: "" }), "clear").device_imei, null);
  assert.equal((await g(`id=${IMEI}&lat=30.70&lon=73.70`)).status, 404);
});

test("Tanker tracking module off: the GPS device / phone app is refused and the watch job skips the pump", async () => {
  const db = await import("../src/db.js");
  const { forgetModules } = await import("../src/auth.js");
  const tt = await import("../src/routes/tankerTrack.js");
  const tk = { id: (db.run("INSERT INTO tankers (tenant_id,number,created_at) VALUES (1,'OFF-1',?)", new Date().toISOString()) as any).id };
  const code = ok(await call("manager", "POST", `/api/tankers/${tk.id}/tracker-code`, {}), "code").tracker_code;
  const g = () => fetch(`${base}/api/traccar?id=${code}&lat=31.5&lon=74.3`).then((r) => r.status);
  assert.equal(await g(), 200, "on: accepted");
  db.setSetting(1, "module_tankers", "0"); forgetModules(1);
  try {
    assert.equal(await g(), 403, "off: device refused");
    assert.equal((await call("manager", "GET", "/api/tanker-trips")).status, 403, "off: screen refused");
    assert.equal(await tt.tankerWatch(1), 0, "off: job does nothing");
  } finally { db.setSetting(1, "module_tankers", "1"); forgetModules(1); }
  assert.equal(await g(), 200, "on again");
});
