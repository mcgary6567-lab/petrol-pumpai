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
import { AppError, audit, createAlert, priceOf } from "../services.js";
import { notify, staff } from "../notifications.js";
import { sendDirect } from "../whatsapp/cloud.js";
import { config } from "../config.js";
export const tankerTrack = Router();
export const tankerTrackPublic = Router();
/* "Tanker tracking" is a paid add-on module: with it off, the screens, the driver / client links, the phone app and the
 * GPS device are all refused, and the background jobs skip the pump. (This router is mounted on the whole /api, so the
 * guard is on the tanker paths only.) */
tankerTrack.use(["/tanker-trips", "/tanker-places", "/tanker-settings", "/tanker-report", "/tanker-history", "/tanker-quick", "/tanker-fleet", "/tanker-expenses", "/tanker-hotspots",
    "/tankers/:id/tracker-code", "/tankers/:id/device-imei"], requireModule("tankers"));
const OFF_MSG = "Tanker tracking is pump par band hai";
const needOn = (t) => { if (!tankersModuleOn(t))
    throw new AppError(403, OFF_MSG); };
const normNo = (s) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const r1 = (n) => Math.round(n * 10) / 10;
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
/** cost of a litre of a product: the last purchase rate paid for it, else today's pump price */
function rateOf(t, product) {
    if (!product)
        return null;
    const r = get(`SELECT d.purchase_rate r FROM deliveries d JOIN tanks k ON k.id=d.tank_id JOIN stations s ON s.id=k.station_id
    WHERE s.tenant_id=? AND k.product=? AND d.purchase_rate > 0 ORDER BY d.id DESC LIMIT 1`, t, product);
    if (r?.r)
        return Number(r.r);
    try {
        const p = priceOf(t, product);
        return p > 0 ? p : null;
    }
    catch {
        return null;
    }
}
/** a photo sent by the driver (challan, toll slip) or the manager: a real JPEG / PNG / WebP up to 4 MB, kept as proof */
const photoField = z.string().regex(/^data:image\/(jpeg|png|webp);base64,/, "Photo JPEG / PNG honi chahiye").max(6_000_000);
function savePhoto(t, dataUrl, kind, ref, by = null) {
    const [, , data] = dataUrl.match(/^data:(image\/[a-z]+);base64,(.*)$/s) ?? [];
    const bytes = Buffer.from(data ?? "", "base64");
    if (!bytes.length || bytes.length > 4 * 1024 * 1024)
        throw new AppError(400, "Photo bohat bari hai (4 MB tak)");
    const real = bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? "image/jpeg"
        : bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? "image/png"
            : bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP" ? "image/webp" : null;
    if (!real)
        throw new AppError(400, "Photo JPEG / PNG honi chahiye");
    return run("INSERT INTO photos (tenant_id,kind,ref,mime,data,created_by,created_at) VALUES (?,?,?,?,?,?,?)", t, kind, ref, real, bytes, by, now()).id;
}
/** A trip in money: litres loaded (challan) vs delivered → loss in litres and rupees; diesel by km + road expenses +
 *  driver's allowance → cost; fare (kiraya) − cost → profit. Nothing here writes the books. */
export function moneyOf(r) {
    const t = r.tenant_id, cfg = tankerCfg(t);
    const del = r.delivery_id ? get("SELECT invoice_l, received_l, purchase_rate, seal_no FROM deliveries WHERE id=?", r.delivery_id) : null;
    const drop = get("SELECT COUNT(*) n, SUM(delivered_l) l FROM tanker_drops WHERE trip_id=? AND delivered_l IS NOT NULL", r.id);
    const loaded = r.loaded_l ?? del?.invoice_l ?? null;
    // what reached the clients / the pump: the manager's total if he wrote one, else the pump delivery plus the stops on the
    // way. Until the last of it is known (pump receipt or the manager's figure) there is no loss to show — a trip half way
    // through its stops is not "short".
    const dropsL = drop.n ? Number(drop.l) : 0;
    const delivered = r.delivered_l != null ? Number(r.delivered_l) : del ? Number(del.received_l) + dropsL : null;
    const rate = del?.purchase_rate ?? rateOf(t, r.product);
    const loss_l = loaded != null && delivered != null ? r1(Number(loaded) - delivered) : null;
    const tk = r.tanker_id ? get("SELECT kmpl FROM tankers WHERE id=?", r.tanker_id) : null;
    const kmpl = Number(tk?.kmpl) > 0 ? Number(tk.kmpl) : cfg.kmpl;
    const diesel_l = Number(r.km) > 0 && kmpl > 0 ? r1(Number(r.km) / kmpl) : 0;
    const dRate = diesel_l ? rateOf(t, "HSD") : null;
    const diesel_rs = dRate ? Math.round(diesel_l * dRate) : 0;
    const ex = get("SELECT COALESCE(SUM(CASE WHEN status='approved' THEN amount END),0) ok, COUNT(CASE WHEN status='pending' THEN 1 END) pend FROM tanker_expenses WHERE trip_id=?", r.id);
    const bhatta = r.status === "cancelled" || !r.started_at ? 0 : cfg.bhatta;
    const cost_rs = Math.round(diesel_rs + Number(ex.ok) + bhatta);
    const sealPump = del?.seal_no ? normNo(del.seal_no) : null;
    return { loaded_l: loaded, delivered_l: delivered, drops_l: dropsL, loss_l, loss_rs: loss_l != null && rate ? Math.round(loss_l * rate) : null, rate,
        diesel_l, diesel_rs, exp_rs: Number(ex.ok), exp_pending: Number(ex.pend), bhatta, cost_rs, profit_rs: r.fare != null ? Math.round(Number(r.fare) - cost_rs) : null,
        seal_pump: del?.seal_no ?? null, seal_mismatch: Boolean(r.seal_no && sealPump && normNo(r.seal_no) !== sealPump) };
}
const dropsOf = (tripId) => all("SELECT id, seq, place_id, place_name, lat, lng, client_name, client_phone, litres, delivered_l, arrived_at, done_at FROM tanker_drops WHERE trip_id=? ORDER BY seq", tripId);
const MIN_GAP_MS = 20_000; // points closer together than this are dropped (the phone sends about one a minute)
const MOVE_M = 150; // moved at least this far → the tanker is moving again
const STOP_RECORD_MIN = 5; // a halt this long is kept as a stop
export const STOP_ALERT_MIN = 60, SILENT_ALERT_MIN = 30;
/** owner-set limits (Tanker tracking → Settings) */
export function tankerCfg(t) {
    const n = (k, d) => { const v = Number(getSetting(t, k, String(d))); return Number.isFinite(v) ? v : d; };
    return { speed: n("tanker_speed_kmh", 70), nightFrom: n("tanker_night_from", 0), nightTo: n("tanker_night_to", 5), stopMin: n("tanker_stop_min", 20),
        keepDays: n("tanker_keep_days", 90), idleDays: n("tanker_idle_days", 3), etaNotify: n("tanker_eta_notify_min", 30), lowBattery: n("tanker_low_battery", 15),
        autoTrip: n("tanker_auto_trip", 0),
        offRouteKm: n("tanker_off_route_km", 2), lateFactor: n("tanker_late_pct", 50), kmpl: n("tanker_kmpl", 3.5), bhatta: n("tanker_bhatta", 0),
        idleMin: n("tanker_idle_min", 15), summary: n("tanker_summary", 1), docsDays: n("tanker_docs_days", 15) };
}
/** metres between two points (haversine) */
export function distM(a, b) {
    const R = 6371000, r = Math.PI / 180;
    const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
}
const newToken = () => crypto.randomBytes(18).toString("base64url");
const pkHour = (ms) => new Date(ms + 5 * 3600_000).getUTCHours();
const pkDay = (ms) => new Date(ms + 5 * 3600_000).toISOString().slice(0, 10);
const inNight = (h, from, to) => (from === to ? false : from < to ? h >= from && h < to : h >= from || h < to);
const placesOf = (t) => all("SELECT * FROM tanker_places WHERE tenant_id=? AND active=1", t);
/** the saved place a point is inside (nearest, if several) */
function placeAt(places, p) {
    let best = null, bd = Infinity;
    for (const pl of places) {
        const d = distM(pl, p);
        if (d <= pl.radius_m && d < bd) {
            best = pl;
            bd = d;
        }
    }
    return best;
}
const ownTrip = (t, id) => {
    const r = get("SELECT * FROM tanker_trips WHERE id=? AND tenant_id=?", id, t);
    if (!r)
        throw new AppError(404, "Trip nahi mila");
    return r;
};
/* ---- live updates: a manager's screen waits on /tanker-trips/live?v=N and is answered the moment something changes ---- */
const live = new Map();
const liveOf = (t) => { let x = live.get(t); if (!x) {
    x = { v: 1, waiters: new Set() };
    live.set(t, x);
} return x; };
export function bump(t) { const x = liveOf(t); x.v++; for (const w of [...x.waiters])
    w(); x.waiters.clear(); }
