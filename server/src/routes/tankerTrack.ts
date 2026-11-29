/**
 * Tanker tracking (simple): where each tanker is right now, from the driver's own phone.
 *  - The manager makes a trip (tanker, driver, from → to) and sends the driver a link (no login).
 *  - The driver opens the link, taps "Trip shuru": the page sends the phone's location about once a minute
 *    (kept on the phone and sent later if the net drops), and "Pohanch gaya" ends the trip.
 *  - The manager sees every running tanker on a map, its route, last seen, speed and km, and gets an alert when a
 *    tanker has stood still for an hour or its location stopped coming for 30 minutes (tanker_watch job).
 * Nothing here touches stock, khata or the books.
 */
import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { all, get, run, now } from "../db.js";
import { h, parse, tid, requirePerm } from "../auth.js";
import { AppError, audit, createAlert } from "../services.js";
import { notify, staff } from "../notifications.js";

export const tankerTrack = Router();
export const tankerTrackPublic = Router();

const MIN_GAP_MS = 20_000; // points closer together than this are dropped (the phone sends about one a minute)
const MOVE_M = 150; // moved at least this far → the tanker is moving again
export const STOP_ALERT_MIN = 60, SILENT_ALERT_MIN = 30;

/** metres between two points (haversine) */
export function distM(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
}
const newToken = () => crypto.randomBytes(18).toString("base64url");
const ownTrip = (t: number, id: number) => {
  const r = get("SELECT * FROM tanker_trips WHERE id=? AND tenant_id=?", id, t);
  if (!r) throw new AppError(404, "Trip nahi mila");
  return r;
};
/** what the manager sees for a trip: its state right now (moving / stopped / silent) */
function view(r: any) {
  const nowMs = Date.now();
  const lastMs = r.last_at ? Date.parse(r.last_at) : null;
  const movedMs = r.moved_at ? Date.parse(r.moved_at) : lastMs;
  const state = r.status !== "running" ? r.status
    : !lastMs ? "waiting"
    : nowMs - lastMs > SILENT_ALERT_MIN * 60_000 ? "silent"
    : movedMs != null && nowMs - movedMs > 15 * 60_000 ? "stopped" : "moving";
  return { ...r, token: undefined, link_token: r.token, state, minutes_since: lastMs ? Math.round((nowMs - lastMs) / 60_000) : null,
    stopped_min: state === "stopped" && movedMs != null ? Math.round((nowMs - movedMs) / 60_000) : null };
}

