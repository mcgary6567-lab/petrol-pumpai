/**
 * The client's live link (/c/:token — no login): where their tanker is on a map and about when it will come.
 * Refreshes every 30 seconds. Shows nothing about the driver's phone or the pump's other tankers.
 */
import { lazy, Suspense, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { api } from "../lib/api";
const TankerMap = lazy(() => import("../components/TankerMap"));

export default function TankerClient() {
  const { token = "" } = useParams();
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    let id = 0;
    // stop asking once the trip is over
    const load = () => api<any>(`/track-view/${token}`).then((x) => { if (alive) { setD(x); setErr(""); if (x.status === "arrived" || x.status === "cancelled") clearInterval(id); } }).catch((e) => { if (alive) setErr(e.message); });
    load(); id = window.setInterval(load, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, [token]);
  if (err && !d) return <div className="min-h-screen bg-slate-100 p-4"><div className="mx-auto max-w-md rounded-2xl bg-white p-6 text-center shadow"><div className="text-5xl">⚠️</div><p className="mt-3 font-semibold">{err}</p></div></div>;
  if (!d) return <div className="p-6 text-center text-slate-500">Load ho raha hai…</div>;
  const done = d.status === "arrived", cancelled = d.status === "cancelled";
  const trips = d.last_lat != null ? [{ id: 1, tanker_no: d.tanker_no, last_lat: d.last_lat, last_lng: d.last_lng, state: d.state }] : [];
  const places = d.to_lat != null ? [{ id: 1, name: d.to_place ?? "Manzil", kind: "client", lat: d.to_lat, lng: d.to_lng, radius_m: 300 }] : [];
  return (
    <div className="min-h-screen bg-slate-100 p-3 sm:p-6">
      <div className="mx-auto max-w-2xl space-y-3">
        <div className="rounded-2xl bg-white p-4 shadow">
          <div className="text-sm text-slate-500">{d.pump}</div>
          <div className="text-2xl font-extrabold">🚚 {d.tanker_no}</div>
          <div className="text-slate-700">{d.client_name ? `${d.client_name} · ` : ""}{d.to_place ?? ""}{d.litres ? ` · ${Number(d.litres).toLocaleString()} L` : ""}</div>
          <div className={`mt-3 rounded-xl p-3 text-lg font-bold text-white ${done ? "bg-emerald-600" : cancelled ? "bg-slate-500" : "bg-sky-700"}`}>
            {done ? "✅ Tanker pohanch gaya" : cancelled ? "Yeh trip cancel hua" : d.status === "planned" ? "Tanker abhi rawana nahi hua" : d.eta_min === 0 ? "Bas pohanchne wala hai" : d.eta_min != null ? `⏱ Takreeban ${d.eta_min < 60 ? `${d.eta_min} min` : `${Math.floor(d.eta_min / 60)} ghante ${d.eta_min % 60} min`} mein · ${d.left_km} km` : "Raste mein hai"}
            {!done && !cancelled && d.minutes_since != null && <div className="text-xs font-normal opacity-90">Aakhri location: {d.minutes_since < 1 ? "abhi" : `${d.minutes_since} min pehle`}</div>}
          </div>
        </div>
        {(trips.length > 0 || places.length > 0) && <Suspense fallback={<div className="h-80 rounded-xl bg-slate-200" />}><TankerMap trips={trips} places={places} className="h-80 sm:h-[420px]" /></Suspense>}
        <p className="text-center text-xs text-slate-500">Yeh page har 30 second mein khud tazah hota hai.</p>
      </div>
    </div>
  );
}
