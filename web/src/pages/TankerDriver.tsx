/**
 * The tanker driver's page (/t/:token — no login). "Trip shuru" starts sending the phone's location about once a
 * minute while this page stays open; points are kept on the phone when the net drops and sent later.
 * "Pohanch gaya" ends the trip. The screen is kept awake where the phone allows it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../lib/api";

type Pt = { lat: number; lng: number; acc: number | null; speed: number | null; at: string };
const SEND_EVERY_MS = 60_000;
const qKey = (t: string) => `pumpai.track.${t}`;
const readQ = (t: string): Pt[] => { try { return JSON.parse(localStorage.getItem(qKey(t)) || "[]"); } catch { return []; } };
const writeQ = (t: string, q: Pt[]) => { try { localStorage.setItem(qKey(t), JSON.stringify(q.slice(-1500))); } catch { /* storage full / blocked */ } };
const Ur = ({ children }: { children: React.ReactNode }) => <span lang="ur" dir="rtl" className="font-urdu">{children}</span>;

export default function TankerDriver() {
  const { token = "" } = useParams();
  const [trip, setTrip] = useState<any>(null);
  const [err, setErr] = useState("");
  const [geoErr, setGeoErr] = useState("");
  const [on, setOn] = useState(false);
  const [lastSent, setLastSent] = useState<number | null>(null);
  const [pending, setPending] = useState(0);
  const [busy, setBusy] = useState(false);
  const latest = useRef<Pt | null>(null);
  const watch = useRef<number | null>(null);
  const timer = useRef<number | null>(null);
  const wake = useRef<any>(null);

  useEffect(() => { api(`/track/${token}`).then(setTrip).catch((e) => setErr(e.message)); }, [token]);

  const flush = useCallback(async () => {
    const q = readQ(token); setPending(q.length);
    if (!q.length) return;
    try {
      let battery: number | undefined;
      try { const b = await (navigator as any).getBattery?.(); if (b) battery = Math.round(b.level * 100); } catch { /* not offered */ }
      const r = await api(`/track/${token}/ping`, { body: { points: q.slice(0, 300), ...(battery != null ? { battery } : {}) } });
      writeQ(token, readQ(token).slice(Math.min(q.length, 300))); setPending(readQ(token).length);
      setLastSent(Date.now()); setTrip(r);
      if (r.status === "arrived" || r.status === "cancelled") stop();
    } catch { /* no net: kept on the phone, sent next time */ }
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  const keepAwake = async () => { try { wake.current = await (navigator as any).wakeLock?.request("screen"); } catch { /* not allowed */ } };
  const start = useCallback(() => {
    if (!navigator.geolocation) { setGeoErr("Is phone mein location nahi chalti"); return; }
    if (watch.current != null) return;
    setGeoErr("");
    watch.current = navigator.geolocation.watchPosition((p) => {
      const first = !latest.current;
      latest.current = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy ?? null, speed: p.coords.speed ?? null, at: new Date(p.timestamp || Date.now()).toISOString() };
      setGeoErr("");
      if (first) { writeQ(token, [...readQ(token), latest.current]); flush(); }
    }, (e) => setGeoErr(e.code === 1 ? "Location ki ijazat nahi di — phone settings mein is site ko Location allow karein" : "Location nahi mil rahi — GPS on karein"),
    { enableHighAccuracy: true, maximumAge: 30_000, timeout: 60_000 });
    timer.current = window.setInterval(() => { if (latest.current) writeQ(token, [...readQ(token), { ...latest.current, at: new Date().toISOString() }]); flush(); }, SEND_EVERY_MS);
    keepAwake(); setOn(true);
  }, [token, flush]);
  function stop() {
    if (watch.current != null) navigator.geolocation.clearWatch(watch.current);
    if (timer.current != null) clearInterval(timer.current);
    watch.current = null; timer.current = null; setOn(false);
    try { wake.current?.release?.(); } catch { /* ignore */ }
  }
  // the screen lock is dropped when the page is hidden; take it back when the driver returns
  useEffect(() => { const f = () => { if (document.visibilityState === "visible" && on) { keepAwake(); flush(); } }; document.addEventListener("visibilitychange", f); return () => document.removeEventListener("visibilitychange", f); }, [on, flush]);
  // a running trip re-opened (phone restarted, page reloaded): carry on by itself
  useEffect(() => { if (trip?.status === "running" && !on && watch.current == null) start(); }, [trip?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => stop(), []);
  // tick so "1 min pehle" stays current
  const [, tick] = useState(0); useEffect(() => { const id = setInterval(() => tick((x) => x + 1), 15_000); return () => clearInterval(id); }, []);

  const begin = async () => { setBusy(true); try { setTrip(await api(`/track/${token}/start`, { body: {} })); start(); } catch (e: any) { setErr(e.message); } finally { setBusy(false); } };
  const arrive = async () => {
    if (!window.confirm("Pohanch gaye? Trip band ho jayega.")) return;
    setBusy(true);
    try { if (latest.current) writeQ(token, [...readQ(token), { ...latest.current, at: new Date().toISOString() }]); await flush(); setTrip(await api(`/track/${token}/arrive`, { body: {} })); stop(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  if (err && !trip) return <Shell><div className="text-5xl">⚠️</div><p className="mt-3 text-lg font-semibold">{err}</p></Shell>;
  if (!trip) return <Shell><p className="text-slate-500">Load ho raha hai…</p></Shell>;
  const done = trip.status === "arrived" || trip.status === "cancelled";
  const sentAgo = lastSent ? Math.max(0, Math.round((Date.now() - lastSent) / 60_000)) : null;
  return (
    <Shell>
      <div className="text-sm text-slate-500">{trip.pump}</div>
      <div className="mt-1 text-3xl font-extrabold">🚚 {trip.tanker_no}</div>
      <div className="mt-1 text-slate-700">{trip.driver_name ?? ""}</div>
      <div className="mt-3 rounded-xl bg-slate-50 p-3 text-left text-sm"><b>{trip.from_place || "—"}</b> → <b>{trip.to_place || "—"}</b>{trip.litres ? ` · ${Number(trip.litres).toLocaleString()} L` : ""}</div>
      {done ? (
        <div className="mt-6"><div className="text-6xl">✅</div><p className="mt-2 text-xl font-bold">{trip.status === "arrived" ? "Trip mukammal — shukriya!" : "Yeh trip cancel ho gaya"}</p><p className="text-slate-500"><Ur>ٹرپ مکمل</Ur> · Ab yeh page band kar sakte hain.</p></div>
      ) : trip.status === "planned" ? (
        <>
          <button onClick={begin} disabled={busy} className="mt-6 w-full rounded-2xl bg-emerald-600 py-6 text-2xl font-extrabold text-white shadow-lg active:scale-95 disabled:opacity-60">▶ Trip shuru · <Ur>ٹرپ شروع</Ur></button>
          <p className="mt-3 text-sm text-slate-600">Dabane par phone location ki ijazat maangega — <b>Allow</b> karein.</p>
        </>
      ) : (
        <>
          <div className={`mt-6 rounded-2xl p-4 text-white ${on && !geoErr ? "bg-emerald-600" : "bg-amber-500"}`}>
            <div className="text-xl font-bold">{on && !geoErr ? "📍 Location ja rahi hai" : "Location band hai"}</div>
            <div className="text-sm opacity-90">{on && !geoErr ? <>Aakhri: {sentAgo == null ? "bheji ja rahi hai…" : sentAgo < 1 ? "abhi" : `${sentAgo} min pehle`}{pending > 1 ? ` · ${pending} phone mein (net aate hi jayengi)` : ""}</> : geoErr || "Neeche button dabayein"}</div>
          </div>
          {(!on || geoErr) && <button onClick={start} className="mt-3 w-full rounded-2xl bg-slate-900 py-4 text-lg font-bold text-white">📍 Location chalu karein</button>}
          <p className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">⚠️ Safar mein yeh page <b>khula</b> rakhein aur phone ka net / GPS on rakhein. <Ur>یہ صفحہ بند نہ کریں</Ur></p>
          <button onClick={arrive} disabled={busy} className="mt-6 w-full rounded-2xl bg-sky-700 py-5 text-2xl font-extrabold text-white shadow-lg active:scale-95 disabled:opacity-60">✅ Pohanch gaya · <Ur>پہنچ گیا</Ur></button>
        </>
      )}
      {err && <p className="mt-3 text-sm text-rose-700">{err}</p>}
    </Shell>
  );
}

const Shell = ({ children }: { children: React.ReactNode }) => (
  <div className="min-h-screen bg-slate-100 p-4"><div className="mx-auto max-w-md rounded-2xl bg-white p-6 text-center shadow">{children}</div></div>
);