tankerTrack.get("/tanker-trips", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const active = all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status IN ('planned','running') ORDER BY id DESC", t).map(view);
  const done = all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status IN ('arrived','cancelled') ORDER BY id DESC LIMIT 60", t).map(view);
  return {
    active, done,
    tankers: all("SELECT tk.id, tk.number, tk.driver_id, tk.tracker_code, tk.tracker_seen, d.name driver_name, d.phone driver_phone FROM tankers tk LEFT JOIN drivers d ON d.id=tk.driver_id WHERE tk.tenant_id=? AND tk.active=1 ORDER BY tk.number", t),
    drivers: all("SELECT id, name, phone FROM drivers WHERE tenant_id=? AND active=1 ORDER BY name", t),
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

/** The dashboard card: only the trips on the road right now. */
tankerTrack.get("/tanker-trips/live", requirePerm("stock.manage"), h((req) =>
  ({ active: all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status IN ('planned','running') ORDER BY id DESC", tid(req)).map(view) })));

tankerTrack.get("/tanker-trips/:id", requirePerm("stock.manage"), h((req) => {
  const r = ownTrip(tid(req), Number(req.params.id));
  return { trip: view(r), points: all("SELECT lat, lng, speed, at FROM tanker_pings WHERE trip_id=? ORDER BY at, id LIMIT 3000", r.id) };
}));

const tripBody = z.object({
  tanker_id: z.number().int().optional().nullable(), tanker_no: z.string().trim().max(30).optional().nullable(),
  driver_id: z.number().int().optional().nullable(), driver_name: z.string().trim().max(60).optional().nullable(), driver_phone: z.string().trim().max(20).optional().nullable(),
  from_place: z.string().trim().max(80).optional().nullable(), to_place: z.string().trim().max(80).optional().nullable(),
  product: z.string().trim().max(12).optional().nullable(), litres: z.number().min(0).max(100000).optional().nullable(), note: z.string().trim().max(200).optional().nullable(),
});
tankerTrack.post("/tanker-trips", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const b = parse(tripBody, req.body);
  const tk = b.tanker_id ? get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", b.tanker_id, t) : null;
  if (b.tanker_id && !tk) throw new AppError(400, "Tanker nahi mila");
  const tankerNo = String(tk?.number ?? b.tanker_no ?? "").trim().toUpperCase();
  if (tankerNo.length < 2) throw new AppError(400, "Tanker number likhein · ٹینکر نمبر");
  const dId = b.driver_id ?? tk?.driver_id ?? null;
  const d = dId ? get("SELECT * FROM drivers WHERE id=? AND tenant_id=?", dId, t) : null;
  if (b.driver_id && !d) throw new AppError(400, "Driver nahi mila");
  if (get("SELECT id FROM tanker_trips WHERE tenant_id=? AND tanker_no=? AND status IN ('planned','running')", t, tankerNo))
    throw new AppError(400, `${tankerNo} ka trip pehle se chal raha hai — pehle us ko "Pohanch gaya" ya Cancel karein`);
  const { id } = run(`INSERT INTO tanker_trips (tenant_id,tanker_id,tanker_no,driver_id,driver_name,driver_phone,from_place,to_place,product,litres,note,token,status,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'planned',?,?)`, t, tk?.id ?? null, tankerNo, d?.id ?? null, (b.driver_name || d?.name || null), (b.driver_phone || d?.phone || null),
    b.from_place || null, b.to_place || null, b.product || null, b.litres ?? null, b.note || null, newToken(), req.user!.name, now());
  audit(t, req.user!, "tanker_trip.create", `trip:${id}`, { tanker: tankerNo });
  return view(get("SELECT * FROM tanker_trips WHERE id=?", id));
}));

tankerTrack.post("/tanker-trips/:id/:act(arrive|cancel|new-link)", requirePerm("stock.manage"), h((req) => {
  const t = tid(req);
  const r = ownTrip(t, Number(req.params.id));
  const act = req.params.act;
  if (act === "new-link") { run("UPDATE tanker_trips SET token=? WHERE id=?", newToken(), r.id); return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id)); }
  if (r.status === "arrived" || r.status === "cancelled") throw new AppError(400, "Trip pehle hi band hai");
  run("UPDATE tanker_trips SET status=?, arrived_at=? WHERE id=?", act === "arrive" ? "arrived" : "cancelled", now(), r.id);
  audit(t, req.user!, `tanker_trip.${act}`, `trip:${r.id}`, { tanker: r.tanker_no });
  return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));

/* ---------------- the driver's link (no login) ---------------- */
const byToken = (token: string) => {
  const r = token.length >= 16 ? get("SELECT * FROM tanker_trips WHERE token=?", token) : null;
  if (!r) throw new AppError(404, "Link purana ya ghalat hai — manager se naya link lein");
  return r;
};
const driverView = (r: any) => ({
  tanker_no: r.tanker_no, driver_name: r.driver_name, from_place: r.from_place, to_place: r.to_place, product: r.product, litres: r.litres,
  status: r.status, started_at: r.started_at, last_at: r.last_at, pump: get("SELECT name FROM tenants WHERE id=?", r.tenant_id)?.name ?? "",
});
tankerTrackPublic.get("/track/:token", h((req) => driverView(byToken(req.params.token))));

tankerTrackPublic.post("/track/:token/start", h((req) => {
  const r = byToken(req.params.token);
  if (r.status === "planned") run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), r.id);
  return driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));

const pt = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), acc: z.number().min(0).max(100000).optional().nullable(),
  speed: z.number().min(0).max(100).optional().nullable(), at: z.string().max(40).optional() });
