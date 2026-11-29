/**
 * Tanker tracking: where each tanker is, from the driver's own phone (a no-login link, or the Traccar Client app in
 * the background).
 *  - Trips: tanker, driver, from → to (a saved place or free text), optional client to keep informed.
 *  - Saved places (depot / pump / client) with a radius: entering the trip's destination closes the trip by itself;
 *    every place visited (and how long, e.g. waiting at the depot) is kept.
 *  - Each trip keeps its stops; a stop at no known place is flagged ("anjaan jagah") — where fuel goes missing.
 *  - Events for alerts and the driver scorecard: over-speed, night driving, unknown stop, moving with no trip, low battery.
 *  - ETA to a saved destination; the client can get a live link and a "30 min mein" WhatsApp.
 *  - Report per tanker / driver, idle tankers, trip replay. Old location points are cleared after a while.
 *  - The manager's screens get changes at once (long-poll on /tanker-trips/live).
 * Nothing here writes stock, khata or the books; arriving at a pump only offers the delivery form, pre-filled.
 */
import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { all, get, run, now, getSetting, setSetting } from "../db.js";
import { h, parse, tid, requirePerm, requireModule, tankersModuleOn } from "../auth.js";
import { AppError, audit, createAlert } from "../services.js";
import { notify, staff } from "../notifications.js";
import { sendDirect } from "../whatsapp/cloud.js";
import { config } from "../config.js";

export const tankerTrack = Router();
export const tankerTrackPublic = Router();
/* "Tanker tracking" is a paid add-on module: with it off, the screens, the driver / client links, the phone app and the
 * GPS device are all refused, and the background jobs skip the pump. (This router is mounted on the whole /api, so the
 * guard is on the tanker paths only.) */
tankerTrack.use(["/tanker-trips", "/tanker-places", "/tanker-settings", "/tanker-report", "/tanker-history", "/tanker-quick", "/tanker-fleet", "/tankers/:id/tracker-code", "/tankers/:id/device-imei"],
  requireModule("tankers"));
const OFF_MSG = "Tanker tracking is pump par band hai";
const needOn = (t: number) => { if (!tankersModuleOn(t)) throw new AppError(403, OFF_MSG); };

const MIN_GAP_MS = 20_000; // points closer together than this are dropped (the phone sends about one a minute)
const MOVE_M = 150; // moved at least this far → the tanker is moving again
const STOP_RECORD_MIN = 5; // a halt this long is kept as a stop
export const STOP_ALERT_MIN = 60, SILENT_ALERT_MIN = 30;

/** owner-set limits (Tanker tracking → Settings) */
export function tankerCfg(t: number) {
  const n = (k: string, d: number) => { const v = Number(getSetting(t, k, String(d))); return Number.isFinite(v) ? v : d; };
  return { speed: n("tanker_speed_kmh", 70), nightFrom: n("tanker_night_from", 0), nightTo: n("tanker_night_to", 5), stopMin: n("tanker_stop_min", 20),
    keepDays: n("tanker_keep_days", 90), idleDays: n("tanker_idle_days", 3), etaNotify: n("tanker_eta_notify_min", 30), lowBattery: n("tanker_low_battery", 15),
    autoTrip: n("tanker_auto_trip", 0) };
}

/** metres between two points (haversine) */
export function distM(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
}
const newToken = () => crypto.randomBytes(18).toString("base64url");
const pkHour = (ms: number) => new Date(ms + 5 * 3600_000).getUTCHours();
const pkDay = (ms: number) => new Date(ms + 5 * 3600_000).toISOString().slice(0, 10);
const inNight = (h: number, from: number, to: number) => (from === to ? false : from < to ? h >= from && h < to : h >= from || h < to);
const placesOf = (t: number) => all("SELECT * FROM tanker_places WHERE tenant_id=? AND active=1", t);
/** the saved place a point is inside (nearest, if several) */
function placeAt(places: any[], p: { lat: number; lng: number }) {
  let best: any = null, bd = Infinity;
  for (const pl of places) { const d = distM(pl, p); if (d <= pl.radius_m && d < bd) { best = pl; bd = d; } }
  return best;
}
const ownTrip = (t: number, id: number) => {
  const r = get("SELECT * FROM tanker_trips WHERE id=? AND tenant_id=?", id, t);
  if (!r) throw new AppError(404, "Trip nahi mila");
  return r;
};

/* ---- live updates: a manager's screen waits on /tanker-trips/live?v=N and is answered the moment something changes ---- */
const live = new Map<number, { v: number; waiters: Set<() => void> }>();
const liveOf = (t: number) => { let x = live.get(t); if (!x) { x = { v: 1, waiters: new Set() }; live.set(t, x); } return x; };
export function bump(t: number) { const x = liveOf(t); x.v++; for (const w of [...x.waiters]) w(); x.waiters.clear(); }

/** ETA to a saved destination: straight line × 1.25 for the road, at this trip's own average speed (15–70 km/h). */
function etaOf(r: any) {
  if (r.status !== "running" || r.last_lat == null || r.to_lat == null) return { eta_min: null, left_km: null };
  const leftKm = (distM({ lat: r.last_lat, lng: r.last_lng }, { lat: r.to_lat, lng: r.to_lng }) * 1.25) / 1000;
  const hrs = r.started_at && r.last_at ? (Date.parse(r.last_at) - Date.parse(r.started_at)) / 3600_000 : 0;
  const avg = Math.min(70, Math.max(15, hrs > 0.2 && r.km > 1 ? r.km / hrs : 40));
  return { eta_min: leftKm < 0.3 ? 0 : Math.round((leftKm / avg) * 60), left_km: Math.round(leftKm * 10) / 10 };
}
/** what the manager sees for a trip: its state right now (moving / stopped / silent), ETA, depot wait, flags */
function view(r: any) {
  const nowMs = Date.now();
  const lastMs = r.last_at ? Date.parse(r.last_at) : null;
  const movedMs = r.moved_at ? Date.parse(r.moved_at) : lastMs;
  const state = r.status !== "running" ? r.status
    : !lastMs ? "waiting"
    : nowMs - lastMs > SILENT_ALERT_MIN * 60_000 ? "silent"
    : movedMs != null && nowMs - movedMs > 15 * 60_000 ? "stopped" : "moving";
  const inPlace = r.in_place_id ? get("SELECT name, kind FROM tanker_places WHERE id=?", r.in_place_id) : null;
  const depot = get(`SELECT COALESCE(SUM((julianday(COALESCE(v.out_at, ?)) - julianday(v.in_at)) * 1440), 0) m FROM tanker_visits v JOIN tanker_places p ON p.id=v.place_id
    WHERE v.trip_id=? AND p.kind='depot'`, r.status === "running" ? new Date(nowMs).toISOString() : (r.arrived_at ?? r.last_at ?? new Date(nowMs).toISOString()), r.id)!.m as number;
  const flags = all("SELECT kind, COUNT(*) n FROM tanker_events WHERE trip_id=? GROUP BY kind", r.id).reduce((a: Record<string, number>, x) => { a[x.kind as string] = x.n as number; return a; }, {});
  return { ...r, token: undefined, client_token: undefined, link_token: r.token, client_link_token: r.client_token, state,
    minutes_since: lastMs ? Math.round((nowMs - lastMs) / 60_000) : null,
    waiting_min: state === "planned" || state === "waiting" ? Math.max(0, Math.round((nowMs - Date.parse(r.started_at ?? r.created_at)) / 60_000)) : null,
    stopped_min: state === "stopped" && movedMs != null ? Math.round((nowMs - movedMs) / 60_000) : null,
    at_place: inPlace ? { name: inPlace.name, kind: inPlace.kind } : null, depot_wait_min: Math.round(depot), flags, ...etaOf(r) };
}
const activeTrips = (t: number) => all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status IN ('planned','running') ORDER BY id DESC", t).map(view);

tankerTrack.get("/tanker-trips", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const cfg = tankerCfg(t);
  // recently closed (2 days) for the live screen; everything older is in History
  const done = all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status IN ('arrived','cancelled') AND COALESCE(arrived_at, created_at) >= ? ORDER BY COALESCE(arrived_at, created_at) DESC LIMIT 30",
    t, new Date(Date.now() - 2 * 86_400_000).toISOString()).map(view);
  const tankers = all(`SELECT tk.id, tk.number, tk.capacity_l, tk.driver_id, tk.tracker_code, tk.tracker_seen, tk.device_imei, tk.ignition, tk.power, tk.battery, tk.last_lat, tk.last_lng, tk.last_at, d.name driver_name, d.phone driver_phone,
      (SELECT MAX(COALESCE(arrived_at, created_at)) FROM tanker_trips x WHERE x.tenant_id=tk.tenant_id AND (x.tanker_id=tk.id OR x.tanker_no=UPPER(tk.number))) last_trip,
      (SELECT COUNT(*) FROM tanker_trips x WHERE x.tenant_id=tk.tenant_id AND (x.tanker_id=tk.id OR x.tanker_no=UPPER(tk.number)) AND x.status IN ('planned','running')) on_trip
    FROM tankers tk LEFT JOIN drivers d ON d.id=tk.driver_id WHERE tk.tenant_id=? AND tk.active=1 ORDER BY tk.number`, t)
    .map((x) => ({ ...x, idle_days: x.on_trip ? 0 : x.last_trip ? Math.floor((Date.now() - Date.parse(x.last_trip)) / 86_400_000) : null }));
  return {
    active: activeTrips(t), done, tankers, version: liveOf(t).v,
    idle: tankers.filter((x) => !x.on_trip && (x.idle_days == null || x.idle_days >= cfg.idleDays)),
    drivers: all("SELECT id, name, phone FROM drivers WHERE tenant_id=? AND active=1 ORDER BY name", t),
    places: placesOf(t), settings: cfg,
  };
}));