/** ETA to a saved destination: straight line × 1.25 for the road, at this trip's own average speed (15–70 km/h). */
function etaOf(r) {
    if (r.status !== "running" || r.last_lat == null || r.to_lat == null)
        return { eta_min: null, left_km: null };
    const leftKm = (distM({ lat: r.last_lat, lng: r.last_lng }, { lat: r.to_lat, lng: r.to_lng }) * 1.25) / 1000;
    const hrs = r.started_at && r.last_at ? (Date.parse(r.last_at) - Date.parse(r.started_at)) / 3600_000 : 0;
    const avg = Math.min(70, Math.max(15, hrs > 0.2 && r.km > 1 ? r.km / hrs : 40));
    return { eta_min: leftKm < 0.3 ? 0 : Math.round((leftKm / avg) * 60), left_km: Math.round(leftKm * 10) / 10 };
}
/** what the manager sees for a trip: its state right now (moving / stopped / silent), ETA, depot wait, flags */
function view(r) {
    const nowMs = Date.now();
    const lastMs = r.last_at ? Date.parse(r.last_at) : null;
    const movedMs = r.moved_at ? Date.parse(r.moved_at) : lastMs;
    const state = r.status !== "running" ? r.status
        : !lastMs ? "waiting"
            : nowMs - lastMs > SILENT_ALERT_MIN * 60_000 ? "silent"
                : movedMs != null && nowMs - movedMs > 15 * 60_000 ? "stopped" : "moving";
    const inPlace = r.in_place_id ? get("SELECT name, kind FROM tanker_places WHERE id=?", r.in_place_id) : null;
    const depot = get(`SELECT COALESCE(SUM((julianday(COALESCE(v.out_at, ?)) - julianday(v.in_at)) * 1440), 0) m FROM tanker_visits v JOIN tanker_places p ON p.id=v.place_id
    WHERE v.trip_id=? AND p.kind='depot'`, r.status === "running" ? new Date(nowMs).toISOString() : (r.arrived_at ?? r.last_at ?? new Date(nowMs).toISOString()), r.id).m;
    const flags = all("SELECT kind, COUNT(*) n FROM tanker_events WHERE trip_id=? GROUP BY kind", r.id).reduce((a, x) => { a[x.kind] = x.n; return a; }, {});
    return { ...r, token: undefined, client_token: undefined, link_token: r.token, client_link_token: r.client_token, state,
        minutes_since: lastMs ? Math.round((nowMs - lastMs) / 60_000) : null,
        waiting_min: state === "planned" || state === "waiting" ? Math.max(0, Math.round((nowMs - Date.parse(r.started_at ?? r.created_at)) / 60_000)) : null,
        stopped_min: state === "stopped" && movedMs != null ? Math.round((nowMs - movedMs) / 60_000) : null,
        at_place: inPlace ? { name: inPlace.name, kind: inPlace.kind } : null, depot_wait_min: Math.round(depot), flags, ...etaOf(r), ...moneyOf(r),
        ...dropView(r), usual_min: r.status === "running" && r.from_place_id && r.to_place_id ? usualMinutes(r.tenant_id, r.from_place_id, r.to_place_id) : null };
}
/** the stops on the way: each with its state; the next one not reached yet, with its ETA */
function dropView(r) {
    const drops = dropsOf(r.id);
    if (!drops.length)
        return { drops };
    const next = drops.find((d) => !d.arrived_at && !d.done_at);
    const nextEta = next && next.lat != null ? etaOf({ ...r, to_lat: next.lat, to_lng: next.lng }) : null;
    return { drops, next_drop: next ? { id: next.id, name: next.place_name ?? next.client_name, eta_min: nextEta?.eta_min ?? null, left_km: nextEta?.left_km ?? null } : null };
}
/** how long this route (from → to) usually takes: the middle duration of its last 10 finished trips (2 at least) */
const usualCache = new Map();
/** the latest finished trip of a route — part of the cache keys, so a new finished trip is counted at once */
const lastDone = (t, from, to) => Number(get("SELECT MAX(id) m FROM tanker_trips WHERE tenant_id=? AND from_place_id=? AND to_place_id=? AND status='arrived'", t, from, to)?.m ?? 0);
export function usualMinutes(t, from, to) {
    const k = `${t}:${from}:${to}:${lastDone(t, from, to)}`, c = usualCache.get(k);
    if (usualCache.size > 500)
        usualCache.clear();
    if (c && Date.now() - c.at < 10 * 60_000)
        return c.v;
    const d = all(`SELECT (julianday(arrived_at) - julianday(started_at)) * 1440 m FROM tanker_trips WHERE tenant_id=? AND from_place_id=? AND to_place_id=? AND status='arrived'
      AND started_at IS NOT NULL AND arrived_at > started_at ORDER BY id DESC LIMIT 10`, t, from, to).map((x) => Number(x.m)).filter((m) => m > 5).sort((a, b) => a - b);
    const v = d.length >= 2 ? Math.round(d[Math.floor(d.length / 2)]) : null;
    usualCache.set(k, { at: Date.now(), v });
    return v;
}
const activeTrips = (t) => all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status IN ('planned','running') ORDER BY id DESC", t).map(view);
/** km a tanker has been tracked (all its trips) — what the service reminders count */
function trackedKm(t, tk) {
    return Math.round(Number(get("SELECT COALESCE(SUM(km),0) k FROM tanker_trips WHERE tenant_id=? AND status<>'cancelled' AND (tanker_id=? OR (tanker_id IS NULL AND UPPER(tanker_no)=?))", t, tk.id, String(tk.number).toUpperCase()).k));
}
/** service items by km: how many km are left before each is due (negative = overdue) */
function maintOf(t, tankers) {
    const byId = new Map(tankers.map((x) => [x.id, x]));
    return all("SELECT * FROM tanker_maint WHERE tenant_id=? AND active=1 ORDER BY tanker_id, id", t).flatMap((m) => {
        const tk = byId.get(m.tanker_id) ?? get("SELECT id, number FROM tankers WHERE id=? AND active=1", m.tanker_id);
        if (!tk)
            return [];
        const km = tk.km_total ?? trackedKm(t, tk);
        return [{ ...m, tanker_no: tk.number, km_now: km, left_km: Math.round(Number(m.every_km) - (km - Number(m.done_km))) }];
    });
}
const DOCS = [["fitness_expiry", "Fitness"], ["permit_expiry", "Route permit"], ["insurance_expiry", "Insurance"]];
const daysTo = (d) => Math.round((Date.parse(`${d}T00:00:00+05:00`) - Date.parse(`${pkDay(Date.now())}T00:00:00+05:00`)) / 86_400_000);
/** papers running out within N days (or already out): tanker fitness / route permit / insurance, driver licence */
function docsDue(t, tankers, drivers, within) {
    const out = [];
    for (const tk of tankers)
        for (const [col, label] of DOCS)
            if (tk[col]) {
                const d = daysTo(tk[col]);
                if (d <= within)
                    out.push({ who: tk.number, what: label, date: tk[col], days: d, key: `${col}-${tk.id}` });
            }
    for (const dr of drivers)
        if (dr.licence_expiry) {
            const d = daysTo(dr.licence_expiry);
            if (d <= within)
                out.push({ who: dr.name, what: "Driving licence", date: dr.licence_expiry, days: d, key: `licence-${dr.id}` });
        }
    return out.sort((a, b) => a.days - b.days);
}
tankerTrack.get("/tanker-trips", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const cfg = tankerCfg(t);
    // recently closed (2 days) for the live screen; everything older is in History
    const done = all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status IN ('arrived','cancelled') AND COALESCE(arrived_at, created_at) >= ? ORDER BY COALESCE(arrived_at, created_at) DESC LIMIT 30", t, new Date(Date.now() - 2 * 86_400_000).toISOString()).map(view);
    const tankers = all(`SELECT tk.id, tk.number, tk.capacity_l, tk.kmpl, tk.fitness_expiry, tk.permit_expiry, tk.insurance_expiry, tk.driver_id, tk.tracker_code, tk.tracker_seen, tk.device_imei, tk.ignition, tk.power, tk.battery, tk.last_lat, tk.last_lng, tk.last_at, d.name driver_name, d.phone driver_phone,
      (SELECT MAX(COALESCE(arrived_at, created_at)) FROM tanker_trips x WHERE x.tenant_id=tk.tenant_id AND (x.tanker_id=tk.id OR x.tanker_no=UPPER(tk.number))) last_trip,
      (SELECT COUNT(*) FROM tanker_trips x WHERE x.tenant_id=tk.tenant_id AND (x.tanker_id=tk.id OR x.tanker_no=UPPER(tk.number)) AND x.status IN ('planned','running')) on_trip
    FROM tankers tk LEFT JOIN drivers d ON d.id=tk.driver_id WHERE tk.tenant_id=? AND tk.active=1 ORDER BY tk.number`, t)
        .map((x) => ({ ...x, km_total: trackedKm(t, x), idle_days: x.on_trip ? 0 : x.last_trip ? Math.floor((Date.now() - Date.parse(x.last_trip)) / 86_400_000) : null }));
    const drivers = all("SELECT id, name, phone, licence_expiry FROM drivers WHERE tenant_id=? AND active=1 ORDER BY name", t);
    return {
        active: activeTrips(t), done, tankers, version: liveOf(t).v,
        idle: tankers.filter((x) => !x.on_trip && (x.idle_days == null || x.idle_days >= cfg.idleDays)),
        drivers, places: placesOf(t), settings: cfg,
        maint: maintOf(t, tankers), docs_due: docsDue(t, tankers, drivers, cfg.docsDays),
        pending_expenses: all(`SELECT e.*, x.tanker_no, x.driver_name FROM tanker_expenses e JOIN tanker_trips x ON x.id=e.trip_id
      WHERE e.tenant_id=? AND (e.status='pending' OR (e.status='approved' AND e.expense_id IS NULL AND e.by_driver=1)) ORDER BY e.id DESC LIMIT 50`, t),
    };
}));
/** A tanker's Traccar device code (made once; "new" makes a fresh one and the old phone stops counting). */
tankerTrack.post("/tankers/:id/tracker-code", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const tk = get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", Number(req.params.id), t);
    if (!tk)
        throw new AppError(404, "Tanker nahi mila");
    if (!tk.tracker_code || req.body?.renew) {
        let code = "";
        for (let i = 0; i < 5 && (!code || get("SELECT id FROM tankers WHERE tracker_code=?", code)); i++)
            code = Array.from(crypto.randomBytes(8), (x) => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[x % 31]).join("");
        run("UPDATE tankers SET tracker_code=?, tracker_seen=NULL WHERE id=?", code, tk.id);
        audit(t, req.user, "tanker.tracker_code", `tanker:${tk.id}`, { number: tk.number });
    }
    return get("SELECT id, number, tracker_code, tracker_seen FROM tankers WHERE id=?", tk.id);
}));
/** Bind (or clear) a fixed hardware GPS tracker's device id / IMEI to a tanker. A wired tracker runs on the vehicle's
 *  battery and the driver can't turn it off; it sends to the same /api/traccar endpoint using this id. */
tankerTrack.post("/tankers/:id/device-imei", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const tk = get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", Number(req.params.id), t);
    if (!tk)
        throw new AppError(404, "Tanker nahi mila");
    const imei = String(req.body?.imei ?? "").trim().replace(/\s+/g, "");
    if (imei && !/^[0-9A-Za-z]{6,24}$/.test(imei))
        throw new AppError(400, "Device id / IMEI sahi nahi (6–24 adad / harf)");
    if (imei) {
        const other = get("SELECT number FROM tankers WHERE device_imei=? AND id<>?", imei, tk.id);
        if (other)
            throw new AppError(400, `Yeh device id pehle se ${other.number} par laga hai`);
    }
    run("UPDATE tankers SET device_imei=?, ignition=NULL, power=NULL WHERE id=?", imei || null, tk.id);
    audit(t, req.user, imei ? "tanker.device_imei" : "tanker.device_imei_clear", `tanker:${tk.id}`, { number: tk.number });
    return get("SELECT id, number, device_imei, tracker_seen FROM tankers WHERE id=?", tk.id);
}));
/** The running trips — answered at once, or (with ?v= the version the screen has) as soon as something changes, up to 25 s. */
tankerTrack.get("/tanker-trips/live", requirePerm("stock.manage"), h(async (req, res) => {
    const t = tid(req);
    const x = liveOf(t), seen = Number(req.query.v);
    if (Number.isFinite(seen) && seen === x.v) {
        await new Promise((resolve) => {
            const done = () => { clearTimeout(timer); x.waiters.delete(done); resolve(); };
            const timer = setTimeout(done, 25_000);
            x.waiters.add(done);
            res.on("close", done); // the screen went away
        });
    }
    return { version: liveOf(t).v, active: activeTrips(t) };
}));
/* ---- saved places ---- */
/** past halts inside a newly saved place's circle stop being "unknown" (e.g. a dhaba marked OK from the hotspot list) */
function adoptStops(t, pl) {
    const dLat = pl.radius_m / 111_000, dLng = pl.radius_m / (111_000 * Math.max(0.2, Math.cos((pl.lat * Math.PI) / 180)));
    let n = 0;
    for (const s of all("SELECT id, lat, lng FROM tanker_stops WHERE tenant_id=? AND place_id IS NULL AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?", t, pl.lat - dLat, pl.lat + dLat, pl.lng - dLng, pl.lng + dLng))
        if (distM(pl, s) <= pl.radius_m)
            n += Number(run("UPDATE tanker_stops SET place_id=? WHERE id=?", pl.id, s.id).changes ?? 0);
    return n;
}
/** where tankers keep halting at no saved place (last N days): ~300 m spots with how often, how long, which tankers */
tankerTrack.get("/tanker-hotspots", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const days = Math.min(365, Math.max(7, Number(req.query.days) || 90));
    const rows = all("SELECT s.lat, s.lng, s.minutes, s.from_at, x.tanker_no, x.driver_name FROM tanker_stops s JOIN tanker_trips x ON x.id=s.trip_id WHERE s.tenant_id=? AND s.place_id IS NULL AND s.from_at >= ?", t, new Date(Date.now() - days * 86_400_000).toISOString());
    const cells = new Map();
    for (const r of rows) {
        const k = `${Math.round(Number(r.lat) / 0.003)}:${Math.round(Number(r.lng) / 0.003)}`;
        const c = cells.get(k) ?? { n: 0, minutes: 0, lat: 0, lng: 0, tankers: new Set(), drivers: new Set(), last_at: "" };
        c.n++;
        c.minutes += Number(r.minutes) || 0;
        c.lat += Number(r.lat);
        c.lng += Number(r.lng);
        c.tankers.add(r.tanker_no);
        if (r.driver_name)
            c.drivers.add(r.driver_name);
        if (r.from_at > c.last_at)
            c.last_at = r.from_at;
        cells.set(k, c);
    }
    return { days, spots: [...cells.values()].filter((c) => c.n >= 2).map((c) => ({ lat: Math.round((c.lat / c.n) * 1e6) / 1e6, lng: Math.round((c.lng / c.n) * 1e6) / 1e6, stops: c.n,
            minutes: Math.round(c.minutes), tankers: [...c.tankers], drivers: [...c.drivers], last_at: c.last_at })).sort((a, b) => b.stops - a.stops || b.minutes - a.minutes).slice(0, 25) };
}));
const placeBody = z.object({ name: z.string().trim().min(2).max(60), kind: z.enum(["depot", "pump", "client", "other"]).default("other"),
    lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), radius_m: z.number().min(50).max(5000).default(300) });
