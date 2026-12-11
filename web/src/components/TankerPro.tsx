/**
 * Tanker tracking, pro parts: the trip's loading (seal, challan) and money (loss against the challan, diesel, road
 * expenses, driver's allowance, fare → profit), road expenses waiting for approval, stops on the way, papers running out,
 * service by km, and the spots where tankers keep stopping at no saved place. Used by the Tanker tracking page.
 */
import { lazy, Suspense, useState } from "react";
import { Link } from "react-router-dom";
import { api, useApi } from "../lib/api";
import { Field, Modal, useAction, useToast } from "./ui";
import { PhotoThumb } from "./Capture";
import { num, pkr } from "../lib/format";
import { askConfirm, askText } from "./Ask";
const TankerMap = lazy(() => import("./TankerMap"));

export const EXP_KIND: Record<string, string> = { toll: "🛣 Toll", food: "🍽 Khana", parking: "🅿️ Parking", repair: "🔧 Marammat", police: "👮 Challan / police", loading: "⛽ Loading", other: "🧾 Doosra" };
const hm = (s?: string | null) => (s ? new Date(s).toLocaleTimeString("en-PK", { hour: "2-digit", minute: "2-digit" }) : "—");
const dt = (s?: string | null) => (s ? new Date(s).toLocaleString("en-PK", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

/** a phone photo, made smaller (long side 1600 px, JPEG) so it goes quickly on a weak connection */
export function photoToDataUrl(file: File, max = 1600): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.8));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Photo nahi khuli")); };
    img.src = url;
  });
}
/** a camera / gallery button that gives back a small JPEG */
export function PhotoPick({ value, onChange, label = "📷 Photo" }: { value: string | null; onChange: (v: string | null) => void; label?: string }) {
  const toast = useToast();
  return (
    <div className="flex items-center gap-2">
      <label className="btn-secondary cursor-pointer !py-1.5 text-sm">{value ? "📷 Badlein" : label}
        <input type="file" accept="image/*" capture="environment" className="hidden" onChange={async (e) => {
          const f = e.target.files?.[0]; e.target.value = "";
          if (f) try { onChange(await photoToDataUrl(f)); } catch (x: any) { toast("err", x.message); }
        }} /></label>
      {value && <><img src={value} alt="" className="h-10 w-10 rounded object-cover" /><button type="button" className="text-xs text-rose-700 underline" onClick={() => onChange(null)}>hatayein</button></>}
    </div>
  );
}

/** the manager fills / corrects: seal, challan litres + photo, delivered litres, fare */
export function InfoModal({ trip, onClose, onSaved }: { trip: any; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ seal_no: trip.seal_no ?? "", loaded_l: trip.loaded_l ?? "", delivered_l: trip.delivered_l ?? "", fare: trip.fare ?? "" });
  const [photo, setPhoto] = useState<string | null>(null);
  const { run, busy } = useAction();
  const n = (v: any) => (v === "" || v == null ? null : Number(v));
  return (
    <Modal open onClose={onClose} title={`📝 ${trip.tanker_no} — loading, delivery, kiraya`}>
      <form className="space-y-3" onSubmit={async (e) => {
        e.preventDefault();
        if (await run(() => api(`/tanker-trips/${trip.id}/info`, { method: "PATCH", body: { seal_no: f.seal_no.trim() || null, loaded_l: n(f.loaded_l), delivered_l: n(f.delivered_l), fare: n(f.fare), ...(photo ? { photo } : {}) } }), "Save ho gaya")) onSaved();
      }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Seal number (depot)"><input className="input" value={f.seal_no} onChange={(e) => setF({ ...f, seal_no: e.target.value })} /></Field>
          <Field label="Challan par litre"><input className="input" type="number" min={0} value={f.loaded_l} onChange={(e) => setF({ ...f, loaded_l: e.target.value })} /></Field>
          <Field label="Utre litre (client / pump)"><input className="input" type="number" min={0} value={f.delivered_l} onChange={(e) => setF({ ...f, delivered_l: e.target.value })} placeholder={trip.delivery_id ? "Pump delivery se aa gaya" : ""} /></Field>
          <Field label="Kiraya (Rs, optional)"><input className="input" type="number" min={0} value={f.fare} onChange={(e) => setF({ ...f, fare: e.target.value })} /></Field>
        </div>
        <Field label="Challan ki photo">{trip.challan_photo_id && !photo ? <div className="flex items-center gap-2"><PhotoThumb id={trip.challan_photo_id} /><PhotoPick value={photo} onChange={setPhoto} label="📷 Nayi" /></div> : <PhotoPick value={photo} onChange={setPhoto} />}</Field>
        <p className="text-xs text-slate-500">Pump par tanker receive hone par <b>utre litre</b> khud aa jate hain. Challan aur utre litre ka farq = <b>nuqsan</b> (Rs mein bhi).</p>
        <div className="flex justify-end gap-2 border-t border-slate-100 pt-3"><button type="button" className="btn-secondary" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={busy}>Save</button></div>
      </form>
    </Modal>
  );
}