/** A tanker's Traccar device code (made once; "new" makes a fresh one and the old phone stops counting). */
tankerTrack.post("/tankers/:id/tracker-code", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const tk = get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", Number(req.params.id), t);
  if (!tk) throw new AppError(404, "Tanker nahi mila");
  if (!tk.tracker_code || req.body?.renew) {
    let code = "";
    for (let i = 0; i < 5 && (!code || get("SELECT id FROM tankers WHERE tracker_code=?", code)); i++)
      code = Array.from(crypto.randomBytes(8), (x) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[x % 31]).join("");
    run("UPDATE tankers SET tracker_code=?, tracker_seen=NULL WHERE id=?", code, tk.id);
    audit(t, req.user!, "tanker.tracker_code", `tanker:${tk.id}`, { number: tk.number });
  }
  return get("SELECT id, number, tracker_code, tracker_seen FROM tankers WHERE id=?", tk.id);
}));

/** Bind (or clear) a fixed hardware GPS tracker's device id / IMEI to a tanker. A wired tracker runs on the vehicle's
 *  battery and the driver can't turn it off; it sends to the same /api/traccar endpoint using this id. */
tankerTrack.post("/tankers/:id/device-imei", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const tk = get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", Number(req.params.id), t);
  if (!tk) throw new AppError(404, "Tanker nahi mila");
  const imei = String(req.body?.imei ?? "").trim().replace(/\s+/g, "");
  if (imei && !/^[0-9A-Za-z]{6,24}$/.test(imei)) throw new AppError(400, "Device id / IMEI sahi nahi (6–24 adad / harf)");
  if (imei) { const other = get("SELECT number FROM tankers WHERE device_imei=? AND id<>?", imei, tk.id); if (other) throw new AppError(400, `Yeh device id pehle se ${other.number} par laga hai`); }
  run("UPDATE tankers SET device_imei=?, ignition=NULL, power=NULL WHERE id=?", imei || null, tk.id);
  audit(t, req.user!, imei ? "tanker.device_imei" : "tanker.device_imei_clear", `tanker:${tk.id}`, { number: tk.number });
  return get("SELECT id, number, device_imei, tracker_seen FROM tankers WHERE id=?", tk.id);
}));

/** The running trips — answered at once, or (with ?v= the version the screen has) as soon as something changes, up to 25 s. */
tankerTrack.get("/tanker-trips/live", requirePerm("stock.manage"), h(async (req, res) => {
  const t = tid(req);
  const x = liveOf(t), seen = Number(req.query.v);
  if (Number.isFinite(seen) && seen === x.v) {
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); x.waiters.delete(done); resolve(); };
      const timer = setTimeout(done, 25_000);
      x.waiters.add(done);
      res.on("close", done); // the screen went away
    });
  }
  return { version: liveOf(t).v, active: activeTrips(t) };
}));

/* ---- saved places ---- */
const placeBody = z.object({ name: z.string().trim().min(2).max(60), kind: z.enum(["depot", "pump", "client", "other"]).default("other"),
  lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), radius_m: z.number().min(50).max(5000).default(300) });
tankerTrack.get("/tanker-places", requirePerm("stock.manage"), h((req) => placesOf(tid(req))));
tankerTrack.post("/tanker-places", requirePerm("stock.manage"), h((req) => {
  const t = tid(req); const b = parse(placeBody, req.body);
  const { id } = run("INSERT INTO tanker_places (tenant_id,name,kind,lat,lng,radius_m,created_at) VALUES (?,?,?,?,?,?,?)", t, b.name, b.kind, b.lat, b.lng, b.radius_m, now());
  audit(t, req.user!, "tanker_place.create", `place:${id}`, { name: b.name }); bump(t);
  return get("SELECT * FROM tanker_places WHERE id=?", id);
}));
tankerTrack.patch("/tanker-places/:id", requirePerm("stock.manage"), h((req) => {
  const t = tid(req); const b = parse(placeBody.partial(), req.body);
  const pl = get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=?", Number(req.params.id), t);
  if (!pl) throw new AppError(404, "Jagah nahi mili");
  const v = { ...pl, ...b };
  run("UPDATE tanker_places SET name=?, kind=?, lat=?, lng=?, radius_m=? WHERE id=?", v.name, v.kind, v.lat, v.lng, v.radius_m, pl.id);
  audit(t, req.user!, "tanker_place.update", `place:${pl.id}`, b); bump(t);
  return get("SELECT * FROM tanker_places WHERE id=?", pl.id);
}));
tankerTrack.delete("/tanker-places/:id", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const pl = get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", Number(req.params.id), t);
  if (!pl) throw new AppError(404, "Jagah nahi mili");
  run("UPDATE tanker_places SET active=0 WHERE id=?", pl.id);
  audit(t, req.user!, "tanker_place.remove", `place:${pl.id}`, { name: pl.name }); bump(t);
  return { ok: true };
}));

/* ---- tankers & drivers on file, kept here too: a pump with Tanker tracking but without the Wholesale module must
 * still be able to add its tankers (needed for the Traccar app / GPS device) and drivers. Same tables as Wholesale → Fleet. ---- */
const fleetTanker = z.object({ number: z.string().trim().min(2).max(30).transform((v) => v.toUpperCase()), capacity_l: z.number().positive().max(100_000).optional().nullable(),
  driver_id: z.number().int().optional().nullable() });
tankerTrack.post("/tanker-fleet/tankers", requirePerm("stock.manage"), h((req) => {
  const t = tid(req); const b = parse(fleetTanker, req.body);
  if (b.driver_id && !get("SELECT id FROM drivers WHERE id=? AND tenant_id=?", b.driver_id, t)) throw new AppError(400, "Driver nahi mila");
  const old = get("SELECT * FROM tankers WHERE tenant_id=? AND number=?", t, b.number);
  if (old?.active) throw new AppError(400, `Tanker ${b.number} pehle se register hai`);
  let id: number;
  if (old) { run("UPDATE tankers SET active=1, capacity_l=COALESCE(?, capacity_l), driver_id=COALESCE(?, driver_id) WHERE id=?", b.capacity_l ?? null, b.driver_id ?? null, old.id); id = old.id; }
  else id = run("INSERT INTO tankers (tenant_id,number,capacity_l,driver_id,created_at) VALUES (?,?,?,?,?)", t, b.number, b.capacity_l ?? null, b.driver_id ?? null, now()).id;
  audit(t, req.user!, "tanker.add", `tanker:${id}`, { number: b.number }); bump(t);
  return get("SELECT * FROM tankers WHERE id=?", id);
}));
tankerTrack.patch("/tanker-fleet/tankers/:id", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const b = parse(z.object({ driver_id: z.number().int().nullable().optional(), capacity_l: z.number().positive().max(100_000).nullable().optional(), active: z.boolean().optional() }), req.body);
  const tk = get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", Number(req.params.id), t);
  if (!tk) throw new AppError(404, "Tanker nahi mila");
  if (b.driver_id && !get("SELECT id FROM drivers WHERE id=? AND tenant_id=?", b.driver_id, t)) throw new AppError(400, "Driver nahi mila");
  if (b.active === false && get("SELECT id FROM tanker_trips WHERE tenant_id=? AND (tanker_id=? OR tanker_no=?) AND status IN ('planned','running')", t, tk.id, String(tk.number).toUpperCase()))
    throw new AppError(400, "Is tanker ka trip chal raha hai — pehle band karein");
  run("UPDATE tankers SET driver_id=?, capacity_l=?, active=? WHERE id=?", b.driver_id !== undefined ? b.driver_id : tk.driver_id, b.capacity_l !== undefined ? b.capacity_l : tk.capacity_l,
    b.active === undefined ? tk.active : b.active ? 1 : 0, tk.id);
  audit(t, req.user!, "tanker.update", `tanker:${tk.id}`, b); bump(t);
  return get("SELECT * FROM tankers WHERE id=?", tk.id);
}));
const fleetDriver = z.object({ name: z.string().trim().min(2).max(60), phone: z.string().trim().max(20).optional().nullable() });
tankerTrack.post("/tanker-fleet/drivers", requirePerm("stock.manage"), h((req) => {
  const t = tid(req); const b = parse(fleetDriver, req.body);
  const id = run("INSERT INTO drivers (tenant_id,name,phone,created_at) VALUES (?,?,?,?)", t, b.name, b.phone || null, now()).id;
  audit(t, req.user!, "driver.add", `driver:${id}`, { name: b.name }); bump(t);
  return get("SELECT id, name, phone FROM drivers WHERE id=?", id);
}));
tankerTrack.patch("/tanker-fleet/drivers/:id", requirePerm("stock.manage"), h((req) => {
  const t = tid(req); const b = parse(fleetDriver.partial().extend({ active: z.boolean().optional() }), req.body);
  const d = get("SELECT * FROM drivers WHERE id=? AND tenant_id=?", Number(req.params.id), t);
  if (!d) throw new AppError(404, "Driver nahi mila");
  run("UPDATE drivers SET name=?, phone=?, active=? WHERE id=?", b.name ?? d.name, b.phone !== undefined ? (b.phone || null) : d.phone, b.active === undefined ? d.active : b.active ? 1 : 0, d.id);
  if (b.active === false) run("UPDATE tankers SET driver_id=NULL WHERE tenant_id=? AND driver_id=?", t, d.id);
  audit(t, req.user!, "driver.update", `driver:${d.id}`, b); bump(t);
  return get("SELECT id, name, phone, active FROM drivers WHERE id=?", d.id);
}));