tankerTrack.get("/tanker-places", requirePerm("stock.manage"), h((req) => placesOf(tid(req))));
tankerTrack.post("/tanker-places", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const b = parse(placeBody, req.body);
    const { id } = run("INSERT INTO tanker_places (tenant_id,name,kind,lat,lng,radius_m,created_at) VALUES (?,?,?,?,?,?,?)", t, b.name, b.kind, b.lat, b.lng, b.radius_m, now());
    const fixed = adoptStops(t, { id, lat: b.lat, lng: b.lng, radius_m: b.radius_m });
    audit(t, req.user, "tanker_place.create", `place:${id}`, { name: b.name, stops: fixed });
    bump(t);
    return get("SELECT * FROM tanker_places WHERE id=?", id);
}));
tankerTrack.patch("/tanker-places/:id", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const b = parse(placeBody.partial(), req.body);
    const pl = get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=?", Number(req.params.id), t);
    if (!pl)
        throw new AppError(404, "Jagah nahi mili");
    const v = { ...pl, ...b };
    run("UPDATE tanker_places SET name=?, kind=?, lat=?, lng=?, radius_m=? WHERE id=?", v.name, v.kind, v.lat, v.lng, v.radius_m, pl.id);
    audit(t, req.user, "tanker_place.update", `place:${pl.id}`, b);
    bump(t);
    return get("SELECT * FROM tanker_places WHERE id=?", pl.id);
}));
tankerTrack.delete("/tanker-places/:id", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const pl = get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", Number(req.params.id), t);
    if (!pl)
        throw new AppError(404, "Jagah nahi mili");
    run("UPDATE tanker_places SET active=0 WHERE id=?", pl.id);
    audit(t, req.user, "tanker_place.remove", `place:${pl.id}`, { name: pl.name });
    bump(t);
    return { ok: true };
}));
/* ---- tankers & drivers on file, kept here too: a pump with Tanker tracking but without the Wholesale module must
 * still be able to add its tankers (needed for the Traccar app / GPS device) and drivers. Same tables as Wholesale → Fleet. ---- */
const fleetTanker = z.object({ number: z.string().trim().min(2).max(30).transform((v) => v.toUpperCase()), capacity_l: z.number().positive().max(100_000).optional().nullable(),
    driver_id: z.number().int().optional().nullable() });
tankerTrack.post("/tanker-fleet/tankers", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const b = parse(fleetTanker, req.body);
    if (b.driver_id && !get("SELECT id FROM drivers WHERE id=? AND tenant_id=?", b.driver_id, t))
        throw new AppError(400, "Driver nahi mila");
    const old = get("SELECT * FROM tankers WHERE tenant_id=? AND number=?", t, b.number);
    if (old?.active)
        throw new AppError(400, `Tanker ${b.number} pehle se register hai`);
    let id;
    if (old) {
        run("UPDATE tankers SET active=1, capacity_l=COALESCE(?, capacity_l), driver_id=COALESCE(?, driver_id) WHERE id=?", b.capacity_l ?? null, b.driver_id ?? null, old.id);
        id = old.id;
    }
    else
        id = run("INSERT INTO tankers (tenant_id,number,capacity_l,driver_id,created_at) VALUES (?,?,?,?,?)", t, b.number, b.capacity_l ?? null, b.driver_id ?? null, now()).id;
    audit(t, req.user, "tanker.add", `tanker:${id}`, { number: b.number });
    bump(t);
    return get("SELECT * FROM tankers WHERE id=?", id);
}));
tankerTrack.patch("/tanker-fleet/tankers/:id", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const dateF = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();
    const b = parse(z.object({ driver_id: z.number().int().nullable().optional(), capacity_l: z.number().positive().max(100_000).nullable().optional(), active: z.boolean().optional(),
        fitness_expiry: dateF, permit_expiry: dateF, insurance_expiry: dateF, kmpl: z.number().min(0.5).max(20).nullable().optional() }), req.body);
    const tk = get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", Number(req.params.id), t);
    if (!tk)
        throw new AppError(404, "Tanker nahi mila");
    if (b.driver_id && !get("SELECT id FROM drivers WHERE id=? AND tenant_id=?", b.driver_id, t))
        throw new AppError(400, "Driver nahi mila");
    if (b.active === false && get("SELECT id FROM tanker_trips WHERE tenant_id=? AND (tanker_id=? OR tanker_no=?) AND status IN ('planned','running')", t, tk.id, String(tk.number).toUpperCase()))
        throw new AppError(400, "Is tanker ka trip chal raha hai — pehle band karein");
    const keep = (k) => (b[k] !== undefined ? b[k] : tk[k]);
    run("UPDATE tankers SET driver_id=?, capacity_l=?, active=?, fitness_expiry=?, permit_expiry=?, insurance_expiry=?, kmpl=? WHERE id=?", keep("driver_id"), keep("capacity_l"), b.active === undefined ? tk.active : b.active ? 1 : 0, keep("fitness_expiry"), keep("permit_expiry"), keep("insurance_expiry"), keep("kmpl"), tk.id);
    audit(t, req.user, "tanker.update", `tanker:${tk.id}`, b);
    bump(t);
    return get("SELECT * FROM tankers WHERE id=?", tk.id);
}));
const fleetDriver = z.object({ name: z.string().trim().min(2).max(60), phone: z.string().trim().max(20).optional().nullable(),
    licence_expiry: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional() });
tankerTrack.post("/tanker-fleet/drivers", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const b = parse(fleetDriver, req.body);
    const id = run("INSERT INTO drivers (tenant_id,name,phone,licence_expiry,created_at) VALUES (?,?,?,?,?)", t, b.name, b.phone || null, b.licence_expiry ?? null, now()).id;
    audit(t, req.user, "driver.add", `driver:${id}`, { name: b.name });
    bump(t);
    return get("SELECT id, name, phone FROM drivers WHERE id=?", id);
}));
tankerTrack.patch("/tanker-fleet/drivers/:id", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const b = parse(fleetDriver.partial().extend({ active: z.boolean().optional() }), req.body);
    const d = get("SELECT * FROM drivers WHERE id=? AND tenant_id=?", Number(req.params.id), t);
    if (!d)
        throw new AppError(404, "Driver nahi mila");
    run("UPDATE drivers SET name=?, phone=?, active=?, licence_expiry=? WHERE id=?", b.name ?? d.name, b.phone !== undefined ? (b.phone || null) : d.phone, b.active === undefined ? d.active : b.active ? 1 : 0, b.licence_expiry !== undefined ? b.licence_expiry : d.licence_expiry, d.id);
    if (b.active === false)
        run("UPDATE tankers SET driver_id=NULL WHERE tenant_id=? AND driver_id=?", t, d.id);
    audit(t, req.user, "driver.update", `driver:${d.id}`, b);
    bump(t);
    return get("SELECT id, name, phone, active, licence_expiry FROM drivers WHERE id=?", d.id);
}));
/* service reminders by km: "Oil change every 5,000 km" — counted from the km the tanker is tracked */
tankerTrack.post("/tanker-fleet/maint", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const b = parse(z.object({ tanker_id: z.number().int(), item: z.string().trim().min(2).max(40), every_km: z.number().min(100).max(200_000), done_ago_km: z.number().min(0).max(200_000).optional() }), req.body);
    const tk = get("SELECT * FROM tankers WHERE id=? AND tenant_id=? AND active=1", b.tanker_id, t);
    if (!tk)
        throw new AppError(404, "Tanker nahi mila");
    const km = trackedKm(t, tk);
    const id = run("INSERT INTO tanker_maint (tenant_id,tanker_id,item,every_km,done_km,done_at,created_at) VALUES (?,?,?,?,?,?,?)", t, tk.id, b.item, b.every_km, km - (b.done_ago_km ?? 0), null, now()).id;
    audit(t, req.user, "tanker_maint.add", `tanker:${tk.id}`, { item: b.item, every_km: b.every_km });
    bump(t);
    return get("SELECT * FROM tanker_maint WHERE id=?", id);
}));
tankerTrack.post("/tanker-fleet/maint/:id/:act(done|remove)", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const m = get("SELECT * FROM tanker_maint WHERE id=? AND tenant_id=? AND active=1", Number(req.params.id), t);
    if (!m)
        throw new AppError(404, "Nahi mila");
    const tk = get("SELECT id, number FROM tankers WHERE id=?", m.tanker_id);
    if (req.params.act === "done")
        run("UPDATE tanker_maint SET done_km=?, done_at=? WHERE id=?", trackedKm(t, tk), now(), m.id);
    else
        run("UPDATE tanker_maint SET active=0 WHERE id=?", m.id);
    audit(t, req.user, `tanker_maint.${req.params.act}`, `tanker:${tk.id}`, { item: m.item });
    bump(t);
    return { ok: true };
}));
/* ---- settings ---- */
const SETTING_KEYS = { speed: "tanker_speed_kmh", nightFrom: "tanker_night_from", nightTo: "tanker_night_to", stopMin: "tanker_stop_min",
    keepDays: "tanker_keep_days", idleDays: "tanker_idle_days", etaNotify: "tanker_eta_notify_min", lowBattery: "tanker_low_battery", autoTrip: "tanker_auto_trip",
    offRouteKm: "tanker_off_route_km", lateFactor: "tanker_late_pct", kmpl: "tanker_kmpl", bhatta: "tanker_bhatta", idleMin: "tanker_idle_min", summary: "tanker_summary", docsDays: "tanker_docs_days" };
