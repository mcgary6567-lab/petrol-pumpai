/**
 * The tanker driver's page (/t/:token — no login). "Trip shuru" starts sending the phone's location about once a
 * minute while this page stays open; points are kept on the phone when the net drops and sent later.
 * "Pohanch gaya" ends the trip. The screen is kept awake where the phone allows it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../lib/api";
import { EXP_KIND, photoToDataUrl } from "../components/TankerPro";
import { askConfirm } from "../components/Ask";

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
    if (!await askConfirm("Pohanch gaye? Trip band ho jayega.")) return;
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
          <Loading token={token} trip={trip} onDone={setTrip} />
        </>
      ) : (
        <>
          <div className={`mt-6 rounded-2xl p-4 text-white ${on && !geoErr ? "bg-emerald-600" : "bg-amber-500"}`}>
            <div className="text-xl font-bold">{on && !geoErr ? "📍 Location ja rahi hai" : "Location band hai"}</div>
            <div className="text-sm opacity-90">{on && !geoErr ? <>Aakhri: {sentAgo == null ? "bheji ja rahi hai…" : sentAgo < 1 ? "abhi" : `${sentAgo} min pehle`}{pending > 1 ? ` · ${pending} phone mein (net aate hi jayengi)` : ""}</> : geoErr || "Neeche button dabayein"}</div>
          </div>
          {(!on || geoErr) && <button onClick={start} className="mt-3 w-full rounded-2xl bg-slate-900 py-4 text-lg font-bold text-white">📍 Location chalu karein</button>}
          <p className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">⚠️ Safar mein yeh page <b>khula</b> rakhein aur phone ka net / GPS on rakhein. <Ur>یہ صفحہ بند نہ کریں</Ur></p>
          <Drops token={token} trip={trip} onDone={setTrip} />
          <button onClick={arrive} disabled={busy} className="mt-6 w-full rounded-2xl bg-sky-700 py-5 text-2xl font-extrabold text-white shadow-lg active:scale-95 disabled:opacity-60">✅ Pohanch gaya · <Ur>پہنچ گیا</Ur></button>
          <Loading token={token} trip={trip} onDone={setTrip} />
          <Expenses token={token} trip={trip} onDone={setTrip} />
        </>
      )}
      {err && <p className="mt-3 text-sm text-rose-700">{err}</p>}
    </Shell>
  );
}

const Shell = ({ children }: { children: React.ReactNode }) => (
  <div className="min-h-screen bg-slate-100 p-4"><div className="mx-auto max-w-md rounded-2xl bg-white p-6 text-center shadow">{children}</div></div>
);

/** a photo from the phone's camera, made small */
function Snap({ value, onChange, label }: { value: string | null; onChange: (v: string | null) => void; label: string }) {
  const [err, setErr] = useState("");
  return (
    <div className="flex items-center gap-2">
      <label className="flex-1 cursor-pointer rounded-xl border-2 border-dashed border-slate-300 py-3 text-center font-semibold text-slate-700 active:bg-slate-50">{value ? "📷 Dobara lein" : label}
        <input type="file" accept="image/*" capture="environment" className="hidden" onChange={async (e) => {
          const f = e.target.files?.[0]; e.target.value = "";
          if (f) try { onChange(await photoToDataUrl(f)); setErr(""); } catch (x: any) { setErr(x.message); }
        }} /></label>
      {value && <img src={value} alt="" className="h-14 w-14 rounded-lg object-cover" />}
      {err && <span className="text-xs text-rose-700">{err}</span>}
    </div>
  );
}
const Box = ({ title, children }: { title: React.ReactNode; children: React.ReactNode }) => <div className="mt-5 rounded-2xl border border-slate-200 p-4 text-left"><div className="mb-2 text-lg font-bold">{title}</div>{children}</div>;