/* ---- settings ---- */
const SETTING_KEYS: Record<string, string> = { speed: "tanker_speed_kmh", nightFrom: "tanker_night_from", nightTo: "tanker_night_to", stopMin: "tanker_stop_min",
  keepDays: "tanker_keep_days", idleDays: "tanker_idle_days", etaNotify: "tanker_eta_notify_min", lowBattery: "tanker_low_battery", autoTrip: "tanker_auto_trip" };
tankerTrack.put("/tanker-settings", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const b = parse(z.object({ speed: z.number().min(20).max(150), nightFrom: z.number().int().min(0).max(23), nightTo: z.number().int().min(0).max(23), stopMin: z.number().min(5).max(240),
    keepDays: z.number().int().min(7).max(730), idleDays: z.number().int().min(1).max(60), etaNotify: z.number().int().min(5).max(180), lowBattery: z.number().min(5).max(50), autoTrip: z.number().int().min(0).max(1) }).partial(), req.body);
  for (const [k, v] of Object.entries(b)) if (v != null) setSetting(t, SETTING_KEYS[k], String(v));
  audit(t, req.user!, "tanker.settings", "tanker", b);
  return tankerCfg(t);
}));

/* ---- report: per tanker, per driver (scorecard), idle tankers ---- */
tankerTrack.get("/tanker-report", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const q = parse(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), req.query);
  const to = q.to ?? pkDay(Date.now()), from = q.from ?? pkDay(Date.now() - 29 * 86_400_000);
  const fromIso = new Date(Date.parse(`${from}T00:00:00+05:00`)).toISOString(), toIso = new Date(Date.parse(`${to}T00:00:00+05:00`) + 86_400_000).toISOString();
  const trips = all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status<>'cancelled' AND COALESCE(started_at, created_at) >= ? AND COALESCE(started_at, created_at) < ?", t, fromIso, toIso);
  const ids = trips.map((x) => x.id as number);
  const inIds = ids.length ? `(${ids.join(",")})` : "(0)";
  const stops = all(`SELECT trip_id, SUM(minutes) m, SUM(CASE WHEN place_id IS NULL THEN 1 ELSE 0 END) unknown FROM tanker_stops WHERE trip_id IN ${inIds} GROUP BY trip_id`);
  const ev = all(`SELECT trip_id, kind, COUNT(*) n FROM tanker_events WHERE trip_id IN ${inIds} GROUP BY trip_id, kind`);
  const stopOf = new Map(stops.map((s) => [s.trip_id as number, s]));
  const evOf = (id: number, k: string) => (ev.find((e) => e.trip_id === id && e.kind === k)?.n as number) ?? 0;
  const tripMin = (x: any) => (x.started_at && (x.arrived_at || x.last_at) ? Math.max(0, (Date.parse(x.arrived_at || x.last_at) - Date.parse(x.started_at)) / 60_000) : 0);
  const add = (map: Map<string, any>, key: string, x: any) => {
    const o = map.get(key) ?? { name: key, trips: 0, km: 0, total_min: 0, stop_min: 0, unknown_stops: 0, overspeed: 0, night: 0, max_speed: 0, auto_arrived: 0 };
    const st = stopOf.get(x.id);
    o.trips++; o.km += Number(x.km) || 0; o.total_min += tripMin(x); o.stop_min += Number(st?.m) || 0; o.unknown_stops += Number(st?.unknown) || 0;
    o.overspeed += evOf(x.id, "overspeed"); o.night += evOf(x.id, "night"); o.max_speed = Math.max(o.max_speed, Math.round((Number(x.max_speed) || 0) * 3.6)); o.auto_arrived += x.arrived_auto ? 1 : 0;
    map.set(key, o);
  };
  const byTanker = new Map<string, any>(), byDriver = new Map<string, any>(), byDay = new Map<string, any>();
  for (const x of trips) { add(byTanker, x.tanker_no, x); add(byDriver, x.driver_name || "—", x); add(byDay, pkDay(Date.parse(x.started_at ?? x.created_at)), x); }
  const fin = (o: any) => ({ ...o, km: Math.round(o.km * 10) / 10, drive_min: Math.round(Math.max(0, o.total_min - o.stop_min)), stop_min: Math.round(o.stop_min), total_min: Math.round(o.total_min),
    avg_kmh: o.total_min - o.stop_min > 5 ? Math.round(o.km / ((o.total_min - o.stop_min) / 60)) : null });
  const drivers = [...byDriver.values()].map(fin).map((o) => ({ ...o, score: Math.max(0, 100 - o.overspeed * 5 - o.unknown_stops * 10 - o.night * 5) })).sort((a, b) => b.score - a.score || b.km - a.km);
  const cfg = tankerCfg(t);
  const idle = all(`SELECT tk.id, tk.number, (SELECT MAX(COALESCE(arrived_at, created_at)) FROM tanker_trips x WHERE x.tenant_id=tk.tenant_id AND (x.tanker_id=tk.id OR x.tanker_no=UPPER(tk.number))) last_trip
    FROM tankers tk WHERE tk.tenant_id=? AND tk.active=1`, t).map((x) => ({ ...x, idle_days: x.last_trip ? Math.floor((Date.now() - Date.parse(x.last_trip)) / 86_400_000) : null }))
    .filter((x) => x.idle_days == null || x.idle_days >= cfg.idleDays);
  return { from, to, tankers: [...byTanker.values()].map(fin).sort((a, b) => b.km - a.km), drivers, days: [...byDay.entries()].map(([day, o]) => ({ ...fin(o), day })).sort((a, b) => a.day.localeCompare(b.day)), idle,
    totals: fin([...byTanker.values()].reduce((a, o) => { for (const k of Object.keys(o)) if (typeof o[k] === "number") a[k] = (a[k] ?? 0) + o[k]; return a; }, { name: "Kul" } as any)) };
}));

