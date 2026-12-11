/**
 * Tanker tracking (manager / CEO): every running tanker on a map (updated the moment a location comes), its route with
 * stops and replay, ETA, depot wait, flags (over-speed, night, unknown stop), saved places, a report with the driver
 * scorecard and idle tankers, and the settings. A trip is made here; the driver gets a link or uses the Traccar app.
 */
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, useApi } from "../lib/api";
import { Empty, Field, Loading, Modal, PageHeader, useAction, useToast } from "../components/ui";
import { PRODUCTS, activeProducts, num } from "../lib/format";
import { Ur } from "../components/VoiceShell";
import { TANKER_STATE as STATE } from "../components/tankerState";
import { useTankerLive } from "../components/useTankerLive";
import { DropsEditor, DueStrip, Hotspots, InfoModal, MaintSetup, MoneyPanel, PendingExpenses, dropsBody, type Drop } from "../components/TankerPro";
import { askConfirm } from "../components/Ask";
const TankerMap = lazy(() => import("../components/TankerMap"));

const ago = (min: number | null) => (min == null ? "—" : min < 1 ? "abhi" : min < 60 ? `${min} min pehle` : `${Math.floor(min / 60)} ghante ${min % 60} min pehle`);
const tm = (s?: string | null) => (s ? new Date(s).toLocaleString("en-PK", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const hm = (s?: string | null) => (s ? new Date(s).toLocaleTimeString("en-PK", { hour: "2-digit", minute: "2-digit" }) : "—");
const linkOf = (token: string) => `${window.location.origin}/t/${token}`;
const clientLinkOf = (token: string) => `${window.location.origin}/c/${token}`;
const pkrS = (n: number) => `Rs ${Math.round(n).toLocaleString("en-PK")}`;
const mins = (m: number | null | undefined) => (m == null ? "—" : m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`);
const dur = (a?: string | null, b?: string | null) => (!a || !b ? "—" : mins((Date.parse(b) - Date.parse(a)) / 60_000));
const KIND: Record<string, string> = { depot: "🏭 Depot", pump: "⛽ Apna pump", client: "🏢 Client", other: "📍 Doosri" };
const EV: Record<string, string> = { overspeed: "🏎 Over-speed", night: "🌙 Raat ko", unknown_stop: "⏸ Anjaan stop", low_battery: "🔋 Battery kam", no_trip: "🚫 Bina trip", power_cut: "🔌 Taar kati",
  off_route: "↪️ Raste se hata", late: "🐢 Der", idle: "⛽ Engine khara", seal_mismatch: "🔓 Seal nahi mila" };
const daysLeft = (d: string) => Math.round((Date.parse(`${d}T00:00:00+05:00`) - Date.parse(`${new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)}T00:00:00+05:00`)) / 86_400_000);
const pkToday = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() + 5 * 3600_000 - n * 86_400_000).toISOString().slice(0, 10);

type Tab = "live" | "history" | "report" | "places" | "settings";
/** problems first: silent phone, stopped, a flag, then moving, then not started */
const RANK: Record<string, number> = { silent: 0, stopped: 1, moving: 3, waiting: 4, planned: 5 };
const rankOf = (r: any) => (RANK[r.state] ?? 6) - (Object.keys(r.flags ?? {}).length && r.state === "moving" ? 1 : 0);

export default function TankerTrack() {
  const { data, reload } = useApi<any>("/tanker-trips");
  const live = useTankerLive();
  const [sel, setSel] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [link, setLink] = useState<any>(null);
  const [info, setInfo] = useState<any>(null);
  const [tab, setTab] = useState<Tab>("live");
  const [show, setShow] = useState<string>("all");
  const route = useApi<any>(sel ? `/tanker-trips/${sel}` : null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [pick, setPick] = useState<{ lat: number; lng: number } | null>(null);
  const [picking, setPicking] = useState(false);
  const { run, busy } = useAction();
  const quick = useApi<any[]>("/tanker-quick");
  const toast = useToast();
  // a trip opened / closed → the lists; a new point on the chosen trip → its route
  const activeIds = (live?.active ?? []).map((x) => `${x.id}:${x.status}`).join(",");
  useEffect(() => { if (live) { reload(); quick.reload(); } }, [activeIds]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (sel && cursor == null) route.reload(); }, [live?.version]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setCursor(null); }, [sel]);
  useEffect(() => { if (tab !== "places") setPicking(false); }, [tab]);
  const tankers: any[] = data?.tankers ?? [];
  const tankerOf = (r: any) => tankers.find((t) => t.id === r.tanker_id || t.number?.toUpperCase() === r.tanker_no);
  /** how this tanker is tracked in the background: a wired GPS device, the phone app, or neither (link only) */
  const kindOf = (r: any): "device" | "app" | null => { const t = tankerOf(r); return t?.device_imei ? "device" : t?.tracker_code ? "app" : null; };
  const hasTraccar = (r: any) => kindOf(r) != null;
  const after = () => { reload(); quick.reload(); };
  const act = async (r: any, a: "arrive" | "cancel") => {
    if (!await askConfirm(a === "arrive" ? `${r.tanker_no} pohanch gaya? Trip band ho jayega.` : `${r.tanker_no} ka trip cancel karein?`)) return;
    run(() => api(`/tanker-trips/${r.id}/${a}`, { body: {} }), a === "arrive" ? "Trip band — pohanch gaya" : "Trip cancel").then(after);
  };
  // one click: the same trip again → its links (with Traccar the tanker's phone feeds it by itself)
  const again = (id: number) => run(() => api(`/tanker-trips/${id}/repeat`, { body: {} }), "Trip ban gaya").then((r: any) => {
    if (!r) return;
    after(); setTab("live"); setShow("all");
    if (hasTraccar(r)) toast("ok", `${r.tanker_no}: Traccar wala phone chalte hi tracking khud shuru`); else setLink(r);
  });
  const active: any[] = useMemo(() => [...(live?.active ?? data?.active ?? [])].sort((x, y) => rankOf(x) - rankOf(y) || y.id - x.id), [live, data]);
  if (!data) return <Loading />;
  const count = (st: string[]) => active.filter((r) => st.includes(r.state)).length;
  const today = (data.done as any[]).filter((r) => r.status === "arrived" && r.arrived_at && new Date(Date.parse(r.arrived_at) + 5 * 3600_000).toISOString().slice(0, 10) === pkToday());
  const tiles: [string, string, number, string, string[]][] = [
    ["all", "Raste mein", active.length, "text-slate-900", []], ["moving", "🟢 Chal rahe", count(["moving"]), "text-emerald-700", ["moving"]],
    ["stopped", "🟠 Ruke hue", count(["stopped"]), "text-amber-700", ["stopped"]], ["silent", "📵 Signal band", count(["silent"]), "text-slate-600", ["silent"]],
    ["planned", "🔵 Shuru nahi", count(["planned", "waiting"]), "text-sky-700", ["planned", "waiting"]]];
  const shown = show === "all" ? active : active.filter((r) => tiles.find((x) => x[0] === show)![4].includes(r.state));
  const tabs: [Tab, string][] = [["live", `🚚 Live (${active.length})`], ["history", "🕓 History"], ["report", "📊 Report"], ["places", `📍 Jagahen (${data.places.length})`], ["settings", "⚙️ Settings"]];
  const withMap = tab === "live" || tab === "history" || tab === "places";
  const openTrip = (id: number) => { setSel(id); window.scrollTo({ top: 0, behavior: "smooth" }); };
  return (
    <div className="space-y-4">
      <PageHeader title="Tanker tracking" subtitle="Har tanker kahan hai — naqsha, ETA, stops aur alerts, foran update"
        actions={<button className="btn-primary" onClick={() => setAdding(true)}>＋ Naya trip · <Ur>نیا ٹرپ</Ur></button>} />
      <div className="flex gap-1 overflow-x-auto rounded-xl bg-slate-100 p-1" role="tablist">{tabs.map(([k, l]) => (
        <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-semibold transition ${tab === k ? "bg-white text-slate-900 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}>{l}</button>))}</div>
      {tab === "live" && <div className="grid grid-cols-3 gap-2 lg:grid-cols-6">
        {tiles.map(([k, l, n, cls]) => (
          <button key={k} onClick={() => setShow(show === k && k !== "all" ? "all" : k)} className={`rounded-xl border bg-white px-2.5 py-1.5 text-left transition sm:px-3 sm:py-2 ${show === k ? "border-brand-500 ring-1 ring-brand-500" : "border-slate-200 hover:border-slate-300"}`}>
            <div className="text-xs text-slate-500">{l}</div><div className={`text-xl font-bold tabular-nums ${n ? cls : "text-slate-300"}`}>{n}</div></button>))}
        <div className="rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 sm:px-3 sm:py-2"><div className="text-xs text-slate-500">✅ Aaj pohanche</div><div className="text-xl font-bold tabular-nums text-emerald-700">{today.length}</div></div>
      </div>}
      {withMap && <Suspense fallback={<div className="h-[320px] rounded-xl bg-slate-100 sm:h-[420px]" />}>
        <TankerMap trips={tab === "live" ? shown : active} route={route.data} sel={sel} onSel={setSel} places={data.places} cursor={cursor} className="h-[320px] sm:h-[420px]"
          onPick={tab === "places" && picking ? (p) => { setPick(p); setPicking(false); } : undefined} picked={tab === "places" ? pick : null} />
      </Suspense>}
      {withMap && sel && route.data && <RoutePanel r={route.data} cursor={cursor} setCursor={setCursor} onClose={() => setSel(null)} onChanged={() => { route.reload(); reload(); }} />}
      {tab === "history" ? <History data={data} onRepeat={again} busy={busy} onOpen={openTrip} />
        : tab === "report" ? <Report places={data.places} onChange={reload} />
        : tab === "places" ? <Places data={data} reload={reload} pick={pick} setPick={setPick} picking={picking} setPicking={setPicking} />
        : tab === "settings" ? <div className="space-y-4"><Settings s={data.settings} onSaved={reload} /><FleetSetup tankers={tankers} drivers={data.drivers} onChange={reload} />
          <MaintSetup tankers={tankers} maint={data.maint ?? []} onChange={reload} /><TraccarSetup tankers={tankers} onChange={reload} /><DeviceSetup tankers={tankers} onChange={reload} /></div>
        : <>
          <DueStrip docs={data.docs_due ?? []} maint={data.maint ?? []} />
          <PendingExpenses rows={data.pending_expenses ?? []} onChanged={after} />
          <QuickTrips rows={quick.data ?? []} busy={busy} onGo={again} />
          {!shown.length ? <Empty>{show !== "all" ? "Is haalat mein koi tanker nahi." : quick.data?.length ? "Koi trip nahi chal raha. Upar ⚡ se ek click mein, ya ＋ Naya trip." : "Koi trip nahi chal raha. ＋ Naya trip se shuru karein."}</Empty> : (
            <div className="grid gap-3 md:grid-cols-2">
              {shown.map((r: any) => <TripCard key={r.id} r={r} sel={sel === r.id} traccar={hasTraccar(r)} kind={kindOf(r)} dev={tankerOf(r)} places={data.places} busy={busy}
                onSel={() => setSel(sel === r.id ? null : r.id)} onLink={() => setLink(r)} onAct={(a) => act(r, a)} onRepeat={() => again(r.id)} onInfo={() => setInfo(r)} />)}
            </div>)}
          {data.done.length > 0 && <RecentDone rows={data.done} places={data.places} busy={busy} onOpen={openTrip} onRepeat={again} />}
          {data.idle?.length > 0 && <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">😴 Khaali tankers ({data.settings.idleDays}+ din se koi trip nahi): {data.idle.map((x: any) => `${x.number}${x.idle_days != null ? ` (${x.idle_days} din)` : " (kabhi nahi)"}`).join(", ")}</p>}
          <details className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600"><summary className="cursor-pointer font-semibold">ℹ️ Yeh kaise kaam karta hai?</summary>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li><b>Link:</b> driver phone par link khol kar "Trip shuru" dabaye — page khula rahe tab tak location aati hai.</li>
              <li><b>📱 Traccar app</b> (Settings mein): phone lock / app band ho tab bhi location aati hai — trip bhi khud chal parta hai.</li>
              <li>Manzil saved jagah ho to daire mein aate hi trip <b>khud band</b>; pump par ho to "Tanker receive karein" ka button.</li>
              <li>Alerts: anjaan jagah {data.settings.stopMin}+ min ruka · 30 min location band · over-speed ({data.settings.speed} km/h) · raat ({data.settings.nightFrom}:00–{data.settings.nightTo}:00) · battery kam · bina trip ke chalna.</li>
            </ul></details>
        </>}
      {adding && <NewTrip data={data} onClose={() => setAdding(false)} onDone={(r) => { setAdding(false); after(); setTab("live"); if (hasTraccar(r)) toast("ok", `${r.tanker_no}: Traccar app se tracking khud shuru hogi`); setLink(r); }} />}
      {link && <LinkBox trip={link} onClose={() => setLink(null)} />}
      {info && <InfoModal trip={info} onClose={() => setInfo(null)} onSaved={() => { setInfo(null); reload(); if (sel) route.reload(); }} />}
    </div>
  );
}

/** Last two days: arrived / cancelled trips, one line each — receive at the pump, see the route, or do it again. */
function RecentDone({ rows, places, busy, onOpen, onRepeat }: { rows: any[]; places: any[]; busy: boolean; onOpen: (id: number) => void; onRepeat: (id: number) => void }) {
  const [all, setAll] = useState(false);
  const list = all ? rows : rows.slice(0, 5);
  return (
    <div className="card p-3">
      <h3 className="mb-1 font-semibold">✅ Haal hi mein band hue <span className="text-xs font-normal text-slate-500">(2 din · purane History mein)</span></h3>
      <ul className="divide-y divide-slate-100">{list.map((r) => {
        const toPump = r.to_place_id && places.find((p) => p.id === r.to_place_id)?.kind === "pump";
        const flags = Object.entries(r.flags ?? {});
        return (
          <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
            <button className="min-w-0 flex-1 text-left" onClick={() => onOpen(r.id)}>
              <b>🚚 {r.tanker_no}</b> <span className="text-slate-600">{r.from_place || "—"} → {r.to_place || "—"}</span>
              <span className="block text-xs text-slate-500">{r.status === "cancelled" ? "Cancel" : `Pohancha${r.arrived_auto ? " (khud)" : ""}`} · {tm(r.arrived_at)} · {num(r.km, 1)} km · {dur(r.started_at ?? r.created_at, r.arrived_at)}
                {flags.length > 0 && <b className="ml-1 text-rose-700">{flags.map(([k, n]) => `${EV[k]?.split(" ")[0] ?? "⚠️"}×${n}`).join(" ")}</b>}
                {r.loss_l != null && r.loss_l > 0 && <b className="ml-1 text-rose-700">⛽ −{num(r.loss_l)} L{r.loss_rs ? ` (${pkrS(r.loss_rs)})` : ""}</b>}
                {r.seal_mismatch && <b className="ml-1 text-rose-700">🔓 seal</b>}
                {r.profit_rs != null && <b className={`ml-1 ${r.profit_rs >= 0 ? "text-emerald-700" : "text-rose-700"}`}>💰 {pkrS(r.profit_rs)}</b>}</span>
            </button>
            <div className="flex gap-1.5">
              {r.status === "arrived" && toPump && <Link className="btn-primary !bg-emerald-600 !px-2 !py-1 text-xs"
                to={`/stock?receive=1&trip=${r.id}&tanker=${encodeURIComponent(r.tanker_no)}${r.loaded_l ?? r.litres ? `&litres=${r.loaded_l ?? r.litres}` : ""}${r.product ? `&product=${r.product}` : ""}`}>⛽ Receive</Link>}
              <button className="btn-secondary !px-2 !py-1 text-xs" disabled={busy} onClick={() => onRepeat(r.id)}>🔁 Dobara</button>
            </div>
          </li>); })}</ul>
      {rows.length > 5 && <button className="mt-1 text-xs text-brand-700 underline" onClick={() => setAll(!all)}>{all ? "kam dikhayein" : `sab ${rows.length} dikhayein`}</button>}
    </div>
  );
}

/** ⚡ Jaldi trip: each tanker's usual routes (last 90 days) — one tap makes the same trip again and starts tracking */
function QuickTrips({ rows: all, busy, onGo }: { rows: any[]; busy: boolean; onGo: (tripId: number) => void }) {
  const rows = all.filter((q) => !q.busy); // a tanker already on the road can't start another trip
  if (!rows.length) return null;
  return (
    <div className="card p-3">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">⚡ Jaldi trip · <Ur>ایک کلک ٹرپ</Ur></h3>
        <span className="text-xs text-slate-500">Aksar wale raste — dabate hi wahi tanker, driver, rasta, fuel ka naya trip</span>
      </div>
      <div className="flex flex-wrap gap-2">{rows.map((q) => (
        <button key={q.trip_id} disabled={busy || q.busy} onClick={() => onGo(q.trip_id)} title={q.busy ? "Is tanker ka trip pehle se chal raha hai" : "Ek click mein trip shuru"}
          className={`rounded-xl border px-3 py-2 text-left text-sm transition ${q.busy ? "cursor-not-allowed border-slate-200 bg-slate-50 opacity-60" : "border-brand-200 bg-brand-50 hover:bg-brand-100 active:scale-95"}`}>
          <div className="font-bold">🚚 {q.tanker_no} {q.traccar && <span className="ml-1 rounded bg-violet-100 px-1 text-[10px] font-semibold text-violet-800">📱</span>}
            <span className="ml-1 rounded-full bg-white px-1.5 text-[11px] font-semibold text-slate-600">{q.times} dafa</span></div>
          <div className="text-xs text-slate-700">{q.from_place || "—"} → {q.to_place || "—"}</div>
          <div className="text-[11px] text-slate-500">{[q.driver_name, q.product ? PRODUCTS[q.product] ?? q.product : null, q.litres ? `${num(q.litres)} L` : null].filter(Boolean).join(" · ")}{q.busy ? " · chal raha hai" : ""}</div>
        </button>))}</div>
    </div>
  );
}

function TripCard({ r, sel, traccar, kind, dev, places, busy, onSel, onLink, onAct, onRepeat, onInfo }: { r: any; sel: boolean; traccar: boolean; kind?: "device" | "app" | null; dev?: any; places: any[]; busy: boolean; onSel: () => void; onLink: () => void; onAct: (a: "arrive" | "cancel") => void; onRepeat: () => void; onInfo: () => void }) {
  const s = STATE[r.state] ?? STATE.planned;
  const open = r.status === "planned" || r.status === "running";
  const toPump = r.to_place_id && places.find((p) => p.id === r.to_place_id)?.kind === "pump";
  const notStarted = r.state === "planned" || r.state === "waiting";
  const unknownStop = r.state === "stopped" && !r.at_place;
  const Chip = ({ children, cls = "bg-slate-100 text-slate-700" }: { children: React.ReactNode; cls?: string }) => <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${cls}`}>{children}</span>;
  return (
    <div className={`card flex flex-col p-4 ${sel ? "ring-2 ring-brand-500" : ""} ${r.state === "silent" || unknownStop ? "border-l-4 !border-l-rose-500" : ""}`}>
      <div className="flex items-start justify-between gap-2">
        <button className="min-w-0 text-left" onClick={onSel}>
          <div className="text-lg font-bold leading-tight">🚚 {r.tanker_no}</div>
          <div className="truncate text-sm text-slate-600">{r.driver_name ?? "—"}{r.driver_phone ? <> · <a className="underline" href={`tel:${r.driver_phone}`} onClick={(e) => e.stopPropagation()}>{r.driver_phone}</a></> : ""}</div>
        </button>
        <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${s.cls}`}>{s.label}{r.stopped_min ? ` · ${mins(r.stopped_min)}` : ""}{r.waiting_min ? ` · ${mins(r.waiting_min)}` : ""}</span>
      </div>
      <div className="mt-2 text-sm"><b>{r.from_place || "—"}</b> → <b>{r.to_place || "—"}</b><span className="text-slate-500">{r.product ? ` · ${PRODUCTS[r.product] ?? r.product}` : ""}{r.litres ? ` · ${num(r.litres)} L` : ""}{r.client_name ? ` · ${r.client_name}` : ""}</span></div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {r.next_drop && <Chip cls="bg-sky-50 text-sky-800">📍 Agla stop: {r.next_drop.name}{r.next_drop.eta_min != null ? ` · ~${mins(r.next_drop.eta_min)}` : ""}</Chip>}
        {r.eta_min != null && <Chip cls="bg-sky-50 text-sky-800">⏱ {r.eta_min === 0 ? "Pohanchne wala" : `~${mins(r.eta_min)}`} · {r.left_km} km baqi</Chip>}
        {r.usual_min != null && r.started_at && <Chip cls={(Date.now() - Date.parse(r.started_at)) / 60_000 > r.usual_min * 1.3 ? "bg-amber-100 text-amber-800" : undefined}>🕐 aam {mins(r.usual_min)} · abhi {mins((Date.now() - Date.parse(r.started_at)) / 60_000)}</Chip>}
        {r.seal_no && <Chip>🔒 Seal {r.seal_no}</Chip>}
        {r.loaded_l != null && <Chip>📦 {num(r.loaded_l)} L</Chip>}
        {r.exp_pending > 0 && <Chip cls="bg-amber-100 text-amber-800">🧾 {r.exp_pending} kharcha manzoori</Chip>}
        {r.at_place && <Chip cls="bg-violet-50 text-violet-800">{KIND[r.at_place.kind]?.split(" ")[0]} {r.at_place.name} par</Chip>}
        {unknownStop && <Chip cls="bg-rose-100 text-rose-700">⚠️ Anjaan jagah ruka</Chip>}
        {kind === "device" ? <Chip cls="bg-indigo-100 text-indigo-800">🛰 GPS device</Chip> : traccar && <Chip cls="bg-violet-100 text-violet-800">📱 Traccar</Chip>}
        {kind === "device" && dev?.power === 0 && <Chip cls="bg-rose-100 text-rose-700">🔌 Taar kati</Chip>}
        {kind === "device" && dev?.ignition != null && <Chip cls={dev.ignition ? "bg-emerald-50 text-emerald-800" : undefined}>🔑 Engine {dev.ignition ? "on" : "off"}</Chip>}
        {r.battery != null && <Chip cls={r.battery < 20 ? "bg-rose-100 text-rose-700" : undefined}>🔋 {Math.round(r.battery)}%</Chip>}
        {Object.entries(r.flags ?? {}).map(([k, n]) => <Chip key={k} cls="bg-rose-50 text-rose-700">{EV[k] ?? k} × {n as number}</Chip>)}
      </div>
      {notStarted ? <p className="mt-2 rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-900">{traccar ? `${kind === "device" ? "🛰 GPS device" : "📱 Traccar app"} ka intezaar — tanker chalte hi tracking khud shuru.` : "Driver ne abhi link khol kar \"Trip shuru\" nahi dabaya. Link bhejein ya call karein."}</p>
        : <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs text-slate-600 sm:grid-cols-4">
          <span>📍 <b className="text-slate-800">{ago(r.minutes_since)}</b></span>
          <span>🏎 <b className="text-slate-800">{r.last_speed != null ? `${Math.round(r.last_speed * 3.6)} km/h` : "—"}</b></span>
          <span>🛣 <b className="text-slate-800">{num(r.km, 1)} km</b></span>
          <span>🕐 <b className="text-slate-800">{open ? hm(r.started_at) : dur(r.started_at ?? r.created_at, r.arrived_at)}</b></span>
          {r.depot_wait_min > 0 && <span className="col-span-2">🏭 Depot par <b className="text-slate-800">{mins(r.depot_wait_min)}</b></span>}
        </div>}
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-3">
        {notStarted ? <button className={`${traccar ? "btn-secondary" : "btn-primary"} !py-1.5 text-sm`} onClick={onLink}>{traccar ? "🔗 Links" : "📤 Driver ko link bhejein"}</button>
          : <button className="btn-secondary !py-1.5 text-sm" onClick={onSel}>🗺 {sel ? "Rasta band" : "Rasta / replay"}</button>}
        {!notStarted && open && <button className="btn-secondary !py-1.5 text-sm" onClick={onLink}>🔗 Links</button>}
        <button className="btn-secondary !px-2.5 !py-1.5 text-sm" title="Seal, challan, kiraya" onClick={onInfo}>📝</button>
        {r.last_lat != null && <a className="btn-secondary !px-2.5 !py-1.5 text-sm" title="Google Maps" target="_blank" rel="noreferrer" href={`https://maps.google.com/?q=${r.last_lat},${r.last_lng}`}>📍</a>}
        {open && <span className="ml-auto flex gap-2">
          <button className="btn-secondary !py-1.5 text-sm" disabled={busy} onClick={() => onAct("arrive")}>✅ Pohanch gaya</button>
          <button className="!py-1.5 px-2 text-sm text-rose-700 underline-offset-2 hover:underline" disabled={busy} onClick={() => onAct("cancel")}>Cancel</button>
        </span>}
        {!open && <button className="btn-secondary !py-1.5 text-sm" disabled={busy} onClick={onRepeat}>🔁 Dobara</button>}
        {r.status === "arrived" && toPump && <Link className="btn-primary !bg-emerald-600 !py-1.5 text-sm"
          to={`/stock?receive=1&trip=${r.id}&tanker=${encodeURIComponent(r.tanker_no)}${r.loaded_l ?? r.litres ? `&litres=${r.loaded_l ?? r.litres}` : ""}${r.product ? `&product=${r.product}` : ""}`}>⛽ Tanker receive karein</Link>}
      </div>
    </div>
  );
}