/** the manager adds a road expense to a trip (approved at once) */
export function ExpenseModal({ trip, onClose, onSaved }: { trip: any; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ kind: "toll", amount: "", note: "" });
  const [photo, setPhoto] = useState<string | null>(null);
  const { run, busy } = useAction();
  return (
    <Modal open onClose={onClose} title={`🧾 ${trip.tanker_no} — raste ka kharcha`}>
      <form className="space-y-3" onSubmit={async (e) => {
        e.preventDefault();
        if (await run(() => api(`/tanker-trips/${trip.id}/expense`, { body: { kind: f.kind, amount: Number(f.amount), note: f.note || null, ...(photo ? { photo } : {}) } }), "Kharcha add")) onSaved();
      }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Qisam"><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{Object.entries(EXP_KIND).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
          <Field label="Raqam (Rs)"><input className="input" type="number" min={1} required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        </div>
        <Field label="Note (optional)"><input className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
        <Field label="Parchi ki photo (optional)"><PhotoPick value={photo} onChange={setPhoto} /></Field>
        <div className="flex justify-end gap-2 border-t border-slate-100 pt-3"><button type="button" className="btn-secondary" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={busy || !(Number(f.amount) > 0)}>Save</button></div>
      </form>
    </Modal>
  );
}

const expHref = (e: any, trip: { tanker_no: string; driver_name?: string | null }) => `/expenses?${new URLSearchParams({ add: "1", amount: String(e.amount), paid_to: trip.driver_name ?? "",
  note: `Tanker ${trip.tanker_no} · ${(EXP_KIND[e.kind] ?? e.kind).replace(/^\S+\s/, "")}${e.note ? ` · ${e.note}` : ""}`, tx: String(e.id), ...(e.photo_id ? { photo: String(e.photo_id) } : {}) })}`;
/** one expense row: approve / reject, or (approved) book it in Expenses */
function ExpenseRow({ e, trip, busy, act }: { e: any; trip: any; busy: boolean; act: (id: number, a: "approve" | "reject") => void }) {
  return (
    <li className="flex flex-wrap items-center gap-2 py-1.5 text-sm">
      <span className="min-w-[7rem] font-semibold">{EXP_KIND[e.kind] ?? e.kind}</span>
      <span className="tabular-nums">{pkr(e.amount)}</span>
      {e.note && <span className="text-xs text-slate-500">{e.note}</span>}
      {e.photo_id && <PhotoThumb id={e.photo_id} size={7} />}
      <span className="ml-auto flex items-center gap-1.5">
        {e.status === "pending" ? <>
          <button className="btn-primary !px-2 !py-1 text-xs" disabled={busy} onClick={() => act(e.id, "approve")}>✓ Manzoor</button>
          <button className="btn-secondary !px-2 !py-1 text-xs text-rose-700" disabled={busy} onClick={() => act(e.id, "reject")}>✕</button>
        </> : e.status === "rejected" ? <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700">Rad</span>
          : e.expense_id ? <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">✓ Expenses mein</span>
          : <Link className="btn-secondary !px-2 !py-1 text-xs" to={expHref(e, trip)}>💳 Expenses mein darj</Link>}
      </span>
    </li>
  );
}

