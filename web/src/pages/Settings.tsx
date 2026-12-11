import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Building2, SlidersHorizontal, ShieldCheck, HardDrive, Fuel } from "lucide-react";
import { api, linkToken, useApi } from "../lib/api";
import { Field, Loading, Modal, PageHeader, useAction } from "../components/ui";
import { StationForm, TankForm } from "../components/QuickAdd";
import { BusinessProfile, Integrations, About } from "../components/BusinessSettings";
import { BackupsPanel } from "../components/BackupsPanel";
import { useAuth } from "../App";
import { MeterResetModal } from "../components/ShiftParts";
import { PRODUCTS, num } from "../lib/format";
import { askConfirm } from "../components/Ask";


/** Settings in five tabs (the URL keeps the open tab: /settings?tab=rules). The old one-long-page anchors still work via ?tab. */
const TABS = [
  { k: "profile", en: "Pump profile", ur: "پمپ کی معلومات", icon: Building2 },
  { k: "rules", en: "Rules & limits", ur: "قواعد و حدود", icon: SlidersHorizontal },
  { k: "security", en: "Security", ur: "حفاظت", icon: ShieldCheck },
  { k: "system", en: "System & backups", ur: "سسٹم و بیک اپ", icon: HardDrive },
  { k: "pump", en: "Stations & team", ur: "اسٹیشن و عملہ", icon: Fuel },
] as const;
type TabKey = (typeof TABS)[number]["k"];
const ANCHOR_TAB: Record<string, TabKey> = { "set-team": "pump", "set-stations": "pump", "set-limits": "rules", "set-messages": "rules", "set-khata": "rules", "set-safety": "security", "set-hardware": "system", "set-alerts": "rules", "set-backups": "system" };