/** The chosen trip: replay slider, stops (unknown ones in red), places visited, events. */
function RoutePanel({ r, cursor, setCursor, onClose, onChanged }: { r: any; cursor: number | null; setCursor: (n: number | null) => void; onClose: () => void; onChanged: () => void }) {
  const pts: any[] = r.points ?? [];
  const [play, setPlay] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    if (!play) return;
    timer.current = window.setInterval(() => setCursor(((c: number | null) => { const n = (c ?? 0) + 1; if (n >= pts.length - 1) { setPlay(false); return pts.length - 1; } return n; }) as any), 250);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [play, pts.length, setCursor]);
  const cur = cursor != null ? pts[cursor] : null;
  return (
    <div className="card space-y-3 p-4">
      <div className="flex items-center justify-between gap-2"><h3 className="font-semibold">🗺 {r.trip.tanker_no} — rasta · {pts.length} points · {num(r.trip.km, 1)} km</h3><button className="text-sm text-slate-500 underline" onClick={onClose}>Band</button></div>
      {pts.length > 1 ? <div className="flex flex-wrap items-center gap-3">
        <button className="btn-secondary !py-1 text-sm" onClick={() => { if (cursor == null || cursor >= pts.length - 1) setCursor(0); setPlay(!play); }}>{play ? "⏸ Ruko" : "▶ Replay"}</button>
        <input type="range" min={0} max={pts.length - 1} value={cursor ?? pts.length - 1} onChange={(e) => { setPlay(false); setCursor(Number(e.target.value)); }} className="min-w-[12rem] flex-1" aria-label="Replay" />
        <span className="text-sm tabular-nums text-slate-600">{cur ? `${tm(cur.at)} · ${cur.speed != null ? `${Math.round(cur.speed * 3.6)} km/h` : ""}` : "Poora rasta"}</span>
        {cursor != null && <button className="text-xs text-brand-700 underline" onClick={() => { setPlay(false); setCursor(null); }}>poora dikhayein</button>}
      </div> : <p className="text-sm text-slate-500">Abhi rasta banne ke liye location kam hain.</p>}
      <div className="grid gap-3 md:grid-cols-3">
        <div><div className="mb-1 text-xs font-semibold text-slate-500">STOPS (5+ min)</div>
          {r.trip.state === "stopped" && <p className={`mb-1 text-sm font-semibold ${r.trip.at_place ? "text-amber-700" : "text-rose-700"}`}>⏸ Abhi ruka hai · {mins(r.trip.stopped_min)} · {r.trip.at_place ? r.trip.at_place.name : "anjaan jagah"}</p>}
          {r.stops.length ? <ul className="space-y-1 text-sm">{r.stops.map((s: any) => (
            <li key={s.id} className={s.place_id ? "" : "font-semibold text-rose-700"}>{s.place_id ? `${KIND[s.place_kind]?.split(" ")[0] ?? "📍"} ${s.place_name}` : "⚠️ Anjaan jagah"} · {hm(s.from_at)} · {mins(s.minutes)}
              {!s.place_id && <a className="ml-1 text-xs underline" target="_blank" rel="noreferrer" href={`https://maps.google.com/?q=${s.lat},${s.lng}`}>map</a>}</li>))}</ul> : r.trip.state !== "stopped" && <p className="text-sm text-slate-400">Koi nahi</p>}</div>
        <div><div className="mb-1 text-xs font-semibold text-slate-500">JAGAHEN (aana → jana)</div>
          {r.visits.length ? <ul className="space-y-1 text-sm">{r.visits.map((v: any) => (
            <li key={v.id}>{KIND[v.place_kind]?.split(" ")[0]} {v.place_name}: {hm(v.in_at)} → {v.out_at ? hm(v.out_at) : r.trip.status === "running" ? "abhi" : hm(r.trip.arrived_at)} <span className="text-slate-500">({dur(v.in_at, v.out_at ?? (r.trip.status === "running" ? new Date().toISOString() : r.trip.arrived_at))})</span></li>))}</ul> : <p className="text-sm text-slate-400">Koi saved jagah nahi aayi</p>}</div>
        <div><div className="mb-1 text-xs font-semibold text-slate-500">EVENTS</div>
          {r.events.length ? <ul className="space-y-1 text-sm">{r.events.map((e: any, i: number) => (
            <li key={i}>{EV[e.kind] ?? e.kind} · {hm(e.at)}{e.value != null ? ` · ${e.kind === "off_route" ? e.value : Math.round(e.value)}${e.kind === "overspeed" || e.kind === "night" ? " km/h" : e.kind === "low_battery" ? "%" : e.kind === "off_route" ? " km door" : " min"}` : ""}{e.note ? ` · ${e.note}` : ""}</li>))}</ul> : <p className="text-sm text-slate-400">Sab theek</p>}</div>
      </div>
      <MoneyPanel r={r} onChanged={onChanged} />
    </div>
  );
}