/* ---- history: every past trip, filtered (dates, tanker, driver, place, status, only flagged), page by page ---- */
const histQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tanker: z.string().trim().max(30).optional(), driver: z.string().trim().max(60).optional(), place: z.coerce.number().int().optional(),
  status: z.enum(["all", "arrived", "cancelled", "running"]).default("all"), flagged: z.coerce.number().int().optional(), q: z.string().trim().max(60).optional(),
  page: z.coerce.number().int().min(1).default(1), size: z.coerce.number().int().min(1).max(5000).default(25),
});
const pkStartIso = (d: string) => new Date(Date.parse(`${d}T00:00:00+05:00`)).toISOString();
export function tankerHistory(t: number, q: z.infer<typeof histQuery>) {
  const where = ["x.tenant_id=?"], args: unknown[] = [t];
  if (q.from) { where.push("COALESCE(x.started_at, x.created_at) >= ?"); args.push(pkStartIso(q.from)); }
  if (q.to) { where.push("COALESCE(x.started_at, x.created_at) < ?"); args.push(new Date(Date.parse(pkStartIso(q.to)) + 86_400_000).toISOString()); }
  if (q.tanker) { where.push("REPLACE(REPLACE(x.tanker_no,'-',''),' ','') = ?"); args.push(q.tanker.toUpperCase().replace(/[^A-Z0-9]/g, "")); }
  if (q.driver) { where.push("LOWER(COALESCE(x.driver_name,'')) = ?"); args.push(q.driver.toLowerCase()); }
  if (q.place) { where.push("(x.from_place_id=? OR x.to_place_id=? OR EXISTS (SELECT 1 FROM tanker_visits v WHERE v.trip_id=x.id AND v.place_id=?))"); args.push(q.place, q.place, q.place); }
  if (q.status === "running") where.push("x.status IN ('planned','running')"); else if (q.status !== "all") { where.push("x.status=?"); args.push(q.status); }
  if (q.q) { where.push("(LOWER(x.tanker_no || ' ' || COALESCE(x.driver_name,'') || ' ' || COALESCE(x.from_place,'') || ' ' || COALESCE(x.to_place,'') || ' ' || COALESCE(x.client_name,'') || ' ' || COALESCE(x.note,'')) LIKE ?)"); args.push(`%${q.q.toLowerCase()}%`); }
  const sel = `SELECT x.id, x.tanker_no, x.driver_name, x.from_place, x.to_place, x.client_name, x.product, x.litres, x.status, x.arrived_auto, x.created_at, x.started_at, x.arrived_at, x.last_at, x.km, x.max_speed,
      COALESCE(x.started_at, x.created_at) began,
      (julianday(COALESCE(x.arrived_at, x.last_at, x.started_at, x.created_at)) - julianday(COALESCE(x.started_at, x.created_at))) * 1440 minutes,
      (SELECT COUNT(*) FROM tanker_stops s WHERE s.trip_id=x.id AND s.place_id IS NULL) unknown_stops,
      (SELECT COALESCE(SUM(s.minutes),0) FROM tanker_stops s WHERE s.trip_id=x.id) stop_min,
      (SELECT COUNT(*) FROM tanker_events e WHERE e.trip_id=x.id AND e.kind='overspeed') overspeed,
      (SELECT COUNT(*) FROM tanker_events e WHERE e.trip_id=x.id AND e.kind='night') night,
      (SELECT COUNT(*) FROM tanker_events e WHERE e.trip_id=x.id AND e.kind='low_battery') low_battery,
      (SELECT COALESCE(SUM((julianday(COALESCE(v.out_at, x.arrived_at, x.last_at)) - julianday(v.in_at)) * 1440),0) FROM tanker_visits v JOIN tanker_places p ON p.id=v.place_id WHERE v.trip_id=x.id AND p.kind='depot') depot_min,
      (SELECT COUNT(*) FROM tanker_pings g WHERE g.trip_id=x.id) points
    FROM tanker_trips x WHERE ${where.join(" AND ")}`;
  let rows = all(`${sel} ORDER BY began DESC, x.id DESC`, ...(args as []));
  if (q.flagged) rows = rows.filter((r) => r.unknown_stops || r.overspeed || r.night || r.low_battery);
  const r1 = (n: unknown) => Math.round((Number(n) || 0) * 10) / 10;
  const totals = { trips: rows.length, km: r1(rows.reduce((a, r) => a + (Number(r.km) || 0), 0)), minutes: Math.round(rows.reduce((a, r) => a + Math.max(0, Number(r.minutes) || 0), 0)),
    stop_min: Math.round(rows.reduce((a, r) => a + (Number(r.stop_min) || 0), 0)), unknown_stops: rows.reduce((a, r) => a + Number(r.unknown_stops), 0),
    overspeed: rows.reduce((a, r) => a + Number(r.overspeed), 0), night: rows.reduce((a, r) => a + Number(r.night), 0),
    arrived: rows.filter((r) => r.status === "arrived").length, cancelled: rows.filter((r) => r.status === "cancelled").length, auto: rows.filter((r) => r.arrived_auto).length };
  const pages = Math.max(1, Math.ceil(rows.length / q.size));
  const page = Math.min(q.page, pages);
  return { rows: rows.slice((page - 1) * q.size, page * q.size).map((r) => ({ ...r, km: r1(r.km), minutes: Math.max(0, Math.round(Number(r.minutes) || 0)), stop_min: Math.round(Number(r.stop_min) || 0),
      depot_min: Math.round(Number(r.depot_min) || 0), max_kmh: r.max_speed ? Math.round(r.max_speed * 3.6) : null })),
    totals, page, pages, size: q.size,
    tankers: all("SELECT DISTINCT tanker_no FROM tanker_trips WHERE tenant_id=? ORDER BY tanker_no", t).map((x) => x.tanker_no as string),
    drivers: all("SELECT DISTINCT driver_name FROM tanker_trips WHERE tenant_id=? AND driver_name IS NOT NULL ORDER BY driver_name", t).map((x) => x.driver_name as string) };
}
tankerTrack.get("/tanker-history", requirePerm("stock.manage"), h((req) => tankerHistory(tid(req), parse(histQuery, req.query))));
/** One tanker's day: every trip it made that day with its route and stops, for one map. */
tankerTrack.get("/tanker-history/day", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const q = parse(z.object({ tanker: z.string().trim().min(2).max(30), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), req.query);
  const key = q.tanker.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const trips = all(`SELECT * FROM tanker_trips WHERE tenant_id=? AND REPLACE(REPLACE(tanker_no,'-',''),' ','')=? AND COALESCE(started_at, created_at) < ? AND COALESCE(arrived_at, last_at, created_at) >= ?
      ORDER BY COALESCE(started_at, created_at)`, t, key, new Date(Date.parse(pkStartIso(q.date)) + 86_400_000).toISOString(), pkStartIso(q.date));
  return { tanker: q.tanker.toUpperCase(), date: q.date, trips: trips.map((r) => ({ trip: view(r),
    points: all("SELECT lat, lng, speed, at FROM tanker_pings WHERE trip_id=? ORDER BY at, id LIMIT 5000", r.id),
    stops: all("SELECT s.*, p.name place_name, p.kind place_kind FROM tanker_stops s LEFT JOIN tanker_places p ON p.id=s.place_id WHERE s.trip_id=? ORDER BY s.from_at", r.id) })) };
}));

tankerTrack.get("/tanker-trips/:id", requirePerm("stock.manage"), h((req) => {
  const r = ownTrip(tid(req), Number(req.params.id));
  return { trip: view(r), points: all("SELECT lat, lng, speed, at FROM tanker_pings WHERE trip_id=? ORDER BY at, id LIMIT 5000", r.id),
    stops: all("SELECT s.*, p.name place_name, p.kind place_kind FROM tanker_stops s LEFT JOIN tanker_places p ON p.id=s.place_id WHERE s.trip_id=? ORDER BY s.from_at", r.id),
    visits: all("SELECT v.*, p.name place_name, p.kind place_kind FROM tanker_visits v JOIN tanker_places p ON p.id=v.place_id WHERE v.trip_id=? ORDER BY v.in_at", r.id),
    events: all("SELECT kind, at, value, lat, lng, note FROM tanker_events WHERE trip_id=? ORDER BY at", r.id) };
}));