/** one or more points from the phone (it keeps them while offline and sends the pile later) */
export function addPoints(r: any, points: z.infer<typeof pt>[]) {
  const createdMs = Date.parse(r.created_at), nowMs = Date.now();
  let last = r.last_at ? { lat: r.last_lat, lng: r.last_lng, ms: Date.parse(r.last_at) } : null;
  let moved = r.moved_lat != null ? { lat: r.moved_lat, lng: r.moved_lng } : null;
  let movedAt: string | null = r.moved_at, km = Number(r.km) || 0, kept = 0;
  const sorted = points.map((p) => ({ ...p, ms: Math.min(nowMs, Math.max(createdMs, Date.parse(p.at ?? "") || nowMs)) })).sort((a, b) => a.ms - b.ms);
  for (const p of sorted) {
    if (p.acc != null && p.acc > 2000) continue; // a cell-tower guess kilometres off — not a position
    if (last && p.ms - last.ms < MIN_GAP_MS) continue;
    const at = new Date(p.ms).toISOString();
    run("INSERT INTO tanker_pings (trip_id,lat,lng,acc,speed,at,recv_at) VALUES (?,?,?,?,?,?,?)", r.id, p.lat, p.lng, p.acc ?? null, p.speed ?? null, at, now());
    if (last && (p.acc == null || p.acc <= 100)) { const d = distM(last, p); if (d < 50_000) km += d / 1000; }
    if (!moved || distM(moved, p) >= MOVE_M) { moved = { lat: p.lat, lng: p.lng }; movedAt = at; }
    last = { lat: p.lat, lng: p.lng, ms: p.ms };
    kept++;
    run("UPDATE tanker_trips SET last_lat=?, last_lng=?, last_acc=?, last_speed=?, last_at=? WHERE id=?", p.lat, p.lng, p.acc ?? null, p.speed ?? null, at, r.id);
  }
  run("UPDATE tanker_trips SET km=?, moved_lat=?, moved_lng=?, moved_at=? WHERE id=?", Math.round(km * 100) / 100, moved?.lat ?? null, moved?.lng ?? null, movedAt, r.id);
  return kept;
}
tankerTrackPublic.post("/track/:token/ping", h((req) => {
  const r = byToken(req.params.token);
  const b = parse(z.object({ points: z.array(pt).min(1).max(300) }), req.body);
  if (r.status === "arrived" || r.status === "cancelled") return { ...driverView(r), kept: 0 };
  if (r.status === "planned") run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), r.id);
  const kept = addPoints(get("SELECT * FROM tanker_trips WHERE id=?", r.id), b.points);
  return { ...driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id)), kept };
}));