/** Saved places: depot / pump / client with a radius. Tap the map, use this phone's location, or a tanker's last spot. */
function Places({ data, reload, pick, setPick, picking, setPicking }: { data: any; reload: () => void; pick: any; setPick: (p: any) => void; picking: boolean; setPicking: (b: boolean) => void }) {
  const [f, setF] = useState({ name: "", kind: "depot", radius_m: "300" });
  const [coords, setCoords] = useState("");
  const [editId, setEditId] = useState<number | null>(null);
  const reset = () => { setF({ name: "", kind: "depot", radius_m: "300" }); setCoords(""); setPick(null); setEditId(null); };
  const { run, busy } = useAction();
  const toast = useToast();
  useEffect(() => { if (pick) setCoords(`${pick.lat}, ${pick.lng}`); }, [pick]);
  const parsed = useMemo(() => { const m = coords.match(/(-?\d{1,2}\.\d+)\s*[, ]\s*(-?\d{1,3}\.\d+)/); return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null; }, [coords]);
  useEffect(() => { if (parsed) setPick({ ...parsed, radius_m: Number(f.radius_m) || 300 }); }, [parsed?.lat, parsed?.lng, f.radius_m]); // eslint-disable-line react-hooks/exhaustive-deps
  const here = () => navigator.geolocation?.getCurrentPosition((p) => setCoords(`${p.coords.latitude.toFixed(6)}, ${p.coords.longitude.toFixed(6)}`), () => toast("err", "Location nahi mili"), { enableHighAccuracy: true, timeout: 15_000 });
  const save = async (e: React.FormEvent) => {
    e.preventDefault(); if (!parsed) return;
    const body = { name: f.name, kind: f.kind, radius_m: Number(f.radius_m) || 300, ...parsed };
    if (await run(() => (editId ? api(`/tanker-places/${editId}`, { method: "PATCH", body }) : api("/tanker-places", { body })), "Jagah save ho gayi")) { reset(); reload(); }
  };
  const withLoc = data.tankers.filter((t: any) => t.last_lat != null);
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_1fr]">
      <form onSubmit={save} className="card space-y-3 p-4">
        <h3 className="flex items-center justify-between font-semibold">{editId ? "✏️ Jagah badlein" : <>＋ Nayi jagah · <Ur>نئی جگہ</Ur></>}{editId && <button type="button" className="text-xs font-normal text-slate-500 underline" onClick={reset}>chhorein</button>}</h3>
        <p className="text-xs text-slate-500">Depot, apna pump aur clients save karein. Tanker manzil ke daire mein aaye to trip <b>khud</b> band hota hai, depot par intezaar ginta hai, aur in ke ilawa rukna "anjaan jagah" hota hai.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Naam"><input className="input" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Shell depot Machike" /></Field>
          <Field label="Qisam"><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{Object.entries(KIND).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
          <Field label="Daira (meter)"><input className="input" type="number" min={50} max={5000} value={f.radius_m} onChange={(e) => setF({ ...f, radius_m: e.target.value })} /></Field>
          <Field label="Location (lat, lng)"><input className="input font-mono text-sm" value={coords} onChange={(e) => setCoords(e.target.value)} placeholder="31.5204, 74.3587" /></Field>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={`btn-secondary !py-1.5 text-sm ${picking ? "!bg-rose-100" : ""}`} onClick={() => setPicking(!picking)}>{picking ? "Naqshe par tap karein…" : "🗺 Naqshe par chunein"}</button>
          <button type="button" className="btn-secondary !py-1.5 text-sm" onClick={here}>📍 Meri location</button>
          {withLoc.length > 0 && <select className="input !w-auto !py-1.5 text-sm" value="" onChange={(e) => { const t = withLoc.find((x: any) => String(x.id) === e.target.value); if (t) setCoords(`${t.last_lat}, ${t.last_lng}`); }}>
            <option value="">Tanker ki location se…</option>{withLoc.map((t: any) => <option key={t.id} value={t.id}>{t.number}</option>)}</select>}
        </div>
        <p className="text-xs text-slate-500">Google Maps se: jagah par lambi tap → upar aane wale numbers (maslan 31.52, 74.35) copy kar ke yahan paste karein.</p>
        <button className="btn-primary" disabled={busy || !parsed || f.name.trim().length < 2}>Save · محفوظ</button>
      </form>
      <div className="card p-4">
        <h3 className="mb-2 font-semibold">Saved jagahen</h3>
        {!data.places.length ? <p className="text-sm text-slate-500">Abhi koi nahi.</p> : <ul className="divide-y divide-slate-100">{data.places.map((p: any) => (
          <li key={p.id} className="flex items-center gap-2 py-2 text-sm">
            <span className="flex-1"><b>{p.name}</b> <span className="text-xs text-slate-500">{KIND[p.kind]} · {p.radius_m} m</span></span>
            <a className="text-xs underline" target="_blank" rel="noreferrer" href={`https://maps.google.com/?q=${p.lat},${p.lng}`}>map</a>
            <button className="text-xs text-brand-700 underline" onClick={() => { setEditId(p.id); setF({ name: p.name, kind: p.kind, radius_m: String(p.radius_m) }); setCoords(`${p.lat}, ${p.lng}`); }}>badlein</button>
            <button className="text-xs text-rose-700 underline" disabled={busy} onClick={async () => { if (await askConfirm(`${p.name} hatayein?`)) run(() => api(`/tanker-places/${p.id}`, { method: "DELETE" }), "Hata di").then(reload); }}>hatayein</button>
          </li>))}</ul>}
      </div>
    </div>
  );
}