tankerTrack.put("/tanker-settings", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const b = parse(z.object({ speed: z.number().min(20).max(150), nightFrom: z.number().int().min(0).max(23), nightTo: z.number().int().min(0).max(23), stopMin: z.number().min(5).max(240),
        keepDays: z.number().int().min(7).max(730), idleDays: z.number().int().min(1).max(60), etaNotify: z.number().int().min(5).max(180), lowBattery: z.number().min(5).max(50), autoTrip: z.number().int().min(0).max(1),
        offRouteKm: z.number().min(0.5).max(50), lateFactor: z.number().int().min(10).max(500), kmpl: z.number().min(0.5).max(20), bhatta: z.number().min(0).max(100_000),
        idleMin: z.number().int().min(5).max(240), summary: z.number().int().min(0).max(1), docsDays: z.number().int().min(1).max(90) }).partial(), req.body);
    for (const [k, v] of Object.entries(b))
        if (v != null)
            setSetting(t, SETTING_KEYS[k], String(v));
    audit(t, req.user, "tanker.settings", "tanker", b);
    return tankerCfg(t);
}));
/* ---- report: per tanker, per driver (scorecard), idle tankers ---- */
tankerTrack.get("/tanker-report", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const q = parse(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), req.query);
    const to = q.to ?? pkDay(Date.now()), from = q.from ?? pkDay(Date.now() - 29 * 86_400_000);
    const fromIso = new Date(Date.parse(`${from}T00:00:00+05:00`)).toISOString(), toIso = new Date(Date.parse(`${to}T00:00:00+05:00`) + 86_400_000).toISOString();
    const trips = all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status<>'cancelled' AND COALESCE(started_at, created_at) >= ? AND COALESCE(started_at, created_at) < ?", t, fromIso, toIso);
    const ids = trips.map((x) => x.id);
    const inIds = ids.length ? `(${ids.join(",")})` : "(0)";
    const stops = all(`SELECT trip_id, SUM(minutes) m, SUM(CASE WHEN place_id IS NULL THEN 1 ELSE 0 END) unknown FROM tanker_stops WHERE trip_id IN ${inIds} GROUP BY trip_id`);
    const ev = all(`SELECT trip_id, kind, COUNT(*) n FROM tanker_events WHERE trip_id IN ${inIds} GROUP BY trip_id, kind`);
    const stopOf = new Map(stops.map((s) => [s.trip_id, s]));
    const evOf = (id, k) => ev.find((e) => e.trip_id === id && e.kind === k)?.n ?? 0;
    const tripMin = (x) => (x.started_at && (x.arrived_at || x.last_at) ? Math.max(0, (Date.parse(x.arrived_at || x.last_at) - Date.parse(x.started_at)) / 60_000) : 0);
    const add = (map, key, x) => {
        const o = map.get(key) ?? { name: key, trips: 0, km: 0, total_min: 0, stop_min: 0, unknown_stops: 0, overspeed: 0, night: 0, max_speed: 0, auto_arrived: 0,
            off_route: 0, late: 0, loss_l: 0, loss_rs: 0, cost_rs: 0, fare_rs: 0, profit_rs: 0 };
        const st = stopOf.get(x.id);
        const m = money.get(x.id);
        o.off_route += evOf(x.id, "off_route");
        o.late += evOf(x.id, "late");
        o.loss_l += m.loss_l ?? 0;
        o.loss_rs += m.loss_rs ?? 0;
        o.cost_rs += m.cost_rs;
        if (x.fare != null) {
            o.fare_rs += Number(x.fare);
            o.profit_rs += m.profit_rs ?? 0;
        }
        o.trips++;
        o.km += Number(x.km) || 0;
        o.total_min += tripMin(x);
        o.stop_min += Number(st?.m) || 0;
        o.unknown_stops += Number(st?.unknown) || 0;
        o.overspeed += evOf(x.id, "overspeed");
        o.night += evOf(x.id, "night");
        o.max_speed = Math.max(o.max_speed, Math.round((Number(x.max_speed) || 0) * 3.6));
        o.auto_arrived += x.arrived_auto ? 1 : 0;
        map.set(key, o);
    };
    const money = new Map(trips.map((x) => [x.id, moneyOf(x)]));
    const byTanker = new Map(), byDriver = new Map(), byDay = new Map();
    for (const x of trips) {
        add(byTanker, x.tanker_no, x);
        add(byDriver, x.driver_name || "—", x);
        add(byDay, pkDay(Date.parse(x.started_at ?? x.created_at)), x);
    }
    const fin = (o) => ({ ...o, km: Math.round(o.km * 10) / 10, drive_min: Math.round(Math.max(0, o.total_min - o.stop_min)), stop_min: Math.round(o.stop_min), total_min: Math.round(o.total_min),
        avg_kmh: o.total_min - o.stop_min > 5 ? Math.round(o.km / ((o.total_min - o.stop_min) / 60)) : null });
    const drivers = [...byDriver.values()].map(fin).map((o) => ({ ...o, score: Math.max(0, 100 - o.overspeed * 5 - o.unknown_stops * 10 - o.night * 5 - o.off_route * 5) })).sort((a, b) => b.score - a.score || b.km - a.km);
    const cfg = tankerCfg(t);
    const idle = all(`SELECT tk.id, tk.number, (SELECT MAX(COALESCE(arrived_at, created_at)) FROM tanker_trips x WHERE x.tenant_id=tk.tenant_id AND (x.tanker_id=tk.id OR x.tanker_no=UPPER(tk.number))) last_trip
    FROM tankers tk WHERE tk.tenant_id=? AND tk.active=1`, t).map((x) => ({ ...x, idle_days: x.last_trip ? Math.floor((Date.now() - Date.parse(x.last_trip)) / 86_400_000) : null }))
        .filter((x) => x.idle_days == null || x.idle_days >= cfg.idleDays);
    return { from, to, tankers: [...byTanker.values()].map(fin).sort((a, b) => b.km - a.km), drivers, days: [...byDay.entries()].map(([day, o]) => ({ ...fin(o), day })).sort((a, b) => a.day.localeCompare(b.day)), idle,
        totals: fin([...byTanker.values()].reduce((a, o) => { for (const k of Object.keys(o))
            if (typeof o[k] === "number")
                a[k] = (a[k] ?? 0) + o[k]; return a; }, { name: "Kul" })) };
}));
/* ---- history: every past trip, filtered (dates, tanker, driver, place, status, only flagged), page by page ---- */
const histQuery = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    tanker: z.string().trim().max(30).optional(), driver: z.string().trim().max(60).optional(), place: z.coerce.number().int().optional(),
    status: z.enum(["all", "arrived", "cancelled", "running"]).default("all"), flagged: z.coerce.number().int().optional(), q: z.string().trim().max(60).optional(),
    page: z.coerce.number().int().min(1).default(1), size: z.coerce.number().int().min(1).max(5000).default(25),
});
const pkStartIso = (d) => new Date(Date.parse(`${d}T00:00:00+05:00`)).toISOString();
export function tankerHistory(t, q) {
    const where = ["x.tenant_id=?"], args = [t];
    if (q.from) {
        where.push("COALESCE(x.started_at, x.created_at) >= ?");
        args.push(pkStartIso(q.from));
    }
    if (q.to) {
        where.push("COALESCE(x.started_at, x.created_at) < ?");
        args.push(new Date(Date.parse(pkStartIso(q.to)) + 86_400_000).toISOString());
    }
    if (q.tanker) {
        where.push("REPLACE(REPLACE(x.tanker_no,'-',''),' ','') = ?");
        args.push(q.tanker.toUpperCase().replace(/[^A-Z0-9]/g, ""));
    }
    if (q.driver) {
        where.push("LOWER(COALESCE(x.driver_name,'')) = ?");
        args.push(q.driver.toLowerCase());
    }
    if (q.place) {
        where.push("(x.from_place_id=? OR x.to_place_id=? OR EXISTS (SELECT 1 FROM tanker_visits v WHERE v.trip_id=x.id AND v.place_id=?))");
        args.push(q.place, q.place, q.place);
    }
    if (q.status === "running")
        where.push("x.status IN ('planned','running')");
    else if (q.status !== "all") {
        where.push("x.status=?");
        args.push(q.status);
    }
    if (q.q) {
        where.push("(LOWER(x.tanker_no || ' ' || COALESCE(x.driver_name,'') || ' ' || COALESCE(x.from_place,'') || ' ' || COALESCE(x.to_place,'') || ' ' || COALESCE(x.client_name,'') || ' ' || COALESCE(x.note,'')) LIKE ?)");
        args.push(`%${q.q.toLowerCase()}%`);
    }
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
    let rows = all(`${sel} ORDER BY began DESC, x.id DESC`, ...args);
    if (q.flagged)
        rows = rows.filter((r) => r.unknown_stops || r.overspeed || r.night || r.low_battery);
    const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
    const totals = { trips: rows.length, km: r1(rows.reduce((a, r) => a + (Number(r.km) || 0), 0)), minutes: Math.round(rows.reduce((a, r) => a + Math.max(0, Number(r.minutes) || 0), 0)),
        stop_min: Math.round(rows.reduce((a, r) => a + (Number(r.stop_min) || 0), 0)), unknown_stops: rows.reduce((a, r) => a + Number(r.unknown_stops), 0),
        overspeed: rows.reduce((a, r) => a + Number(r.overspeed), 0), night: rows.reduce((a, r) => a + Number(r.night), 0),
        arrived: rows.filter((r) => r.status === "arrived").length, cancelled: rows.filter((r) => r.status === "cancelled").length, auto: rows.filter((r) => r.arrived_auto).length };
    const pages = Math.max(1, Math.ceil(rows.length / q.size));
    const page = Math.min(q.page, pages);
    return { rows: rows.slice((page - 1) * q.size, page * q.size).map((r) => ({ ...r, ...(q.size <= 200 ? pick(moneyOf(get("SELECT * FROM tanker_trips WHERE id=?", r.id)), ["loss_l", "loss_rs", "cost_rs", "profit_rs", "seal_mismatch"]) : {}), km: r1(r.km), minutes: Math.max(0, Math.round(Number(r.minutes) || 0)), stop_min: Math.round(Number(r.stop_min) || 0),
            depot_min: Math.round(Number(r.depot_min) || 0), max_kmh: r.max_speed ? Math.round(r.max_speed * 3.6) : null })),
        totals, page, pages, size: q.size,
        tankers: all("SELECT DISTINCT tanker_no FROM tanker_trips WHERE tenant_id=? ORDER BY tanker_no", t).map((x) => x.tanker_no),
        drivers: all("SELECT DISTINCT driver_name FROM tanker_trips WHERE tenant_id=? AND driver_name IS NOT NULL ORDER BY driver_name", t).map((x) => x.driver_name) };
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
        events: all("SELECT kind, at, value, lat, lng, note FROM tanker_events WHERE trip_id=? ORDER BY at", r.id),
        expenses: all("SELECT * FROM tanker_expenses WHERE trip_id=? ORDER BY id", r.id) };
}));
const tripBody = z.object({
    tanker_id: z.number().int().optional().nullable(), tanker_no: z.string().trim().max(30).optional().nullable(),
    driver_id: z.number().int().optional().nullable(), driver_name: z.string().trim().max(60).optional().nullable(), driver_phone: z.string().trim().max(20).optional().nullable(),
    from_place: z.string().trim().max(80).optional().nullable(), to_place: z.string().trim().max(80).optional().nullable(),
    from_place_id: z.number().int().optional().nullable(), to_place_id: z.number().int().optional().nullable(),
    client_name: z.string().trim().max(60).optional().nullable(), client_phone: z.string().trim().max(20).optional().nullable(),
    product: z.string().trim().max(12).optional().nullable(), litres: z.number().min(0).max(100000).optional().nullable(), note: z.string().trim().max(200).optional().nullable(),
    fare: z.number().min(0).max(10_000_000).optional().nullable(),
    drops: z.array(z.object({ place_id: z.number().int().optional().nullable(), place: z.string().trim().max(80).optional().nullable(), client_name: z.string().trim().max(60).optional().nullable(),
        client_phone: z.string().trim().max(20).optional().nullable(), litres: z.number().min(0).max(100000).optional().nullable() })).max(8).optional(),
});
/** make a trip (manager form, one-click repeat, or the automatic trip when a Traccar tanker leaves a place) */
export function createTrip(t, by, b, opts = {}) {
    const tk = b.tanker_id ? get("SELECT * FROM tankers WHERE id=? AND tenant_id=?", b.tanker_id, t) : null;
    if (b.tanker_id && !tk)
        throw new AppError(400, "Tanker nahi mila");
    const tankerNo = String(tk?.number ?? b.tanker_no ?? "").trim().toUpperCase();
    if (tankerNo.length < 2)
        throw new AppError(400, "Tanker number likhein · ٹینکر نمبر");
    const dId = b.driver_id ?? tk?.driver_id ?? null;
    const d = dId ? get("SELECT * FROM drivers WHERE id=? AND tenant_id=?", dId, t) : null;
    if (b.driver_id && !d)
        throw new AppError(400, "Driver nahi mila");
    const fromPl = b.from_place_id ? get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", b.from_place_id, t) : null;
    const toPl = b.to_place_id ? get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", b.to_place_id, t) : null;
    if ((b.from_place_id && !fromPl) || (b.to_place_id && !toPl))
        throw new AppError(400, "Jagah nahi mili");
    if (get("SELECT id FROM tanker_trips WHERE tenant_id=? AND tanker_no=? AND status IN ('planned','running')", t, tankerNo))
        throw new AppError(400, `${tankerNo} ka trip pehle se chal raha hai — pehle us ko "Pohanch gaya" ya Cancel karein`);
    const at = now();
    const { id } = run(`INSERT INTO tanker_trips (tenant_id,tanker_id,tanker_no,driver_id,driver_name,driver_phone,from_place,to_place,from_place_id,to_place_id,to_lat,to_lng,
      client_name,client_phone,client_token,product,litres,note,token,status,created_by,created_at,started_at,fare)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, t, tk?.id ?? null, tankerNo, d?.id ?? null, (b.driver_name || d?.name || null), (b.driver_phone || d?.phone || null), fromPl?.name ?? (b.from_place || null), toPl?.name ?? (b.to_place || null), fromPl?.id ?? null, toPl?.id ?? null, toPl?.lat ?? null, toPl?.lng ?? null, b.client_name || null, b.client_phone || null, newToken(), b.product || null, b.litres ?? null, b.note || null, newToken(), opts.start ? "running" : "planned", by?.name ?? "Auto (Traccar)", at, opts.start ? at : null, b.fare ?? null);
    // stops on the way (multi-drop): a saved place (with its circle, so arriving is seen) or just a name
    (b.drops ?? []).forEach((d, i) => {
        const pl = d.place_id ? get("SELECT * FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", d.place_id, t) : null;
        if (!pl && !d.place && !d.client_name)
            return;
        run("INSERT INTO tanker_drops (tenant_id,trip_id,seq,place_id,place_name,lat,lng,radius_m,client_name,client_phone,litres) VALUES (?,?,?,?,?,?,?,?,?,?,?)", t, id, i + 1, pl?.id ?? null, pl?.name ?? (d.place || null), pl?.lat ?? null, pl?.lng ?? null, pl?.radius_m ?? null, d.client_name || null, d.client_phone || null, d.litres ?? null);
    });
    audit(t, by, "tanker_trip.create", `trip:${id}`, { tanker: tankerNo, auto: !by });
    bump(t);
    return get("SELECT * FROM tanker_trips WHERE id=?", id);
}
tankerTrack.post("/tanker-trips", requirePerm("stock.manage"), h((req) => view(createTrip(tid(req), req.user, parse(tripBody, req.body)))));
/** one click: the same trip again (tanker, driver, from → to, client, fuel, litres) */
const repeatOf = (src) => ({ tanker_id: src.tanker_id ?? null, tanker_no: src.tanker_id ? null : src.tanker_no, driver_id: src.driver_id ?? null,
    driver_name: src.driver_id ? null : src.driver_name, driver_phone: src.driver_phone, from_place_id: src.from_place_id ?? null, from_place: src.from_place_id ? null : src.from_place,
    to_place_id: src.to_place_id ?? null, to_place: src.to_place_id ? null : src.to_place, client_name: src.client_name, client_phone: src.client_phone,
    product: src.product, litres: src.litres, note: null, fare: src.fare ?? null,
    drops: all("SELECT place_id, place_name place, client_name, client_phone, litres FROM tanker_drops WHERE trip_id=? ORDER BY seq", src.id)
        .map((d) => ({ place_id: d.place_id ?? null, place: d.place_id ? null : d.place, client_name: d.client_name, client_phone: d.client_phone, litres: d.litres })) });
const livePlace = (t, id) => (id ? Boolean(get("SELECT id FROM tanker_places WHERE id=? AND tenant_id=? AND active=1", id, t)) : true);
tankerTrack.post("/tanker-trips/:id/repeat", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const src = ownTrip(t, Number(req.params.id));
    const b = repeatOf(src);
    if (!livePlace(t, b.from_place_id)) {
        b.from_place_id = null;
        b.from_place = src.from_place;
    }
    if (!livePlace(t, b.to_place_id)) {
        b.to_place_id = null;
        b.to_place = src.to_place;
    }
    return view(createTrip(t, req.user, b));
}));
/** the manager fills or corrects a trip's loading (seal, challan litres and photo), what was delivered, and the fare */
const infoBody = z.object({ seal_no: z.string().trim().max(40).nullable().optional(), loaded_l: z.number().min(0).max(100000).nullable().optional(),
    delivered_l: z.number().min(0).max(100000).nullable().optional(), fare: z.number().min(0).max(10_000_000).nullable().optional(), photo: photoField.optional() });
tankerTrack.patch("/tanker-trips/:id/info", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const r = ownTrip(t, Number(req.params.id));
    const b = parse(infoBody, req.body);
    const photo = b.photo ? savePhoto(t, b.photo, "invoice", `tanker_trip:${r.id}`, req.user.id) : null;
    run(`UPDATE tanker_trips SET seal_no=?, loaded_l=?, delivered_l=?, fare=?, challan_photo_id=COALESCE(?, challan_photo_id), loaded_at=COALESCE(loaded_at, CASE WHEN ? THEN ? END) WHERE id=?`, b.seal_no !== undefined ? (b.seal_no || null) : r.seal_no, b.loaded_l !== undefined ? b.loaded_l : r.loaded_l, b.delivered_l !== undefined ? b.delivered_l : r.delivered_l, b.fare !== undefined ? b.fare : r.fare, photo, b.seal_no || b.loaded_l || photo ? 1 : 0, now(), r.id);
    audit(t, req.user, "tanker_trip.info", `trip:${r.id}`, { ...b, photo: photo ? `photo:${photo}` : undefined });
    bump(t);
    return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));
/** what was dropped at a stop on the way (the manager's correction; the driver marks it from his link) */
tankerTrack.patch("/tanker-trips/:id/drops/:dropId", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const r = ownTrip(t, Number(req.params.id));
    const b = parse(z.object({ delivered_l: z.number().min(0).max(100000).nullable() }), req.body);
    const d = get("SELECT * FROM tanker_drops WHERE id=? AND trip_id=?", Number(req.params.dropId), r.id);
    if (!d)
        throw new AppError(404, "Stop nahi mila");
    run("UPDATE tanker_drops SET delivered_l=?, done_at=COALESCE(done_at, ?), arrived_at=COALESCE(arrived_at, ?) WHERE id=?", b.delivered_l, now(), now(), d.id);
    audit(t, req.user, "tanker_drop.done", `trip:${r.id}`, { drop: d.id, litres: b.delivered_l });
    bump(t);
    return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));
/* ---- road expenses: the driver sends them from his link (photo of the slip), the manager approves; an approved one can be
 * booked in Expenses (pre-filled) — this module never writes the books itself ---- */
const EXP_KINDS = ["toll", "food", "parking", "repair", "police", "loading", "other"];
const expBody = z.object({ kind: z.enum(EXP_KINDS), amount: z.number().positive().max(500_000), note: z.string().trim().max(120).optional().nullable(), photo: photoField.optional() });
function addExpense(t, r, b, byDriver, user) {
    if (Number(get("SELECT COUNT(*) n FROM tanker_expenses WHERE trip_id=?", r.id).n) >= 40)
        throw new AppError(400, "Is trip par bohat kharche ho gaye");
    const photo = b.photo ? savePhoto(t, b.photo, "receipt", null, user?.id ?? null) : null;
    const id = run("INSERT INTO tanker_expenses (tenant_id,trip_id,kind,amount,note,photo_id,status,by_driver,decided_by,decided_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", t, r.id, b.kind, b.amount, b.note || null, photo, byDriver ? "pending" : "approved", byDriver ? 1 : 0, byDriver ? null : user?.name ?? null, byDriver ? null : now(), now()).id;
    bump(t);
    return id;
}
tankerTrack.post("/tanker-trips/:id/expense", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const r = ownTrip(t, Number(req.params.id));
    const id = addExpense(t, r, parse(expBody, req.body), false, req.user);
    audit(t, req.user, "tanker_expense.add", `trip:${r.id}`, { id });
    return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));
tankerTrack.post("/tanker-expenses/:id/:act(approve|reject)", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const e = get("SELECT * FROM tanker_expenses WHERE id=? AND tenant_id=?", Number(req.params.id), t);
    if (!e)
        throw new AppError(404, "Kharcha nahi mila");
    if (e.expense_id)
        throw new AppError(400, "Yeh kharcha Expenses mein darj ho chuka hai");
    run("UPDATE tanker_expenses SET status=?, decided_by=?, decided_at=? WHERE id=?", req.params.act === "approve" ? "approved" : "rejected", req.user.name, now(), e.id);
    audit(t, req.user, `tanker_expense.${req.params.act}`, `trip:${e.trip_id}`, { id: e.id, amount: e.amount });
    bump(t);
    return get("SELECT * FROM tanker_expenses WHERE id=?", e.id);
}));
/** after the manager saved it in Expenses (from the pre-filled form): remember which expense it became */
tankerTrack.post("/tanker-expenses/:id/booked", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const b = parse(z.object({ expense_id: z.number().int() }), req.body);
    const e = get("SELECT * FROM tanker_expenses WHERE id=? AND tenant_id=?", Number(req.params.id), t);
    if (!e)
        throw new AppError(404, "Kharcha nahi mila");
    if (!get("SELECT id FROM expenses WHERE id=? AND tenant_id=?", b.expense_id, t))
        throw new AppError(400, "Expense nahi mila");
    run("UPDATE tanker_expenses SET expense_id=?, status='approved', decided_at=COALESCE(decided_at, ?), decided_by=COALESCE(decided_by, ?) WHERE id=?", b.expense_id, now(), req.user.name, e.id);
    bump(t);
    return { ok: true };
}));
/** the usual routes, for one-click trips: per tanker, its most travelled from → to in the last 90 days (the latest trip of
 *  each route is the one repeated, so the driver / client / litres are the latest) */
export function usualRoutes(t, limit = 12) {
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const rows = all(`SELECT tanker_no, COALESCE(from_place_id, -1) fp, COALESCE(from_place,'') fn, COALESCE(to_place_id, -1) tp, COALESCE(to_place,'') tn, COUNT(*) times, MAX(id) last_id, MAX(created_at) last_at
      FROM tanker_trips WHERE tenant_id=? AND status='arrived' AND created_at >= ? AND (from_place IS NOT NULL OR to_place IS NOT NULL)
      GROUP BY tanker_no, fp, fn, tp, tn ORDER BY times DESC, last_at DESC`, t, since);
    const busy = new Set(all("SELECT tanker_no FROM tanker_trips WHERE tenant_id=? AND status IN ('planned','running')", t).map((x) => x.tanker_no));
    const per = new Map();
    // a tanker on the road now can't start another trip → left out; at most 2 routes per tanker
    const pick = rows.filter((r) => !busy.has(r.tanker_no)).filter((r) => { const n = per.get(r.tanker_no) ?? 0; per.set(r.tanker_no, n + 1); return n < 2; }).slice(0, limit);
    return pick.map((r) => {
        const last = get("SELECT * FROM tanker_trips WHERE id=?", r.last_id);
        const traccar = last.tanker_id ? Boolean(get("SELECT tracker_code FROM tankers WHERE id=? AND tracker_code IS NOT NULL", last.tanker_id)) : false;
        return { trip_id: r.last_id, tanker_no: r.tanker_no, from_place: last.from_place, to_place: last.to_place, driver_name: last.driver_name, client_name: last.client_name,
            product: last.product, litres: last.litres, times: r.times, last_at: r.last_at, busy: false, traccar };
    });
}
tankerTrack.get("/tanker-quick", requirePerm("stock.manage"), h((req) => usualRoutes(tid(req))));
/** close a trip (by the manager, the driver's button, or entering the destination) and tell the managers */
function closeTrip(r, how, at = now()) {
    run("UPDATE tanker_trips SET status='arrived', arrived_at=?, arrived_auto=? WHERE id=?", at, how === "auto" ? 1 : 0, r.id);
    // the trip is over: every place visit ends now (the destination too — nothing updates it after this)
    run("UPDATE tanker_visits SET out_at=? WHERE trip_id=? AND out_at IS NULL", at, r.id);
    const atPump = r.to_place_id ? get("SELECT kind FROM tanker_places WHERE id=?", r.to_place_id)?.kind === "pump" : false;
    if (how !== "manager")
        notify(r.tenant_id, staff(r.tenant_id, ["admin", "manager"]), { type: "tanker_arrived", data: { trip_id: r.id }, whatsapp: false,
            title: `🚚 ${r.tanker_no} pohanch gaya${r.to_place ? ` — ${r.to_place}` : ""}`,
            body: `${how === "auto" ? "Manzil ke daire mein aa gaya (khud)." : `${r.driver_name ?? "Driver"} ne "Pohanch gaya" dabaya.`}${atPump ? " Pump par hai — Tanks & Stock par tanker receive karein." : ""}` }).catch(() => { });
    bump(r.tenant_id);
}
tankerTrack.post("/tanker-trips/:id/:act(arrive|cancel|new-link)", requirePerm("stock.manage"), h((req) => {
    const t = tid(req);
    const r = ownTrip(t, Number(req.params.id));
    const act = req.params.act;
    if (act === "new-link") {
        run("UPDATE tanker_trips SET token=? WHERE id=?", newToken(), r.id);
        return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
    }
    if (r.status === "arrived" || r.status === "cancelled")
        throw new AppError(400, "Trip pehle hi band hai");
    if (act === "arrive")
        closeTrip(r, "manager");
    else {
        const at = now();
        run("UPDATE tanker_trips SET status='cancelled', arrived_at=? WHERE id=?", at, r.id);
        run("UPDATE tanker_visits SET out_at=? WHERE trip_id=? AND out_at IS NULL", at, r.id);
        bump(t);
    }
    audit(t, req.user, `tanker_trip.${act}`, `trip:${r.id}`, { tanker: r.tanker_no });
    return view(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));
/* ---------------- location points ---------------- */
function event(r, kind, at, value, p, note) {
    run("INSERT INTO tanker_events (tenant_id,trip_id,tanker_id,tanker_no,driver_name,kind,at,value,lat,lng,note) VALUES (?,?,?,?,?,?,?,?,?,?,?)", r.tenant_id, r.id ?? null, r.tanker_id ?? null, r.tanker_no, r.driver_name ?? null, kind, at, value, p?.lat ?? null, p?.lng ?? null, note);
}
function alertAll(t, a, data) {
    const x = createAlert(t, { type: a.type, severity: "warning", title: a.title, body: a.body, dedupe_key: a.dedupe_key });
    if (x)
        notify(t, staff(t, ["admin", "manager"]), { type: a.type, data, whatsapp: false, title: a.title, body: a.body }).catch(() => { });
    return x;
}
const who = (r) => `${r.tanker_no}${r.driver_name ? ` (${r.driver_name})` : ""}`;
const mapLink = (p) => `https://maps.google.com/?q=${p.lat},${p.lng}`;
const pt = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), acc: z.number().min(0).max(100000).optional().nullable(),
    speed: z.number().min(0).max(100).optional().nullable(), at: z.string().max(40).optional() });