tankerTrackPublic.post("/track/:token/arrive", h(async (req) => {
  const r = byToken(req.params.token);
  if (r.status === "planned" || r.status === "running") {
    run("UPDATE tanker_trips SET status='arrived', arrived_at=? WHERE id=?", now(), r.id);
    await notify(r.tenant_id, staff(r.tenant_id, ["admin", "manager"]), { type: "tanker_arrived", data: { trip_id: r.id }, whatsapp: false,
      title: `🚚 ${r.tanker_no} pohanch gaya${r.to_place ? ` — ${r.to_place}` : ""}`, body: `${r.driver_name ?? "Driver"} ne "Pohanch gaya" dabaya.` });
  }
  return driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));

/** tanker_watch (every 10 minutes): a running tanker that stood still an hour, or whose location stopped coming. */
export async function tankerWatch(t: number) {
  let n = 0;
  for (const r of all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status='running'", t)) {
    const nowMs = Date.now();
    const lastMs = r.last_at ? Date.parse(r.last_at) : Date.parse(r.started_at ?? r.created_at);
    const who = `${r.tanker_no}${r.driver_name ? ` (${r.driver_name})` : ""}`;
    let a: any = null;
    if (nowMs - lastMs > SILENT_ALERT_MIN * 60_000)
      a = createAlert(t, { type: "tanker_silent", severity: "warning", title: `📵 ${who}: ${Math.round((nowMs - lastMs) / 60_000)} min se location nahi aayi`,
        body: "Driver ka phone band, net nahi, ya tracking ka page band ho gaya. Driver ko call karein.", dedupe_key: `tanker-silent-${r.id}-${r.last_at ?? "none"}` });
    else if (r.moved_at && nowMs - Date.parse(r.moved_at) > STOP_ALERT_MIN * 60_000)
      a = createAlert(t, { type: "tanker_stopped", severity: "warning", title: `⏸ ${who} ${Math.round((nowMs - Date.parse(r.moved_at)) / 60_000)} min se ek jagah ruka hai`,
        body: `Location: https://maps.google.com/?q=${r.last_lat},${r.last_lng}`, dedupe_key: `tanker-stop-${r.id}-${r.moved_at}` });
    if (a) { n++; await notify(t, staff(t, ["admin", "manager"]), { type: a.type, data: { trip_id: r.id }, whatsapp: false, title: a.title, body: a.body }); }
  }
  return n;
}

/* ---------------- Traccar Client (background location app) ----------------
 * The driver's phone runs Traccar Client with Server URL = <pump>/api/traccar and Device identifier = the tanker's
 * tracker code. It keeps sending in the background (screen off / app closed) in either of its two formats:
 *  - OsmAnd: ?id=CODE&lat=..&lon=..&timestamp=..&speed=(knots)&accuracy=.. (GET or POST)
 *  - JSON:   { device_id, location: { timestamp, coords: { latitude, longitude, speed (m/s), accuracy } } }
 * A point goes to that tanker's open trip (a planned trip starts by itself); with no trip open it only marks the phone
 * as connected. Always answers 200 so the app does not pile up retries for a tanker that has no trip. */
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
function traccarPoints(q: any, b: any): { code: string; points: { lat: number; lng: number; acc: number | null; speed: number | null; at: string }[] } {
  const code = String(q.id ?? q.deviceid ?? b?.device_id ?? b?.id ?? "").trim().toUpperCase();
  const out: any[] = [];
  const locs = Array.isArray(b?.location) ? b.location : b?.location ? [b.location] : Array.isArray(b?.locations) ? b.locations : [];
  for (const l of locs) {
    const c = l?.coords ?? {};
    const lat = num(c.latitude), lng = num(c.longitude);
    if (lat == null || lng == null) continue;
    const sp = num(c.speed);
    out.push({ lat, lng, acc: num(c.accuracy), speed: sp != null && sp >= 0 ? sp : null, at: String(l.timestamp ?? "") });
  }
  const qlat = num(q.lat ?? b?.lat), qlng = num(q.lon ?? q.lng ?? b?.lon);
  if (qlat != null && qlng != null) {
    const ts = q.timestamp ?? b?.timestamp;
    const tn = num(ts);
    const at = tn != null ? new Date(tn > 1e12 ? tn : tn * 1000).toISOString() : String(ts ?? "");
    const kn = num(q.speed ?? b?.speed);
    out.push({ lat: qlat, lng: qlng, acc: num(q.accuracy ?? q.hdop ?? b?.accuracy), speed: kn != null && kn >= 0 ? kn * 0.514444 : null, at });
  }
  return { code, points: out.filter((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0)) };
}
const traccar = h((req) => {
  const { code, points } = traccarPoints(req.query, req.body);
  if (code.length < 6) throw new AppError(400, "device id missing");
  const tk = get("SELECT * FROM tankers WHERE tracker_code=?", code);
  if (!tk) throw new AppError(404, "unknown device");
  run("UPDATE tankers SET tracker_seen=? WHERE id=?", now(), tk.id);
  const trip = get("SELECT * FROM tanker_trips WHERE tenant_id=? AND (tanker_id=? OR (tanker_id IS NULL AND tanker_no=?)) AND status IN ('planned','running') ORDER BY id DESC LIMIT 1",
    tk.tenant_id, tk.id, String(tk.number).toUpperCase());
  if (!trip || !points.length) return { ok: true, trip: trip?.id ?? null, kept: 0 };
  if (trip.status === "planned") run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), trip.id);
  return { ok: true, trip: trip.id, kept: addPoints(get("SELECT * FROM tanker_trips WHERE id=?", trip.id), points.slice(0, 300)) };
});
tankerTrackPublic.get("/traccar", traccar);
tankerTrackPublic.post("/traccar", traccar);