function Settings({ s, onSaved }: { s: any; onSaved: () => void }) {
  const [f, setF] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, String(v)])));
  const { run, busy } = useAction();
  const F = (k: string, label: string, hint?: string) => <Field label={label}><input className="input" type="number" value={f[k] ?? ""} onChange={(e) => setF({ ...f, [k]: e.target.value })} />{hint && <span className="text-[11px] text-slate-500">{hint}</span>}</Field>;
  return (
    <form className="card space-y-3 p-4" onSubmit={(e) => { e.preventDefault(); run(() => api("/tanker-settings", { method: "PUT", body: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Number(v)])) }), "Settings save").then(onSaved); }}>
      <h3 className="font-semibold">⚙️ Tanker tracking settings</h3>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {F("speed", "Speed hadd (km/h)", "Is se tez = over-speed alert")}
        {F("nightFrom", "Raat — se (ghanta 0–23)")}
        {F("nightTo", "Raat — tak (ghanta 0–23)", "Is waqt chalna = alert")}
        {F("stopMin", "Anjaan jagah rukna (min)", "Itni der = alert")}
        {F("etaNotify", "Client ko message (min pehle)", "ETA itna reh jaye to WhatsApp")}
        {F("lowBattery", "Battery kam (%)")}
        {F("idleDays", "Khaali tanker (din)")}
        {F("keepDays", "Location points rakhein (din)", "Is se purane points saaf; khulasa rehta hai")}
        {F("offRouteKm", "Raste se hatna (km)", "Aam raste se itna door = alert")}
        {F("lateFactor", "Der (% zyada)", "Aam waqt se itna % zyada = alert")}
        {F("idleMin", "Engine chalte khara (min)", "GPS device: itni der = alert")}
        {F("docsDays", "Kaghaz yaad-dehani (din pehle)")}
        {F("kmpl", "Diesel average (km / litre)", "Trip ki laagat ke liye")}
        {F("bhatta", "Driver bhatta (Rs / trip)", "Laagat mein judta hai")}
      </div>
      <label className="flex items-start gap-2 rounded-lg bg-sky-50 p-3 text-sm">
        <input type="checkbox" className="mt-1" checked={f.summary === "1"} onChange={(e) => setF({ ...f, summary: e.target.checked ? "1" : "0" })} />
        <span><b>📲 Shaam ka WhatsApp khulasa malik ko</b> — roz raat 8:40 ke qareeb: aaj ke trips, km, alerts, challan se kami, manzoori baqi kharche. Sirf us din jab koi tanker chala ho.</span>
      </label>
      <label className="flex items-start gap-2 rounded-lg bg-violet-50 p-3 text-sm">
        <input type="checkbox" className="mt-1" checked={f.autoTrip === "1"} onChange={(e) => setF({ ...f, autoTrip: e.target.checked ? "1" : "0" })} />
        <span><b>🤖 Khud trip (Traccar tankers)</b> — tanker kisi save ki hui jagah (depot / pump) se nikle aur koi trip na chal raha ho, to us jagah se uska <b>aksar wala trip</b> khud shuru ho jaye; aap ko notification aayegi. Ghalat ho to Cancel kar dein.
          <span className="block text-xs text-slate-500" lang="ur" dir="rtl">ٹینکر ڈپو سے نکلے تو ٹرپ خود شروع</span></span>
      </label>
      <button className="btn-primary" disabled={busy}>Save</button>
    </form>
  );
}

/** History: every past trip with filters (quick ranges, dates, tanker, driver, place, status, only flagged, search), totals,
 *  pages, Excel / print, and one tanker's whole day on one map. Tap a trip to see its route + replay on the map above. */