export default function SettingsPage() {
  const { data, reload } = useApi<any>("/settings");
  const { account } = useAuth();
  const [params, setParams] = useSearchParams();
  const hash = typeof window !== "undefined" ? window.location.hash.replace(/^#/, "") : "";
  const tab: TabKey = (TABS.find((t) => t.k === params.get("tab"))?.k ?? ANCHOR_TAB[hash] ?? "profile") as TabKey;
  const go = (k: TabKey) => { setParams(k === "profile" ? {} : { tab: k }); window.scrollTo({ top: 0 }); };
  useEffect(() => { if (hash && ANCHOR_TAB[hash]) setTimeout(() => document.getElementById(hash)?.scrollIntoView({ block: "start" }), 50); }, [hash, data]);
  if (!data) return <Loading />;
  const i = data.integrations;

  return (
    <div className="space-y-5">
      <PageHeader title="Settings" />
      <div role="tablist" aria-label="Settings sections" className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1">
        {TABS.map((t) => {
          const Icon = t.icon, on = t.k === tab;
          return (
            <button key={t.k} role="tab" aria-selected={on} data-tab={t.k} onClick={() => go(t.k)}
              className={`flex shrink-0 items-center gap-2 rounded-xl border px-3.5 py-2 text-sm transition ${on ? "border-brand-600 bg-brand-600 text-white shadow-sm" : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"}`}>
              <Icon size={16} /><span className="font-semibold">{t.en}</span><span lang="ur" dir="rtl" className={`font-urdu text-xs ${on ? "text-white/80" : "text-slate-500"}`}>{t.ur}</span>
            </button>
          );
        })}
      </div>

      {tab === "profile" && <>
        <About />
        <BusinessProfile />
        <Integrations ai={i.claude.connected} provider={i.claude.provider} wa={i.whatsapp.connected} />
      </>}
      {tab === "rules" && <>
        <AutoSwitches values={data.automation ?? {}} review={data.google_review_url} onSaved={reload} />
        <KhataRules r={data.khata_rules} onSaved={reload} />
        <Limits l={data.limits} loyaltyRate={data.loyalty_rate} onSaved={reload} />
        <AlertSensitivity s={data.sensitivity} onSaved={reload} />
      </>}
      {tab === "security" && <>
        <Safety twofa={data.admin_2fa} voidPin={data.void_pin} faceMatch={data.attend_face_match} idleHours={data.session_idle_hours} allowedIps={data.login_allowed_ips} yourIp={data.your_ip} onTwofa={reload} />
        <div className="card flex items-center justify-between p-4">
          <div><h2 className="font-semibold">Audit log & security score</h2><p className="text-sm text-slate-600">Har tabdeeli ka record (pehle / baad), aur pump ki security ka score.</p></div>
          <div className="flex gap-2"><Link to="/audit" className="btn-secondary">Audit log →</Link><Link to="/security" className="btn-secondary">Security score →</Link></div>
        </div>
      </>}
      {tab === "system" && <>
        {account.saas ? <SaasBackupsNote /> : <BackupsPanel request={(p, i) => api(p, i as any)} base="/backups" downloadUrl={(n) => `/api/backups/${n}?token=${linkToken()}`} canRestart />}
        <Hardware />
      </>}
      {tab === "pump" && <>
        <StationsSection />
        <div className="card flex items-center justify-between p-4">
          <div><h2 id="set-team" className="scroll-mt-20 font-semibold">Team & access</h2><p className="text-sm text-slate-600">Create Admin, Manager and Salesman logins and control what each can do.</p></div>
          <Link to="/users" className="btn-secondary">Manage users →</Link>
        </div>
        <div className="card flex items-center justify-between p-4">
          <div><h2 className="font-semibold">Lists</h2><p className="text-sm text-slate-600">Customer types, machine types, shop categories, utility bills, booking services, training topics, job titles, payment methods, fuel products.</p></div>
          <Link to="/lists" className="btn-secondary">Manage lists →</Link>
        </div>
      </>}
    </div>
  );
}

/** Everything on the forecourt the admin can change: stations, tanks and meters — add, edit, close/retire, delete. */
function StationsSection() {
  const { data, reload } = useApi<any[]>("/stations?all=1");
  const { busy, run } = useAction();
  const [addStation, setAddStation] = useState(false);
  const [editStation, setEditStation] = useState<any | null>(null);
  const [tankFor, setTankFor] = useState<number | null>(null);
  const [editTank, setEditTank] = useState<any | null>(null);
  const [meterFor, setMeterFor] = useState<any | null>(null);
  if (!data) return <Loading />;
  const small = "btn-secondary min-h-9 !px-2.5 !py-1 text-xs sm:min-h-0";
  const danger = `${small} !text-rose-700`;
  return (
    <div className="card p-4">
      <div className="mb-3 flex items-center justify-between"><h2 id="set-stations" className="scroll-mt-20 font-semibold">Stations, tanks & meters</h2><button className="btn-secondary" onClick={() => setAddStation(true)}>+ Add station</button></div>
      <div className="space-y-3">
        {data.map((s) => (
          <div key={s.id} className={`rounded-lg border border-slate-200 p-3 ${s.active ? "" : "bg-slate-50 opacity-75"}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0"><div className="font-medium">{s.name}{!s.active && <span className="ml-2 rounded bg-slate-200 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600">CLOSED</span>}</div><div className="text-xs text-slate-500">{[s.omc, s.city, s.address, s.timings].filter(Boolean).join(" · ")}</div></div>
              <div className="flex flex-wrap gap-1.5">
                <button className={small} onClick={() => setEditStation(s)}>Edit</button>
                {s.active && <button className={small} onClick={() => setTankFor(s.id)}>+ Tank</button>}
                <button className={small} disabled={busy} onClick={async () => await askConfirm(s.active ? `Close ${s.name}? It disappears from the POS and lists; its history stays.` : `Reopen ${s.name}?`) && run(() => api(`/stations/${s.id}`, { method: "PATCH", body: { active: !s.active } }), s.active ? "Station closed" : "Station reopened").then(reload)}>{s.active ? "Close" : "Reopen"}</button>
                {!s.tanks.length && <button className={danger} disabled={busy} onClick={async () => await askConfirm(`Delete ${s.name}?`) && run(() => api(`/stations/${s.id}`, { method: "DELETE" }), "Station deleted").then(reload)}>Delete</button>}
              </div>
            </div>
            <div className="mt-2 space-y-1.5">
              {s.tanks.map((t: any) => {
                const meters = s.nozzles.filter((n: any) => n.tank_id === t.id);
                return (
                  <div key={t.id} className={`flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-2 py-1.5 text-xs ${t.active ? "" : "opacity-60"}`}>
                    <span className="min-w-[14rem] flex-1 basis-full sm:basis-auto"><b>{t.name}</b> · {PRODUCTS[t.product]} · {num(t.capacity_l)} L · {num(t.current_l)} L now · reorder at {t.reorder_pct}% · {meters.length} meter{meters.length === 1 ? "" : "s"}{!t.active && <span className="ml-1 font-semibold text-slate-500">RETIRED</span>}</span>
                    <span className="flex flex-wrap gap-1">
                      <button className={small} onClick={() => setEditTank(t)}>Edit</button>
                      {t.active && <button className={small} onClick={() => setMeterFor(t)}>+ Meter</button>}
                      <button className={small} disabled={busy} onClick={async () => await askConfirm(t.active ? `Retire ${t.name}? It must be empty. Its meters are retired too.` : `Bring ${t.name} back?`) && run(() => api(`/tanks/${t.id}`, { method: "PATCH", body: { active: !t.active } }), t.active ? "Tank retired" : "Tank restored").then(reload)}>{t.active ? "Retire" : "Restore"}</button>
                      <button className={danger} disabled={busy} onClick={async () => await askConfirm(`Delete ${t.name}? Only possible if it was never used.`) && run(() => api(`/tanks/${t.id}`, { method: "DELETE" }), "Tank deleted").then(reload)}>Delete</button>
                    </span>
                  </div>
                );
              })}
              {!s.tanks.length && <span className="text-xs text-amber-700">No tanks yet</span>}
            </div>
            {s.nozzles.length > 0 && <Meters nozzles={s.nozzles} onSaved={reload} />}
          </div>
        ))}
      </div>
      {addStation && <StationForm onClose={() => setAddStation(false)} onSaved={() => { setAddStation(false); reload(); }} />}
      {editStation && <StationForm edit={editStation} onClose={() => setEditStation(null)} onSaved={() => { setEditStation(null); reload(); }} />}
      {tankFor && <TankForm stations={data} stationId={tankFor} onClose={() => setTankFor(null)} onSaved={() => { setTankFor(null); reload(); }} />}
      {editTank && <TankForm stations={data} edit={editTank} onClose={() => setEditTank(null)} onSaved={() => { setEditTank(null); reload(); }} />}
      {meterFor && <AddMeter tank={meterFor} onClose={() => setMeterFor(null)} onSaved={() => { setMeterFor(null); reload(); }} />}
    </div>
  );
}

/** A new dispenser meter on an existing tank, with the totalizer reading showing on it today. */
function AddMeter({ tank, onClose, onSaved }: { tank: any; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ label: "", totalizer: "" });
  const { busy, run } = useAction();
  return (
    <Modal open onClose={onClose} title={`New meter on ${tank.name}`}>
      <form className="space-y-3" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api(`/tanks/${tank.id}/nozzles`, { body: { label: f.label || undefined, totalizer: Number(f.totalizer) || 0 } }), "Meter added")) onSaved(); }}>
        <Field label="Name on the dispenser"><input className="input" placeholder={`e.g. Machine 3 left (${PRODUCTS[tank.product]})`} maxLength={30} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /></Field>
        <Field label="Totalizer reading now"><input className="input tabular-nums" type="number" inputMode="decimal" min={0} step="any" value={f.totalizer} onChange={(e) => setF({ ...f, totalizer: e.target.value })} /></Field>
        <p className="text-xs text-slate-500">It gets the next meter number and joins the next shift's handover sheet.</p>
        <div className="flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={busy}>Add meter</button></div>
      </form>
    </Modal>
  );
}

/** Meters of a station with their numbers (No.1, No.2 …); number and name can be changed, a dead meter retired or deleted. */
function Meters({ nozzles, onSaved }: { nozzles: any[]; onSaved: () => void }) {
  const [edit, setEdit] = useState<any | null>(null);
  const [resetting, setResetting] = useState<any | null>(null);
  const resets = useApi<any[]>("/meter-resets");
  const { busy, run } = useAction();
  return (
    <div className="mt-2">
      {resetting && <MeterResetModal nozzle={{ id: resetting.id, label: resetting.name ?? resetting.label }} running={!!resetting.busy} shiftBy={resetting.shift_by}
        lastReading={resetting.busy && resetting.shift_start != null ? resetting.shift_start : resetting.totalizer}
        onClose={() => setResetting(null)} onDone={() => { setEdit(null); onSaved(); resets.reload(); }} />}
      <div className="mb-1 text-xs font-medium text-slate-500">Meters (numbers show on shifts, reports and alerts — tap to change)</div>
      <div className="flex flex-wrap gap-2">
        {nozzles.map((n) => (
          <button key={n.id} type="button" onClick={() => setEdit({ id: n.id, meter_no: String(n.meter_no ?? ""), label: n.label, active: Boolean(n.active) })}
            className={`flex items-center gap-2 rounded-lg border border-slate-200 px-2 py-1 text-xs hover:bg-slate-50 ${n.active ? "" : "line-through opacity-50"}`}>
            <span className="flex h-6 w-6 items-center justify-center rounded-md bg-slate-800 font-bold text-white">{n.meter_no}</span>{n.label} · {PRODUCTS[n.product]}
          </button>
        ))}
      </div>
      {edit && (
        <form className="mt-2 flex flex-wrap items-end gap-2 rounded-lg bg-slate-50 p-2" onSubmit={async (e) => {
          e.preventDefault();
          if (await run(() => api(`/nozzles/${edit.id}`, { method: "PATCH", body: { meter_no: Number(edit.meter_no), label: edit.label } }), "Meter saved")) { setEdit(null); onSaved(); }
        }}>
          <Field label="Meter No."><input className="input w-20" type="number" inputMode="decimal" step="any" min={1} max={99} required value={edit.meter_no} onChange={(e) => setEdit({ ...edit, meter_no: e.target.value })} /></Field>
          <Field label="Name on the dispenser"><input className="input w-40" required maxLength={30} value={edit.label} onChange={(e) => setEdit({ ...edit, label: e.target.value })} /></Field>
          <button className="btn-primary" disabled={busy}>Save</button><button type="button" className="btn-secondary" onClick={() => setEdit(null)}>Cancel</button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => run(() => api(`/nozzles/${edit.id}`, { method: "PATCH", body: { active: !edit.active } }), edit.active ? "Meter retired" : "Meter restored").then(() => { setEdit(null); onSaved(); })}>{edit.active ? "Retire" : "Restore"}</button>
          <button type="button" className="btn-secondary" disabled={busy} title="Meter repair se aaya / badla / reading zero ho gayi" onClick={() => {
            setResetting(nozzles.find((x) => x.id === edit.id)); // a meter in a running shift opens the same window in "chalti shift" mode
          }}>🔧 Meter reset / repair</button>
          <button type="button" className="btn-secondary !text-rose-700" disabled={busy} onClick={async () => await askConfirm("Delete this meter? Only possible if it never ran a shift.") && run(() => api(`/nozzles/${edit.id}`, { method: "DELETE" }), "Meter deleted").then(() => { setEdit(null); onSaved(); })}>Delete</button>
          <span className="w-full text-xs text-slate-500">If another meter already has this number, the two swap numbers. A retired meter leaves the handover sheet but keeps its history.</span>
        </form>
      )}
      {(() => {
        const mine = (resets.data ?? []).filter((m) => nozzles.some((n) => n.id === m.nozzle_id)).slice(0, 5);
        return mine.length > 0 && (
          <div className="mt-2 rounded-lg border border-slate-200 p-2 text-xs">
            <div className="mb-1 font-medium text-slate-600">🔧 Meter resets (aakhri {mine.length})</div>
            {mine.map((m) => <div key={m.id} className="text-slate-600"><b>{m.meter}</b> · {num(m.old_reading, 2)} → {num(m.new_reading, 2)}{m.gap_l > 0 ? ` · ${num(m.gap_l, 2)} L bina bill` : ""} · {m.reason} · {m.created_by} · {new Date(m.created_at).toLocaleDateString("en-PK", { day: "2-digit", month: "short" })}</div>)}
          </div>
        );
      })()}
    </div>
  );
}

/** Operating limits that used to be fixed in the code. */
function Limits({ l, loyaltyRate, onSaved }: { l?: Record<string, any>; loyaltyRate?: number; onSaved: () => void }) {
  const [f, setF] = useState({ test_limit_l: String(l?.test_limit_l ?? 10), shortage_min: String(l?.shortage_min ?? 100), utility_alert_pct: String(l?.utility_alert_pct ?? 15), shortage_tolerance_pct: String(l?.shortage_tolerance_pct ?? 0.2), shift_hours: String(l?.shift_hours ?? 24), khata_discount_max: String(l?.khata_discount_max ?? 500), direct_discount_max: String(l?.direct_discount_max ?? 5000), direct_discount_alert: String(l?.direct_discount_alert ?? 10000), attend_max_m: String(l?.attend_max_m ?? 0), loyalty_rate: String(loyaltyRate ?? 100), pin_admin: Boolean(l?.pin_admin) });
  const { busy, run } = useAction();
  return (
    <form className="card grid grid-cols-1 gap-3 p-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); run(() => api("/settings", { method: "PUT", body: { loyalty_rate: Number(f.loyalty_rate), limits: { test_limit_l: Number(f.test_limit_l), shortage_min: Number(f.shortage_min), utility_alert_pct: Number(f.utility_alert_pct), shortage_tolerance_pct: Number(f.shortage_tolerance_pct), shift_hours: Number(f.shift_hours), khata_discount_max: Number(f.khata_discount_max), direct_discount_max: Number(f.direct_discount_max), direct_discount_alert: Number(f.direct_discount_alert), attend_max_m: Number(f.attend_max_m), pin_admin: f.pin_admin } } }), "Limits saved").then(onSaved); }}>
      <h2 id="set-limits" className="scroll-mt-20 font-semibold sm:col-span-2">Limits & tolerances</h2>
      <div className="sm:col-span-2">
        <span className="label">Shift length — reminder to close fires after this. Set it to how long one salesman's shift runs.</span>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <input className="input w-28" type="number" inputMode="decimal" step="any" min={1} max={72} aria-label="Shift hours" value={f.shift_hours} onChange={(e) => setF({ ...f, shift_hours: e.target.value })} />
          <span className="text-sm text-slate-500">hours</span>
          {[["1 shift · 24h", 24], ["2 shifts · 12h", 12], ["3 shifts · 8h", 8]].map(([lbl, h]) => (
            <button key={h as number} type="button" onClick={() => setF({ ...f, shift_hours: String(h) })}
              className={`rounded-lg px-3 py-1.5 text-sm ring-1 ${Number(f.shift_hours) === h ? "bg-brand-50 font-semibold text-brand-800 ring-brand-500" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"}`}>{lbl as string}</button>
          ))}
        </div>
        <p className="mt-1 text-xs text-slate-500">Ek 24-ghante shift ho to 24; din-raat 2 shift ho to 12; 3 shift ho to 8. Har salesman ki shift alag track hoti hai, chahe ek ho ya kai — bas har bande ki duty time Staff page pe set kar dein.</p>
      </div>
      <label className="block"><span className="label">Test litres allowed per shift (returned to the tank)</span><input className="input" type="number" inputMode="decimal" step="any" min={0} max={500} value={f.test_limit_l} onChange={(e) => setF({ ...f, test_limit_l: e.target.value })} /></label>
      <label className="block"><span className="label">Cash shortage below this (Rs) is ignored, not charged to the salesman</span><input className="input" type="number" inputMode="decimal" step="any" min={0} value={f.shortage_min} onChange={(e) => setF({ ...f, shortage_min: e.target.value })} /></label>
      <label className="block"><span className="label">Tanker transit loss allowed (% of invoice) before a claim</span><input className="input" type="number" inputMode="decimal" min={0} max={2} step="any" value={f.shortage_tolerance_pct} onChange={(e) => setF({ ...f, shortage_tolerance_pct: e.target.value })} /></label>
      <label className="block"><span className="label">Utility bill jump that raises an alert (% over last month)</span><input className="input" type="number" inputMode="decimal" step="any" min={0} max={500} value={f.utility_alert_pct} onChange={(e) => setF({ ...f, utility_alert_pct: e.target.value })} /></label>
      <label className="block"><span className="label">Khata discount a salesman can give per sale (Rs) — more needs the manager / CEO</span><input className="input" type="number" inputMode="decimal" step="any" min={0} value={f.khata_discount_max} onChange={(e) => setF({ ...f, khata_discount_max: e.target.value })} /></label>
      <label className="block"><span className="label">Direct (walk-in) discount a salesman can give per sale (Rs) — more needs the manager / CEO</span><input className="input" type="number" inputMode="decimal" step="any" min={0} value={f.direct_discount_max} onChange={(e) => setF({ ...f, direct_discount_max: e.target.value })} /></label>
      <label className="block"><span className="label">Alert the manager when one shift's direct discounts reach (Rs)</span><input className="input" type="number" inputMode="decimal" step="any" min={0} value={f.direct_discount_alert} onChange={(e) => setF({ ...f, direct_discount_alert: e.target.value })} /></label>
      <label className="block sm:col-span-2"><span className="label">QR attendance geofence — a worker's QR check-in is blocked beyond this many metres from the station (0 = off, location still recorded)</span><input className="input" type="number" inputMode="decimal" step="any" min={0} max={100000} value={f.attend_max_m} onChange={(e) => setF({ ...f, attend_max_m: e.target.value })} /></label>
      <label className="block"><span className="label">Loyalty: 1 point per this many rupees of fuel (0 = loyalty off)</span><input className="input" type="number" inputMode="decimal" step="any" min={0} max={100000} value={f.loyalty_rate} onChange={(e) => setF({ ...f, loyalty_rate: e.target.value })} /></label>
      <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={f.pin_admin} onChange={(e) => setF({ ...f, pin_admin: e.target.checked })} /> Let the owner (admin) also sign in with a 4-digit PIN on the pump tablet</label>
      <div className="sm:col-span-2"><button className="btn-primary" disabled={busy}>Save</button></div>
    </form>
  );
}

const SWITCHES: [string, string, string][] = [
  ["khata_receipts", "WhatsApp receipt for every khata fill", "Police stations, schools, offices and other khata accounts get litres, rate, slip and new balance after each fill."],
  ["wholesale_messages", "WhatsApp to wholesale clients", "Each supply, payment and return, and their new rate when the pump price changes."],
  ["khata_auto_block", "Put overdue khata on hold", "An account with no payment for the days set below is put on hold at the POS until it pays; the customer is told on WhatsApp."],
  ["ask_rating", "Ask customers to rate each fill (1–5)", "After a fill on a customer's account they get a WhatsApp; a bad rating asks what went wrong, opens a complaint and alerts the manager."],
  ["wa_approvals", "Approvals on WhatsApp", "A manager's price change (when two-person rule is on) or an expense above the limit is sent to the owner — reply 1 to approve, 2 to reject."],
  ["shortage_to_staff", "Put cash shortages on the salesman's account", "When a shift closes short (above the amount set in Limits below), the amount is added to the salesman's staff account to adjust from salary."],
];
function AutoSwitches({ values, review, onSaved }: { values: Record<string, boolean>; review?: string; onSaved: () => void }) {
  const { run } = useAction();
  const [url, setUrl] = useState(review ?? "");
  return (
    <div className="card divide-y divide-slate-100">
      <h2 id="set-messages" className="scroll-mt-20 p-4 pb-2 font-semibold">Automatic messages & bookkeeping</h2>
      <form className="flex flex-wrap items-end gap-2 p-4" onSubmit={(e) => { e.preventDefault(); run(() => api("/settings", { method: "PUT", body: { google_review_url: url } }), "Saved").then(onSaved); }}>
        <label className="min-w-[260px] flex-1"><span className="label">Google review link (shown on the customer's digital receipt)</span>
          <input className="input" type="url" placeholder="https://g.page/r/…/review" value={url} onChange={(e) => setUrl(e.target.value)} /></label>
        <button className="btn-secondary">Save</button>
      </form>
      {SWITCHES.map(([k, title, text]) => (
        <label key={k} className="flex cursor-pointer items-start gap-3 p-4">
          <input type="checkbox" className="mt-1 h-5 w-5" checked={values[k] !== false}
            onChange={(e) => run(() => api("/settings", { method: "PUT", body: { automation: { [k]: e.target.checked } } }), e.target.checked ? "Turned on" : "Turned off").then(onSaved)} />
          <span><span className="block font-medium">{title}</span><span className="text-sm text-slate-600">{text}</span></span>
        </label>
      ))}
    </div>
  );
}

function KhataRules({ r, onSaved }: { r?: { block_days: number; block_institutions: boolean; late_fee_pct: number }; onSaved: () => void }) {
  const [f, setF] = useState({ block_days: String(r?.block_days ?? 60), block_institutions: r?.block_institutions ?? false, late_fee_pct: String(r?.late_fee_pct ?? 0) });
  const { busy, run } = useAction();
  return (
    <form className="card grid grid-cols-1 gap-3 p-4 sm:grid-cols-3" onSubmit={(e) => { e.preventDefault(); run(() => api("/settings", { method: "PUT", body: { khata_rules: { block_days: Number(f.block_days), block_institutions: f.block_institutions, late_fee_pct: Number(f.late_fee_pct) } } }), "Khata rules saved").then(onSaved); }}>
      <h2 id="set-khata" className="scroll-mt-20 font-semibold sm:col-span-3">Khata rules</h2>
      <label className="block"><span className="label">Hold khata after no payment for (days)</span><input className="input" type="number" inputMode="decimal" step="any" min={15} max={365} value={f.block_days} onChange={(e) => setF({ ...f, block_days: e.target.value })} /></label>
      <label className="block"><span className="label">Late-payment charge per month (%, 0 = off)</span><input className="input" type="number" inputMode="decimal" min={0} max={5} step="0.1" value={f.late_fee_pct} onChange={(e) => setF({ ...f, late_fee_pct: e.target.value })} /></label>
      <label className="flex items-center gap-2 self-end pb-2 text-sm"><input type="checkbox" checked={f.block_institutions} onChange={(e) => setF({ ...f, block_institutions: e.target.checked })} /> Also hold police / government / school accounts</label>
      <p className="text-xs text-slate-500 sm:col-span-3">Institutions are never charged a late fee. Their bills can be tracked with PO numbers on each account's khata page.</p>
      <div className="sm:col-span-3"><button className="btn-primary" disabled={busy}>Save</button></div>
    </form>
  );
}

function Safety({ twofa, voidPin, faceMatch, idleHours, allowedIps, yourIp, onTwofa }: { twofa?: boolean; voidPin?: boolean; faceMatch?: boolean; idleHours?: number; allowedIps?: string; yourIp?: string; onTwofa?: () => void }) {
  const { data, reload } = useApi<any>("/safety");
  const { run } = useAction();
  const [idle, setIdle] = useState(String(idleHours ?? 12));
  const [ips, setIps] = useState(allowedIps ?? "");
  if (!data) return null;
  return (
    <div className="card space-y-3 p-4">
      <h2 id="set-safety" className="scroll-mt-20 font-semibold">Safety rules</h2>
      <label className="flex items-start gap-3"><input type="checkbox" className="mt-1 h-5 w-5" checked={data.price_approval}
        onChange={(e) => run(() => api("/safety", { method: "PUT", body: { price_approval: e.target.checked } }), "Saved").then(reload)} />
        <span><span className="block font-medium">Two-person approval for price changes</span><span className="text-sm text-slate-600">A manager's new prices wait until the admin approves them (admin gets a notification). Big expenses already need approval above the expense limit.</span></span></label>
      <label className="flex items-start gap-3"><input type="checkbox" className="mt-1 h-5 w-5" defaultChecked={twofa}
        onChange={(e) => run(() => api("/settings", { method: "PUT", body: { admin_2fa: e.target.checked } }), e.target.checked ? "Two-factor on" : "Two-factor off").then(() => onTwofa?.())} />
        <span><span className="block font-medium">Two-factor login for the owner (admin)</span><span className="text-sm text-slate-600">On by default once WhatsApp is connected. After the password, a 6-digit code is sent to the admin's WhatsApp number — needed to finish signing in. Make sure every admin has a WhatsApp number on the Users page. (If WhatsApp isn't connected yet, 2FA stays off so nobody is locked out.)</span></span></label>
      <label className="flex items-start gap-3"><input type="checkbox" className="mt-1 h-5 w-5" defaultChecked={voidPin !== false}
        onChange={(e) => run(() => api("/settings", { method: "PUT", body: { void_pin: e.target.checked } }), e.target.checked ? "Mansookh par PIN on" : "Mansookh par PIN off").then(() => onTwofa?.())} />
        <span><span className="block font-medium">PIN before cancelling an entry · <span className="font-normal">mansookh par PIN</span></span><span className="text-sm text-slate-600">Every void / undo / delete asks the person for their own 4-digit PIN, so an open screen can't be used to wipe entries. 5 wrong PINs lock it for 10 minutes and you get an alert. Someone with no PIN sets one (with their password) the first time.</span></span></label>
      <label className="flex items-start gap-3"><input type="checkbox" className="mt-1 h-5 w-5" defaultChecked={faceMatch}
        onChange={(e) => run(() => api("/settings", { method: "PUT", body: { attend_face_match: e.target.checked } }), e.target.checked ? "Face match on" : "Face match off").then(() => onTwofa?.())} />
        <span><span className="block font-medium">Attendance selfie face-match (AI)</span><span className="text-sm text-slate-600">Needs Claude AI on. Each check-in selfie is compared to the worker's saved face (set it with the 📷 button on the Kiosk QR card). A mismatch only raises an alert for you to review — it never blocks the worker, so no one is wrongly locked out.</span></span></label>
      <form className="border-t border-slate-100 pt-3" onSubmit={(e) => { e.preventDefault(); run(() => api("/settings", { method: "PUT", body: { session_idle_hours: Number(idle) } }), "Saved"); }}>
        <label className="block"><span className="label">Auto sign-out after idle hours (0 = off) — a forgotten open session signs out by itself</span>
          <span className="mt-1 flex items-center gap-2"><input className="input w-28" type="number" inputMode="numeric" min={0} max={168} value={idle} onChange={(e) => setIdle(e.target.value)} /><span className="text-sm text-slate-500">hours</span><button className="btn-secondary">Save</button></span></label>
      </form>
      <form className="border-t border-slate-100 pt-3" onSubmit={(e) => { e.preventDefault(); run(() => api("/settings", { method: "PUT", body: { login_allowed_ips: ips } }), "Saved").then(() => onTwofa?.()); }}>
        <label className="block"><span className="label">Login IP allow-list (admin / manager only) — leave empty for no restriction</span>
          <input className="input mt-1" placeholder="e.g. 39.50.0.0/16, 203.0.113.5" value={ips} onChange={(e) => setIps(e.target.value)} /></label>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-600">
          <span>Aap ki abhi ki IP: <b className="font-mono">{yourIp ?? "?"}</b></span>
          {yourIp && <button type="button" className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-semibold" onClick={() => setIps(ips.trim() ? `${ips.trim()}, ${yourIp}` : yourIp)}>+ meri IP add karein</button>}
          <button className="btn-secondary ml-auto">Save</button>
        </div>
        <p className="mt-1 text-[11px] text-amber-700">Dhyan: ghalat IP daalne par aap khud bhi lock ho sakte hain. Pehle apni IP add karein. Staff/PIN login par asar nahi.</p>
      </form>
    </div>
  );
}


const HW_STATUS: Record<string, { label: string; cls: string }> = {
  pending: { label: "Pending", cls: "bg-amber-100 text-amber-800" }, planned: { label: "Planned", cls: "bg-sky-100 text-sky-800" },
  installed: { label: "Installed", cls: "bg-indigo-100 text-indigo-800" }, live: { label: "Live ✓", cls: "bg-emerald-100 text-emerald-800" },
};
function Hardware() {
  const { data, reload } = useApi<any[]>("/hardware");
  const { run } = useAction();
  if (!data) return null;
  return (
    <div className="card p-4">
      <h2 id="set-hardware" className="scroll-mt-20 mb-1 font-semibold">Hardware connections</h2>
      <p className="mb-2 text-sm text-slate-600">Mark where each piece stands. Everything in the app already works without them; marking one “Live” is just for your own record.</p>
      <ul className="space-y-2">{data.map((x) => (
        <li key={x.key} className="flex flex-wrap items-start gap-3 rounded-lg bg-slate-50 p-2 text-sm">
          <select className={`mt-0.5 rounded px-2 py-0.5 text-xs font-semibold ${HW_STATUS[x.status]?.cls ?? HW_STATUS.pending.cls}`} aria-label={`${x.name ?? x.label ?? "Hardware"} status`} value={x.status}
            onChange={(e) => run(() => api(`/hardware/${x.key}`, { method: "PUT", body: { status: e.target.value } }), "Saved").then(reload)}>
            {Object.entries(HW_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          <span className="min-w-0 flex-1"><b>{x.name}</b><span className="block text-slate-600">{x.gives}</span></span>
        </li>
      ))}</ul>
    </div>
  );
}

const SENS: [string, string, string][] = [
  ["dip_var_warn", "Dip vs book stock — warn at (%)", "A dip that differs from book stock by this much raises a warning (possible leak, miscalibration or theft)."],
  ["dip_var_crit", "Dip vs book stock — serious at (%)", "A bigger difference is flagged as serious."],
  ["delivery_short_warn", "Tanker short delivery — warn at (%)", "A tanker arriving short by this much of the invoice raises a warning."],
  ["delivery_short_crit", "Tanker short delivery — serious at (%)", "A bigger shortage is flagged as serious."],
  ["cash_short_warn", "Cash short — warn at (Rs)", "A shift closing short by this much raises a warning."],
  ["cash_short_crit", "Cash short — serious at (Rs)", "A bigger shortage is flagged as serious."],
  ["sales_drop_pct", "Sales drop — alert at (%)", "Yesterday's litres falling this far below the 4-week average raises an alert."],
  ["low_stock_days", "Low stock — alert when days to reorder ≤", "A tank this many days from its reorder level raises a low-stock alert."],
  ["shift_dip_alert_l", "Shift dip vs meter — alert at (litres)", "At shift close, if the salesman's tank dip and the meter sale differ by more than this many litres, the manager is alerted (possible leak, evaporation or theft)."],
];
/** How touchy the loss / fraud / low-stock alerts are. */
function AlertSensitivity({ s, onSaved }: { s?: Record<string, number>; onSaved: () => void }) {
  const [f, setF] = useState<Record<string, string>>({});
  useEffect(() => { if (s) setF(Object.fromEntries(Object.entries(s).map(([k, v]) => [k, String(v)]))); }, [s]);
  const { busy, run } = useAction();
  if (!s) return null;
  return (
    <form className="card p-4" onSubmit={(e) => { e.preventDefault(); run(() => api("/settings", { method: "PUT", body: { sensitivity: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Number(v)])) } }), "Alert sensitivity saved").then(onSaved); }}>
      <h2 id="set-alerts" className="scroll-mt-20 font-semibold">Alert sensitivity</h2>
      <p className="mb-3 text-sm text-slate-600">How soon the system warns about stock loss, short deliveries, cash shortages and low stock. Lower numbers = more sensitive.</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {SENS.map(([k, label, hint]) => (
          <label key={k} className="block"><span className="label">{label}</span>
            <input className="input" type="number" inputMode="decimal" min={0} step="0.1" value={f[k] ?? ""} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
            <span className="mt-0.5 block text-xs text-slate-400">{hint}</span></label>
        ))}
      </div>
      <div className="mt-3"><button className="btn-primary" disabled={busy}>Save</button></div>
    </form>
  );
}


/** Off-site copies: every backup is also uploaded to Google Drive and/or Dropbox, connected from here (no shell needed). */

/** SaaS: the database holds every pump, so backups and cloud copies live with the platform owner, not on a pump's settings page. */
function SaasBackupsNote() {
  return (
    <div className="card p-4">
      <h2 id="set-backups" className="scroll-mt-20 font-semibold">Backups</h2>
      <p className="mt-1 text-sm text-slate-600">Aap ka data Petrol PumpAI platform par har raat khud backup hota hai (persistent storage + cloud copy). Apne records ka export chahiye to Reports → Ledger export / Excel istemal karein.</p>
    </div>
  );
}