/** This route's usual road: the points of its last (up to) 5 finished trips, as segments. Needs 2 trips with a route. */
const refCache = new Map();
function routeRef(t, from, to) {
    const k = `${t}:${from}:${to}:${lastDone(t, from, to)}`, c = refCache.get(k);
    if (refCache.size > 200)
        refCache.clear();
    if (c && Date.now() - c.at < 15 * 60_000)
        return c.segs;
    const segs = [];
    let used = 0;
    for (const x of all("SELECT id FROM tanker_trips WHERE tenant_id=? AND from_place_id=? AND to_place_id=? AND status='arrived' ORDER BY id DESC LIMIT 5", t, from, to)) {
        const pts = all("SELECT lat, lng FROM tanker_pings WHERE trip_id=? AND (acc IS NULL OR acc <= 100) ORDER BY at, id LIMIT 3000", x.id);
        if (pts.length < 5)
            continue;
        used++;
        const step = Math.max(1, Math.ceil(pts.length / 300));
        const sm = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
        for (let i = 1; i < sm.length; i++)
            segs.push([Number(sm[i - 1].lat), Number(sm[i - 1].lng), Number(sm[i].lat), Number(sm[i].lng)]);
    }
    const v = used >= 2 ? segs : null;
    refCache.set(k, { at: Date.now(), segs: v });
    return v;
}
/** metres from a point to the nearest piece of a route (flat-earth maths is fine at these distances) */
function distToRoute(segs, p) {
    const ky = 110_540, kx = 111_320 * Math.cos((p.lat * Math.PI) / 180);
    let best = Infinity;
    for (const [a1, o1, a2, o2] of segs) {
        const x1 = (o1 - p.lng) * kx, y1 = (a1 - p.lat) * ky, x2 = (o2 - p.lng) * kx, y2 = (a2 - p.lat) * ky;
        const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
        const u = l2 ? Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / l2)) : 0;
        const d = Math.hypot(x1 + u * dx, y1 + u * dy);
        if (d < best)
            best = d;
    }
    return best;
}
/** one or more points from the phone (it keeps them while offline and sends the pile later) */
export function addPoints(r, points, battery) {
    const t = r.tenant_id, cfg = tankerCfg(t), places = placesOf(t);
    const createdMs = Date.parse(r.created_at), nowMs = Date.now();
    let last = r.last_at ? { lat: r.last_lat, lng: r.last_lng, ms: Date.parse(r.last_at), at: r.last_at } : null;
    let moved = r.moved_lat != null ? { lat: r.moved_lat, lng: r.moved_lng } : null;
    let movedAt = r.moved_at, km = Number(r.km) || 0, kept = 0, maxSpeed = Number(r.max_speed) || 0;
    let inPlace = r.in_place_id ?? null, arriveAt = null;
    const lastEvent = (kind) => get("SELECT at FROM tanker_events WHERE trip_id=? AND kind=? ORDER BY at DESC LIMIT 1", r.id, kind)?.at;
    const drops = all("SELECT * FROM tanker_drops WHERE trip_id=? AND arrived_at IS NULL AND done_at IS NULL AND lat IS NOT NULL", r.id);
    const ref = r.from_place_id && r.to_place_id ? routeRef(t, r.from_place_id, r.to_place_id) : null;
    let offAt = r.off_route_at ? Date.parse(r.off_route_at) : 0;
    const sorted = points.map((p) => ({ ...p, ms: Math.min(nowMs, Math.max(createdMs, Date.parse(p.at ?? "") || nowMs)) })).sort((a, b) => a.ms - b.ms);
    for (const p of sorted) {
        if (p.acc != null && p.acc > 2000)
            continue; // a cell-tower guess kilometres off — not a position
        if (last && p.ms - last.ms < MIN_GAP_MS)
            continue;
        const at = new Date(p.ms).toISOString();
        const good = p.acc == null || p.acc <= 100;
        const d = last ? distM(last, p) : 0;
        // speed: the phone's own, else from the distance since the last point
        const mps = p.speed != null ? p.speed : last && good && d < 50_000 ? d / ((p.ms - last.ms) / 1000) : null;
        run("INSERT INTO tanker_pings (trip_id,lat,lng,acc,speed,at,recv_at) VALUES (?,?,?,?,?,?,?)", r.id, p.lat, p.lng, p.acc ?? null, p.speed ?? null, at, now());
        if (last && good && d < 50_000)
            km += d / 1000;
        const kmh = mps != null ? mps * 3.6 : 0;
        if (mps != null && mps < 60)
            maxSpeed = Math.max(maxSpeed, mps);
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
            if (inPlace)
                run("UPDATE tanker_visits SET out_at=? WHERE trip_id=? AND place_id=? AND out_at IS NULL", at, r.id, inPlace);
            if (pl)
                run("INSERT INTO tanker_visits (tenant_id,trip_id,place_id,in_at) VALUES (?,?,?,?)", t, r.id, pl.id, at);
            inPlace = pl?.id ?? null;
        }
        if (pl && r.to_place_id && pl.id === r.to_place_id && !arriveAt)
            arriveAt = at;
        // a stop on the way reached (multi-drop)
        for (const d of drops)
            if (!d.arrived_at && distM(d, p) <= (Number(d.radius_m) || 300)) {
                d.arrived_at = at;
                run("UPDATE tanker_drops SET arrived_at=? WHERE id=?", at, d.id);
                notify(t, staff(t, ["admin", "manager"]), { type: "tanker_drop", data: { trip_id: r.id }, whatsapp: false,
                    title: `📍 ${who(r)} stop ${d.seq} par pohancha — ${d.place_name ?? d.client_name ?? ""}`, body: d.litres ? `Yahan ${Number(d.litres).toLocaleString("en-PK")} L utarne hain.` : "" }).catch(() => { });
            }
        // off the usual road: far from every point of this route's past trips, and not at a saved place
        if (ref && good && !pl && p.ms - offAt >= 30 * 60_000) {
            const off = distToRoute(ref, p);
            if (off > cfg.offRouteKm * 1000) {
                offAt = p.ms;
                event(r, "off_route", at, Math.round(off / 100) / 10, p, null);
                run("UPDATE tanker_trips SET off_route_at=? WHERE id=?", at, r.id);
                alertAll(t, { type: "tanker_off_route", title: `↪️ ${who(r)} apne aam raste se ${(off / 1000).toFixed(1)} km hat gaya`, body: `${r.from_place ?? ""} → ${r.to_place ?? ""}. Location: ${mapLink(p)}`,
                    dedupe_key: `tanker-off-${r.id}-${at.slice(0, 15)}` }, { trip_id: r.id });
            }
        }
        // stops: a halt of 5+ minutes is kept when the tanker moves on
        if (!moved || distM(moved, p) >= MOVE_M) {
            if (moved && movedAt && last && p.ms - Date.parse(movedAt) >= 0) {
                const halt = (last.ms - Date.parse(movedAt)) / 60_000;
                if (halt >= STOP_RECORD_MIN) {
                    const at0 = placeAt(places, moved);
                    run("INSERT INTO tanker_stops (tenant_id,trip_id,lat,lng,from_at,to_at,minutes,place_id) VALUES (?,?,?,?,?,?,?,?)", t, r.id, moved.lat, moved.lng, movedAt, last.at, Math.round(halt * 10) / 10, at0?.id ?? null);
                }
            }
            moved = { lat: p.lat, lng: p.lng };
            movedAt = at;
        }
        last = { lat: p.lat, lng: p.lng, ms: p.ms, at };
        kept++;
        run("UPDATE tanker_trips SET last_lat=?, last_lng=?, last_acc=?, last_speed=?, last_at=? WHERE id=?", p.lat, p.lng, p.acc ?? null, mps, at, r.id);
    }
    // points kept on the phone and sent later: the trip started at its first point, not when the pile arrived
    const firstAt = sorted.find((p) => !(p.acc != null && p.acc > 2000));
    if (firstAt)
        run("UPDATE tanker_trips SET started_at=? WHERE id=? AND (started_at IS NULL OR started_at > ?)", new Date(firstAt.ms).toISOString(), r.id, new Date(firstAt.ms).toISOString());
    run("UPDATE tanker_trips SET km=?, moved_lat=?, moved_lng=?, moved_at=?, in_place_id=?, max_speed=?, battery=COALESCE(?, battery) WHERE id=?", Math.round(km * 100) / 100, moved?.lat ?? null, moved?.lng ?? null, movedAt, inPlace, Math.round(maxSpeed * 100) / 100, battery ?? null, r.id);
    if (r.tanker_id)
        run("UPDATE tankers SET last_lat=COALESCE(?, last_lat), last_lng=COALESCE(?, last_lng), last_at=COALESCE(?, last_at), battery=COALESCE(?, battery) WHERE id=?", last?.lat ?? null, last?.lng ?? null, last?.at ?? null, battery ?? null, r.tanker_id);
    if (arriveAt)
        closeTrip(get("SELECT * FROM tanker_trips WHERE id=?", r.id), "auto", arriveAt);
    else if (kept || battery != null)
        bump(t);
    return kept;
}
/** A tanker received at the pump (Tanks & Stock): tie it to its trip (the one passed, or this tanker's latest trip of the
 *  last 36 hours), compare the seal numbers, and flag a trip that lost fuel against its challan. Never throws. */