const tripBody = z.object({
  tanker_id: z.number().int().optional().nullable(), tanker_no: z.string().trim().max(30).optional().nullable(),
  driver_id: z.number().int().optional().nullable(), driver_name: z.string().trim().max(60).optional().nullable(), driver_phone: z.string().trim().max(20).optional().nullable(),
  from_place: z.string().trim().max(80).optional().nullable(), to_place: z.string().trim().max(80).optional().nullable(),
  from_place_id: z.number().int().optional().nullable(), to_place_id: z.number().int().optional().nullable(),
  client_name: z.string().trim().max(60).optional().nullable(), client_phone: z.string().trim().max(20).optional().nullable(),
  product: z.string().trim().max(12).optional().nullable(), litres: z.number().min(0).max(100000).optional().nullable(), note: z.string().trim().max(200).optional().nullable(),
});
/** make a trip (manager form, one-click repeat, or the automatic trip when a Traccar tanker leaves a place) */
export function createTrip(t: number, by: { id: number; name: string } | null, b: z.infer<typeof tripBody>, opts: { start?: boolean } = {}) {
  const tk = b.tanker_id ? get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", b.tanker_id, t) : null;
  if (b.tanker_id && !tk) throw new AppError(400, "Tanker nahi mila");
  const tankerNo = String(tk?.number ?? b.tanker_no ?? "").trim().toUpperCase();
  if (tankerNo.length < 2) throw new AppError(400, "Tanker number likhein · ٹینکر نمبر");
  const dId = b.driver_id ?? tk?.driver_id ?? null;
  const d = dId ? get("SELECT * FROM drivers WHERE id=? AND tenant_id=?", dId, t) : null;
  if (b.driver_id && !d) throw new AppError(400, "Driver nahi mila");
  const fromPl = b.from_place_id ? get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", b.from_place_id, t) : null;
  const toPl = b.to_place_id ? get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", b.to_place_id, t) : null;
  if ((b.from_place_id && !fromPl) || (b.to_place_id && !toPl)) throw new AppError(400, "Jagah nahi mili");
  if (get("SELECT id FROM tanker_trips WHERE tenant_id=? AND tanker_no=? AND status IN ('planned','running')", t, tankerNo))
    throw new AppError(400, `${tankerNo} ka trip pehle se chal raha hai — pehle us ko "Pohanch gaya" ya Cancel karein`);
  const at = now();
  const { id } = run(`INSERT INTO tanker_trips (tenant_id,tanker_id,tanker_no,driver_id,driver_name,driver_phone,from_place,to_place,from_place_id,to_place_id,to_lat,to_lng,
      client_name,client_phone,client_token,product,litres,note,token,status,created_by,created_at,started_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, t, tk?.id ?? null, tankerNo, d?.id ?? null, (b.driver_name || d?.name || null), (b.driver_phone || d?.phone || null),
    fromPl?.name ?? (b.from_place || null), toPl?.name ?? (b.to_place || null), fromPl?.id ?? null, toPl?.id ?? null, toPl?.lat ?? null, toPl?.lng ?? null,
    b.client_name || null, b.client_phone || null, newToken(), b.product || null, b.litres ?? null, b.note || null, newToken(),
    opts.start ? "running" : "planned", by?.name ?? "Auto (Traccar)", at, opts.start ? at : null);
  audit(t, by, "tanker_trip.create", `trip:${id}`, { tanker: tankerNo, auto: !by }); bump(t);
  return get("SELECT * FROM tanker_trips WHERE id=?", id)!;
}
tankerTrack.post("/tanker-trips", requirePerm("stock.manage"), h((req) => view(createTrip(tid(req), req.user!, parse(tripBody, req.body)))));

/** one click: the same trip again (tanker, driver, from → to, client, fuel, litres) */
const repeatOf = (src: any) => ({ tanker_id: src.tanker_id ?? null, tanker_no: src.tanker_id ? null : src.tanker_no, driver_id: src.driver_id ?? null,
  driver_name: src.driver_id ? null : src.driver_name, driver_phone: src.driver_phone, from_place_id: src.from_place_id ?? null, from_place: src.from_place_id ? null : src.from_place,
  to_place_id: src.to_place_id ?? null, to_place: src.to_place_id ? null : src.to_place, client_name: src.client_name, client_phone: src.client_phone,
  product: src.product, litres: src.litres, note: null });
const livePlace = (t: number, id: number | null) => (id ? Boolean(get("SELECT id FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", id, t)) : true);
tankerTrack.post("/tanker-trips/:id/repeat", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const src = ownTrip(t, Number(req.params.id));
  const b = repeatOf(src);
  if (!livePlace(t, b.from_place_id)) { b.from_place_id = null; b.from_place = src.from_place; }
  if (!livePlace(t, b.to_place_id)) { b.to_place_id = null; b.to_place = src.to_place; }
  return view(createTrip(t, req.user!, b));
}));

/** the usual routes, for one-click trips: per tanker, its most travelled from → to in the last 90 days (the latest trip of
 *  each route is the one repeated, so the driver / client / litres are the latest) */
export function usualRoutes(t: number, limit = 12) {
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const rows = all(`SELECT tanker_no, COALESCE(from_place_id, -1) fp, COALESCE(from_place,'') fn, COALESCE(to_place_id, -1) tp, COALESCE(to_place,'') tn, COUNT(*) times, MAX(id) last_id, MAX(created_at) last_at
      FROM tanker_trips WHERE tenant_id=? AND status='arrived' AND created_at >= ? AND (from_place IS NOT NULL OR to_place IS NOT NULL)
      GROUP BY tanker_no, fp, fn, tp, tn ORDER BY times DESC, last_at DESC`, t, since);
  const busy = new Set(all("SELECT tanker_no FROM tanker_trips WHERE tenant_id=? AND status IN ('planned','running')", t).map((x) => x.tanker_no as string));
  const per = new Map<string, number>();
  // a tanker on the road now can't start another trip → left out; at most 2 routes per tanker
  const pick = rows.filter((r) => !busy.has(r.tanker_no as string)).filter((r) => { const n = per.get(r.tanker_no as string) ?? 0; per.set(r.tanker_no as string, n + 1); return n < 2; }).slice(0, limit);
  return pick.map((r) => {
    const last = get("SELECT * FROM tanker_trips WHERE id=?", r.last_id)!;
    const traccar = last.tanker_id ? Boolean(get("SELECT tracker_code FROM tankers WHERE id=? AND tracker_code IS NOT NULL", last.tanker_id)) : false;
    return { trip_id: r.last_id, tanker_no: r.tanker_no, from_place: last.from_place, to_place: last.to_place, driver_name: last.driver_name, client_name: last.client_name,
      product: last.product, litres: last.litres, times: r.times, last_at: r.last_at, busy: false, traccar };
  });
}
tankerTrack.get("/tanker-quick", requirePerm("stock.manage"), h((req) => usualRoutes(tid(req))));

/** close a trip (by the manager, the driver's button, or entering the destination) and tell the managers */
function closeTrip(r: any, how: "manager" | "driver" | "auto", at = now()) {
  run("UPDATE tanker_trips SET status='arrived', arrived_at=?, arrived_auto=? WHERE id=?", at, how === "auto" ? 1 : 0, r.id);
  run("UPDATE tanker_visits SET out_at=? WHERE trip_id=? AND out_at IS NULL AND place_id<>COALESCE(?, -1)", at, r.id, r.to_place_id ?? null);
  const atPump = r.to_place_id ? get("SELECT kind FROM tanker_places WHERE id=?", r.to_place_id)?.kind === "pump" : false;
  if (how !== "manager")
    notify(r.tenant_id, staff(r.tenant_id, ["admin", "manager"]), { type: "tanker_arrived", data: { trip_id: r.id }, whatsapp: false,
      title: `🚚 ${r.tanker_no} pohanch gaya${r.to_place ? ` — ${r.to_place}` : ""}`,
      body: `${how === "auto" ? "Manzil ke daire mein aa gaya (khud)." : `${r.driver_name ?? "Driver"} ne "Pohanch gaya" dabaya.`}${atPump ? " Pump par hai — Tanks & Stock par tanker receive karein." : ""}` }).catch(() => {});
  bump(r.tenant_id);
}

tankerTrack.post("/tanker-trips/:id/:act(arrive|cancel|new-link)", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const r = ownTrip(t, Number(req.params.id));
  const act = req.params.act;
  if (act === "new-link") { run("UPDATE tanker_trips SET token=? WHERE id=?", newToken(), r.id); return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id)); }
  if (r.status === "arrived" || r.status === "cancelled") throw new AppError(400, "Trip pehle hi band hai");
  if (act === "arrive") closeTrip(r, "manager");
  else { const at = now(); run("UPDATE tanker_trips SET status='cancelled', arrived_at=? WHERE id=?", at, r.id); run("UPDATE tanker_visits SET out_at=? WHERE trip_id=? AND out_at IS NULL", at, r.id); bump(t); }
  audit(t, req.user!, `tanker_trip.${act}`, `trip:${r.id}`, { tanker: r.tanker_no });
  return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));

/* ---------------- location points ---------------- */
function event(r: any, kind: string, at: string, value: number | null, p: { lat: number; lng: number } | null, note: string | null) {
  run("INSERT INTO tanker_events (tenant_id,trip_id,tanker_id,tanker_no,driver_name,kind,at,value,lat,lng,note) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    r.tenant_id, r.id ?? null, r.tanker_id ?? null, r.tanker_no, r.driver_name ?? null, kind, at, value, p?.lat ?? null, p?.lng ?? null, note);
}
function alertAll(t: number, a: { type: string; title: string; body: string; dedupe_key: string }, data: Record<string, unknown>) {
  const x = createAlert(t, { type: a.type, severity: "warning", title: a.title, body: a.body, dedupe_key: a.dedupe_key });
  if (x) notify(t, staff(t, ["admin", "manager"]), { type: a.type, data, whatsapp: false, title: a.title, body: a.body }).catch(() => {});
  return x;
}
const who = (r: any) => `${r.tanker_no}${r.driver_name ? ` (${r.driver_name})` : ""}`;
const mapLink = (p: { lat: number; lng: number }) => `https://maps.google.com/?q=${p.lat},${p.lng}`;

const pt = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), acc: z.number().min(0).max(100000).optional().nullable(),
  speed: z.number().min(0).max(100).optional().nullable(), at: z.string().max(40).optional() });
