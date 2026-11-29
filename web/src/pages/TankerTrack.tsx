/**
 * Tanker tracking (manager / CEO): every running tanker on a map, its route, last seen, speed and km.
 * A trip is made here; the driver gets a link (no login) and his phone sends the location about once a minute.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { api, useApi } from "../lib/api";
import { Empty, Field, Loading, Modal, PageHeader, useAction, useToast } from "../components/ui";
import { PRODUCTS, activeProducts, num } from "../lib/format";
import { Ur } from "../components/VoiceShell";

const STATE: Record<string, { label: string; ur: string; cls: string; dot: string }> = {
  moving: { label: "Chal raha hai", ur: "چل رہا", cls: "bg-emerald-100 text-emerald-800", dot: "#059669" },
  stopped: { label: "Ruka hua", ur: "رکا ہوا", cls: "bg-amber-100 text-amber-800", dot: "#d97706" },
  silent: { label: "Location nahi aa rahi", ur: "لوکیشن بند", cls: "bg-slate-200 text-slate-700", dot: "#64748b" },
  waiting: { label: "Driver ne shuru nahi kiya", ur: "شروع نہیں", cls: "bg-sky-100 text-sky-800", dot: "#0284c7" },
  planned: { label: "Driver ne shuru nahi kiya", ur: "شروع نہیں", cls: "bg-sky-100 text-sky-800", dot: "#0284c7" },
  arrived: { label: "Pohanch gaya", ur: "پہنچ گیا", cls: "bg-emerald-100 text-emerald-800", dot: "#059669" },
  cancelled: { label: "Cancel", ur: "منسوخ", cls: "bg-rose-100 text-rose-700", dot: "#e11d48" },
};
const ago = (min: number | null) => (min == null ? "—" : min < 1 ? "abhi" : min < 60 ? `${min} min pehle` : `${Math.floor(min / 60)} ghante ${min % 60} min pehle`);
const tm = (s?: string | null) => (s ? new Date(s).toLocaleString("en-PK", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const linkOf = (token: string) => `${window.location.origin}/t/${token}`;
const dur = (a?: string | null, b?: string | null) => { if (!a || !b) return "—"; const m = Math.round((Date.parse(b) - Date.parse(a)) / 60_000); return `${Math.floor(m / 60)}h ${m % 60}m`; };
const pin = (color: string, label: string) => L.divIcon({ className: "", iconSize: [1, 1], iconAnchor: [0, 0],
  html: `<div style="transform:translate(-50%,-100%);display:flex;flex-direction:column;align-items:center"><div style="background:${color};color:#fff;font:600 11px system-ui;padding:2px 6px;border-radius:6px;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.35)">🚚 ${label}</div><div style="width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-top:8px solid ${color}"></div></div>` });

export default function TankerTrack() {
  const { data, reload } = useApi<any>("/tanker-trips", 30_000);
  const [sel, setSel] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [link, setLink] = useState<any>(null);
  const [tab, setTab] = useState<"live" | "done">("live");
  const route = useApi<any>(sel ? `/tanker-trips/${sel}` : null, 60_000);
  const { run, busy } = useAction();
  const act = (id: number, a: "arrive" | "cancel") => run(() => api(`/tanker-trips/${id}/${a}`, { body: {} }), a === "arrive" ? "Trip band — pohanch gaya" : "Trip cancel").then(reload);
  if (!data) return <Loading />;
  const list = tab === "live" ? data.active : data.done;
  return (
    <div className="space-y-4">
      <PageHeader title="Tanker tracking" subtitle="Driver ke phone se tanker ki location — naqsha, rasta aur alerts"
        actions={<button className="btn-primary" onClick={() => setAdding(true)}>＋ Naya trip · <Ur>نیا ٹرپ</Ur></button>} />
      <TankerMap trips={data.active} route={route.data} sel={sel} onSel={setSel} />
      <div className="flex gap-2">{([["live", `Chal rahe (${data.active.length})`], ["done", "Mukammal trips"]] as const).map(([k, l]) => (
        <button key={k} onClick={() => setTab(k)} className={`rounded-full px-3 py-1.5 text-sm font-semibold ${tab === k ? "bg-slate-800 text-white" : "bg-slate-100 text-slate-600"}`}>{l}</button>))}</div>
      {!list.length ? <Empty>{tab === "live" ? "Koi trip nahi chal raha. ＋ Naya trip se shuru karein." : "Abhi koi mukammal trip nahi."}</Empty> : (
        <div className="grid gap-3 md:grid-cols-2">
          {list.map((r: any) => { const s = STATE[r.state] ?? STATE.planned; return (
            <div key={r.id} className={`card p-4 ${sel === r.id ? "ring-2 ring-brand-500" : ""}`}>
              <div className="flex items-start justify-between gap-2">
                <button className="min-w-0 text-left" onClick={() => setSel(sel === r.id ? null : r.id)}>
                  <div className="text-lg font-bold">🚚 {r.tanker_no}</div>
                  <div className="text-sm text-slate-600">{r.driver_name ?? "—"}{r.driver_phone ? ` · ${r.driver_phone}` : ""}{data.tankers.some((t: any) => t.tracker_code && (t.id === r.tanker_id || t.number === r.tanker_no)) ? <span className="ml-1 rounded bg-violet-100 px-1.5 py-0.5 text-[11px] font-semibold text-violet-800">📱 Traccar</span> : null}</div>
                </button>
                <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${s.cls}`}>{s.label}{r.stopped_min ? ` · ${r.stopped_min} min` : ""}</span>
              </div>
              <div className="mt-2 text-sm"><b>{r.from_place || "—"}</b> → <b>{r.to_place || "—"}</b>{r.product ? ` · ${PRODUCTS[r.product] ?? r.product}` : ""}{r.litres ? ` · ${num(r.litres)} L` : ""}</div>
              <div className="mt-1 grid grid-cols-2 gap-x-3 text-xs text-slate-600 sm:grid-cols-4">
                <span>Aakhri location: <b className="text-slate-800">{ago(r.minutes_since)}</b></span>
                <span>Raftaar: <b className="text-slate-800">{r.last_speed != null ? `${Math.round(r.last_speed * 3.6)} km/h` : "—"}</b></span>
                <span>Safar: <b className="text-slate-800">{num(r.km, 1)} km</b></span>
                <span>{r.status === "arrived" || r.status === "cancelled" ? <>Waqt: <b className="text-slate-800">{dur(r.started_at ?? r.created_at, r.arrived_at)}</b></> : <>Shuru: <b className="text-slate-800">{tm(r.started_at)}</b></>}</span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <button className="btn-secondary !py-1.5 text-sm" onClick={() => setSel(r.id)}>🗺 Rasta</button>
                {r.last_lat != null && <a className="btn-secondary !py-1.5 text-sm" target="_blank" rel="noreferrer" href={`https://maps.google.com/?q=${r.last_lat},${r.last_lng}`}>📍 Google Maps</a>}
                {(r.status === "planned" || r.status === "running") && <>
                  <button className="btn-secondary !py-1.5 text-sm" onClick={() => setLink(r)}>🔗 Driver link</button>
                  <button className="btn-primary !py-1.5 text-sm" disabled={busy} onClick={() => act(r.id, "arrive")}>✅ Pohanch gaya</button>
                  <button className="btn-secondary !py-1.5 text-sm text-rose-700" disabled={busy} onClick={() => act(r.id, "cancel")}>Cancel</button>
                </>}
              </div>
            </div>); })}
        </div>)}
      <p className="text-xs text-slate-500">Link wala tareeqa: location tab tak jati hai jab tak driver ke phone par page khula ho. Background mein (phone lock / app band) chalane ke liye neeche <b>📱 Traccar app</b> lagayein. 1 ghanta ek jagah ruka rahe ya 30 min location na aaye to Alerts aur bell par khabar aati hai.</p>
      <TraccarSetup tankers={data.tankers} onChange={reload} />
      {adding && <NewTrip data={data} onClose={() => setAdding(false)} onDone={(r) => { setAdding(false); reload(); setLink(r); }} />}
      {link && <LinkBox trip={link} onClose={() => setLink(null)} />}
    </div>
  );
}

/** OpenStreetMap with every running tanker; a chosen trip also shows its route. */
function TankerMap({ trips, route, sel, onSel }: { trips: any[]; route: any; sel: number | null; onSel: (id: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const fitted = useRef("");
  useEffect(() => {
    if (!box.current || map.current) return;
    map.current = L.map(box.current, { zoomControl: true }).setView([31.52, 74.35], 7);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap", referrerPolicy: "strict-origin-when-cross-origin" } as any).addTo(map.current);
    layer.current = L.layerGroup().addTo(map.current);
    return () => { map.current?.remove(); map.current = null; };
  }, []);
  const pts = useMemo(() => (route?.points ?? []).map((p: any) => [p.lat, p.lng] as [number, number]), [route]);
  useEffect(() => {
    const m = map.current, g = layer.current; if (!m || !g) return;
    g.clearLayers();
    const all: [number, number][] = [];
    for (const r of trips) if (r.last_lat != null) {
      const s = STATE[r.state] ?? STATE.planned;
      L.marker([r.last_lat, r.last_lng], { icon: pin(s.dot, r.tanker_no) }).on("click", () => onSel(r.id)).addTo(g);
      all.push([r.last_lat, r.last_lng]);
    }
    if (sel && pts.length) {
      L.polyline(pts, { color: "#7c3aed", weight: 4, opacity: 0.8 }).addTo(g);
      L.circleMarker(pts[0], { radius: 6, color: "#059669", fillOpacity: 1 }).bindTooltip("Shuru").addTo(g);
      const t = route?.trip; if (t && t.status !== "running" && t.last_lat != null) L.marker([t.last_lat, t.last_lng], { icon: pin("#7c3aed", t.tanker_no) }).addTo(g);
    }
    const key = `${sel}:${sel ? pts.length > 0 : all.length}`;
    if (fitted.current !== key) {
      const b = sel && pts.length ? pts : all;
      if (b.length === 1) m.setView(b[0], 13); else if (b.length > 1) m.fitBounds(L.latLngBounds(b), { padding: [30, 30] });
      fitted.current = key;
    }
  }, [trips, pts, sel, route, onSel]);
  return <div ref={box} className="relative z-0 h-[360px] w-full overflow-hidden rounded-xl border border-slate-200 sm:h-[440px]" aria-label="Tankers ka naqsha" />;
}

function NewTrip({ data, onClose, onDone }: { data: any; onClose: () => void; onDone: (r: any) => void }) {
  const [f, setF] = useState({ tanker_id: "", tanker_no: "", driver_id: "", driver_name: "", driver_phone: "", from_place: "", to_place: "", product: "", litres: "", note: "" });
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
      driver_name: f.driver_id ? null : f.driver_name || null, driver_phone: f.driver_phone || null, from_place: f.from_place || null, to_place: f.to_place || null,
      product: f.product || null, litres: Number(f.litres) > 0 ? Number(f.litres) : null, note: f.note || null } }), "Trip ban gaya");
    if (r) onDone(r);
  };
  return (
    <Modal open onClose={onClose} title="Naya trip · نیا ٹرپ">
      <form onSubmit={save} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Tanker · ٹینکر"><select className="input" value={f.tanker_id} onChange={(e) => pickTanker(e.target.value)}>
            <option value="">— Doosra (number likhein) —</option>{data.tankers.map((t: any) => <option key={t.id} value={t.id}>{t.number}</option>)}</select></Field>
          {!f.tanker_id && <Field label="Tanker number"><input className="input uppercase" required value={f.tanker_no} onChange={(e) => setF({ ...f, tanker_no: e.target.value })} placeholder="TLR-5820" /></Field>}
          <Field label="Driver · ڈرائیور"><select className="input" value={f.driver_id} onChange={(e) => pickDriver(e.target.value)}>
            <option value="">— Doosra (naam likhein) —</option>{data.drivers.map((d: any) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></Field>
          {!f.driver_id && <Field label="Driver ka naam"><input className="input" value={f.driver_name} onChange={(e) => setF({ ...f, driver_name: e.target.value })} /></Field>}
          <Field label="Driver ka phone (WhatsApp)"><input className="input" inputMode="tel" value={f.driver_phone} onChange={(e) => setF({ ...f, driver_phone: e.target.value })} placeholder="03xx xxxxxxx" /></Field>
          <Field label="Kahan se · سے"><input className="input" value={f.from_place} onChange={(e) => setF({ ...f, from_place: e.target.value })} placeholder="Shell depot Machike" /></Field>
          <Field label="Kahan tak · تک"><input className="input" value={f.to_place} onChange={(e) => setF({ ...f, to_place: e.target.value })} placeholder="Apna pump / client" /></Field>
          <Field label="Tel (optional)"><select className="input" value={f.product} onChange={(e) => setF({ ...f, product: e.target.value })}><option value="">—</option>{activeProducts.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</select></Field>
          <Field label="Litre (optional)"><input className="input" type="number" min={0} value={f.litres} onChange={(e) => setF({ ...f, litres: e.target.value })} /></Field>
        </div>
        <Field label="Note (optional)"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <div className="flex justify-end gap-2 border-t border-slate-100 pt-3"><button type="button" className="btn-secondary" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={busy}>Trip banayein → driver link</button></div>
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
    <Modal open onClose={onClose} title="Driver ka link · ڈرائیور لنک">
      <p className="text-sm text-slate-600">Yeh link driver ko bhejein. Woh phone par khol kar <b>Trip shuru</b> dabaye — login ki zaroorat nahi. Safar mein page khula aur location on rahe.</p>
      <div className="mt-3 break-all rounded-lg bg-slate-50 p-3 font-mono text-xs">{url}</div>
      <div className="mt-3 flex flex-wrap gap-2">
        <button className="btn-secondary" onClick={() => { navigator.clipboard?.writeText(url).then(() => toast("ok", "Link copy ho gaya"), () => toast("err", "Copy nahi hua — haath se copy karein")); }}>📋 Copy</button>
        <a className="btn-primary !bg-emerald-600" target="_blank" rel="noreferrer" href={`https://wa.me/${phone}?text=${encodeURIComponent(msg)}`}>WhatsApp par bhejein</a>
      </div>
      <p className="mt-3 text-xs text-slate-500">Link sirf isi trip ka hai. Trip band hone ke baad yeh kaam nahi karta.</p>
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
      {!tankers.length ? <p className="mt-3 text-sm text-slate-500">Tanker register khaali hai — Wholesale → Fleet mein tanker add karein, phir yahan code banayein.</p> : (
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
                  <button className="btn-secondary !py-1 text-xs" disabled={busy} onClick={() => { if (window.confirm("Naya code? Purana code band ho jayega — app mein bhi naya code daalna hoga.")) make(t.id, true); }}>↻ Naya</button>
                </> : <button className="btn-primary !py-1 text-xs" disabled={busy} onClick={() => make(t.id)}>Code banayein</button>}
              </div></td></tr>))}
          </tbody></table></div>)}
    </details>
  );
}