const ROUTE_COLORS = ["#7c3aed", "#0284c7", "#ea580c", "#059669", "#db2777", "#ca8a04"];
function History({ data, onOpen, onRepeat, busy }: { data: any; onOpen: (id: number) => void; onRepeat: (id: number) => void; busy: boolean }) {
  const [f, setF] = useState({ from: daysAgo(6), to: pkToday(), tanker: "", driver: "", place: "", status: "all", flagged: false, q: "" });
  const [page, setPage] = useState(1);
  const [typed, setTyped] = useState("");
  useEffect(() => { const id = setTimeout(() => { if (typed !== f.q) { setF((x) => ({ ...x, q: typed })); setPage(1); } }, 400); return () => clearTimeout(id); }, [typed]); // eslint-disable-line react-hooks/exhaustive-deps
  const [dayView, setDayView] = useState({ tanker: "", date: pkToday() });
  const qs = (size = 25, pg = page) => new URLSearchParams({ from: f.from, to: f.to, status: f.status, page: String(pg), size: String(size),
    ...(f.tanker ? { tanker: f.tanker } : {}), ...(f.driver ? { driver: f.driver } : {}), ...(f.place ? { place: f.place } : {}), ...(f.flagged ? { flagged: "1" } : {}), ...(f.q.trim() ? { q: f.q.trim() } : {}) }).toString();
  const { data: h } = useApi<any>(`/tanker-history?${qs()}`);
  const day = useApi<any>(dayView.tanker ? `/tanker-history/day?tanker=${encodeURIComponent(dayView.tanker)}&date=${dayView.date}` : null);
  const set = (x: Partial<typeof f>) => { setF({ ...f, ...x }); setPage(1); };
  const presets: [string, () => [string, string]][] = [["Aaj", () => [pkToday(), pkToday()]], ["Kal", () => [daysAgo(1), daysAgo(1)]], ["Pichle 7 din", () => [daysAgo(6), pkToday()]],
    ["Pichla hafta", () => { const d = new Date(Date.now() + 5 * 3600_000); const dow = (d.getUTCDay() + 6) % 7; return [daysAgo(dow + 7), daysAgo(dow + 1)]; }],
    ["Is mahine", () => [pkToday().slice(0, 8) + "01", pkToday()]],
    ["Pichla mahina", () => { const d = new Date(Date.now() + 5 * 3600_000); const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)); const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)); return [first.toISOString().slice(0, 10), last.toISOString().slice(0, 10)]; }]];
  const fetchAll = () => api<any>(`/tanker-history?${qs(5000, 1)}`).then((x) => x.rows as any[]);
  const cols: [string, (r: any) => string][] = [["Shuru", (r) => tm(r.began)], ["Tanker", (r) => r.tanker_no], ["Driver", (r) => r.driver_name ?? ""], ["Se", (r) => r.from_place ?? ""], ["Tak", (r) => r.to_place ?? ""],
    ["Status", (r) => (r.status === "arrived" ? (r.arrived_auto ? "Pohancha (khud)" : "Pohancha") : r.status === "cancelled" ? "Cancel" : r.status === "planned" ? "Shuru nahi" : "Chal raha")], ["Km", (r) => String(r.km)], ["Waqt", (r) => mins(r.minutes)],
    ["Ruka", (r) => mins(r.stop_min)], ["Depot", (r) => (r.depot_min ? mins(r.depot_min) : "")], ["Anjaan stop", (r) => String(r.unknown_stops)], ["Over-speed", (r) => String(r.overspeed)], ["Raat", (r) => String(r.night)], ["Tez tareen", (r) => (r.max_kmh ? `${r.max_kmh} km/h` : "")]];
  const excel = async () => {
    const rows = await fetchAll();
    const csv = [cols.map(([h]) => h), ...rows.map((r) => cols.map(([, g]) => g(r)))].map((l) => l.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" })); a.download = `tanker-history-${f.from}-${f.to}.csv`; a.click();
  };
  const print = async () => {
    const rows = await fetchAll();
    const esc = (x: string) => x.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));
    const w = window.open("", "_blank", "width=1100,height=800"); if (!w) return;
    w.document.write(`<!doctype html><meta charset=utf-8><title>Tanker history</title><style>body{font:12px system-ui;margin:16px}h1{font-size:16px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:8px}th,td{border:1px solid #ccc;padding:4px 6px;text-align:left}th{background:#f1f5f9}</style>
      <h1>Tanker history · ${esc(f.from)} → ${esc(f.to)}</h1><div>${h ? `${h.totals.trips} trips · ${h.totals.km} km · ${mins(h.totals.minutes)} · anjaan stops ${h.totals.unknown_stops} · over-speed ${h.totals.overspeed}` : ""}</div>
      <table><tr>${cols.map(([c]) => `<th>${esc(c)}</th>`).join("")}</tr>${rows.map((r) => `<tr>${cols.map(([, g]) => `<td>${esc(g(r))}</td>`).join("")}</tr>`).join("")}</table><script>onload=()=>setTimeout(()=>print(),200)<\/script>`);
    w.document.close();
  };
  const t = h?.totals;
  return (
    <div className="space-y-4">
      <div className="card space-y-3 p-4">
        <div className="flex flex-wrap gap-1.5">{presets.map(([l, fn]) => { const [a, b] = fn(); const on = f.from === a && f.to === b; return (
          <button key={l} type="button" onClick={() => set({ from: a, to: b })} className={`rounded-full px-3 py-1 text-xs font-semibold ${on ? "bg-slate-800 text-white" : "bg-slate-100 text-slate-600"}`}>{l}</button>); })}</div>
        <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Field label="Se"><input className="input" type="date" value={f.from} max={f.to} onChange={(e) => set({ from: e.target.value })} /></Field>
          <Field label="Tak"><input className="input" type="date" value={f.to} min={f.from} onChange={(e) => set({ to: e.target.value })} /></Field>
          <Field label="Tanker"><select className="input" value={f.tanker} onChange={(e) => set({ tanker: e.target.value })}><option value="">Sab</option>{(h?.tankers ?? []).map((x: string) => <option key={x}>{x}</option>)}</select></Field>
          <Field label="Driver"><select className="input" value={f.driver} onChange={(e) => set({ driver: e.target.value })}><option value="">Sab</option>{(h?.drivers ?? []).map((x: string) => <option key={x}>{x}</option>)}</select></Field>
          <Field label="Jagah"><select className="input" value={f.place} onChange={(e) => set({ place: e.target.value })}><option value="">Sab</option>{data.places.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
          <Field label="Status"><select className="input" value={f.status} onChange={(e) => set({ status: e.target.value })}><option value="all">Sab</option><option value="arrived">Pohancha</option><option value="cancelled">Cancel</option><option value="running">Chal raha</option></select></Field>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <input className="input !w-auto min-w-[14rem] flex-1" placeholder="Dhoondein: tanker, driver, jagah, client, note… · تلاش" value={typed} onChange={(e) => setTyped(e.target.value)} />
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.flagged} onChange={(e) => set({ flagged: e.target.checked })} /> Sirf jin mein alert aaya</label>
          <button type="button" className="btn-secondary !py-1.5 text-sm" onClick={excel}>📥 Excel</button>
          <button type="button" className="btn-secondary !py-1.5 text-sm" onClick={print}>🖨 Print / PDF</button>
        </div>
      </div>
      {t && <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">{([["Trips", t.trips], ["Kul km", num(t.km, 1)], ["Kul waqt", mins(t.minutes)], ["Ruka", mins(t.stop_min)], ["Anjaan stops", t.unknown_stops], ["Over-speed", t.overspeed], ["Raat ko", t.night]] as [string, any][]).map(([l, v]) => (
        <div key={l} className="rounded-xl border border-slate-200 bg-white px-3 py-2"><div className="text-xs text-slate-500">{l}</div><div className={`text-lg font-bold tabular-nums ${(l === "Anjaan stops" || l === "Over-speed" || l === "Raat ko") && Number(v) > 0 ? "text-rose-700" : ""}`}>{v}</div></div>))}</div>}
      <div className="card overflow-x-auto">
        {!h ? <Loading /> : !h.rows.length ? <p className="p-6 text-center text-sm text-slate-500">Is filter mein koi trip nahi.</p> : <table className="w-full text-sm">
          <thead><tr>{["Shuru", "Tanker / driver", "Kahan se → tak", "Status", "Km", "Waqt", "Depot", "Alerts", "Kami / munafa", ""].map((c) => <th key={c} className="th">{c}</th>)}</tr></thead>
          <tbody>{h.rows.map((r: any) => (
            <tr key={r.id} className="cursor-pointer hover:bg-slate-50" onClick={() => onOpen(r.id)}>
              <td className="td whitespace-nowrap text-xs">{tm(r.began)}</td>
              <td className="td"><b>{r.tanker_no}</b><div className="text-xs text-slate-500">{r.driver_name ?? "—"}</div></td>
              <td className="td text-xs">{r.from_place ?? "—"} → {r.to_place ?? "—"}{r.client_name ? <div className="text-slate-500">{r.client_name}</div> : null}</td>
              <td className="td text-xs">{r.status === "arrived" ? <span className="rounded-full bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-800">Pohancha{r.arrived_auto ? " (khud)" : ""}</span> : r.status === "cancelled" ? <span className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">Cancel</span> : r.status === "planned" ? <span className="rounded-full bg-sky-50 px-2 py-0.5 text-sky-700">Shuru nahi</span> : <span className="rounded-full bg-sky-100 px-2 py-0.5 text-sky-800">Chal raha</span>}</td>
              <td className="td text-right tabular-nums">{num(r.km, 1)}</td>
              <td className="td whitespace-nowrap text-xs">{mins(r.minutes)}<div className="text-slate-500">ruka {mins(r.stop_min)}</div></td>
              <td className="td text-xs">{r.depot_min ? mins(r.depot_min) : "—"}</td>
              <td className="td text-xs">{[r.unknown_stops ? `⏸×${r.unknown_stops}` : "", r.overspeed ? `🏎×${r.overspeed}` : "", r.night ? `🌙×${r.night}` : "", r.low_battery ? "🔋" : "", r.seal_mismatch ? "🔓" : ""].filter(Boolean).join(" ") || <span className="text-emerald-700">✓</span>}</td>
              <td className="td whitespace-nowrap text-xs">{r.loss_l != null && r.loss_l > 0 ? <div className="font-semibold text-rose-700">⛽ −{num(r.loss_l)} L</div> : null}{r.profit_rs != null ? <div className={r.profit_rs >= 0 ? "text-emerald-700" : "text-rose-700"}>💰 {pkrS(r.profit_rs)}</div> : r.cost_rs ? <div className="text-slate-500">laagat {pkrS(r.cost_rs)}</div> : "—"}</td>
              <td className="td whitespace-nowrap text-xs">{r.points ? <span className="text-brand-700 underline">Rasta →</span> : <span className="text-slate-400">{Number(r.km) > 0 ? "rasta mit gaya" : "—"}</span>}
                {r.status !== "running" && r.status !== "planned" && <button type="button" disabled={busy} title="Yahi trip dobara" className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-700 hover:bg-slate-200"
                  onClick={(e) => { e.stopPropagation(); onRepeat(r.id); }}>🔁 Dobara</button>}</td>
            </tr>))}</tbody></table>}
      </div>
      {h && h.pages > 1 && <div className="flex items-center justify-center gap-3 text-sm">
        <button className="btn-secondary !py-1" disabled={page <= 1} onClick={() => setPage(page - 1)}>← Pichla</button><span>Safha {h.page} / {h.pages}</span>
        <button className="btn-secondary !py-1" disabled={page >= h.pages} onClick={() => setPage(page + 1)}>Agla →</button></div>}
      <div className="card space-y-3 p-4">
        <h3 className="font-semibold">🗓 Ek tanker ka poora din · <Ur>ایک دن</Ur></h3>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Tanker"><select className="input" value={dayView.tanker} onChange={(e) => setDayView({ ...dayView, tanker: e.target.value })}><option value="">— chunein —</option>{(h?.tankers ?? []).map((x: string) => <option key={x}>{x}</option>)}</select></Field>
          <Field label="Din"><input className="input" type="date" value={dayView.date} max={pkToday()} onChange={(e) => setDayView({ ...dayView, date: e.target.value })} /></Field>
          {day.data && <span className="pb-2 text-sm text-slate-600">{day.data.trips.length} trip · {num(day.data.trips.reduce((a: number, x: any) => a + (Number(x.trip.km) || 0), 0), 1)} km</span>}
        </div>
        {dayView.tanker && (!day.data ? <Loading /> : !day.data.trips.length ? <p className="text-sm text-slate-500">Is din is tanker ka koi trip nahi.</p> : <>
          <Suspense fallback={<div className="h-80 rounded-xl bg-slate-100" />}><TankerMap trips={[]} className="h-80 sm:h-96" places={data.places}
            routes={day.data.trips.map((x: any, i: number) => ({ points: x.points, stops: x.stops, color: ROUTE_COLORS[i % ROUTE_COLORS.length], label: `${i + 1}. ${hm(x.trip.started_at ?? x.trip.created_at)}` }))} /></Suspense>
          <ul className="space-y-1 text-sm">{day.data.trips.map((x: any, i: number) => (
            <li key={x.trip.id} className="flex flex-wrap items-center gap-2"><span className="h-3 w-3 rounded-full" style={{ background: ROUTE_COLORS[i % ROUTE_COLORS.length] }} />
              <b>{hm(x.trip.started_at ?? x.trip.created_at)}</b> {x.trip.from_place ?? "—"} → {x.trip.to_place ?? "—"} · {num(x.trip.km, 1)} km · {dur(x.trip.started_at ?? x.trip.created_at, x.trip.arrived_at ?? x.trip.last_at)}
              {x.stops.some((s: any) => !s.place_id) && <span className="text-xs font-semibold text-rose-700">⏸ anjaan stop</span>}
              {!x.points.length && <span className="text-xs text-slate-500">(rasta mit gaya — {data.settings.keepDays} din se purana)</span>}
              <button className="text-xs text-brand-700 underline" onClick={() => onOpen(x.trip.id)}>replay</button></li>))}</ul>
        </>)}
      </div>
    </div>
  );
}