/** one or more points from the phone (it keeps them while offline and sends the pile later) */
export function addPoints(r: any, points: z.infer<typeof pt>[], battery?: number | null) {
  const t = r.tenant_id as number, cfg = tankerCfg(t), places = placesOf(t);
  const createdMs = Date.parse(r.created_at), nowMs = Date.now();
  let last = r.last_at ? { lat: r.last_lat, lng: r.last_lng, ms: Date.parse(r.last_at), at: r.last_at as string } : null;
  let moved = r.moved_lat != null ? { lat: r.moved_lat, lng: r.moved_lng } : null;
  let movedAt: string | null = r.moved_at, km = Number(r.km) || 0, kept = 0, maxSpeed = Number(r.max_speed) || 0;
  let inPlace: number | null = r.in_place_id ?? null, arriveAt: string | null = null;
  const lastEvent = (kind: string) => get("SELECT at FROM tanker_events WHERE trip_id=? AND kind=? ORDER BY at DESC LIMIT 1", r.id, kind)?.at as string | undefined;
  const sorted = points.map((p) => ({ ...p, ms: Math.min(nowMs, Math.max(createdMs, Date.parse(p.at ?? "") || nowMs)) })).sort((a, b) => a.ms - b.ms);
  for (const p of sorted) {
    if (p.acc != null && p.acc > 2000) continue; // a cell-tower guess kilometres off — not a position
    if (last && p.ms - last.ms < MIN_GAP_MS) continue;
    const at = new Date(p.ms).toISOString();
    const good = p.acc == null || p.acc <= 100;
    const d = last ? distM(last, p) : 0;
    // speed: the phone's own, else from the distance since the last point
    const mps = p.speed != null ? p.speed : last && good && d < 50_000 ? d / ((p.ms - last.ms) / 1000) : null;
    run("INSERT INTO tanker_pings (trip_id,lat,lng,acc,speed,at,recv_at) VALUES (?,?,?,?,?,?,?)", r.id, p.lat, p.lng, p.acc ?? null, p.speed ?? null, at, now());
    if (last && good && d < 50_000) km += d / 1000;
    const kmh = mps != null ? mps * 3.6 : 0;
    if (mps != null && mps < 60) maxSpeed = Math.max(maxSpeed, mps);
    // over-speed: once per 15 minutes
    if (kmh > cfg.speed && kmh < 200) {
      const le = lastEvent("overspeed");
      if (!le || p.ms - Date.parse(le) >= 15 * 60_000) {
        event(r, "overspeed", at, Math.round(kmh), p, null);
        alertAll(t, { type: "tanker_overspeed", title: `🏎 ${who(r)} ${Math.round(kmh)} km/h par chal raha tha (hadd ${cfg.speed})`, body: `Location: ${mapLink(p)}`, dedupe_key: `tanker-speed-${r.id}-${at.slice(0, 15)}` }, { trip_id: r.id });
      }
    }
    // night driving: once per trip per night
    if (kmh > 10 && inNight(pkHour(p.ms), cfg.nightFrom, cfg.nightTo)) {
      const le = lastEvent("night");
      if (!le || p.ms - Date.parse(le) >= 6 * 3600_000) {
        event(r, "night", at, Math.round(kmh), p, null);
        alertAll(t, { type: "tanker_night", title: `🌙 ${who(r)} raat ko chal raha hai (${String(pkHour(p.ms)).padStart(2, "0")}:00)`, body: `Mana waqt ${cfg.nightFrom}:00–${cfg.nightTo}:00. Location: ${mapLink(p)}`, dedupe_key: `tanker-night-${r.id}-${pkDay(p.ms)}` }, { trip_id: r.id });
      }
    }
    // places: entering / leaving; entering the destination closes the trip
    const pl = placeAt(places, p);
    if ((pl?.id ?? null) !== inPlace) {
      if (inPlace) run("UPDATE tanker_visits SET out_at=? WHERE trip_id=? AND place_id=? AND out_at IS NULL", at, r.id, inPlace);
      if (pl) run("INSERT INTO tanker_visits (tenant_id,trip_id,place_id,in_at) VALUES (?,?,?,?)", t, r.id, pl.id, at);
      inPlace = pl?.id ?? null;
    }
    if (pl && r.to_place_id && pl.id === r.to_place_id && !arriveAt) arriveAt = at;
    // stops: a halt of 5+ minutes is kept when the tanker moves on
    if (!moved || distM(moved, p) >= MOVE_M) {
      if (moved && movedAt && last && p.ms - Date.parse(movedAt) >= 0) {
        const halt = (last.ms - Date.parse(movedAt)) / 60_000;
        if (halt >= STOP_RECORD_MIN) {
          const at0 = placeAt(places, moved);
          run("INSERT INTO tanker_stops (tenant_id,trip_id,lat,lng,from_at,to_at,minutes,place_id) VALUES (?,?,?,?,?,?,?,?)", t, r.id, moved.lat, moved.lng, movedAt, last.at, Math.round(halt * 10) / 10, at0?.id ?? null);
        }
      }
      moved = { lat: p.lat, lng: p.lng }; movedAt = at;
    }
    last = { lat: p.lat, lng: p.lng, ms: p.ms, at };
    kept++;
    run("UPDATE tanker_trips SET last_lat=?, last_lng=?, last_acc=?, last_speed=?, last_at=? WHERE id=?", p.lat, p.lng, p.acc ?? null, mps, at, r.id);
  }
  // points kept on the phone and sent later: the trip started at its first point, not when the pile arrived
  const firstAt = sorted.find((p) => !(p.acc != null && p.acc > 2000));
  if (firstAt) run("UPDATE tanker_trips SET started_at=? WHERE id=? AND (started_at IS NULL OR started_at > ?)", new Date(firstAt.ms).toISOString(), r.id, new Date(firstAt.ms).toISOString());
  run("UPDATE tanker_trips SET km=?, moved_lat=?, moved_lng=?, moved_at=?, in_place_id=?, max_speed=?, battery=COALESCE(?, battery) WHERE id=?",
    Math.round(km * 100) / 100, moved?.lat ?? null, moved?.lng ?? null, movedAt, inPlace, Math.round(maxSpeed * 100) / 100, battery ?? null, r.id);
  if (r.tanker_id) run("UPDATE tankers SET last_lat=COALESCE(?, last_lat), last_lng=COALESCE(?, last_lng), last_at=COALESCE(?, last_at), battery=COALESCE(?, battery) WHERE id=?",
    last?.lat ?? null, last?.lng ?? null, last?.at ?? null, battery ?? null, r.tanker_id);
  if (arriveAt) closeTrip(get("SELECT * FROM tanker_trips WHERE id=?", r.id), "auto", arriveAt);
  else if (kept || battery != null) bump(t);
  return kept;
}

/* ---------------- the driver's link (no login) ---------------- */
const byToken = (token: string) => {
  const r = token.length >= 16 ? get("SELECT * FROM tanker_trips WHERE token=?", token) : null;
  if (!r) throw new AppError(404, "Link purana ya ghalat hai — manager se naya link lein");
  needOn(r.tenant_id);
  return r;
};
const driverView = (r: any) => ({
  tanker_no: r.tanker_no, driver_name: r.driver_name, from_place: r.from_place, to_place: r.to_place, product: r.product, litres: r.litres,
  status: r.status, started_at: r.started_at, last_at: r.last_at, pump: get("SELECT name FROM tenants WHERE id=?", r.tenant_id)?.name ?? "",
});
tankerTrackPublic.get("/track/:token", h((req) => driverView(byToken(req.params.token))));

tankerTrackPublic.post("/track/:token/start", h((req) => {
  const r = byToken(req.params.token);
  if (r.status === "planned") { run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), r.id); bump(r.tenant_id); }
  return driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));

tankerTrackPublic.post("/track/:token/ping", h((req) => {
  const r = byToken(req.params.token);
  const b = parse(z.object({ points: z.array(pt).min(1).max(300), battery: z.number().min(0).max(100).optional().nullable() }), req.body);
  if (r.status === "arrived" || r.status === "cancelled") return { ...driverView(r), kept: 0 };
  if (r.status === "planned") run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), r.id);
  const kept = addPoints(get("SELECT * FROM tanker_trips WHERE id=?", r.id), b.points, b.battery ?? null);
  return { ...driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id)), kept };
}));