export function linkDelivery(t, deliveryId, tripId) {
    try {
        if (!tankersModuleOn(t))
            return null;
        const d = get("SELECT * FROM deliveries WHERE id=?", deliveryId);
        if (!d)
            return null;
        let r = tripId ? get("SELECT * FROM tanker_trips WHERE id=? AND tenant_id=?", tripId, t) : null;
        if (!r && d.tanker_no)
            r = get(`SELECT * FROM tanker_trips WHERE tenant_id=? AND REPLACE(REPLACE(REPLACE(UPPER(tanker_no),'-',''),' ',''),'/','')=? AND status IN ('arrived','running')
        AND delivery_id IS NULL AND COALESCE(arrived_at, last_at, created_at) >= ? ORDER BY id DESC LIMIT 1`, t, normNo(d.tanker_no), new Date(Date.now() - 36 * 3600_000).toISOString());
        if (!r)
            return null;
        run("UPDATE tanker_trips SET delivery_id=? WHERE id=?", d.id, r.id);
        run("UPDATE deliveries SET trip_id=? WHERE id=?", r.id, d.id);
        if (r.seal_no && d.seal_no && normNo(r.seal_no) !== normNo(d.seal_no)) {
            event(r, "seal_mismatch", now(), null, null, `${r.seal_no} ≠ ${d.seal_no}`);
            const a = createAlert(t, { type: "tanker_seal", severity: "critical", title: `🔓 ${who(r)}: seal number nahi mila!`,
                body: `Depot par seal ${r.seal_no}, pump par ${d.seal_no}. Raste mein seal khola gaya ho sakta hai — rasta aur stops dekhein.`, dedupe_key: `tanker-seal-${r.id}-${d.id}` });
            if (a)
                notify(t, staff(t, ["admin", "manager"]), { type: "tanker_seal", data: { trip_id: r.id }, whatsapp: false, title: `🔓 ${who(r)}: seal number nahi mila!`, body: `Depot ${r.seal_no} · pump ${d.seal_no}` }).catch(() => { });
        }
        const m = moneyOf(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
        if (r.loaded_l && m.loss_l != null && m.loss_l > Math.max(20, Number(r.loaded_l) * 0.003))
            alertAll(t, { type: "tanker_loss", title: `⛽ ${who(r)}: challan se ${Math.round(m.loss_l).toLocaleString("en-PK")} L kam pohancha${m.loss_rs ? ` (Rs ${m.loss_rs.toLocaleString("en-PK")})` : ""}`,
                body: `Challan ${Number(r.loaded_l).toLocaleString("en-PK")} L, pump par ${Number(m.delivered_l).toLocaleString("en-PK")} L.`, dedupe_key: `tanker-loss-${r.id}-${d.id}` }, { trip_id: r.id });
        bump(t);
        return r.id;
    }
    catch {
        return null;
    }
}
/* ---------------- the driver's link (no login) ---------------- */
const byToken = (token) => {
    const r = token.length >= 16 ? get("SELECT * FROM tanker_trips WHERE token=?", token) : null;
    if (!r)
        throw new AppError(404, "Link purana ya ghalat hai — manager se naya link lein");
    needOn(r.tenant_id);
    return r;
};
const driverView = (r) => ({
    tanker_no: r.tanker_no, driver_name: r.driver_name, from_place: r.from_place, to_place: r.to_place, product: r.product, litres: r.litres,
    status: r.status, started_at: r.started_at, last_at: r.last_at, pump: get("SELECT name FROM tenants WHERE id=?", r.tenant_id)?.name ?? "",
    seal_no: r.seal_no, loaded_l: r.loaded_l, has_challan: Boolean(r.challan_photo_id),
    drops: all("SELECT id, seq, place_name, client_name, litres, delivered_l, arrived_at, done_at FROM tanker_drops WHERE trip_id=? ORDER BY seq", r.id),
    expenses: all("SELECT id, kind, amount, note, status, created_at FROM tanker_expenses WHERE trip_id=? ORDER BY id", r.id),
});
const openTrip = (r) => { if (r.status !== "planned" && r.status !== "running")
    throw new AppError(400, "Yeh trip band ho chuka hai"); };
/** depot loading from the driver: seal number, litres on the challan, photo of the challan */
tankerTrackPublic.post("/track/:token/loading", h((req) => {
    const r = byToken(req.params.token);
    openTrip(r);
    const b = parse(z.object({ seal_no: z.string().trim().max(40).optional().nullable(), loaded_l: z.number().min(0).max(100000).optional().nullable(), photo: photoField.optional() }), req.body);
    if (!b.seal_no && b.loaded_l == null && !b.photo)
        throw new AppError(400, "Seal number, litre ya challan ki photo — kam se kam ek");
    const photo = b.photo ? savePhoto(r.tenant_id, b.photo, "invoice", `tanker_trip:${r.id}`) : null;
    run("UPDATE tanker_trips SET seal_no=COALESCE(?, seal_no), loaded_l=COALESCE(?, loaded_l), challan_photo_id=COALESCE(?, challan_photo_id), loaded_at=COALESCE(loaded_at, ?) WHERE id=?", b.seal_no || null, b.loaded_l ?? null, photo, now(), r.id);
    const x = get("SELECT * FROM tanker_trips WHERE id=?", r.id);
    notify(r.tenant_id, staff(r.tenant_id, ["admin", "manager"]), { type: "tanker_loading", data: { trip_id: r.id }, whatsapp: false,
        title: `📦 ${who(r)} load ho gaya`, body: [x.seal_no ? `Seal: ${x.seal_no}` : "", x.loaded_l ? `${Number(x.loaded_l).toLocaleString("en-PK")} L` : "", x.challan_photo_id ? "challan ki photo aa gayi" : ""].filter(Boolean).join(" · ") }).catch(() => { });
    bump(r.tenant_id);
    return driverView(x);
}));
/** a road expense from the driver (toll, food …) with the slip's photo — waits for the manager's OK */
tankerTrackPublic.post("/track/:token/expense", h((req) => {
    const r = byToken(req.params.token);
    if (r.status === "cancelled")
        throw new AppError(400, "Yeh trip cancel ho chuka hai");
    if (r.status === "arrived" && Date.now() - Date.parse(r.arrived_at ?? r.created_at) > 2 * 86_400_000)
        throw new AppError(400, "Trip ko 2 din se zyada ho gaye — manager ko batayein");
    const b = parse(expBody, req.body);
    addExpense(r.tenant_id, r, b, true, null);
    notify(r.tenant_id, staff(r.tenant_id, ["admin", "manager"]), { type: "tanker_expense", data: { trip_id: r.id }, whatsapp: false,
        title: `🧾 ${who(r)}: ${b.kind} Rs ${Math.round(b.amount).toLocaleString("en-PK")} — manzoori chahiye`, body: b.note ?? "" }).catch(() => { });
    return driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));
/** the driver marks a stop on the way done, with the litres dropped there */
tankerTrackPublic.post("/track/:token/drop/:dropId", h((req) => {
    const r = byToken(req.params.token);
    openTrip(r);
    const b = parse(z.object({ delivered_l: z.number().min(0).max(100000).optional().nullable() }), req.body);
    const d = get("SELECT * FROM tanker_drops WHERE id=? AND trip_id=?", Number(req.params.dropId), r.id);
    if (!d)
        throw new AppError(404, "Stop nahi mila");
    run("UPDATE tanker_drops SET delivered_l=COALESCE(?, delivered_l), done_at=?, arrived_at=COALESCE(arrived_at, ?) WHERE id=?", b.delivered_l ?? null, now(), now(), d.id);
    bump(r.tenant_id);
    return driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));
tankerTrackPublic.get("/track/:token", h((req) => driverView(byToken(req.params.token))));
tankerTrackPublic.post("/track/:token/start", h((req) => {
    const r = byToken(req.params.token);
    if (r.status === "planned") {
        run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), r.id);
        bump(r.tenant_id);
    }
    return driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));
tankerTrackPublic.post("/track/:token/ping", h((req) => {
    const r = byToken(req.params.token);
    const b = parse(z.object({ points: z.array(pt).min(1).max(300), battery: z.number().min(0).max(100).optional().nullable() }), req.body);
    if (r.status === "arrived" || r.status === "cancelled")
        return { ...driverView(r), kept: 0 };
    if (r.status === "planned")
        run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), r.id);
    const kept = addPoints(get("SELECT * FROM tanker_trips WHERE id=?", r.id), b.points, b.battery ?? null);
    return { ...driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id)), kept };
}));
tankerTrackPublic.post("/track/:token/arrive", h((req) => {
    const r = byToken(req.params.token);
    if (r.status === "planned" || r.status === "running")
        closeTrip(r, "driver");
    return driverView(get("SELECT * FROM tanker_trips WHERE id=?", r.id));
}));
/* ---------------- the client's live link (no login): where is my tanker, when will it come ---------------- */
tankerTrackPublic.get("/track-view/:token", h((req) => {
    const tok = req.params.token;
    const r = tok.length >= 16 ? get("SELECT * FROM tanker_trips WHERE client_token=?", tok) : null;
    if (!r)
        throw new AppError(404, "Link purana ya ghalat hai");
    needOn(r.tenant_id);
    const v = view(r);
    return { tanker_no: r.tanker_no, to_place: r.to_place, client_name: r.client_name, status: r.status, state: v.state, product: r.product, litres: r.litres,
        last_lat: r.status === "running" ? r.last_lat : null, last_lng: r.status === "running" ? r.last_lng : null, last_at: r.last_at, minutes_since: v.minutes_since,
        eta_min: v.eta_min, left_km: v.left_km, to_lat: r.to_lat, to_lng: r.to_lng, arrived_at: r.arrived_at, pump: get("SELECT name FROM tenants WHERE id=?", r.tenant_id)?.name ?? "" };
}));
/** tanker_watch (every 10 minutes): silent phone, a halt at no known place, low battery, the client's ETA message,
 *  and a trip with an unknown stop whose delivery at the pump came short. */