/** Report: per tanker, driver scorecard, day by day, idle tankers. */
function Report({ places, onChange }: { places: any[]; onChange: () => void }) {
  const [from, setFrom] = useState(daysAgo(29)), [to, setTo] = useState(pkToday());
  const { data } = useApi<any>(`/tanker-report?from=${from}&to=${to}`);
  const Table = ({ rows, first, extra }: { rows: any[]; first: string; extra?: (r: any) => React.ReactNode }) => (
    <div className="overflow-x-auto"><table className="w-full text-sm">
      <thead><tr><th className="th">{first}</th><th className="th text-right">Trips</th><th className="th text-right">Km</th><th className="th text-right">Chala</th><th className="th text-right">Ruka</th><th className="th text-right">Avg km/h</th><th className="th text-right">Tez tareen</th><th className="th text-right">🏎</th><th className="th text-right">🌙</th><th className="th text-right">⏸ anjaan</th><th className="th text-right">↪️</th><th className="th text-right">⛽ Kami</th><th className="th text-right">Laagat</th><th className="th text-right">Munafa</th>{extra && <th className="th text-right">Score</th>}</tr></thead>
      <tbody>{rows.map((r: any) => (<tr key={r.name ?? r.day}><td className="td font-semibold">{r.day ?? r.name}</td><td className="td text-right">{r.trips}</td><td className="td text-right">{num(r.km, 1)}</td>
        <td className="td text-right">{mins(r.drive_min)}</td><td className="td text-right">{mins(r.stop_min)}</td><td className="td text-right">{r.avg_kmh ?? "—"}</td><td className="td text-right">{r.max_speed || "—"}</td>
        <td className={`td text-right ${r.overspeed ? "font-semibold text-rose-700" : ""}`}>{r.overspeed}</td><td className={`td text-right ${r.night ? "font-semibold text-rose-700" : ""}`}>{r.night}</td><td className={`td text-right ${r.unknown_stops ? "font-semibold text-rose-700" : ""}`}>{r.unknown_stops}</td>
        <td className={`td text-right ${r.off_route ? "font-semibold text-rose-700" : ""}`}>{r.off_route ?? 0}</td>
        <td className={`td whitespace-nowrap text-right ${r.loss_l > 0 ? "font-semibold text-rose-700" : ""}`}>{r.loss_l ? <>{num(r.loss_l)} L{r.loss_rs ? <div className="text-[11px]">{pkrS(r.loss_rs)}</div> : null}</> : "—"}</td>
        <td className="td whitespace-nowrap text-right">{r.cost_rs ? pkrS(r.cost_rs) : "—"}</td>
        <td className={`td whitespace-nowrap text-right ${r.fare_rs ? (r.profit_rs >= 0 ? "text-emerald-700" : "text-rose-700") : ""}`}>{r.fare_rs ? pkrS(r.profit_rs) : "—"}</td>
        {extra && <td className="td text-right">{extra(r)}</td>}</tr>))}</tbody>
    </table></div>);
  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-end gap-3 p-3"><Field label="Se"><input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field><Field label="Tak"><input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        {data && <span className="pb-2 text-sm text-slate-600">Kul: <b>{data.totals.trips ?? 0}</b> trips · <b>{num(data.totals.km ?? 0, 1)}</b> km</span>}</div>
      {!data ? <Loading /> : <>
        <div className="card p-4"><h3 className="mb-2 font-semibold">🚚 Tanker report</h3>{data.tankers.length ? <Table rows={data.tankers} first="Tanker" /> : <p className="text-sm text-slate-500">Is muddat mein koi trip nahi.</p>}</div>
        <div className="card p-4"><h3 className="mb-2 font-semibold">👤 Driver scorecard</h3><p className="mb-2 text-xs text-slate-500">Score 100 se shuru: har over-speed −5, raat ko chalna −5, raste se hatna −5, anjaan stop −10.</p>
          {data.drivers.length ? <Table rows={data.drivers} first="Driver" extra={(r) => <b className={r.score >= 80 ? "text-emerald-700" : r.score >= 60 ? "text-amber-700" : "text-rose-700"}>{r.score}</b>} /> : <p className="text-sm text-slate-500">—</p>}</div>
        <div className="card p-4"><h3 className="mb-2 font-semibold">📅 Din ba din</h3>{data.days.length ? <Table rows={data.days} first="Din" /> : <p className="text-sm text-slate-500">—</p>}</div>
        <Hotspots places={places} onChange={onChange} />
        <div className="card p-4"><h3 className="mb-2 font-semibold">😴 Khaali tankers</h3>{data.idle.length ? <ul className="text-sm">{data.idle.map((x: any) => <li key={x.id}><b>{x.number}</b> — {x.idle_days != null ? `${x.idle_days} din se koi trip nahi` : "kabhi trip nahi"}</li>)}</ul> : <p className="text-sm text-slate-500">Sab tankers kaam par hain.</p>}</div>
      </>}
    </div>
  );
}