/** Live tab: road expenses the drivers sent, waiting for an OK (and approved ones not yet in Expenses) */
export function PendingExpenses({ rows, onChanged }: { rows: any[]; onChanged: () => void }) {
  const { run, busy } = useAction();
  if (!rows.length) return null;
  const act = (id: number, a: "approve" | "reject") => run(() => api(`/tanker-expenses/${id}/${a}`, { body: {} }), a === "approve" ? "Manzoor" : "Rad kar diya").then(onChanged);
  return (
    <div className="card border-l-4 !border-l-amber-400 p-3">
      <h3 className="font-semibold">🧾 Driver ke kharche <span className="text-xs font-normal text-slate-500">— manzoori / Expenses mein darj karna baqi ({rows.length})</span></h3>
      <ul className="divide-y divide-slate-100">{rows.map((e) => (
        <li key={e.id}><div className="pt-1.5 text-xs text-slate-500">🚚 <b className="text-slate-700">{e.tanker_no}</b> · {e.driver_name ?? "—"} · {dt(e.created_at)}</div>
          <ul><ExpenseRow e={e} trip={e} busy={busy} act={act} /></ul></li>))}</ul>
    </div>
  );
}

/** Route panel: loading, delivery & loss, stops, expenses, cost & profit — with buttons to fill what is missing */
export function MoneyPanel({ r, onChanged }: { r: any; onChanged: () => void }) {
  const t = r.trip;
  const [info, setInfo] = useState(false), [exp, setExp] = useState(false);
  const { run, busy } = useAction();
  const act = (id: number, a: "approve" | "reject") => run(() => api(`/tanker-expenses/${id}/${a}`, { body: {} }), a === "approve" ? "Manzoor" : "Rad").then(onChanged);
  const [dropL, setDropL] = useState<Record<number, string>>({});
  const saveDrop = (id: number) => run(() => api(`/tanker-trips/${t.id}/drops/${id}`, { method: "PATCH", body: { delivered_l: dropL[id] === "" || dropL[id] == null ? null : Number(dropL[id]) } }), "Save").then(onChanged);
  const Row = ({ k, v, cls = "" }: { k: string; v: React.ReactNode; cls?: string }) => <div className="flex justify-between gap-2 py-0.5"><span className="text-slate-500">{k}</span><span className={`text-right font-semibold tabular-nums ${cls}`}>{v}</span></div>;
  return (
    <div className="grid gap-3 border-t border-slate-100 pt-3 md:grid-cols-3">
      <div className="text-sm">
        <div className="mb-1 flex items-center justify-between text-xs font-semibold text-slate-500">LOADING &amp; DELIVERY <button className="font-normal text-brand-700 underline" onClick={() => setInfo(true)}>📝 badlein</button></div>
        <Row k="Seal (depot)" v={t.seal_no ?? <span className="font-normal text-slate-400">—</span>} />
        {t.seal_pump && <Row k="Seal (pump)" v={t.seal_pump} cls={t.seal_mismatch ? "text-rose-700" : "text-emerald-700"} />}
        {t.seal_mismatch && <p className="my-1 rounded bg-rose-50 px-2 py-1 text-xs font-semibold text-rose-700">🔓 Seal number nahi mila — raste mein khola gaya ho sakta hai</p>}
        <Row k="Challan" v={t.loaded_l != null ? `${num(t.loaded_l)} L` : "—"} />
        {t.drops_l > 0 && <Row k="Stops par utra" v={`${num(t.drops_l)} L`} />}
        <Row k={t.drops_l > 0 ? "Kul utra" : "Utra"} v={t.delivered_l != null ? `${num(t.delivered_l)} L` : <span className="font-normal text-slate-400">{t.status === "arrived" ? "receive ka intezaar" : "—"}</span>} />
        {t.loss_l != null && <Row k="Farq" v={<>{num(t.loss_l, 1)} L{t.loss_rs ? ` · ${pkr(t.loss_rs)}` : ""}</>} cls={t.loss_l > 0 ? "text-rose-700" : "text-emerald-700"} />}
        {t.challan_photo_id && <div className="mt-1 flex items-center gap-2 text-xs text-slate-500"><PhotoThumb id={t.challan_photo_id} size={9} /> challan</div>}
      </div>
      <div className="text-sm">
        <div className="mb-1 flex items-center justify-between text-xs font-semibold text-slate-500">KHARCHE <button className="font-normal text-brand-700 underline" onClick={() => setExp(true)}>＋ add</button></div>
        {(r.expenses ?? []).length ? <ul className="divide-y divide-slate-100">{r.expenses.map((e: any) => <ExpenseRow key={e.id} e={e} trip={t} busy={busy} act={act} />)}</ul> : <p className="text-slate-400">Koi nahi</p>}
        {(t.drops ?? []).length > 0 && <>
          <div className="mb-1 mt-2 text-xs font-semibold text-slate-500">RASTE KE STOPS</div>
          <ul className="space-y-1">{t.drops.map((d: any) => (
            <li key={d.id} className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className={`rounded-full px-1.5 font-semibold ${d.done_at ? "bg-emerald-100 text-emerald-800" : d.arrived_at ? "bg-sky-100 text-sky-800" : "bg-slate-100 text-slate-600"}`}>{d.seq}</span>
              <b>{d.place_name ?? d.client_name}</b>{d.litres ? <span className="text-slate-500">{num(d.litres)} L</span> : null}
              <span className="text-slate-500">{d.done_at ? `✓ ${d.delivered_l != null ? `${num(d.delivered_l)} L` : ""}` : d.arrived_at ? `pohancha ${hm(d.arrived_at)}` : "baqi"}</span>
              <input className="input ml-auto !w-20 !py-0.5 text-xs" type="number" min={0} placeholder="L utre" aria-label={`Stop ${d.seq} litre`} value={dropL[d.id] ?? (d.delivered_l ?? "")} onChange={(e) => setDropL({ ...dropL, [d.id]: e.target.value })} />
              <button className="text-brand-700 underline" disabled={busy} onClick={() => saveDrop(d.id)}>save</button>
            </li>))}</ul></>}
      </div>
      <div className="text-sm">
        <div className="mb-1 text-xs font-semibold text-slate-500">LAAGAT &amp; MUNAFA</div>
        <Row k={`Diesel (${num(t.diesel_l, 1)} L)`} v={pkr(t.diesel_rs)} />
        <Row k="Raste ke kharche" v={pkr(t.exp_rs)} />
        {t.bhatta > 0 && <Row k="Driver bhatta" v={pkr(t.bhatta)} />}
        <div className="my-1 border-t border-slate-100" />
        <Row k="Kul laagat" v={pkr(t.cost_rs)} />
        {t.fare != null && <><Row k="Kiraya" v={pkr(t.fare)} /><Row k="Munafa" v={pkr(t.profit_rs)} cls={t.profit_rs >= 0 ? "text-emerald-700" : "text-rose-700"} /></>}
        {t.fare == null && <button className="mt-1 text-xs text-brand-700 underline" onClick={() => setInfo(true)}>＋ kiraya likhein (munafa ke liye)</button>}
      </div>
      {info && <InfoModal trip={t} onClose={() => setInfo(false)} onSaved={() => { setInfo(false); onChanged(); }} />}
      {exp && <ExpenseModal trip={t} onClose={() => setExp(false)} onSaved={() => { setExp(false); onChanged(); }} />}
    </div>
  );
}