export async function tankerWatch(t) {
    if (!tankersModuleOn(t))
        return 0;
    const cfg = tankerCfg(t);
    let n = 0;
    for (const r of all("SELECT * FROM tanker_trips WHERE tenant_id=? AND status='running'", t)) {
        const nowMs = Date.now();
        const lastMs = r.last_at ? Date.parse(r.last_at) : Date.parse(r.started_at ?? r.created_at);
        if (nowMs - lastMs > SILENT_ALERT_MIN * 60_000) {
            if (alertAll(t, { type: "tanker_silent", title: `📵 ${who(r)}: ${Math.round((nowMs - lastMs) / 60_000)} min se location nahi aayi`,
                body: "Driver ka phone band, net nahi, ya tracking band ho gayi. Driver ko call karein.", dedupe_key: `tanker-silent-${r.id}-${r.last_at ?? "none"}` }, { trip_id: r.id }))
                n++;
        }
        else if (r.moved_at && !r.in_place_id && nowMs - Date.parse(r.moved_at) > cfg.stopMin * 60_000) {
            // stood still at a place that is not a saved depot / pump / client — where fuel goes missing
            const mins = Math.round((nowMs - Date.parse(r.moved_at)) / 60_000);
            if (!get("SELECT id FROM tanker_events WHERE trip_id=? AND kind='unknown_stop' AND at=?", r.id, r.moved_at))
                event(r, "unknown_stop", r.moved_at, mins, { lat: r.moved_lat, lng: r.moved_lng }, null);
            else
                run("UPDATE tanker_events SET value=? WHERE trip_id=? AND kind='unknown_stop' AND at=?", mins, r.id, r.moved_at);
            if (alertAll(t, { type: "tanker_stopped", title: `⏸ ${who(r)} ${mins} min se anjaan jagah ruka hai`,
                body: `Yeh depot / pump / client nahi. Location: ${mapLink({ lat: r.moved_lat, lng: r.moved_lng })}`, dedupe_key: `tanker-stop-${r.id}-${r.moved_at}` }, { trip_id: r.id }))
                n++;
        }
        if (r.battery != null && r.battery < cfg.lowBattery && nowMs - lastMs < 60 * 60_000) {
            if (!get("SELECT id FROM tanker_events WHERE trip_id=? AND kind='low_battery' AND at >= ?", r.id, new Date(nowMs - 6 * 3600_000).toISOString()))
                event(r, "low_battery", now(), r.battery, null, null);
            if (alertAll(t, { type: "tanker_battery", title: `🔋 ${who(r)}: phone ki battery ${Math.round(r.battery)}%`, body: "Phone band hone wala hai — driver ko call karein, charger lagwayein.",
                dedupe_key: `tanker-batt-${r.id}-${pkDay(nowMs)}-${Math.floor(pkHour(nowMs) / 6)}` }, { trip_id: r.id }))
                n++;
        }
        // much later than this route usually takes
        if (!r.late_notified && r.from_place_id && r.to_place_id && r.started_at) {
            const usual = usualMinutes(t, r.from_place_id, r.to_place_id);
            const el = (nowMs - Date.parse(r.started_at)) / 60_000;
            if (usual && el > usual * (1 + cfg.lateFactor / 100) && el - usual >= 20) {
                run("UPDATE tanker_trips SET late_notified=1 WHERE id=?", r.id);
                event(r, "late", now(), Math.round(el - usual), r.last_lat != null ? { lat: r.last_lat, lng: r.last_lng } : null, null);
                if (alertAll(t, { type: "tanker_late", title: `🐢 ${who(r)}: aam se ${Math.round(el - usual)} min zyada lag gaye`,
                    body: `${r.from_place ?? ""} → ${r.to_place ?? ""} aam tor par ~${usual} min, abhi ${Math.round(el)} min.${r.last_lat != null ? ` Location: ${mapLink({ lat: r.last_lat, lng: r.last_lng })}` : ""}`,
                    dedupe_key: `tanker-late-${r.id}` }, { trip_id: r.id }))
                    n++;
            }
        }
        // GPS device: engine running while the tanker stands — diesel burnt for nothing
        if (r.tanker_id && r.moved_at && nowMs - Date.parse(r.moved_at) > cfg.idleMin * 60_000) {
            const tk = get("SELECT device_imei, ignition, tracker_seen FROM tankers WHERE id=?", r.tanker_id);
            if (tk?.device_imei && tk.ignition === 1 && tk.tracker_seen && nowMs - Date.parse(tk.tracker_seen) < 15 * 60_000) {
                const mins = Math.round((nowMs - Date.parse(r.moved_at)) / 60_000);
                if (!get("SELECT id FROM tanker_events WHERE trip_id=? AND kind='idle' AND at=?", r.id, r.moved_at))
                    event(r, "idle", r.moved_at, mins, { lat: r.moved_lat, lng: r.moved_lng }, null);
                else
                    run("UPDATE tanker_events SET value=? WHERE trip_id=? AND kind='idle' AND at=?", mins, r.id, r.moved_at);
                if (alertAll(t, { type: "tanker_idle", title: `⛽ ${who(r)}: ${mins} min se khara hai aur engine chal raha hai`, body: "Diesel zaya ho raha hai — driver ko engine band karne ka kahein.",
                    dedupe_key: `tanker-idle-${r.id}-${r.moved_at}` }, { trip_id: r.id }))
                    n++;
            }
        }
        // the client's "30 min mein" message, once
        const eta = etaOf(r).eta_min;
        if (r.client_phone && !r.eta_notified && eta != null && eta <= cfg.etaNotify) {
            const pump = get("SELECT name FROM tenants WHERE id=?", t)?.name ?? "";
            const base = config.publicUrl || "";
            await sendDirect(t, { phone: r.client_phone, name: r.client_name }, "tanker_eta", `trip:${r.id}`, `${pump}: aap ka tanker ${r.tanker_no} takreeban ${Math.max(5, eta)} min mein pohanch raha hai.${base && r.client_token ? ` Live: ${base.replace(/\/$/, "")}/c/${r.client_token}` : ""}`).catch(() => null);
            run("UPDATE tanker_trips SET eta_notified=1 WHERE id=?", r.id);
            n++;
        }
    }
    // a trip that halted at an unknown place, and the delivery it brought came short (same tanker, within a day)
    for (const r of all(`SELECT x.* FROM tanker_trips x WHERE x.tenant_id=? AND x.status='arrived' AND x.arrived_at >= ?
      AND EXISTS (SELECT 1 FROM tanker_stops s WHERE s.trip_id=x.id AND s.place_id IS NULL AND s.minutes >= ?)`, t, new Date(Date.now() - 2 * 86_400_000).toISOString(), cfg.stopMin)) {
        const key = String(r.tanker_no).replace(/[^A-Z0-9]/g, "");
        for (const dl of all(`SELECT d.* FROM deliveries d JOIN tanks k ON k.id=d.tank_id JOIN stations s ON s.id=k.station_id WHERE s.tenant_id=? AND d.shortage_pct >= 0.3
        AND REPLACE(REPLACE(UPPER(COALESCE(d.tanker_no,'')),'-',''),' ','')=? AND d.created_at >= ? AND d.created_at <= ?`, t, key, r.started_at ?? r.created_at, new Date(Date.parse(r.arrived_at) + 86_400_000).toISOString())) {
            const st = get("SELECT SUM(minutes) m, COUNT(*) n FROM tanker_stops WHERE trip_id=? AND place_id IS NULL AND minutes >= ?", r.id, cfg.stopMin);
            if (alertAll(t, { type: "tanker_suspect", title: `⚠️ ${who(r)}: raste mein anjaan jagah ruka aur tel ${dl.shortage_pct}% kam utra`,
                body: `${st.n} anjaan stop (${Math.round(st.m)} min). Delivery DLV-${dl.id}: invoice ${dl.invoice_l} L, mila ${dl.received_l} L. Rasta Tanker tracking mein dekhein.`, dedupe_key: `tanker-suspect-${r.id}-${dl.id}` }, { trip_id: r.id }))
                n++;
        }
    }
    return n;
}
/** tanker_daily (morning): papers running out (tanker fitness / route permit / insurance, driver licence) and service
 *  items due by km — one alert each when it gets close and one more when it is overdue. */