tankerTrackPublic.post("/track/:token/arrive", h((req) => {
  const r = byToken(req.params.token);
  if (r.status === "planned" || r.status === "running") closeTrip(r, "driver");
  return driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));

/* ---------------- the client's live link (no login): where is my tanker, when will it come ---------------- */
tankerTrackPublic.get("/track-view/:token", h((req) => {
  const tok = req.params.token;
  const r = tok.length >= 16 ? get("SELECT * FROM tanker_trips WHERE client_token=?", tok) : null;
  if (!r) throw new AppError(404, "Link purana ya ghalat hai");
  needOn(r.tenant_id);
  const v = view(r);
  return { tanker_no: r.tanker_no, to_place: r.to_place, client_name: r.client_name, status: r.status, state: v.state, product: r.product, litres: r.litres,
    last_lat: r.status === "running" ? r.last_lat : null, last_lng: r.status === "running" ? r.last_lng : null, last_at: r.last_at, minutes_since: v.minutes_since,
    eta_min: v.eta_min, left_km: v.left_km, to_lat: r.to_lat, to_lng: r.to_lng, arrived_at: r.arrived_at, pump: get("SELECT name FROM tenants WHERE id=?", r.tenant_id)?.name ?? "" };
}));

/** tanker_watch (every 10 minutes): silent phone, a halt at no known place, low battery, the client's ETA message,
 *  and a trip with an unknown stop whose delivery at the pump came short. */
export async function tankerWatch(t: number) {
  if (!tankersModuleOn(t)) return 0;
  const cfg = tankerCfg(t);
  let n = 0;
  for (const r of all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status='running'", t)) {
    const nowMs = Date.now();
    const lastMs = r.last_at ? Date.parse(r.last_at) : Date.parse(r.started_at ?? r.created_at);
    if (nowMs - lastMs > SILENT_ALERT_MIN * 60_000) {
      if (alertAll(t, { type: "tanker_silent", title: `📵 ${who(r)}: ${Math.round((nowMs - lastMs) / 60_000)} min se location nahi aayi`,
        body: "Driver ka phone band, net nahi, ya tracking band ho gayi. Driver ko call karein.", dedupe_key: `tanker-silent-${r.id}-${r.last_at ?? "none"}` }, { trip_id: r.id })) n++;
    } else if (r.moved_at && !r.in_place_id && nowMs - Date.parse(r.moved_at) > cfg.stopMin * 60_000) {
      // stood still at a place that is not a saved depot / pump / client — where fuel goes missing
      const mins = Math.round((nowMs - Date.parse(r.moved_at)) / 60_000);
      if (!get("SELECT id FROM tanker_events WHERE trip_id=? AND kind='unknown_stop' AND at=?", r.id, r.moved_at)) event(r, "unknown_stop", r.moved_at, mins, { lat: r.moved_lat, lng: r.moved_lng }, null);
      else run("UPDATE tanker_events SET value=? WHERE trip_id=? AND kind='unknown_stop' AND at=?", mins, r.id, r.moved_at);
      if (alertAll(t, { type: "tanker_stopped", title: `⏸ ${who(r)} ${mins} min se anjaan jagah ruka hai`,
        body: `Yeh depot / pump / client nahi. Location: ${mapLink({ lat: r.moved_lat, lng: r.moved_lng })}`, dedupe_key: `tanker-stop-${r.id}-${r.moved_at}` }, { trip_id: r.id })) n++;
    }
    if (r.battery != null && r.battery < cfg.lowBattery && nowMs - lastMs < 60 * 60_000) {
      if (!get("SELECT id FROM tanker_events WHERE trip_id=? AND kind='low_battery' AND at >= ?", r.id, new Date(nowMs - 6 * 3600_000).toISOString()))
        event(r, "low_battery", now(), r.battery, null, null);
      if (alertAll(t, { type: "tanker_battery", title: `🔋 ${who(r)}: phone ki battery ${Math.round(r.battery)}%`, body: "Phone band hone wala hai — driver ko call karein, charger lagwayein.",
        dedupe_key: `tanker-batt-${r.id}-${pkDay(nowMs)}-${Math.floor(pkHour(nowMs) / 6)}` }, { trip_id: r.id })) n++;
    }
    // the client's "30 min mein" message, once
    const eta = etaOf(r).eta_min;
    if (r.client_phone && !r.eta_notified && eta != null && eta <= cfg.etaNotify) {
      const pump = get("SELECT name FROM tenants WHERE id=?", t)?.name ?? "";
      const base = config.publicUrl || "";
      await sendDirect(t, { phone: r.client_phone, name: r.client_name }, "tanker_eta", `trip:${r.id}`,
        `${pump}: aap ka tanker ${r.tanker_no} takreeban ${Math.max(5, eta)} min mein pohanch raha hai.${base && r.client_token ? ` Live: ${base.replace(/\/$/, "")}/c/${r.client_token}` : ""}`).catch(() => null);
      run("UPDATE tanker_trips SET eta_notified=1 WHERE id=?", r.id); n++;
    }
  }
  // a trip that halted at an unknown place, and the delivery it brought came short (same tanker, within a day)
  for (const r of all(`SELECT x.* FROM tanker_trips x WHERE x.tenant_id=? AND x.status='arrived' AND x.arrived_at >= ?
      AND EXISTS (SELECT 1 FROM tanker_stops s WHERE s.trip_id=x.id AND s.place_id IS NULL AND s.minutes >= ?)`, t, new Date(Date.now() - 2 * 86_400_000).toISOString(), cfg.stopMin)) {
    const key = String(r.tanker_no).replace(/[^A-Z0-9]/g, "");
    for (const dl of all(`SELECT d.* FROM deliveries d JOIN tanks k ON k.id=d.tank_id JOIN stations s ON s.id=k.station_id WHERE s.tenant_id=? AND d.shortage_pct >= 0.3
        AND REPLACE(REPLACE(UPPER(COALESCE(d.tanker_no,'')),'-',''),' ','')=? AND d.created_at >= ? AND d.created_at <= ?`, t, key, r.started_at ?? r.created_at, new Date(Date.parse(r.arrived_at) + 86_400_000).toISOString())) {
      const st = get("SELECT SUM(minutes) m, COUNT(*) n FROM tanker_stops WHERE trip_id=? AND place_id IS NULL AND minutes >= ?", r.id, cfg.stopMin)!;
      if (alertAll(t, { type: "tanker_suspect", title: `⚠️ ${who(r)}: raste mein anjaan jagah ruka aur tel ${dl.shortage_pct}% kam utra`,
        body: `${st.n} anjaan stop (${Math.round(st.m)} min). Delivery DLV-${dl.id}: invoice ${dl.invoice_l} L, mila ${dl.received_l} L. Rasta Tanker tracking mein dekhein.`, dedupe_key: `tanker-suspect-${r.id}-${dl.id}` }, { trip_id: r.id })) n++;
    }
  }
  return n;
}

/** tanker_cleanup (daily): location points of trips closed more than N days ago are cleared; the trip, its stops,
 *  visits and events (the summary) stay. */
export function tankerCleanup(t: number) {
  if (!tankersModuleOn(t)) return 0;
  const cut = new Date(Date.now() - tankerCfg(t).keepDays * 86_400_000).toISOString();
  return run(`DELETE FROM tanker_pings WHERE trip_id IN (SELECT id FROM tanker_trips WHERE tenant_id=? AND status IN ('arrived','cancelled') AND COALESCE(arrived_at, created_at) < ?)`, t, cut).changes ?? 0;
}

/* ---------------- Traccar (background location) ----------------
 * Two kinds of sender hit <pump>/api/traccar, both identified by an id: the phone app (Device identifier = the tanker's
 * tracker code) and a fixed hardware GPS tracker wired into the tanker (Device identifier = its IMEI). Formats handled:
 *  - OsmAnd:   ?id=ID&lat=..&lon=..&timestamp=..&speed=(knots)&accuracy=..&batt=(%)&ignition=..&charge=..&alarm=.. (GET/POST)
 *  - App JSON: { device_id, location: { timestamp, coords: { latitude, longitude, speed (m/s), accuracy }, battery: { level 0–1 } } }
 *  - Traccar Server "forward": { position: { latitude, longitude, speed (knots), fixTime, attributes:{ ignition, charge,
 *                 battery, motion, alarm } }, device: { uniqueId } } — so ANY hardware tracker a Traccar Server speaks to
 *                 can forward here.
 * A point goes to that tanker's open trip (a planned trip starts by itself); with no trip open it marks the device as
 * connected, and a tanker that moves a kilometre with no trip raises an alert. Hardware extras — power cut (taar kaati),
 * ignition, SOS — are flagged separately. */
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const bool = (v: unknown): number | null => { if (v == null || v === "") return null; const x = String(v).toLowerCase(); if (["1", "true", "on", "yes"].includes(x)) return 1; if (["0", "false", "off", "no"].includes(x)) return 0; const n = Number(v); return Number.isFinite(n) ? (n > 0 ? 1 : 0) : null; };
function traccarPoints(q: any, b: any): { code: string; raw: string; battery: number | null; ignition: number | null; power: number | null; motion: number | null; alarm: string | null; points: { lat: number; lng: number; acc: number | null; speed: number | null; at: string }[] } {
  const raw = String(q.id ?? q.deviceid ?? b?.device_id ?? b?.id ?? b?.device?.uniqueId ?? b?.device?.id ?? "").trim();
  const out: any[] = [];
  let battery: number | null = null, ignition: number | null = null, power: number | null = null, motion: number | null = null, alarm: string | null = null;
  const takeAttrs = (a: any) => {
    if (!a) return;
    const ig = bool(a.ignition); if (ig != null) ignition = ig;
    const ch = a.charge != null ? bool(a.charge) : a.power != null ? bool(a.power) : a.externalPower != null ? bool(a.externalPower) : null; if (ch != null) power = ch;
    const mo = bool(a.motion); if (mo != null) motion = mo;
    const bl = num(a.battery ?? a.batteryLevel); if (bl != null && bl >= 0) battery = bl <= 1 ? Math.round(bl * 100) : bl;
    if (a.alarm) alarm = String(a.alarm).slice(0, 40);
  };
  // phone app JSON
  const locs = Array.isArray(b?.location) ? b.location : b?.location ? [b.location] : Array.isArray(b?.locations) ? b.locations : [];
  for (const l of locs) {
    const c = l?.coords ?? {};
    const lat = num(c.latitude), lng = num(c.longitude);
    const lv = num(l?.battery?.level);
    if (lv != null && lv >= 0) battery = lv <= 1 ? Math.round(lv * 100) : lv;
    if (lat == null || lng == null) continue;
    const sp = num(c.speed);
    out.push({ lat, lng, acc: num(c.accuracy), speed: sp != null && sp >= 0 ? sp : null, at: String(l.timestamp ?? "") });
  }
  // Traccar Server forward: position (speed in knots) + attributes; an event-only forward still carries the alarm
  const positions = Array.isArray(b?.positions) ? b.positions : b?.position ? [b.position] : [];
  for (const pos of positions) {
    takeAttrs(pos?.attributes);
    const lat = num(pos?.latitude), lng = num(pos?.longitude);
    if (lat == null || lng == null) continue;
    const kn = num(pos?.speed);
    out.push({ lat, lng, acc: num(pos?.accuracy ?? pos?.attributes?.accuracy), speed: kn != null && kn >= 0 ? kn * 0.514444 : null, at: String(pos?.fixTime ?? pos?.deviceTime ?? pos?.serverTime ?? "") });
  }
  takeAttrs(b?.event?.attributes);
  // OsmAnd single point (query or form body)
  const qlat = num(q.lat ?? b?.lat), qlng = num(q.lon ?? q.lng ?? b?.lon);
  if (qlat != null && qlng != null) {
    const ts = q.timestamp ?? b?.timestamp;
    const tn = num(ts);
    const at = tn != null ? new Date(tn > 1e12 ? tn : tn * 1000).toISOString() : String(ts ?? "");
    const kn = num(q.speed ?? b?.speed);
    out.push({ lat: qlat, lng: qlng, acc: num(q.accuracy ?? q.hdop ?? b?.accuracy), speed: kn != null && kn >= 0 ? kn * 0.514444 : null, at });
  }
  takeAttrs({ ignition: q.ignition ?? b?.ignition, charge: q.charge ?? b?.charge, power: q.power ?? b?.power, motion: q.motion ?? b?.motion, alarm: q.alarm ?? q.event ?? b?.alarm });
  const bt = num(q.batt ?? b?.batt);
  if (bt != null && bt >= 0) battery = bt <= 1 ? Math.round(bt * 100) : bt;
  return { code: raw.toUpperCase(), raw, battery, ignition, power, motion, alarm, points: out.filter((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0)) };
}
/** Hardware-tracker extras (ignition, external power, SOS): store the latest state and raise an alert when the vehicle
 *  power is cut (device taar kaat di — theft / tampering) or an SOS / tow alarm comes. Phone apps never send these. */
function deviceFlags(tk: any, f: { ignition: number | null; power: number | null; alarm: string | null }) {
  const t = tk.tenant_id as number, no = String(tk.number).toUpperCase();
  const em = { tenant_id: t, id: null, tanker_id: tk.id, tanker_no: no, driver_name: null };
  const al = (f.alarm ?? "").toLowerCase();
  const powerCut = (f.power === 0 && tk.power === 1) || ["powercut", "poweroff", "power_off", "extpowercut"].includes(al);
  if (powerCut) {
    event(em, "power_cut", now(), null, tk.last_lat != null ? { lat: tk.last_lat, lng: tk.last_lng } : null, null);
    alertAll(t, { type: "tanker_power_cut", title: `🔌 ${no}: GPS device ki bijli / taar kat gayi`, body: "Device ko gaadi ki power se alag kar diya gaya — chher-chaar ho sakti hai. Driver / gaadi check karein.",
      dedupe_key: `tanker-power-${tk.id}-${pkDay(Date.now())}-${pkHour(Date.now())}` }, { tanker_id: tk.id });
  }
  if (["sos", "panic"].includes(al))
    alertAll(t, { type: "tanker_sos", title: `🆘 ${no}: SOS / panic button dabaya gaya`, body: `Driver ne madad ka button dabaya.${tk.last_lat != null ? ` Location: ${mapLink({ lat: tk.last_lat, lng: tk.last_lng })}` : ""}`,
      dedupe_key: `tanker-sos-${tk.id}-${Date.now()}` }, { tanker_id: tk.id });
  if (f.ignition != null || f.power != null)
    run("UPDATE tankers SET ignition=COALESCE(?, ignition), power=COALESCE(?, power) WHERE id=?", f.ignition, f.power, tk.id);
}
const traccar = h((req) => {
  const { code, raw, points, battery, ignition, power, alarm } = traccarPoints(req.query, req.body);
  if (code.length < 6 && raw.length < 6) throw new AppError(400, "device id missing");
  const tk = get("SELECT * FROM tankers WHERE tenant_id IS NOT NULL AND (tracker_code=? OR (device_imei IS NOT NULL AND device_imei=?))", code, raw);
  if (!tk) throw new AppError(404, "unknown device");
  needOn(tk.tenant_id);
  deviceFlags(tk, { ignition, power, alarm });
  run("UPDATE tankers SET tracker_seen=?, battery=COALESCE(?, battery) WHERE id=?", now(), battery, tk.id);
  const trip = get("SELECT * FROM tanker_trips WHERE tenant_id=? AND (tanker_id=? OR (tanker_id IS NULL AND tanker_no=?)) AND status IN ('planned','running') ORDER BY id DESC LIMIT 1",
    tk.tenant_id, tk.id, String(tk.number).toUpperCase());
  if (!trip) {
    // no trip: remember where the tanker is; moving a kilometre from where it stood = "bina trip ke chal raha"
    const p = points.filter((x) => x.acc == null || x.acc <= 200).at(-1);
    if (p) {
      if (tk.anchor_lat == null) run("UPDATE tankers SET anchor_lat=?, anchor_lng=? WHERE id=?", p.lat, p.lng, tk.id);
      else if (distM({ lat: tk.anchor_lat, lng: tk.anchor_lng }, p) > 1000) {
        const at = now();
        // automatic trip (Settings → on): the tanker left a saved place — start its usual trip from there, no click needed
        const auto = tankerCfg(tk.tenant_id).autoTrip ? autoTrip(tk, { lat: tk.anchor_lat, lng: tk.anchor_lng }) : null;
        if (auto) {
          run("UPDATE tankers SET anchor_lat=NULL, anchor_lng=NULL, last_lat=?, last_lng=?, last_at=? WHERE id=?", p.lat, p.lng, at, tk.id);
          return { ok: true, trip: auto.id, auto: true, kept: addPoints(get("SELECT * FROM tanker_trips WHERE id=?", auto.id), points.slice(0, 300), battery) };
        }
        event({ tenant_id: tk.tenant_id, id: null, tanker_id: tk.id, tanker_no: String(tk.number).toUpperCase(), driver_name: null }, "no_trip", at, null, p, null);
        alertAll(tk.tenant_id, { type: "tanker_no_trip", title: `🚫 ${String(tk.number).toUpperCase()} bina trip ke chal raha hai`, body: `Koi trip nahi bana. Location: ${mapLink(p)}`,
          dedupe_key: `tanker-notrip-${tk.id}-${at.slice(0, 13)}` }, { tanker_id: tk.id });
        run("UPDATE tankers SET anchor_lat=?, anchor_lng=? WHERE id=?", p.lat, p.lng, tk.id);
      }
      run("UPDATE tankers SET last_lat=?, last_lng=?, last_at=? WHERE id=?", p.lat, p.lng, now(), tk.id);
    }
    return { ok: true, trip: null, kept: 0 };
  }
  run("UPDATE tankers SET anchor_lat=NULL, anchor_lng=NULL WHERE id=?", tk.id);
  if (!points.length) { if (battery != null) run("UPDATE tanker_trips SET battery=? WHERE id=?", battery, trip.id); return { ok: true, trip: trip.id, kept: 0 }; }
  if (trip.status === "planned") run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), trip.id);
  return { ok: true, trip: trip.id, kept: addPoints(get("SELECT * FROM tanker_trips WHERE id=?", trip.id), points.slice(0, 300), battery) };
});
tankerTrackPublic.get("/traccar", traccar);
tankerTrackPublic.post("/traccar", traccar);

