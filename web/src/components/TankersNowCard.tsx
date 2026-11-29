/**
 * Dashboard card · 🚚 Tankers abhi — the tankers on the road right now on a small map (updated as locations come) and one
 * line each. Hidden when no trip is running, so the dashboard stays clean. The map library loads only when shown.
 */
import { lazy, Suspense } from "react";
import { Link } from "react-router-dom";
import { MapPin } from "lucide-react";
import { useTankerLive } from "./useTankerLive";
import { TANKER_STATE } from "./tankerState";

const TankerMap = lazy(() => import("./TankerMap"));
const ago = (m: number | null) => (m == null ? "—" : m < 1 ? "abhi" : m < 60 ? `${m} min pehle` : `${Math.floor(m / 60)}h ${m % 60}m pehle`);

export function TankersNowCard() {
  const data = useTankerLive(); // answered the moment a location comes
  const trips: any[] = data?.active ?? [];
  if (!trips.length) return null;
  const onMap = trips.filter((r) => r.last_lat != null);
  return (
    <div className="card p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <Link to="/tankers" className="flex items-center gap-2 font-semibold"><span className="grid h-8 w-8 place-items-center rounded-lg bg-gradient-to-br from-sky-600 to-emerald-500 text-white"><MapPin size={16} /></span>
          Tankers abhi · <span lang="ur" className="font-urdu font-normal">ٹینکر</span> <span className="text-sm font-normal text-slate-500">({trips.length} raste mein)</span></Link>
        <Link to="/tankers" className="btn-secondary !py-1 text-xs">Poora naqsha →</Link>
      </div>
      <div className="grid gap-3 lg:grid-cols-[1fr_320px]">
        {onMap.length ? <Suspense fallback={<div className="h-64 rounded-xl bg-slate-100" />}><TankerMap trips={onMap} className="h-64 sm:h-72" /></Suspense>
          : <div className="grid h-40 place-items-center rounded-xl bg-slate-50 text-sm text-slate-500">Abhi kisi tanker ki location nahi aayi</div>}
        <ul className="divide-y divide-slate-100">
          {trips.map((r) => { const s = TANKER_STATE[r.state] ?? TANKER_STATE.planned; return (
            <li key={r.id}><Link to="/tankers" className="flex items-start gap-2 py-2 text-sm">
              <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: s.dot }} />
              <span className="min-w-0 flex-1"><b>🚚 {r.tanker_no}</b> <span className="text-xs text-slate-500">{r.driver_name ?? ""}</span>
                <span className="block truncate text-xs text-slate-600">{r.from_place || "—"} → {r.to_place || "—"}{r.eta_min != null ? <b className="text-sky-700"> · ⏱ {r.eta_min === 0 ? "pohanchne wala" : `~${r.eta_min} min`}</b> : null}</span>
                {r.flags && Object.keys(r.flags).length > 0 && <span className="block text-[11px] font-semibold text-rose-700">{Object.entries(r.flags).map(([k, n]) => `${({ overspeed: "🏎", night: "🌙", unknown_stop: "⏸", low_battery: "🔋", power_cut: "🔌", off_route: "↪️", late: "🐢", idle: "⛽", seal_mismatch: "🔓" } as Record<string, string>)[k] ?? "⚠️"}×${n}`).join(" ")}</span>}</span>
              <span className="shrink-0 text-right text-xs"><span className={`rounded-full px-2 py-0.5 font-semibold ${s.cls}`}>{s.label}{r.stopped_min ? ` ${r.stopped_min}m` : ""}</span>
                <span className="mt-0.5 block text-slate-500">{ago(r.minutes_since)}</span></span>
            </Link></li>); })}
        </ul>
      </div>
    </div>
  );
}