export function tankerDaily(t) {
    if (!tankersModuleOn(t))
        return 0;
    const cfg = tankerCfg(t);
    const tankers = all("SELECT id, number, fitness_expiry, permit_expiry, insurance_expiry FROM tankers WHERE tenant_id=? AND active=1", t).map((x) => ({ ...x, km_total: trackedKm(t, x) }));
    const drivers = all("SELECT id, name, licence_expiry FROM drivers WHERE tenant_id=? AND active=1", t);
    let n = 0;
    for (const d of docsDue(t, tankers, drivers, cfg.docsDays)) {
        const when = d.days < 0 ? `${-d.days} din pehle khatam ho chuka` : d.days === 0 ? "aaj khatam" : `${d.days} din mein khatam`;
        if (alertAll(t, { type: "tanker_docs", title: `📄 ${d.who}: ${d.what} ${when} (${d.date})`, body: "Waqt par renew karwayein — Tanker tracking → Settings → Tanker aur driver.",
            dedupe_key: `tanker-doc-${d.key}-${d.date}-${d.days < 0 ? "x" : "s"}` }, {}))
            n++;
    }
    for (const m of maintOf(t, tankers)) {
        const soon = Math.max(200, Number(m.every_km) * 0.05);
        if (m.left_km > soon)
            continue;
        if (alertAll(t, { type: "tanker_service", title: `🔧 ${m.tanker_no}: ${m.item} ka waqt — ${m.left_km < 0 ? `${-m.left_km} km upar ho gaye` : `${m.left_km} km baqi`}`,
            body: `Har ${Number(m.every_km).toLocaleString("en-PK")} km. Ho jaye to Settings → Maintenance mein "Ho gaya" dabayein.`, dedupe_key: `tanker-maint-${m.id}-${m.done_km}-${m.left_km < 0 ? "x" : "s"}` }, {}))
            n++;
    }
    return n;
}
/** The evening WhatsApp for the owner: today's trips, km, flags, fuel lost, expenses waiting. Null when nothing happened. */
export function tankerDaySummary(t) {
    if (!tankersModuleOn(t) || !tankerCfg(t).summary)
        return null;
    const day = pkDay(Date.now()), from = new Date(Date.parse(`${day}T00:00:00+05:00`)).toISOString();
    const trips = all(`SELECT * FROM tanker_trips WHERE tenant_id=? AND status<>'cancelled' AND (COALESCE(started_at, created_at) >= ? OR arrived_at >= ? OR status='running')`, t, from, from);
    const ev = all("SELECT kind, COUNT(*) n FROM tanker_events WHERE tenant_id=? AND at >= ? GROUP BY kind", t, from).reduce((a, x) => { a[x.kind] = Number(x.n); return a; }, {});
    if (!trips.length && !Object.keys(ev).length)
        return null;
    const arrived = trips.filter((x) => x.status === "arrived" && x.arrived_at >= from);
    let lossL = 0, lossRs = 0;
    for (const x of arrived) {
        const m = moneyOf(x);
        if (m.loss_l && m.loss_l > 0) {
            lossL += m.loss_l;
            lossRs += m.loss_rs ?? 0;
        }
    }
    const pend = Number(get("SELECT COUNT(*) n FROM tanker_expenses WHERE tenant_id=? AND status='pending'", t).n);
    const pump = get("SELECT name FROM tenants WHERE id=?", t)?.name ?? "";
    const flag = (k, label) => (ev[k] ? `${label}: ${ev[k]}` : "");
    const flags = [flag("unknown_stop", "⏸ Anjaan stop"), flag("off_route", "↪️ Raste se hate"), flag("late", "🐢 Der"), flag("overspeed", "🏎 Over-speed"), flag("night", "🌙 Raat"),
        flag("seal_mismatch", "🔓 Seal"), flag("idle", "⛽ Engine khara"), flag("no_trip", "🚫 Bina trip")].filter(Boolean);
    const base = (config.publicUrl || "").replace(/\/$/, "");
    return [`🚚 ${pump} — tanker khulasa ${day}`,
        `✅ Pohanche: ${arrived.length} · 🛣 Raste mein: ${trips.filter((x) => x.status === "running" || x.status === "planned").length}`,
        `📏 Kul safar: ${Math.round(trips.reduce((a, x) => a + (Number(x.km) || 0), 0))} km`,
        flags.length ? `⚠️ ${flags.join(" · ")}` : "👍 Koi alert nahi",
        lossL > 0 ? `⛽ Challan se kam: ${Math.round(lossL)} L${lossRs ? ` (Rs ${Math.round(lossRs).toLocaleString("en-PK")})` : ""}` : "",
        pend ? `🧾 Manzoori ke liye kharche: ${pend}` : "",
        base ? `Tafseel: ${base}/tankers` : ""].filter(Boolean).join("\n");
}
/** tanker_cleanup (daily): location points of trips closed more than N days ago are cleared; the trip, its stops,
 *  visits and events (the summary) stay. */
export function tankerCleanup(t) {
    if (!tankersModuleOn(t))
        return 0;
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
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const bool = (v) => { if (v == null || v === "")
    return null; const x = String(v).toLowerCase(); if (["1", "true", "on", "yes"].includes(x))
    return 1; if (["0", "false", "off", "no"].includes(x))
    return 0; const n = Number(v); return Number.isFinite(n) ? (n > 0 ? 1 : 0) : null; };
function traccarPoints(q, b) {
    const raw = String(q.id ?? q.deviceid ?? b?.device_id ?? b?.id ?? b?.device?.uniqueId ?? b?.device?.id ?? "").trim();
    const out = [];
    let battery = null, ignition = null, power = null, motion = null, alarm = null;
    const takeAttrs = (a) => {
        if (!a)
            return;
        const ig = bool(a.ignition);
        if (ig != null)
            ignition = ig;
        const ch = a.charge != null ? bool(a.charge) : a.power != null ? bool(a.power) : a.externalPower != null ? bool(a.externalPower) : null;
        if (ch != null)
            power = ch;
        const mo = bool(a.motion);
        if (mo != null)
            motion = mo;
        const bl = num(a.battery ?? a.batteryLevel);
        if (bl != null && bl >= 0)
            battery = bl <= 1 ? Math.round(bl * 100) : bl;
        if (a.alarm)
            alarm = String(a.alarm).slice(0, 40);
    };
    // phone app JSON
    const locs = Array.isArray(b?.location) ? b.location : b?.location ? [b.location] : Array.isArray(b?.locations) ? b.locations : [];
    for (const l of locs) {
        const c = l?.coords ?? {};
        const lat = num(c.latitude), lng = num(c.longitude);
        const lv = num(l?.battery?.level);
        if (lv != null && lv >= 0)
            battery = lv <= 1 ? Math.round(lv * 100) : lv;
        if (lat == null || lng == null)
            continue;
        const sp = num(c.speed);
        out.push({ lat, lng, acc: num(c.accuracy), speed: sp != null && sp >= 0 ? sp : null, at: String(l.timestamp ?? "") });
    }
    // Traccar Server forward: position (speed in knots) + attributes; an event-only forward still carries the alarm
    const positions = Array.isArray(b?.positions) ? b.positions : b?.position ? [b.position] : [];
    for (const pos of positions) {
        takeAttrs(pos?.attributes);
        const lat = num(pos?.latitude), lng = num(pos?.longitude);
        if (lat == null || lng == null)
            continue;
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
    if (bt != null && bt >= 0)
        battery = bt <= 1 ? Math.round(bt * 100) : bt;
    return { code: raw.toUpperCase(), raw, battery, ignition, power, motion, alarm, points: out.filter((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0)) };
}
/** Hardware-tracker extras (ignition, external power, SOS): store the latest state and raise an alert when the vehicle
 *  power is cut (device taar kaat di — theft / tampering) or an SOS / tow alarm comes. Phone apps never send these. */
function deviceFlags(tk, f) {
    const t = tk.tenant_id, no = String(tk.number).toUpperCase();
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
    if (code.length < 6 && raw.length < 6)
        throw new AppError(400, "device id missing");
    const tk = get("SELECT * FROM tankers WHERE tenant_id IS NOT NULL AND (tracker_code=? OR (device_imei IS NOT NULL AND device_imei=?))", code, raw);
    if (!tk)
        throw new AppError(404, "unknown device");
    needOn(tk.tenant_id);
    deviceFlags(tk, { ignition, power, alarm });
    run("UPDATE tankers SET tracker_seen=?, battery=COALESCE(?, battery) WHERE id=?", now(), battery, tk.id);
    const trip = get("SELECT * FROM tanker_trips WHERE tenant_id=? AND (tanker_id=? OR (tanker_id IS NULL AND tanker_no=?)) AND status IN ('planned','running') ORDER BY id DESC LIMIT 1", tk.tenant_id, tk.id, String(tk.number).toUpperCase());
    if (!trip) {
        // no trip: remember where the tanker is; moving a kilometre from where it stood = "bina trip ke chal raha"
        const p = points.filter((x) => x.acc == null || x.acc <= 200).at(-1);
        if (p) {
            if (tk.anchor_lat == null)
                run("UPDATE tankers SET anchor_lat=?, anchor_lng=? WHERE id=?", p.lat, p.lng, tk.id);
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
    if (!points.length) {
        if (battery != null)
            run("UPDATE tanker_trips SET battery=? WHERE id=?", battery, trip.id);
        return { ok: true, trip: trip.id, kept: 0 };
    }
    if (trip.status === "planned")
        run("UPDATE tanker_trips SET status='running', started_at=? WHERE id=?", now(), trip.id);
    return { ok: true, trip: trip.id, kept: addPoints(get("SELECT * FROM tanker_trips WHERE id=?", trip.id), points.slice(0, 300), battery) };
});
tankerTrackPublic.get("/traccar", traccar);
tankerTrackPublic.post("/traccar", traccar);
/** The automatic trip: a Traccar tanker with no open trip moved off a saved place → its usual trip from that place (the
 *  latest of its most travelled route starting there) begins by itself, and the managers are told. Null when the place
 *  is not saved or the tanker never went anywhere from it. */
function autoTrip(tk, from) {
    const t = tk.tenant_id;
    const pl = placeAt(placesOf(t), from);
    if (!pl)
        return null;
    const no = String(tk.number).toUpperCase();
    const r = get(`SELECT to_place_id, to_place, COUNT(*) n, MAX(id) last_id FROM tanker_trips WHERE tenant_id=? AND tanker_no=? AND from_place_id=? AND status<>'cancelled'
      GROUP BY COALESCE(to_place_id, -1), COALESCE(to_place, '') ORDER BY n DESC, last_id DESC LIMIT 1`, t, no, pl.id);
    if (!r)
        return null;
    const src = get("SELECT * FROM tanker_trips WHERE id=?", r.last_id);
    const b = repeatOf(src);
    if (!livePlace(t, b.to_place_id)) {
        b.to_place_id = null;
        b.to_place = src.to_place;
    }
    b.from_place_id = pl.id;
    b.from_place = null;
    try {
        const trip = createTrip(t, null, b, { start: true });
        notify(t, staff(t, ["admin", "manager"]), { type: "tanker_auto_trip", data: { trip_id: trip.id }, whatsapp: false,
            title: `🤖 ${no} ka trip khud shuru — ${pl.name} → ${trip.to_place ?? "—"}`, body: "Traccar ne tanker ko jagah se nikalte dekha. Ghalat ho to Tanker tracking mein Cancel karein." }).catch(() => { });
        return trip;
    }
    catch {
        return null;
    }
}