/** papers running out + service due — one strip on the live tab */
export function DueStrip({ docs, maint }: { docs: any[]; maint: any[] }) {
  const due = maint.filter((m) => m.left_km <= Math.max(200, m.every_km * 0.05));
  if (!docs.length && !due.length) return null;
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      {docs.length > 0 && <div>📄 <b>Kaghaz:</b> {docs.map((d) => `${d.who} ${d.what} ${d.days < 0 ? "khatam" : d.days === 0 ? "aaj" : `${d.days} din`}`).join(" · ")}</div>}
      {due.length > 0 && <div>🔧 <b>Service:</b> {due.map((m) => `${m.tanker_no} ${m.item} ${m.left_km < 0 ? `${-m.left_km} km upar` : `${m.left_km} km baqi`}`).join(" · ")}</div>}
      <div className="text-xs opacity-80">Settings → Tanker aur driver / Maintenance mein theek karein.</div>
    </div>
  );
}

/** service items by km, per tanker: add, mark done, remove */
export function MaintSetup({ tankers, maint, onChange }: { tankers: any[]; maint: any[]; onChange: () => void }) {
  const { run, busy } = useAction();
  const [f, setF] = useState({ tanker_id: "", item: "Oil change", every_km: "5000", done_ago_km: "0" });
  if (!tankers.length) return null;
  return (
    <div className="card space-y-3 p-4">
      <div><h3 className="font-semibold">🔧 Maintenance — km ke hisaab se</h3>
        <p className="text-xs text-slate-500">Maslan "Oil change har 5,000 km". Tanker jitna track hota hai utne km ginte hain; waqt qareeb aane par subah alert aata hai.</p></div>
      {maint.length ? <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">{maint.map((m) => (
        <li key={m.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
          <b className="min-w-[6rem]">🚚 {m.tanker_no}</b><span>{m.item}</span><span className="text-xs text-slate-500">har {num(m.every_km)} km</span>
          <span className={`ml-auto rounded-full px-2 py-0.5 text-xs font-semibold ${m.left_km < 0 ? "bg-rose-100 text-rose-700" : m.left_km <= Math.max(200, m.every_km * 0.05) ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-600"}`}>
            {m.left_km < 0 ? `${num(-m.left_km)} km upar` : `${num(m.left_km)} km baqi`}</span>
          <button className="btn-secondary !px-2 !py-1 text-xs" disabled={busy} onClick={() => run(() => api(`/tanker-fleet/maint/${m.id}/done`, { body: {} }), "Ho gaya — ginti dobara shuru").then(onChange)}>✓ Ho gaya</button>
          <button className="text-xs text-rose-700 underline" disabled={busy} onClick={async () => { if (await askConfirm(`${m.item} hatayein?`)) run(() => api(`/tanker-fleet/maint/${m.id}/remove`, { body: {} }), "Hata diya").then(onChange); }}>hatayein</button>
        </li>))}</ul> : <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-500">Abhi koi item nahi.</p>}
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); run(() => api("/tanker-fleet/maint", { body: { tanker_id: Number(f.tanker_id), item: f.item, every_km: Number(f.every_km), done_ago_km: Number(f.done_ago_km) || 0 } }), "Add ho gaya").then((r) => { if (r) onChange(); }); }}>
        <Field label="Tanker"><select className="input !w-auto" required value={f.tanker_id} onChange={(e) => setF({ ...f, tanker_id: e.target.value })}><option value="">—</option>{tankers.map((t) => <option key={t.id} value={t.id}>{t.number}</option>)}</select></Field>
        <Field label="Kaam"><input className="input !w-36" list="maint-items" required value={f.item} onChange={(e) => setF({ ...f, item: e.target.value })} /></Field>
        <datalist id="maint-items">{["Oil change", "Oil filter", "Air filter", "Tyre check", "Brake check", "Grease"].map((x) => <option key={x} value={x} />)}</datalist>
        <Field label="Har (km)"><input className="input !w-24" type="number" min={100} required value={f.every_km} onChange={(e) => setF({ ...f, every_km: e.target.value })} /></Field>
        <Field label="Pichli dafa kitne km pehle"><input className="input !w-24" type="number" min={0} value={f.done_ago_km} onChange={(e) => setF({ ...f, done_ago_km: e.target.value })} /></Field>
        <button className="btn-primary" disabled={busy || !f.tanker_id}>＋ Add</button>
      </form>
    </div>
  );
}