function NewTrip({ data, onClose, onDone }: { data: any; onClose: () => void; onDone: (r: any) => void }) {
  const [f, setF] = useState({ tanker_id: "", tanker_no: "", driver_id: "", driver_name: "", driver_phone: "", from_place_id: "", from_place: "", to_place_id: "", to_place: "", client_name: "", client_phone: "", product: "", litres: "", note: "", fare: "" });
  const [drops, setDrops] = useState<Drop[]>([]);
  const { run, busy } = useAction();
  const pickTanker = (id: string) => {
    const tk = data.tankers.find((x: any) => String(x.id) === id);
    setF({ ...f, tanker_id: id, ...(tk?.driver_id ? { driver_id: String(tk.driver_id), driver_name: "", driver_phone: tk.driver_phone ?? "" } : {}) });
  };
  const pickDriver = (id: string) => { const d = data.drivers.find((x: any) => String(x.id) === id); setF({ ...f, driver_id: id, driver_phone: d?.phone ?? f.driver_phone }); };
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await run(() => api("/tanker-trips", { body: {
      tanker_id: f.tanker_id ? Number(f.tanker_id) : null, tanker_no: f.tanker_id ? null : f.tanker_no, driver_id: f.driver_id ? Number(f.driver_id) : null,
      driver_name: f.driver_id ? null : f.driver_name || null, driver_phone: f.driver_phone || null,
      from_place_id: f.from_place_id ? Number(f.from_place_id) : null, from_place: f.from_place_id ? null : f.from_place || null,
      to_place_id: f.to_place_id ? Number(f.to_place_id) : null, to_place: f.to_place_id ? null : f.to_place || null,
      client_name: f.client_name || null, client_phone: f.client_phone || null,
      product: f.product || null, litres: Number(f.litres) > 0 ? Number(f.litres) : null, note: f.note || null,
      fare: Number(f.fare) > 0 ? Number(f.fare) : null, drops: dropsBody(drops) } }), "Trip ban gaya");
    if (r) onDone(r);
  };
  const placeSel = (k: "from" | "to") => (
    <select className="input" value={(f as any)[`${k}_place_id`]} onChange={(e) => setF({ ...f, [`${k}_place_id`]: e.target.value })}>
      <option value="">— Likhein (saved nahi) —</option>{data.places.map((p: any) => <option key={p.id} value={p.id}>{KIND[p.kind]?.split(" ")[0]} {p.name}</option>)}</select>);
  return (
    <Modal open onClose={onClose} title="Naya trip · نیا ٹرپ">
      <form onSubmit={save} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Tanker · ٹینکر"><select className="input" value={f.tanker_id} onChange={(e) => pickTanker(e.target.value)}>
            <option value="">— Doosra (number likhein) —</option>{data.tankers.map((t: any) => <option key={t.id} value={t.id} disabled={t.on_trip > 0}>{t.number}{t.on_trip ? " — trip chal raha hai" : t.tracker_code ? " · 📱" : ""}</option>)}</select></Field>
          {!f.tanker_id && <Field label="Tanker number"><input className="input uppercase" required value={f.tanker_no} onChange={(e) => setF({ ...f, tanker_no: e.target.value })} placeholder="TLR-5820" /></Field>}
          <Field label="Driver · ڈرائیور"><select className="input" value={f.driver_id} onChange={(e) => pickDriver(e.target.value)}>
            <option value="">— Doosra (naam likhein) —</option>{data.drivers.map((d: any) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></Field>
          {!f.driver_id && <Field label="Driver ka naam"><input className="input" value={f.driver_name} onChange={(e) => setF({ ...f, driver_name: e.target.value })} /></Field>}
          <Field label="Driver ka phone (WhatsApp)"><input className="input" inputMode="tel" value={f.driver_phone} onChange={(e) => setF({ ...f, driver_phone: e.target.value })} placeholder="03xx xxxxxxx" /></Field>
          <Field label="Kahan se · سے">{placeSel("from")}{!f.from_place_id && <input className="input mt-1" value={f.from_place} onChange={(e) => setF({ ...f, from_place: e.target.value })} placeholder="Shell depot Machike" />}</Field>
          <Field label="Kahan tak · تک">{placeSel("to")}{!f.to_place_id && <input className="input mt-1" value={f.to_place} onChange={(e) => setF({ ...f, to_place: e.target.value })} placeholder="Apna pump / client" />}</Field>
          <Field label="Tel (optional)"><select className="input" value={f.product} onChange={(e) => setF({ ...f, product: e.target.value })}><option value="">—</option>{activeProducts.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select></Field>
          <Field label="Litre (optional)"><input className="input" type="number" min={0} value={f.litres} onChange={(e) => setF({ ...f, litres: e.target.value })} /></Field>
          <Field label="Client ka naam (optional)"><input className="input" value={f.client_name} onChange={(e) => setF({ ...f, client_name: e.target.value })} /></Field>
          <Field label="Client ka phone (optional)"><input className="input" inputMode="tel" value={f.client_phone} onChange={(e) => setF({ ...f, client_phone: e.target.value })} placeholder="03xx xxxxxxx" /></Field>
        </div>
        <p className="text-xs text-slate-500">"Kahan tak" saved jagah ho to ETA dikhta hai aur daire mein aate hi trip <b>khud</b> band hota hai. Client ka phone ho to us ko live link aur "{data.settings.etaNotify} min mein pohanch raha hai" WhatsApp jata hai.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Kiraya Rs (optional — munafa ke liye)"><input className="input" type="number" min={0} value={f.fare} onChange={(e) => setF({ ...f, fare: e.target.value })} /></Field>
          <Field label="Note (optional)"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        </div>
        <DropsEditor value={drops} onChange={setDrops} places={data.places} />
        <div className="flex justify-end gap-2 border-t border-slate-100 pt-3"><button type="button" className="btn-secondary" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={busy}>Trip banayein → links</button></div>
      </form>
    </Modal>
  );
}

/** The driver's link: copy it or send it on WhatsApp. */
function LinkBox({ trip, onClose }: { trip: any; onClose: () => void }) {
  const toast = useToast();
  const url = linkOf(trip.link_token);
  const phone = String(trip.driver_phone ?? "").replace(/\D/g, "").replace(/^0/, "92");
  const msg = `Assalam o alaikum ${trip.driver_name ?? ""}. Tanker ${trip.tanker_no}${trip.to_place ? ` — ${trip.to_place}` : ""}. Yeh link kholein aur "Trip shuru" dabayein, aur safar mein page khula rakhein:\n${url}`;
  return (
    <Modal open onClose={onClose} title="Links · لنک">
      <p className="text-sm text-slate-600">Yeh link driver ko bhejein. Woh phone par khol kar <b>Trip shuru</b> dabaye — login ki zaroorat nahi. Safar mein page khula aur location on rahe.</p>
      <div className="mt-3 break-all rounded-lg bg-slate-50 p-3 font-mono text-xs">{url}</div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button className="btn-secondary" onClick={() => { navigator.clipboard?.writeText(url).then(() => toast("ok", "Link copy ho gaya"), () => toast("err", "Copy nahi hua — haath se copy karein")); }}>📋 Copy</button>
        <a className="btn-primary !bg-emerald-600" target="_blank" rel="noreferrer" href={`https://wa.me/${phone}?text=${encodeURIComponent(msg)}`}>WhatsApp par bhejein</a>
      </div>
      <p className="mt-3 text-xs text-slate-500">Link sirf isi trip ka hai. Trip band hone ke baad yeh kaam nahi karta.</p>
      {trip.client_link_token && (() => { const cu = clientLinkOf(trip.client_link_token); const cp = String(trip.client_phone ?? "").replace(/\D/g, "").replace(/^0/, "92"); return (
        <div className="mt-4 border-t border-slate-100 pt-3">
          <div className="font-semibold">📲 Client ka live link</div>
          <p className="text-sm text-slate-600">Client yahan apna tanker naqshe par aur ETA dekh sakta hai (login nahi).</p>
          <div className="mt-2 break-all rounded-lg bg-slate-50 p-3 font-mono text-xs">{cu}</div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button className="btn-secondary" onClick={() => navigator.clipboard?.writeText(cu).then(() => toast("ok", "Link copy ho gaya"), () => toast("err", "Copy nahi hua"))}>📋 Copy</button>
            <a className="btn-primary !bg-emerald-600" target="_blank" rel="noreferrer" href={`https://wa.me/${cp}?text=${encodeURIComponent(`Aap ka tanker ${trip.tanker_no} raste mein hai. Live dekhein: ${cu}`)}`}>Client ko WhatsApp</a>
          </div>
        </div>); })()}
    </Modal>
  );
}

/** Background tracking with the free Traccar Client app: each tanker gets a device code, set once on the driver's phone. */
function TraccarSetup({ tankers, onChange }: { tankers: any[]; onChange: () => void }) {
  const { run, busy } = useAction();
  const toast = useToast();
  const server = `${window.location.origin}/api/traccar`;
  const copy = (v: string) => navigator.clipboard?.writeText(v).then(() => toast("ok", "Copy ho gaya"), () => toast("err", "Copy nahi hua"));
  const make = (id: number, renew = false) => run(() => api(`/tankers/${id}/tracker-code`, { body: renew ? { renew: true } : {} }), renew ? "Naya code — app mein bhi badlein" : "Code ban gaya").then(onChange);
  const seen = (s?: string | null) => { if (!s) return <span className="text-slate-400">abhi tak nahi</span>; const m = Math.round((Date.now() - Date.parse(s)) / 60_000);
    return <span className={m <= 30 ? "font-semibold text-emerald-700" : "text-slate-600"}>{m < 1 ? "abhi" : m < 60 ? `${m} min pehle` : m < 1440 ? `${Math.floor(m / 60)} ghante pehle` : `${Math.floor(m / 1440)} din pehle`}</span>; };
  const msg = (t: any) => `Tanker ${t.number} — Traccar Client app:\n1) Play Store se "Traccar Client" install karein\n2) Server URL: ${server}\n3) Device identifier: ${t.tracker_code}\n4) Frequency: 60 · Location accuracy: High\n5) Service status ON karein, location "Allow all the time" aur battery saver se bahar rakhein.`;
  return (
    <details className="card p-4">
      <summary className="cursor-pointer list-none font-semibold">📱 Traccar app — background tracking (phone lock / app band ho tab bhi) <span className="text-xs font-normal text-brand-700">(kholein)</span></summary>
      <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm text-slate-700">
        <li>Driver ke phone par <b>Traccar Client</b> app install karein (Play Store / App Store — muft).</li>
        <li>App mein <b>Server URL</b>: <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">{server}</code> <button type="button" className="text-xs text-brand-700 underline" onClick={() => copy(server)}>copy</button></li>
        <li><b>Device identifier</b>: neeche us tanker ka code. <b>Frequency</b> 60, <b>Location accuracy</b> High.</li>
        <li><b>Service status</b> ON. Phone mein location <b>"Allow all the time"</b> aur app ko battery saver se bahar rakhein.</li>
        <li>Bas. Jab us tanker ka trip bana ho, location khud us trip par aati hai — phone lock ho tab bhi. Trip na ho to sirf "app juda hai" dikhta hai.</li>
      </ol>
      {!tankers.length ? <p className="mt-3 text-sm text-slate-500">Abhi koi tanker register nahi — upar "🚚 Tanker aur driver" mein add karein, phir yahan code banayein.</p> : (
        <div className="mt-3 overflow-x-auto"><table className="w-full text-sm">
          <thead><tr><th className="th">Tanker</th><th className="th">Device code</th><th className="th">Aakhri signal</th><th className="th" /></tr></thead>
          <tbody>{tankers.map((t: any) => (
            <tr key={t.id}><td className="td font-semibold">🚚 {t.number}</td>
              <td className="td">{t.tracker_code ? <span className="font-mono font-bold tracking-wider">{t.tracker_code}</span> : <span className="text-slate-400">—</span>}</td>
              <td className="td text-xs">{t.tracker_code ? seen(t.tracker_seen) : ""}</td>
              <td className="td text-right"><div className="flex flex-wrap justify-end gap-1.5">
                {t.tracker_code ? <>
                  <button className="btn-secondary !py-1 text-xs" onClick={() => copy(t.tracker_code)}>📋 Code</button>
                  <a className="btn-secondary !py-1 text-xs" target="_blank" rel="noreferrer" href={`https://wa.me/${String(t.driver_phone ?? "").replace(/\D/g, "").replace(/^0/, "92")}?text=${encodeURIComponent(msg(t))}`}>WhatsApp tarika</a>
                  <button className="btn-secondary !py-1 text-xs" disabled={busy} onClick={async () => { if (await askConfirm("Naya code? Purana code band ho jayega — app mein bhi naya code daalna hoga.")) make(t.id, true); }}>↻ Naya</button>
                </> : <button className="btn-primary !py-1 text-xs" disabled={busy} onClick={() => make(t.id)}>Code banayein</button>}
              </div></td></tr>))}
          </tbody></table></div>)}
    </details>
  );
}

/** A fixed GPS tracker wired into the tanker (runs on the vehicle battery — the driver can't switch it off). It sends to
 *  the same /api/traccar endpoint with its IMEI. Any tracker that speaks the OsmAnd HTTP protocol works directly; any
 *  other tracker works through a Traccar Server that forwards positions here. */
function DeviceSetup({ tankers, onChange }: { tankers: any[]; onChange: () => void }) {
  const { run, busy } = useAction();
  const toast = useToast();
  const [ed, setEd] = useState<Record<number, string>>({});
  const server = `${window.location.origin}/api/traccar`;
  const copy = (v: string) => navigator.clipboard?.writeText(v).then(() => toast("ok", "Copy ho gaya"), () => toast("err", "Copy nahi hua"));
  const bind = (id: number, imei: string) => run(() => api(`/tankers/${id}/device-imei`, { body: { imei } }), imei ? "Device jur gaya" : "Device hata diya").then((r) => { if (r) { setEd((x) => ({ ...x, [id]: "" })); onChange(); } });
  const seen = (s?: string | null) => { if (!s) return <span className="text-slate-400">abhi tak nahi</span>; const m = Math.round((Date.now() - Date.parse(s)) / 60_000);
    return <span className={m <= 10 ? "font-semibold text-emerald-700" : m <= 60 ? "text-amber-700" : "text-rose-700"}>{m < 1 ? "abhi" : m < 60 ? `${m} min pehle` : m < 1440 ? `${Math.floor(m / 60)} ghante pehle` : `${Math.floor(m / 1440)} din pehle`}</span>; };
  const fitted = tankers.filter((t) => t.device_imei).length;
  const State = ({ t }: { t: any }) => <div className="space-y-0.5">
    <div>📡 {seen(t.tracker_seen)}</div>
    {t.power != null && <div className={t.power ? "text-emerald-700" : "font-semibold text-rose-700"}>🔌 {t.power ? "Power theek" : "Taar kati!"}</div>}
    {t.ignition != null && <div>🔑 Engine {t.ignition ? "on" : "off"}</div>}
    {t.battery != null && <div>🔋 {Math.round(t.battery)}%</div>}
  </div>;
  const Code = ({ v }: { v: string }) => <><code className="break-all rounded bg-slate-100 px-1.5 py-0.5 text-xs">{v}</code> <button type="button" className="text-xs text-brand-700 underline" onClick={() => copy(v)}>copy</button></>;
  return (
    <details className="card p-4">
      <summary className="cursor-pointer list-none font-semibold">🛰 Pakka GPS device — gaadi mein fit (driver band nahi kar sakta) <span className="text-xs font-normal text-brand-700">{fitted ? `(${fitted} tanker jure hue)` : "(kholein)"}</span></summary>
      <div className="mt-3 grid gap-4 lg:grid-cols-2">
        <div className="space-y-3 text-sm text-slate-700">
          <p className="rounded-lg bg-indigo-50 p-3 text-indigo-900">Phone ke bajaye gaadi mein chhota GPS device. <b>Gaadi ki battery</b> se chalta hai, chhupi jagah lagta hai — driver na band kar sakta hai na phone ki tarah ghar chhor sakta hai. Taar kaati jaye to foran <b>🔌 alert</b>.</p>
          <div><div className="mb-1 font-semibold">1 · Device kaun sa?</div>
            <ul className="list-disc space-y-0.5 pl-5">
              <li><b>4G</b> GPS tracker (2G band ho raha hai) jis mein <b>SIM</b> lagti ho aur <b>backup battery</b> ho.</li>
              <li>Device ki setting mein <b>"OsmAnd"</b> ya <b>HTTP server URL</b> ka option ho — woh seedha chalega.</li>
              <li>Koi aur protocol (GT06, Teltonika waghera) ho to <b>Traccar Server</b> ke zariye chalega (neeche "Advanced").</li>
              <li>Behtar: <b>ignition</b> taar + <b>SOS button</b> wala model.</li>
            </ul></div>
          <div><div className="mb-1 font-semibold">2 · Fitting (mechanic / fitter)</div>
            <ul className="list-disc space-y-0.5 pl-5">
              <li>Laal taar → battery (+12/24V), kaali → body (−), peeli → <b>ignition</b> (chabi wali taar).</li>
              <li>Dashboard ke andar ya chhupi jagah, upar se aasmaan "dekhe" (GPS ke liye plastic ke neeche theek, lohe ke neeche nahi).</li>
            </ul></div>
          <div><div className="mb-1 font-semibold">3 · Device mein server set karein</div>
            <ul className="space-y-1 pl-1">
              <li>Server / URL: <Code v={server} /></li>
              <li>Protocol: <b>OsmAnd</b> (HTTP) · Port: <b>443</b> (https)</li>
              <li>Interval: chalte waqt <b>30–60 sec</b>, khara ho to 5 min</li>
              <li className="text-xs text-slate-500">Zyada tar devices SMS command se set hote hain — seller se "server URL set karne ka SMS" poochein.</li>
            </ul></div>
          <div><div className="mb-1 font-semibold">4 · Yahan jorein</div><p>Device ke dabbe / sticker par <b>IMEI</b> (15 adad) likha hota hai — neeche us tanker ke saamne likh kar <b>Jorein</b>. Signal "abhi" hara ho jaye to tayyar.</p></div>
          <details className="rounded-lg bg-slate-50 p-3 text-xs"><summary className="cursor-pointer font-semibold">⚙️ Advanced — Traccar Server se (koi bhi device)</summary>
            <p className="mt-2">Agar device OsmAnd nahi bolta: Traccar Server (muft) lagayein, device wahan add karein, aur <code>traccar.xml</code> mein positions yahan bhejein:</p>
            <pre className="mt-2 overflow-x-auto rounded bg-white p-2 text-[11px]">{`<entry key='forward.enable'>true</entry>
<entry key='forward.json'>true</entry>
<entry key='forward.url'>${server}</entry>`}</pre>
            <p className="mt-1">Device ka <b>uniqueId</b> (IMEI) wahi rakhein jo yahan jora hai. Ignition, power, SOS bhi saath aate hain.</p></details>
        </div>
        <div className="order-first lg:order-none">
          {!tankers.length ? <p className="text-sm text-slate-500">Abhi koi tanker register nahi — upar "🚚 Tanker aur driver" mein add karein.</p> : (
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <thead><tr><th className="th">Tanker</th><th className="th">Device IMEI</th><th className="th hidden sm:table-cell">Haal</th></tr></thead>
              <tbody>{tankers.map((t: any) => (
                <tr key={t.id} className="align-top">
                  <td className="td whitespace-nowrap font-semibold">🚚 {t.number}</td>
                  <td className="td">{t.device_imei ? <><div className="flex flex-wrap items-center gap-2"><span className="font-mono text-xs font-bold">{t.device_imei}</span>
                      <button className="text-xs text-rose-700 underline" disabled={busy} onClick={async () => { if (await askConfirm(`${t.number} se device hatayein? Us ki location aani band ho jayegi.`)) bind(t.id, ""); }}>hatayein</button></div><div className="mt-1 text-xs sm:hidden"><State t={t} /></div></>
                    : <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); bind(t.id, (ed[t.id] ?? "").trim()); }}>
                        <input className="input !w-28 !py-1 font-mono text-xs sm:!w-40" inputMode="numeric" placeholder="IMEI (15 adad)" aria-label={`${t.number} IMEI`} value={ed[t.id] ?? ""} onChange={(e) => setEd({ ...ed, [t.id]: e.target.value })} />
                        <button className="btn-primary !px-2 !py-1 text-xs" disabled={busy || (ed[t.id] ?? "").trim().length < 6}>Jorein</button></form>}</td>
                  <td className="td hidden text-xs sm:table-cell">{t.device_imei ? <State t={t} /> : <span className="text-slate-400">—</span>}</td>
                </tr>))}</tbody></table></div>)}
          <p className="mt-2 text-xs text-slate-500">Ek tanker par phone app aur device dono ho sakte hain; location dono se ek hi trip par jati hai. <span lang="ur" dir="rtl" className="font-urdu">گاڑی میں GPS</span></p>
        </div>
      </div>
    </details>
  );
}