/** depot loading: seal number, litres on the challan, photo of the challan */
function Loading({ token, trip, onDone }: { token: string; trip: any; onDone: (t: any) => void }) {
  const done = Boolean(trip.seal_no || trip.loaded_l || trip.has_challan);
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState({ seal_no: trip.seal_no ?? "", loaded_l: trip.loaded_l ?? "" });
  const [photo, setPhoto] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  if (done && !edit) return (
    <Box title="📦 Loading · لوڈنگ">
      <div className="text-sm">{trip.seal_no && <>🔒 Seal: <b>{trip.seal_no}</b> · </>}{trip.loaded_l ? <><b>{Number(trip.loaded_l).toLocaleString()} L</b> · </> : null}{trip.has_challan ? "challan ✓" : "challan ki photo nahi"}</div>
      <button className="mt-2 text-sm text-sky-700 underline" onClick={() => setEdit(true)}>badlein</button>
    </Box>);
  const save = async () => {
    setBusy(true); setErr("");
    try { onDone(await api(`/track/${token}/loading`, { body: { seal_no: f.seal_no.trim() || null, loaded_l: Number(f.loaded_l) > 0 ? Number(f.loaded_l) : null, ...(photo ? { photo } : {}) } })); setEdit(false); setPhoto(null); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Box title={<>📦 Depot se loading · <Ur>لوڈنگ</Ur></>}>
      <p className="mb-2 text-sm text-slate-600">Tanker bharne ke baad: seal ka number, challan par litre, aur challan ki photo.</p>
      <input className="input mb-2 text-lg" placeholder="Seal number" value={f.seal_no} onChange={(e) => setF({ ...f, seal_no: e.target.value })} />
      <input className="input mb-2 text-lg" type="number" inputMode="numeric" placeholder="Challan par litre" value={f.loaded_l} onChange={(e) => setF({ ...f, loaded_l: e.target.value })} />
      <Snap value={photo} onChange={setPhoto} label="📷 Challan ki photo" />
      <button onClick={save} disabled={busy || (!f.seal_no.trim() && !(Number(f.loaded_l) > 0) && !photo)} className="mt-3 w-full rounded-xl bg-slate-900 py-3 text-lg font-bold text-white disabled:opacity-50">Bhejein · <Ur>بھیجیں</Ur></button>
      {err && <p className="mt-2 text-sm text-rose-700">{err}</p>}
    </Box>
  );
}

/** stops on the way: mark each one done with the litres dropped */
function Drops({ token, trip, onDone }: { token: string; trip: any; onDone: (t: any) => void }) {
  const [l, setL] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  if (!trip.drops?.length) return null;
  const done = async (d: any) => {
    setBusy(true); setErr("");
    try { onDone(await api(`/track/${token}/drop/${d.id}`, { body: { delivered_l: Number(l[d.id] ?? d.litres) > 0 ? Number(l[d.id] ?? d.litres) : null } })); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Box title={<>📍 Raste ke stops · <Ur>اسٹاپ</Ur></>}>
      <ul className="space-y-3">{trip.drops.map((d: any) => (
        <li key={d.id} className={`rounded-xl p-3 ${d.done_at ? "bg-emerald-50" : "bg-slate-50"}`}>
          <div className="font-bold">{d.seq}. {d.place_name ?? d.client_name}{d.client_name && d.place_name ? <span className="font-normal text-slate-600"> · {d.client_name}</span> : null}</div>
          {d.litres ? <div className="text-sm text-slate-600">Utarne hain: <b>{Number(d.litres).toLocaleString()} L</b></div> : null}
          {d.done_at ? <div className="mt-1 font-semibold text-emerald-700">✅ Utar diya{d.delivered_l != null ? ` — ${Number(d.delivered_l).toLocaleString()} L` : ""}</div> : (
            <div className="mt-2 flex gap-2">
              <input className="input flex-1 text-lg" type="number" inputMode="numeric" placeholder="Kitne litre utre" value={l[d.id] ?? ""} onChange={(e) => setL({ ...l, [d.id]: e.target.value })} />
              <button onClick={() => done(d)} disabled={busy} className="rounded-xl bg-emerald-600 px-4 font-bold text-white disabled:opacity-50">✅ Utara</button>
            </div>)}
        </li>))}</ul>
      {err && <p className="mt-2 text-sm text-rose-700">{err}</p>}
    </Box>
  );
}

/** road expenses (toll, food …) with a photo of the slip — the manager approves them */
function Expenses({ token, trip, onDone }: { token: string; trip: any; onDone: (t: any) => void }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ kind: "toll", amount: "", note: "" });
  const [photo, setPhoto] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const list: any[] = trip.expenses ?? [];
  const save = async () => {
    setBusy(true); setErr("");
    try { onDone(await api(`/track/${token}/expense`, { body: { kind: f.kind, amount: Number(f.amount), note: f.note.trim() || null, ...(photo ? { photo } : {}) } })); setF({ kind: "toll", amount: "", note: "" }); setPhoto(null); setOpen(false); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Box title={<>🧾 Raste ka kharcha · <Ur>خرچہ</Ur></>}>
      {list.length > 0 && <ul className="mb-2 space-y-1 text-sm">{list.map((e) => (
        <li key={e.id} className="flex justify-between gap-2"><span>{EXP_KIND[e.kind] ?? e.kind}{e.note ? ` · ${e.note}` : ""}</span>
          <span className="whitespace-nowrap font-semibold">Rs {Math.round(e.amount).toLocaleString()} <span className={`text-xs ${e.status === "approved" ? "text-emerald-700" : e.status === "rejected" ? "text-rose-700" : "text-amber-700"}`}>{e.status === "approved" ? "✓ manzoor" : e.status === "rejected" ? "✕ rad" : "⏳ intezaar"}</span></span></li>))}</ul>}
      {!open ? <button onClick={() => setOpen(true)} className="w-full rounded-xl border-2 border-slate-300 py-3 font-bold text-slate-700">＋ Kharcha likhein (toll, khana…)</button> : <>
        <select className="input mb-2 text-lg" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{Object.entries(EXP_KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <input className="input mb-2 text-lg" type="number" inputMode="numeric" placeholder="Raqam (Rs)" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
        <input className="input mb-2" placeholder="Note (optional)" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        <Snap value={photo} onChange={setPhoto} label="📷 Parchi ki photo" />
        <button onClick={save} disabled={busy || !(Number(f.amount) > 0)} className="mt-3 w-full rounded-xl bg-slate-900 py-3 text-lg font-bold text-white disabled:opacity-50">Bhejein</button>
        <button onClick={() => setOpen(false)} className="mt-2 w-full text-sm text-slate-500 underline">chhorein</button></>}
      {err && <p className="mt-2 text-sm text-rose-700">{err}</p>}
    </Box>
  );
}