/** Report: where tankers keep stopping at no saved place — mark a harmless one (a dhaba) as a saved place */
export function Hotspots({ places, onChange }: { places: any[]; onChange: () => void }) {
  const [days, setDays] = useState(90);
  const { data, reload } = useApi<any>(`/tanker-hotspots?days=${days}`);
  const { run, busy } = useAction();
  const mark = async (s: any) => {
    const name = await askText("Is jagah ka naam (maslan: Shan dhaba, toll plaza)?");
    if (!name || name.trim().length < 2) return;
    run(() => api("/tanker-places", { body: { name: name.trim(), kind: "other", lat: s.lat, lng: s.lng, radius_m: 300 } }), "Theek jagah save — ab yahan rukna anjaan nahi").then(() => { reload(); onChange(); });
  };
  const spots: any[] = data?.spots ?? [];
  return (
    <div className="card space-y-3 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div><h3 className="font-semibold">🕵️ Mashkook jagahen</h3><p className="text-xs text-slate-500">Jahan tanker baar baar kisi anjaan jagah ruke — tel aksar yahin ghaib hota hai. Agar jagah theek hai (dhaba, toll) to "Theek jagah" dabayein.</p></div>
        <select className="input !w-auto !py-1 text-sm" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[30, 90, 180].map((d) => <option key={d} value={d}>Pichle {d} din</option>)}</select>
      </div>
      {!data ? <p className="text-sm text-slate-500">Load ho raha hai…</p> : !spots.length ? <p className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">👍 Koi aisi jagah nahi jahan 2+ dafa anjaan stop hua ho.</p> : <>
        <Suspense fallback={<div className="h-64 rounded-xl bg-slate-100" />}>
          <TankerMap trips={[]} className="h-64 sm:h-72" places={[...places, ...spots.map((s, i) => ({ id: -1 - i, name: `${s.stops} dafa · ${s.minutes} min`, kind: "suspect", lat: s.lat, lng: s.lng, radius_m: 150 + Math.min(350, s.stops * 40) }))]} />
        </Suspense>
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead><tr><th className="th">#</th><th className="th text-right">Kitni dafa</th><th className="th text-right">Kul ruke</th><th className="th">Tanker / driver</th><th className="th">Aakhri dafa</th><th className="th" /></tr></thead>
          <tbody>{spots.map((s, i) => (
            <tr key={i}><td className="td">{i + 1}</td><td className="td text-right font-bold text-rose-700">{s.stops}</td><td className="td text-right">{num(s.minutes)} min</td>
              <td className="td text-xs">{s.tankers.join(", ")}<div className="text-slate-500">{s.drivers.join(", ")}</div></td><td className="td text-xs">{dt(s.last_at)}</td>
              <td className="td whitespace-nowrap text-right"><a className="text-xs underline" target="_blank" rel="noreferrer" href={`https://maps.google.com/?q=${s.lat},${s.lng}`}>map</a>
                <button className="btn-secondary ml-2 !px-2 !py-1 text-xs" disabled={busy} onClick={() => mark(s)}>✅ Theek jagah</button></td></tr>))}</tbody>
        </table></div></>}
    </div>
  );
}