/** Tankers and drivers on file (the same register as Wholesale → Fleet), so a pump with only Tanker tracking can add
 *  them too. A tanker on file can get a Traccar code or a GPS device, and its driver fills in new trips by himself. */
function FleetSetup({ tankers, drivers, onChange }: { tankers: any[]; drivers: any[]; onChange: () => void }) {
  const { run, busy } = useAction();
  const [t, setT] = useState({ number: "", capacity_l: "", driver_id: "" });
  const [d, setD] = useState({ name: "", phone: "" });
  const [openT, setOpenT] = useState<number | null>(null);
  const addTanker = async (e: React.FormEvent) => { e.preventDefault();
    if (await run(() => api("/tanker-fleet/tankers", { body: { number: t.number, capacity_l: Number(t.capacity_l) > 0 ? Number(t.capacity_l) : null, driver_id: t.driver_id ? Number(t.driver_id) : null } }), "Tanker add ho gaya")) { setT({ number: "", capacity_l: "", driver_id: "" }); onChange(); } };
  const addDriver = async (e: React.FormEvent) => { e.preventDefault();
    if (await run(() => api("/tanker-fleet/drivers", { body: { name: d.name, phone: d.phone || null } }), "Driver add ho gaya")) { setD({ name: "", phone: "" }); onChange(); } };
  const patchT = (id: number, body: any, msg: string) => run(() => api(`/tanker-fleet/tankers/${id}`, { method: "PATCH", body }), msg).then(onChange);
  const patchD = (id: number, body: any, msg: string) => run(() => api(`/tanker-fleet/drivers/${id}`, { method: "PATCH", body }), msg).then(onChange);
  return (
    <div className="card space-y-4 p-4">
      <div><h3 className="font-semibold">🚚 Tanker aur driver · <Ur>ٹینکر اور ڈرائیور</Ur></h3>
        <p className="text-xs text-slate-500">Apne tanker aur driver yahan ek dafa add karein. Phir naya trip banate waqt sirf chunna parta hai, aur tanker par 📱 Traccar app ya 🛰 GPS device lag sakta hai.</p></div>
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-500">TANKERS ({tankers.length})</div>
          {tankers.length ? <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">{tankers.map((x: any) => (
            <li key={x.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
              <b className="min-w-[6rem]">🚚 {x.number}</b>
              <span className="text-xs text-slate-500">{x.capacity_l ? `${num(x.capacity_l)} L` : ""}</span>
              <button type="button" className="text-xs text-brand-700 underline" onClick={() => setOpenT(openT === x.id ? null : x.id)}>📄 kaghaz{[x.fitness_expiry, x.permit_expiry, x.insurance_expiry].some((d) => d && daysLeft(d) <= 15) ? " ⚠️" : ""}</button>
              <select className="input ml-auto !w-auto !py-1 text-xs" aria-label={`${x.number} driver`} value={x.driver_id ?? ""} disabled={busy}
                onChange={(e) => patchT(x.id, { driver_id: e.target.value ? Number(e.target.value) : null }, "Driver badal gaya")}>
                <option value="">— driver nahi —</option>{drivers.map((y: any) => <option key={y.id} value={y.id}>{y.name}</option>)}</select>
              <button className="text-xs text-rose-700 underline" disabled={busy} onClick={async () => { if (await askConfirm(`${x.number} list se hatayein? (Purane trips mehfooz rahenge)`)) patchT(x.id, { active: false }, "Tanker hata diya"); }}>hatayein</button>
              {openT === x.id && <div className="grid w-full gap-2 rounded-lg bg-slate-50 p-2 sm:grid-cols-2">
                {([["fitness_expiry", "Fitness khatam"], ["permit_expiry", "Route permit khatam"], ["insurance_expiry", "Insurance khatam"]] as const).map(([k, l]) => (
                  <Field key={k} label={l}><input className="input !py-1 text-xs" type="date" defaultValue={x[k] ?? ""} onBlur={(e) => { if ((e.target.value || null) !== (x[k] ?? null)) patchT(x.id, { [k]: e.target.value || null }, "Save"); }} />
                    {x[k] && <span className={`text-[11px] ${daysLeft(x[k]) < 0 ? "font-semibold text-rose-700" : daysLeft(x[k]) <= 15 ? "text-amber-700" : "text-slate-500"}`}>{daysLeft(x[k]) < 0 ? "khatam ho chuka" : `${daysLeft(x[k])} din baqi`}</span>}</Field>))}
                <Field label="Diesel average (km/L)"><input className="input !py-1 text-xs" type="number" step="0.1" min={0.5} defaultValue={x.kmpl ?? ""} placeholder="setting wala" onBlur={(e) => { const v = e.target.value ? Number(e.target.value) : null; if (v !== (x.kmpl ?? null)) patchT(x.id, { kmpl: v }, "Save"); }} /></Field>
                <p className="text-[11px] text-slate-500 sm:col-span-2">Khatam hone se pehle subah alert aata hai. Kul track: {num(x.km_total ?? 0)} km.</p>
              </div>}
            </li>))}</ul> : <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-500">Abhi koi tanker nahi.</p>}
          <form onSubmit={addTanker} className="mt-2 flex flex-wrap items-end gap-2">
            <Field label="Tanker number"><input className="input !w-32 uppercase" required minLength={2} value={t.number} onChange={(e) => setT({ ...t, number: e.target.value })} placeholder="TLR-5820" /></Field>
            <Field label="Capacity (L)"><input className="input !w-28" type="number" min={0} value={t.capacity_l} onChange={(e) => setT({ ...t, capacity_l: e.target.value })} placeholder="25000" /></Field>
            <Field label="Driver"><select className="input !w-auto" value={t.driver_id} onChange={(e) => setT({ ...t, driver_id: e.target.value })}><option value="">—</option>{drivers.map((y: any) => <option key={y.id} value={y.id}>{y.name}</option>)}</select></Field>
            <button className="btn-primary" disabled={busy || t.number.trim().length < 2}>＋ Tanker</button>
          </form>
        </div>
        <div>
          <div className="mb-1 text-xs font-semibold text-slate-500">DRIVERS ({drivers.length})</div>
          {drivers.length ? <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">{drivers.map((y: any) => (
            <li key={y.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <b className="flex-1">👤 {y.name}</b>
              {y.phone ? <a className="text-xs text-slate-600 underline" href={`tel:${y.phone}`}>{y.phone}</a> : <span className="text-xs text-slate-400">phone nahi</span>}
              <label className="flex items-center gap-1 text-[11px] text-slate-500">License<input className={`input !w-32 !py-0.5 text-xs ${y.licence_expiry && daysLeft(y.licence_expiry) <= 15 ? "!border-rose-400" : ""}`} type="date" aria-label={`${y.name} license`} defaultValue={y.licence_expiry ?? ""}
                onBlur={(e) => { if ((e.target.value || null) !== (y.licence_expiry ?? null)) patchD(y.id, { licence_expiry: e.target.value || null }, "Save"); }} /></label>
              <button className="text-xs text-rose-700 underline" disabled={busy} onClick={async () => { if (await askConfirm(`${y.name} ko list se hatayein?`)) patchD(y.id, { active: false }, "Driver hata diya"); }}>hatayein</button>
            </li>))}</ul> : <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-500">Abhi koi driver nahi.</p>}
          <form onSubmit={addDriver} className="mt-2 flex flex-wrap items-end gap-2">
            <Field label="Naam"><input className="input !w-40" required minLength={2} value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} /></Field>
            <Field label="Phone (WhatsApp)"><input className="input !w-36" inputMode="tel" value={d.phone} onChange={(e) => setD({ ...d, phone: e.target.value })} placeholder="03xx xxxxxxx" /></Field>
            <button className="btn-primary" disabled={busy || d.name.trim().length < 2}>＋ Driver</button>
          </form>
        </div>
      </div>
    </div>
  );
}