/** The automatic trip: a Traccar tanker with no open trip moved off a saved place → its usual trip from that place (the
 *  latest of its most travelled route starting there) begins by itself, and the managers are told. Null when the place
 *  is not saved or the tanker never went anywhere from it. */
function autoTrip(tk: any, from: { lat: number; lng: number }) {
  const t = tk.tenant_id as number;
  const pl = placeAt(placesOf(t), from);
  if (!pl) return null;
  const no = String(tk.number).toUpperCase();
  const r = get(`SELECT to_place_id, to_place, COUNT(*) n, MAX(id) last_id FROM tanker_trips WHERE tenant_id=? AND tanker_no=? AND from_place_id=? AND status<>'cancelled'
      GROUP BY COALESCE(to_place_id, -1), COALESCE(to_place, '') ORDER BY n DESC, last_id DESC LIMIT 1`, t, no, pl.id);
  if (!r) return null;
  const src = get("SELECT * FROM tanker_trips WHERE id=?", r.last_id)!;
  const b = repeatOf(src);
  if (!livePlace(t, b.to_place_id)) { b.to_place_id = null; b.to_place = src.to_place; }
  b.from_place_id = pl.id; b.from_place = null;
  try {
    const trip = createTrip(t, null, b, { start: true });
    notify(t, staff(t, ["admin", "manager"]), { type: "tanker_auto_trip", data: { trip_id: trip.id }, whatsapp: false,
      title: `🤖 ${no} ka trip khud shuru — ${pl.name} → ${trip.to_place ?? "—"}`, body: "Traccar ne tanker ko jagah se nikalte dekha. Ghalat ho to Tanker tracking mein Cancel karein." }).catch(() => {});
    return trip;
  } catch { return null; }
}