/** New trip: stops on the way (multi-drop) — a saved place or a name, the client, litres */
export type Drop = { place_id: string; place: string; client_name: string; client_phone: string; litres: string };
export function DropsEditor({ value, onChange, places }: { value: Drop[]; onChange: (v: Drop[]) => void; places: any[] }) {
  const set = (i: number, x: Partial<Drop>) => onChange(value.map((d, k) => (k === i ? { ...d, ...x } : d)));
  return (
    <div className="space-y-2">
      {value.map((d, i) => (
        <div key={i} className="rounded-lg border border-slate-200 p-2">
          <div className="mb-1 flex items-center justify-between text-xs font-semibold text-slate-500">STOP {i + 1}<button type="button" className="text-rose-700 underline" onClick={() => onChange(value.filter((_, k) => k !== i))}>hatayein</button></div>
          <div className="grid gap-2 sm:grid-cols-2">
            <select className="input" aria-label={`Stop ${i + 1} jagah`} value={d.place_id} onChange={(e) => set(i, { place_id: e.target.value })}><option value="">— Likhein (saved nahi) —</option>{places.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
            {!d.place_id ? <input className="input" placeholder="Jagah ka naam" value={d.place} onChange={(e) => set(i, { place: e.target.value })} /> : <span />}
            <input className="input" placeholder="Client ka naam" value={d.client_name} onChange={(e) => set(i, { client_name: e.target.value })} />
            <input className="input" type="number" min={0} placeholder="Litre" value={d.litres} onChange={(e) => set(i, { litres: e.target.value })} />
          </div>
        </div>))}
      <button type="button" className="btn-secondary !py-1.5 text-sm" disabled={value.length >= 8} onClick={() => onChange([...value, { place_id: "", place: "", client_name: "", client_phone: "", litres: "" }])}>＋ Raste mein stop (kai client)</button>
    </div>
  );
}
export const dropsBody = (v: Drop[]) => v.filter((d) => d.place_id || d.place.trim() || d.client_name.trim()).map((d) => ({ place_id: d.place_id ? Number(d.place_id) : null, place: d.place_id ? null : d.place.trim() || null,
  client_name: d.client_name.trim() || null, client_phone: d.client_phone.trim() || null, litres: Number(d.litres) > 0 ? Number(d.litres) : null }));
