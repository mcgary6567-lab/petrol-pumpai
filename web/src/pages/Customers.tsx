import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Plus, MessageCircle, Wallet, BellRing, Car, Pencil, Trash2, Eye } from "lucide-react";
import { VoidWithReason } from "./Corrections";
import { FullEditEntry } from "../components/FullEdit";
import { EntryView } from "../components/EntryView";
import { ImportExport } from "../components/ImportExport";
import { PrintListButton } from "../components/PrintList";
import { WhatsAppDoc } from "../components/WhatsAppDoc";
import { KhataBulkRateButton } from "../components/KhataBulkRate";
import { PartyAdmin } from "../components/PartyAdmin";

import { api, useApi } from "../lib/api";
import { IdTag, Badge, CnicInput, Empty, ErrorBox, Field, ListTools, Loading, Modal, PageHeader, Pager, PhoneInput, Stat, statusTone, useAction, useListFilter, usePaged } from "../components/ui";
import { dOnly, PRODUCTS, ago, d, dt, num, phone, pkr } from "../lib/format";
import { useAuth } from "../App";
import { OpeningBalanceField, type AdvanceReceipt } from "../components/OpeningBalanceField";
import { useLookups } from "../lib/lookups";
import KhataStatement from "../components/KhataStatement";
import { AccountForm } from "../components/QuickAdd";
import { TYPE_ICON } from "./Pos";
import { ProofPhotos, ProofThumbs } from "../components/Capture";
import { AccountPicker } from "../components/BankParts";
import { KhataVoice } from "../components/KhataVoice";
import { Ur } from "../components/VoiceShell";
import { useMovable, ShiftPaymentButton, LinkedClientChip } from "../components/PartyShift";
import { askConfirm, askText } from "../components/Ask";

const SEGMENTS = ["", "VIP", "Regular", "At risk", "New", "Fleet", "Agri", "Institution"];
const segTone: Record<string, string> = { VIP: "violet", Regular: "green", "At risk": "red", New: "blue", Fleet: "amber", Agri: "amber", Institution: "blue" };
/** Client-side chips over the loaded list — each one reads only columns every customer row carries. */
const CHIPS: { k: string; label: string; keep: (c: any) => boolean }[] = [
  { k: "", label: "All · سب", keep: () => true },
  { k: "due", label: "Has balance · بقایا", keep: (c) => c.balance > 0.5 },
  { k: "adv", label: "Advance · ایڈوانس", keep: (c) => c.balance < -0.5 },
  { k: "over", label: "Over limit · حد سے زیادہ", keep: (c) => c.credit_limit > 0 && c.balance > c.credit_limit },
  { k: "hold", label: "Blocked · روکا", keep: (c) => Boolean(c.khata_blocked) },
];
// customer types come from Settings → Lists

export default function Customers() {
  const { id } = useParams();
  const { can } = useAuth();
  const nav = useNavigate();
  const [q, setQ] = useState("");
  const [seg, setSeg] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const list = useApi<any[]>(`/customers?q=${encodeURIComponent(q)}&segment=${encodeURIComponent(seg)}${showArchived ? "&all=1" : ""}`);
  const [adding, setAdding] = useState(false);
  const [chip, setChip] = useState("");
  const keep = CHIPS.find((c) => c.k === chip)?.keep;
  const rows = useListFilter(list.data, { keep });
  const paged = usePaged(rows, 10);
  const chips = CHIPS.map((c) => ({ k: c.k, label: c.label, n: c.k ? (list.data ?? []).filter(c.keep).length : undefined }));

  return (
    <div>
      <PageHeader title="Customers" subtitle="AI-segmented CRM with churn & credit-risk scores"
        actions={<div className="flex flex-wrap gap-2"><PrintListButton title="Customers & khata · کھاتہ" subtitle={[q && `search "${q}"`, seg, chips.find((x) => x.k === chip && x.k)?.label, showArchived && "incl. archived"].filter(Boolean).join(" · ") || "All customers"} rows={rows}
            columns={[
              { label: "Customer", v: (c: any) => c.name, sub: (c: any) => [phone(c.phone), c.type !== "retail" ? c.type : "", c.vehicle_no].filter(Boolean).join(" · ") },
              { label: "Segment", v: (c: any) => c.segment },
              { label: "30-day spend", r: true, v: (c: any) => pkr(c.spend_30d ?? 0), total: (rs: any[]) => pkr(rs.reduce((a, c) => a + Number(c.spend_30d ?? 0), 0)) },
              { label: "Due · بقایا", r: true, v: (c: any) => c.balance > 0.5 ? pkr(c.balance) : "—", total: (rs: any[]) => pkr(rs.reduce((a, c) => a + Math.max(0, c.balance ?? 0), 0)) },
              { label: "Advance · ایڈوانس", r: true, v: (c: any) => c.balance < -0.5 ? pkr(-c.balance) : "—", total: (rs: any[]) => pkr(rs.reduce((a, c) => a + Math.max(0, -(c.balance ?? 0)), 0)) },
              { label: "Points", r: true, v: (c: any) => num(c.loyalty_points) },
              { label: "Last visit", v: (c: any) => ago(c.last_visit_at) },
            ]} /><KhataBulkRateButton /><WhatsAppDoc kind="customer_list" id={0} label="WhatsApp" /><ImportExport kind="customers" canImport={can("customers.create")} onDone={list.reload} /><button className="btn-primary" onClick={() => setAdding(true)}><Plus size={16} /> {can("credit.set_limit") ? "Add customer / khata" : "Add customer"}</button></div>} />
      <div className="card">
        <div className="border-b border-slate-200 p-3 pb-1">
          <ListTools q={q} onQ={setQ} placeholder="Name, phone or vehicle plate · نام، فون یا گاڑی" chips={chips} chip={chip} onChip={setChip} shown={rows.length} total={list.data?.length}
            right={<>
              <select className="input w-auto" aria-label="Customer segment" value={seg} onChange={(e) => setSeg(e.target.value)}>
                {SEGMENTS.map((s) => <option key={s} value={s}>{s || "All segments"}</option>)}
              </select>
              <label className="flex items-center gap-1.5 whitespace-nowrap text-sm text-slate-600"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label>
            </>} />
        </div>
        {list.error && <div className="p-3"><ErrorBox error={list.error} /></div>}
        {/* phone: one card per customer */}
        <ul className="divide-y divide-slate-100 sm:hidden">
          {paged.slice.map((c) => (
            <li key={c.id} className="cursor-pointer px-4 py-3 active:bg-slate-50" onClick={() => nav(`/customers/${c.id}`)}>
              <div className="flex items-start justify-between gap-2">
                <span className="min-w-0 font-semibold">{TYPE_ICON[c.type] && c.type !== "retail" ? `${TYPE_ICON[c.type]} ` : ""}{c.name}</span>
                <span className="shrink-0 text-right"><span className="block font-semibold tabular-nums">{pkr(c.spend_30d ?? 0)}</span><span className="text-[11px] text-slate-500">30 days · <Ur>خرچ</Ur></span></span>
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500">
                {c.segment && <Badge tone={segTone[c.segment]}>{c.segment}</Badge>}
                <span>{phone(c.phone)}</span>
                {c.balance > 0.5 && <span className="font-medium text-slate-700">Khata {pkr(c.balance)}</span>}{c.balance < -0.5 && <span className="font-medium text-emerald-700">Advance {pkr(-c.balance)}</span>}
                <span>{num(c.loyalty_points)} pts</span>
                <span>Visit {ago(c.last_visit_at)}</span>
                {!c.opt_in && <span>opted out</span>}
              </div>
              <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-500">
                <span className="flex items-center gap-1.5">Churn <RiskBar v={c.churn_score * 100} /></span>
                {c.credit_limit > 0 && <span className="flex items-center gap-1.5">Credit <RiskBar v={c.risk_score} /></span>}
              </div>
            </li>
          ))}
        </ul>
        {list.loading && !list.data && <div className="sm:hidden"><Loading /></div>}
        {list.data && !rows.length && <div className="sm:hidden"><Empty>No customers found</Empty></div>}
        <div className="hidden overflow-x-auto sm:block">
          <table className="w-full">
            <thead><tr>
              <th className="th">Customer</th><th className="th">Segment</th><th className="th text-right">30-day spend</th><th className="th text-right">Khata</th>
              <th className="th hidden text-right lg:table-cell">Points</th><th className="th hidden lg:table-cell">Churn risk</th><th className="th">Credit risk</th><th className="th">Last visit</th>
            </tr></thead>
            <tbody>
              {paged.slice.map((c) => (
                <tr key={c.id} className="cursor-pointer hover:bg-slate-50" onClick={() => nav(`/customers/${c.id}`)}>
                  <td className="td"><div className="font-medium">{TYPE_ICON[c.type] && c.type !== "retail" ? `${TYPE_ICON[c.type]} ` : ""}{c.name}</div><div className="text-xs text-slate-500">{phone(c.phone)} · {c.type}{!c.opt_in && " · opted out"}</div></td>
                  <td className="td">{c.segment && <Badge tone={segTone[c.segment]}>{c.segment}</Badge>}</td>
                  <td className="td text-right tabular-nums">{pkr(c.spend_30d ?? 0)}</td>
                  <td className="td text-right tabular-nums">{c.balance > 0.5 ? pkr(c.balance) : c.balance < -0.5 ? <span className="text-emerald-700">Adv. {pkr(-c.balance)}</span> : "—"}</td>
                  <td className="td hidden text-right tabular-nums lg:table-cell">{num(c.loyalty_points)}</td>
                  <td className="td hidden lg:table-cell"><RiskBar v={c.churn_score * 100} /></td>
                  <td className="td">{c.credit_limit > 0 ? <RiskBar v={c.risk_score} /> : <span className="text-xs text-slate-400">no credit</span>}</td>
                  <td className="td text-xs text-slate-500">{ago(c.last_visit_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {list.loading && !list.data && <Loading />}
          {list.data && !rows.length && <Empty>No customers found</Empty>}
        </div>
        <div className="px-4 pb-3"><Pager {...paged} /></div>
      </div>
      {adding && <AccountForm khata={can("credit.set_limit")} onClose={() => setAdding(false)} onSaved={(c) => { setAdding(false); list.reload(); nav(`/customers/${c.id}`); }} />}
      {id && <CustomerDetail id={id} onClose={() => nav("/customers")} onChanged={list.reload} />}
    </div>
  );
}

function RiskBar({ v }: { v: number }) {
  const val = Math.round(v ?? 0);
  const color = val >= 60 ? "#e34948" : val >= 35 ? "#eda100" : "#1baf7a";
  return (
    <div className="flex items-center gap-2" title={`${val}/100`}>
      <div className="h-1.5 w-16 rounded-full bg-slate-100"><div className="h-full rounded-full" style={{ width: `${val}%`, background: color }} /></div>
      <span className="w-6 text-xs tabular-nums text-slate-600">{val}</span>
    </div>
  );
}

function CustomerForm({ open, onClose, onSaved, initial }: { open: boolean; onClose: () => void; onSaved: (c: any) => void; initial?: any }) {
  const { can } = useAuth();
  const types = useLookups("customer_type");
  const [f, setF] = useState<any>(initial ?? { name: "", phone: "", type: "retail", city: "", credit_limit: 0, opt_in: true, opening_balance: "", opening_kind: "due" });
  const [receipt, setReceipt] = useState<AdvanceReceipt>({ method: "Cash", account_id: null });
  const { busy, run } = useAction();
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const body: any = { ...f, credit_limit: Number(f.credit_limit) || 0, opt_in: !!f.opt_in };
    if (!can("credit.set_limit")) { delete body.credit_limit; delete body.opening_balance; delete body.opening_kind; }
    else if (!initial) {
      body.opening_balance = Math.abs(Number(f.opening_balance) || 0) || undefined;
      if (body.opening_balance && f.opening_kind === "advance" && receipt.method) { body.opening_method = receipt.method; body.opening_account_id = receipt.account_id; }
    }
    if (initial) { delete body.opening_balance; delete body.opening_kind; }
    const r = await run(() => initial ? api(`/customers/${initial.id}`, { method: "PATCH", body }) : api("/customers", { body }), "Customer saved");
    if (r) { onSaved(r); onClose(); }
  };
  return (
    <Modal open={open} onClose={onClose} title={initial ? "Edit customer" : "Add customer"}>
      <form onSubmit={save} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="Name"><input className="input" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="WhatsApp number"><PhoneInput required value={f.phone} onChange={(v) => setF({ ...f, phone: v })} /></Field>
        <Field label="Type"><select className="input" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>
          {types.list.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}</select></Field>
        <Field label="City"><input className="input" value={f.city ?? ""} onChange={(e) => setF({ ...f, city: e.target.value })} /></Field>
        {can("credit.set_limit") ? <Field label="Khata credit limit (Rs)"><input className="input" type="number" inputMode="decimal" step="any" min={0} value={f.credit_limit} onChange={(e) => setF({ ...f, credit_limit: e.target.value })} /></Field>
          : <div className="pt-5 text-xs text-slate-500">Khata credit limits are set by the admin.</div>}
        <label className="flex items-center gap-2 pt-6 text-sm"><input type="checkbox" checked={!!f.opt_in} onChange={(e) => setF({ ...f, opt_in: e.target.checked })} /> WhatsApp marketing opt-in</label>
        {can("credit.set_limit") && !initial && <OpeningBalanceField amount={f.opening_balance} kind={f.opening_kind} onChange={(amount, kind) => setF({ ...f, opening_balance: amount, opening_kind: kind })} label="Opening balance (Rs) — purana hisaab ya advance" receipt={receipt} onReceipt={setReceipt} />}
        {can("credit.set_limit") && initial && <p className="sm:col-span-2 text-xs text-slate-500">Opening balance / advance badalna ho: System → Opening balances (go-live).</p>}
        <div className="sm:col-span-2 flex justify-end gap-2"><button type="button" className="btn-secondary" onClick={onClose}>Cancel</button><button className="btn-primary" disabled={busy}>Save</button></div>
      </form>
    </Modal>
  );
}

function CustomerDetail({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { can, user } = useAuth();
  const canBackdate = ["admin", "manager"].includes(user?.role ?? "");
  const [entryDate, setEntryDate] = useState("");
  const { data: c, reload, error } = useApi<any>(`/customers/${id}`);
  const { busy, run } = useAction();
  const [pay, setPay] = useState<"credit" | "debit" | "refund" | null>(null);
  const [amount, setAmount] = useState("");
  const [photos, setPhotos] = useState<number[]>([]);
  const [method, setMethod] = useState("Cash");
  const [account, setAccount] = useState<number | null>(null);
  const [msg, setMsg] = useState("");
  const [edit, setEdit] = useState(false);
  const [plate, setPlate] = useState("");
  const [vfuel, setVfuel] = useState("");
  const [vlimit, setVlimit] = useState("");
  const [bill, setBill] = useState(false);
  const [lf, setLf] = useState({ q: "", from: "", to: "" }); // ledger search + date range (client-side, over the rows shown)
  const ledger = useListFilter<any>(c?.ledger, { ...lf, dateKey: "created_at", text: (l) => [l.note, l.ref, l.product, l.vehicle_no, l.slip_no, l.amount, l.type === "credit" ? "payment" : "charge"].filter(Boolean).join(" ") });
  const refresh = () => { reload(); onChanged(); };
  // CEO corrections on a khata line: sale / shop / opening / other-entry rows have their own editors (the server says which)
  const [editLine, setEditLine] = useState<any>(null);
  const [voidLine, setVoidLine] = useState<any>(null);
  const [viewLine, setViewLine] = useState<any>(null);
  const fixable = (l: any) => !/^(SALE-|SHOP-|oth-|open:|LATE-)/.test(String(l.ref ?? "")) && !l.product;
  // same person also a wholesale client: a payment booked here by mistake can be shifted to their wholesale khata
  const [shiftKey, setShiftKey] = useState(0);
  const creditIds = useMemo(() => (c?.ledger ?? []).filter((l: any) => l.type === "credit").map((l: any) => l.id), [c?.ledger]);
  const movable = useMovable("khata", creditIds, shiftKey);
  const lineActions = (l: any) => (
    <span className="ml-auto flex shrink-0 gap-1">
      <button className="btn-secondary !px-2 !py-1" aria-label="View entry" title="Poori detail dekhein" onClick={() => setViewLine(l)}><Eye size={13} /></button>
      {can("entries.edit") && fixable(l) && <button className="btn-secondary !px-2 !py-1" aria-label="Edit khata entry" title="Edit (CEO)" onClick={() => setEditLine(l)}><Pencil size={13} /></button>}
      {can("corrections.manage") && fixable(l) && <button className="btn-secondary !px-2 !py-1 !text-red-700" aria-label="Void khata entry" title="Void (CEO)" onClick={() => setVoidLine(l)}><Trash2 size={13} /></button>}
      {movable[l.id] === null && <ShiftPaymentButton side="khata" row={l} small onDone={() => { setShiftKey((k) => k + 1); refresh(); }} />}
    </span>
  );

  return (
    <Modal open onClose={onClose} title={c?.name ?? "Customer"} wide xl>
      {error && <ErrorBox error={error} />}
      {!c ? <Loading /> : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
            {phone(c.phone)} · {c.type} · {c.city ?? "—"} {c.segment && <Badge tone={segTone[c.segment]}>{c.segment}</Badge>} {!c.opt_in && <Badge tone="slate">Opted out</Badge>} {!c.active && <Badge tone="slate">Archived</Badge>}
            {can("customers.edit") && <button className="ml-auto min-h-9 px-1 text-xs text-brand-600 hover:underline" onClick={() => setEdit(true)}><Pencil size={12} className="inline" /> Edit</button>}
            {can("customers.edit") && <button className="min-h-9 px-1 text-xs text-slate-500 hover:underline" disabled={busy} onClick={async () => await askConfirm(c.active ? `Archive ${c.name}? They leave the POS, lists and campaigns; their history stays. Khata must be settled first.` : `Bring ${c.name} back?`) && run(() => api(`/customers/${c.id}/archive`, { body: { archived: !!c.active } }), c.active ? "Archived" : "Restored").then(() => { refresh(); onChanged(); })}>{c.active ? "Archive" : "Restore"}</button>}
            <PartyAdmin kind="customer" id={c.id} name={c.name} backTo="/customers" onDone={onChanged} className="!min-h-9 !px-2 !py-1 !text-xs" />
          </div>
          <LinkedClientChip customerId={c.id} />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label={c.balance < -0.5 ? "Advance with us · ایڈوانس" : "Khata balance"} value={pkr(Math.abs(c.balance))} tone={c.balance < -0.5 ? "green" : "slate"} hint={c.balance < -0.5 ? "Customer's cash lying with us — khata sales are cut from it first" : c.credit_limit ? `Limit ${pkr(c.credit_limit)}` : "No credit"} />
            <Stat label="Loyalty points" value={num(c.loyalty_points)} />
            <Stat label="Churn risk" value={`${Math.round(c.churn_score * 100)}%`} />
            <Stat label="Credit risk" value={c.credit_limit ? `${Math.round(c.risk_score)}/100` : "—"} />
          </div>
          <div className="grid grid-cols-2 gap-2 print:hidden sm:flex sm:flex-wrap">
            {c.conversation && can("whatsapp.inbox") && <Link className="btn-secondary" to={`/inbox/${c.conversation.id}`}><MessageCircle size={15} /> Open chat</Link>}
            {can("khata.manage") && <button className="btn-secondary flex-col !gap-0 text-center sm:flex-row sm:!gap-1.5" onClick={() => setPay("credit")}><Wallet size={15} /> Receive payment<span className="hidden sm:inline"> · </span><Ur className="block text-xs sm:inline sm:text-sm">رقم وصول</Ur></button>}
            {can("khata.manage") && <button className="btn-secondary flex-col !gap-0 text-center sm:flex-row sm:!gap-1.5" onClick={() => setPay("debit")}>+ Add charge<span className="hidden sm:inline"> · </span><Ur className="block text-xs sm:inline sm:text-sm">کھاتے میں لکھیں</Ur></button>}
            {can("khata.manage") && c.balance < -0.5 && <button className="btn-secondary flex-col !gap-0 text-center !text-emerald-700 sm:flex-row sm:!gap-1.5" onClick={() => { setPay("refund"); setAmount(String(Math.round(-c.balance))); setMethod("Cash"); }}><Wallet size={15} /> Advance wapas<span className="hidden sm:inline"> · </span><Ur className="block text-xs sm:inline sm:text-sm">ایڈوانس واپس</Ur></button>}
            {can("khata.manage") && (c.credit_limit > 0 || c.balance) ? <button className="btn-secondary flex-col !gap-0 text-center sm:flex-row sm:!gap-1.5" onClick={() => setBill(true)}>📄 Bill / statement<span className="hidden sm:inline"> · </span><Ur className="block text-xs sm:inline sm:text-sm">بل</Ur></button> : null}
            {c.balance > 0 && can("khata.manage") && <button className="btn-secondary flex-col !gap-0 text-center sm:flex-row sm:!gap-1.5" disabled={busy} onClick={() => run(() => api(`/customers/${c.id}/remind`, { body: {} }), "Reminder with payment link sent on WhatsApp").then(refresh)}><BellRing size={15} /> Send reminder<span className="hidden sm:inline"> · </span><Ur className="block text-xs sm:inline sm:text-sm">یاد دہانی</Ur></button>}
          </div>
          {can("khata.manage") && (c.credit_limit > 0 || c.balance) ? <div className="print:hidden"><KhataVoice compact customerId={c.id} onDone={refresh} /></div> : null}
          {pay && (
            <form className="flex flex-wrap items-end gap-2 rounded-lg bg-slate-50 p-3 print:hidden" onSubmit={async (e) => {
              e.preventDefault();
              const isCash = /^cash$/i.test(method.trim());
              const r = await run(() => api(`/customers/${c.id}/khata`, { body: { type: pay, amount: Number(amount), method, note: pay === "credit" ? "Payment received" : pay === "refund" ? "Advance returned" : "Manual charge", photo_ids: photos, account_id: pay === "credit" ? account : pay === "refund" ? (isCash ? null : account) : null, ...(entryDate ? { entry_date: entryDate } : {}) } }), pay === "credit" ? "Payment recorded & receipt sent on WhatsApp" : pay === "refund" ? "Advance wapas ho gaya" : "Charge added");
              if (r) { setPay(null); setAmount(""); setPhotos([]); setEntryDate(""); refresh(); }
            }}>
              <Field label={pay === "credit" ? "Payment amount · رقم وصول" : pay === "refund" ? "Wapas amount · واپس رقم" : "Charge amount · کھاتے میں رقم"}><input className="input w-40" type="number" inputMode="decimal" step="any" min={1} required value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
              {pay === "credit" && <Field label="Method · طریقہ"><select className="input w-40" value={method} onChange={(e) => setMethod(e.target.value)}>{["Cash", "JazzCash", "Easypaisa", "Raast", "Bank transfer", "Cheque"].map((m) => <option key={m}>{m}</option>)}</select></Field>}
              {pay === "refund" && <Field label="Method · طریقہ"><select className="input w-40" value={method} onChange={(e) => { setMethod(e.target.value); setAccount(null); }}>{["Cash", "JazzCash", "Easypaisa", "Raast", "Bank transfer", "Online"].map((m) => <option key={m}>{m}</option>)}</select></Field>}
              {canBackdate && <Field label="Entry ki date (agar aaj ki nahi) · پرانی تاریخ"><input className="input w-44" type="date" max={new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)} value={entryDate} onChange={(e) => setEntryDate(e.target.value)} /></Field>}
              {pay === "debit" && <span className="text-xs text-slate-500">Charge sirf khate me likhta hai (cash nahi hilta). Cash dena ho to Other entries → party khata.</span>}
              {pay === "refund" && <span className="w-full text-xs text-slate-500">Customer ka advance ({pkr(Math.max(0, -c.balance))}) cash/bank se wapas — cash book se niklega.</span>}
              {(pay === "credit" || (pay === "refund" && !/^cash$/i.test(method.trim()))) && <div className="w-full"><AccountPicker method={method} value={account} onChange={setAccount} /></div>}
              <div className="w-full"><ProofPhotos value={photos} onChange={setPhotos} required={pay === "credit" && method === "Cheque"} hint={pay === "refund" ? "cash receipt / bank slip" : pay === "credit" ? "cheque, receipt, payment screenshot" : "bill / slip for the charge"} /></div>
              <button className="btn-primary" disabled={busy || (pay === "credit" && method === "Cheque" && !photos.length)}>Save · محفوظ کریں</button><button type="button" className="btn-secondary" onClick={() => setPay(null)}>Cancel · منسوخ</button>
            </form>
          )}
          {can("whatsapp.inbox") && <form className="flex gap-2 print:hidden" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api("/whatsapp/send", { body: { customer_id: c.id, text: msg } }), "Sent on WhatsApp")) { setMsg(""); refresh(); } }}>
            <input className="input" placeholder="Send a WhatsApp message…" value={msg} onChange={(e) => setMsg(e.target.value)} />
            <button className="btn-primary" disabled={busy || !msg}>Send</button>
          </form>}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 print:block">
            <section className="min-w-0 md:col-span-2">
              <h3 className="mb-2 text-sm font-semibold">Khata ledger · <Ur>کھاتہ</Ur>{(lf.from || lf.to) && <span className="hidden font-normal text-slate-500 print:inline"> · {lf.from || "start"} → {lf.to || "today"}</span>}</h3>
              <div className="print:hidden"><ListTools q={lf.q} onQ={(q) => setLf({ ...lf, q })} from={lf.from} to={lf.to} onFrom={(from) => setLf({ ...lf, from })} onTo={(to) => setLf({ ...lf, to })}
                placeholder="Slip / gaari / note / amount… · تلاش" shown={ledger.length} total={c.ledger.length} /></div>
              <div className="max-h-96 overflow-auto rounded-lg border border-slate-200 print:max-h-none print:overflow-visible print:border-0">
                <ul className="divide-y divide-slate-100 sm:hidden">
                  {ledger.map((l: any) => (
                    <li key={l.id} className="px-3 py-2">
                      <div className="flex items-start justify-between gap-2"><span className="min-w-0 text-sm">{l.parchi && <ParchiTag p={l.parchi} />}{l.product ? PRODUCTS[l.product] ?? l.product : l.note ?? l.ref}{l.parchi && <> <ParchiStatus p={l.parchi} /></>}{l.pays_parchi && <span className="block text-[11px] text-slate-500">🎫 {l.pays_parchi} ki payment</span>}</span>
                        <span className={`shrink-0 text-sm font-medium tabular-nums ${l.type === "credit" ? "text-emerald-600" : ""}`}>{l.type === "credit" ? "−" : "+"}{pkr(l.amount)}</span></div>
                      {(l.vehicle_no || l.product) && <div className="flex flex-wrap gap-x-3 text-xs tabular-nums text-slate-700">{l.vehicle_no && <b className="font-semibold">🚛 {l.vehicle_no}</b>}{l.product && <><span>{num(l.litres, l.litres % 1 ? 2 : 0)} L</span><span>Rs {num(l.rate, 2)}/L</span></>}{l.slip_no && <span>Slip {l.slip_no}</span>}</div>}
                      <div className="flex items-center gap-2 text-xs text-slate-500"><span>{d(l.created_at)}</span>{lineActions(l)}</div>
                      <ProofThumbs ids={l.proof_ids} />
                    </li>
                  ))}
                </ul>
                <table className="hidden w-full min-w-[820px] sm:table">
                  <thead className="sticky top-0"><tr><th className="th">Date</th><th className="th">ID</th><th className="th">Gaari</th><th className="th">Slip</th><th className="th">Fuel</th><th className="th text-right">Litres</th><th className="th text-right">Rate</th><th className="th">Tafseel</th><th className="th text-right">Charge</th><th className="th text-right">Paid</th><th className="th print:hidden" /></tr></thead>
                  <tbody>
                  {ledger.map((l: any) => (
                    <tr key={l.id}><td className="td whitespace-nowrap text-xs text-slate-500">{d(l.created_at)}</td><td className="td"><IdTag id={`K-${l.id}`} /></td>
                      <td className="td whitespace-nowrap text-xs">{l.vehicle_no ? <b className="font-semibold text-slate-800">🚛 {l.vehicle_no}</b> : <span className="text-slate-300">—</span>}</td>
                      <td className="td whitespace-nowrap text-xs">{l.slip_no ?? ""}</td>
                      <td className="td whitespace-nowrap text-xs">{l.product ? PRODUCTS[l.product] ?? l.product : l.parchi ? (l.parchi.kind === "fuel" ? PRODUCTS[l.parchi.product] ?? l.parchi.product : l.parchi.item_name ?? "Shop") : ""}</td>
                      <td className="td whitespace-nowrap text-right text-xs tabular-nums">{l.litres ? `${num(l.litres, l.litres % 1 ? 2 : 0)} L` : l.parchi?.qty ? (l.parchi.kind === "fuel" ? `${num(l.parchi.qty, l.parchi.qty % 1 ? 2 : 0)} L` : `× ${num(l.parchi.qty)}`) : ""}</td>
                      <td className="td whitespace-nowrap text-right text-xs tabular-nums">{l.rate ? `Rs ${num(l.rate, 2)}` : l.parchi?.rate ? `Rs ${num(l.parchi.rate, 2)}` : ""}</td>
                      <td className="td text-xs text-slate-600">{l.parchi && <ParchiTag p={l.parchi} />}{l.product ? (/^[\d.]+\s*L\b/.test(l.note ?? "") ? "" : l.note) : l.note ?? l.ref} <ProofThumbs ids={l.proof_ids} /></td>
                      <td className="td whitespace-nowrap text-right text-sm tabular-nums">{l.type !== "credit" ? pkr(l.amount) : ""}</td>
                      <td className="td whitespace-nowrap text-right text-sm tabular-nums text-emerald-600">{l.type === "credit" ? <>{pkr(l.amount)}{l.pays_parchi && <span className="block text-[11px] font-normal text-slate-500">🎫 {l.pays_parchi} ki</span>}</> : l.parchi ? <ParchiStatus p={l.parchi} /> : ""}</td>
                      <td className="td print:hidden">{lineActions(l)}</td></tr>
                  ))}
                </tbody></table>
                {!ledger.length && <Empty>{c.ledger.length ? "Is filter me koi entry nahi" : "No khata entries"}</Empty>}
              </div>
              {viewLine && <EntryView customerId={c.id} lineId={viewLine.id} canEdit={can("entries.edit")} onClose={() => setViewLine(null)} onChanged={refresh} />}
              {editLine && <FullEditEntry kind="khata" id={editLine.id} onClose={() => setEditLine(null)} onDone={() => { setEditLine(null); refresh(); }} />}
              {voidLine && <VoidWithReason title={`Void khata entry — ${c.name}`} what={`${voidLine.type === "credit" ? "Payment" : "Charge"} · ${pkr(voidLine.amount)} · ${d(voidLine.created_at)}${voidLine.note ? ` · ${voidLine.note}` : ""}`}
                url={`/corrections/khata/${voidLine.id}/void`} onClose={() => setVoidLine(null)} onDone={() => { setVoidLine(null); refresh(); }} />}
            </section>
            <section className="min-w-0 print:hidden">
              <h3 className="mb-2 text-sm font-semibold">Recent purchases</h3>
              <div className="max-h-64 overflow-y-auto rounded-lg border border-slate-200">
                <ul className="divide-y divide-slate-100 sm:hidden">
                  {c.sales.map((s: any) => (
                    <li key={s.id} className="px-3 py-2">
                      <div className="flex items-start justify-between gap-2"><span className="min-w-0 text-sm">{num(s.litres, 1)} L {s.product}</span><span className="shrink-0 text-sm font-medium tabular-nums">{pkr(s.amount)}</span></div>
                      <div className="text-xs text-slate-500">{dt(s.created_at)} · <span className="capitalize">{s.payment_method}</span></div>
                    </li>
                  ))}
                </ul>
                <table className="hidden w-full sm:table"><tbody>
                  {c.sales.map((s: any) => (
                    <tr key={s.id}><td className="td text-xs text-slate-500">{dt(s.created_at)}</td><td className="td text-xs">{num(s.litres, 1)} L {s.product}</td>
                      <td className="td text-xs capitalize">{s.payment_method}</td><td className="td text-right text-sm tabular-nums">{pkr(s.amount)}</td></tr>
                  ))}
                </tbody></table>
                {!c.sales.length && <Empty>No purchases yet</Empty>}
              </div>
            </section>
            <section className="min-w-0 print:hidden">
              <h3 className="mb-2 flex items-center gap-1 text-sm font-semibold"><Car size={14} /> Vehicles</h3>
              <div className="flex flex-wrap gap-2">{c.vehicles.map((v: any) => (
                <span key={v.id} className="badge gap-1 bg-slate-100 text-slate-700">{v.plate_no} {v.fuel && `· ${v.fuel}`}
                  {can("customers.edit") ? <button className="min-h-9 px-1 text-brand-700 underline sm:min-h-0" title="Daily litre limit" onClick={async () => {
                    const x = await askText(`Daily litre limit for ${v.plate_no} (empty = no limit)`, v.daily_limit_l ?? "");
                    if (x !== null) run(() => api(`/customers/${c.id}/vehicles/${v.id}`, { method: "PATCH", body: { fuel: v.fuel ?? null, daily_limit_l: Number(x) > 0 ? Number(x) : null } }), "Limit saved").then(reload);
                  }}>{v.daily_limit_l ? `${v.daily_limit_l} L/day` : "no limit"}</button> : v.daily_limit_l ? `· ${v.daily_limit_l} L/day` : null}
                  {can("customers.edit") && <button aria-label={`Remove ${v.plate_no}`} className="min-h-9 min-w-9 text-base text-slate-400 hover:text-red-600 sm:min-h-0 sm:min-w-0 sm:text-xs" onClick={async () => await askConfirm(`Remove ${v.plate_no}?`) && run(() => api(`/customers/${c.id}/vehicles/${v.id}`, { method: "DELETE" }), "Vehicle removed").then(reload)}>×</button>}
                </span>))}</div>
              <form className="mt-2 grid grid-cols-2 gap-2 sm:flex" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api(`/customers/${c.id}/vehicles`, { body: { plate_no: plate, fuel: vfuel || null, daily_limit_l: Number(vlimit) > 0 ? Number(vlimit) : null } }), c.credit_limit > 0 ? "Vehicle added — salesmen notified" : "Vehicle added")) { setPlate(""); setVlimit(""); reload(); } }}>
                <input className="input col-span-2" placeholder="LEA-1234" value={plate} onChange={(e) => setPlate(e.target.value)} />
                <select className="input sm:w-28" value={vfuel} onChange={(e) => setVfuel(e.target.value)} aria-label="Fuel"><option value="">Any fuel</option><option value="PMG">Petrol</option><option value="HOBC">Hi-Octane</option><option value="HSD">Diesel</option></select>
                <input className="input sm:w-28" type="number" inputMode="decimal" step="any" min={1} placeholder="L / day" aria-label="Daily litre limit" value={vlimit} onChange={(e) => setVlimit(e.target.value)} />
                <button className="btn-secondary col-span-2" disabled={!plate}>Add</button>
              </form>
            </section>
            <section className="min-w-0 print:hidden">
              <h3 className="mb-2 text-sm font-semibold">Orders & complaints</h3>
              <ul className="space-y-1 text-sm">
                {c.orders.map((o: any) => <li key={"o" + o.id}>#{o.id} {num(o.litres)} L {o.product} — <Badge tone={statusTone(o.status)}>{o.status}</Badge></li>)}
                {c.complaints.map((k: any) => <li key={"k" + k.id}>C-{k.id} {k.category} — <Badge tone={statusTone(k.status)}>{k.status}</Badge></li>)}
                {!c.orders.length && !c.complaints.length && <li className="text-slate-500">None</li>}
              </ul>
            </section>
            {c.credit_limit > 0 && <section className="min-w-0 sm:col-span-2"><GuaranteeSection customerId={c.id} canEdit={can("khata.manage")} /></section>}
            {c.credit_limit > 0 && can("credit.set_limit") && <section className="min-w-0 sm:col-span-2"><KhataRateSection customerId={c.id} initial={c.khata_rates ?? null} onSaved={refresh} /></section>}
          </div>
          {edit && <CustomerForm open initial={c} onClose={() => setEdit(false)} onSaved={refresh} />}
          {bill && <KhataStatement customerId={c.id} onClose={() => setBill(false)} />}
        </div>
      )}
    </Modal>
  );
}

/** CEO-only: a khata customer's special fuel rate per product (fixed, or pump rate − X). Empty = the pump rate. */
const RATE_PRODS: Record<string, string> = { PMG: "Petrol", HOBC: "Hi-Octane", HSD: "Diesel" };
function KhataRateSection({ customerId, initial, onSaved }: { customerId: number; initial: string | null; onSaved: () => void }) {
  const { data } = useApi<any>("/prices");
  const { busy, run } = useAction();
  const start: Record<string, any> = (() => { try { return initial ? JSON.parse(initial) : {}; } catch { return {}; } })();
  const [rates, setRates] = useState<Record<string, { mode: string; value: string }>>(() =>
    Object.fromEntries(Object.entries(start).map(([k, v]: any) => [k, { mode: v.mode, value: String(v.value) }])));
  const cur = data?.current ?? {};
  const prods = Object.keys(cur);
  const setP = (p: string, patch: any) => setRates((r) => ({ ...r, [p]: { mode: r[p]?.mode ?? "fixed", value: r[p]?.value ?? "", ...patch } }));
  const eff = (p: string) => { const r = rates[p]; const pump = cur[p]?.price ?? 0; if (!r || !(Number(r.value) > 0)) return pump; const v = r.mode === "minus" ? pump - Number(r.value) : Number(r.value); return Math.min(pump, Math.max(0, Math.round(v * 100) / 100)); };
  const save = async () => {
    const body: any = { rates: {} };
    for (const p of prods) { const r = rates[p]; body.rates[p] = r && Number(r.value) > 0 ? { mode: r.mode === "minus" ? "minus" : "fixed", value: Number(r.value) } : null; }
    if (await run(() => api(`/customers/${customerId}/khata-rates`, { body }), "Special rate saved")) onSaved();
  };
  return (
    <div className="rounded-xl border border-slate-200 p-3">
      <h3 className="mb-1 font-semibold">Special khata rate <span className="text-sm font-normal text-slate-500">· sirf CEO · کھاتہ ریٹ</span></h3>
      <p className="mb-2 text-xs text-slate-500">Is customer ke khata fills ka rate. Khaali = pump (nozzle) rate. Pump rate se zyada nahi ho sakta.</p>
      <div className="space-y-2">
        {prods.map((p) => (
          <div key={p} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="w-20 font-medium">{RATE_PRODS[p] ?? p}</span>
            <select className="input min-h-9 w-auto !py-1" aria-label={`${p} rate mode`} value={rates[p]?.mode ?? "fixed"} onChange={(e) => setP(p, { mode: e.target.value })}>
              <option value="fixed">Fixed rate</option><option value="minus">Pump − X</option>
            </select>
            <input className="input min-h-9 w-24 !py-1" type="number" min={0} step="any" inputMode="decimal" placeholder="—" aria-label={`${p} rate value`} value={rates[p]?.value ?? ""} onChange={(e) => setP(p, { value: e.target.value })} />
            <span className="text-xs text-slate-500">Pump {cur[p]?.price ?? "—"} → <b className="tabular-nums">{Number(rates[p]?.value) > 0 ? eff(p) : "pump rate"}</b></span>
          </div>
        ))}
      </div>
      <button className="btn-primary mt-3 min-h-9 !py-1.5 text-sm" disabled={busy} onClick={save}>Save rate · <Ur>محفوظ</Ur></button>
    </div>
  );
}

/** Security held against a khata account: post-dated cheques and personal guarantors. */
function GuaranteeSection({ customerId, canEdit }: { customerId: number; canEdit: boolean }) {
  const { data, reload } = useApi<any[]>(`/customers/${customerId}/guarantees`);
  const { busy, run } = useAction();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"cheque" | "guarantor">("cheque");
  const [f, setF] = useState<any>({});
  const statusTones: Record<string, string> = { held: "green", returned: "slate", bounced: "red", deposited: "blue" };
  const submit = async () => {
    const body = kind === "cheque"
      ? { kind, bank: f.bank, cheque_no: f.cheque_no, amount: f.amount ? Number(f.amount) : undefined, cheque_date: f.cheque_date || undefined, note: f.note }
      : { kind, guarantor_name: f.guarantor_name, guarantor_phone: f.guarantor_phone, guarantor_cnic: f.guarantor_cnic, note: f.note };
    if (await run(() => api(`/customers/${customerId}/guarantees`, { body }), "Saved")) { setF({}); setOpen(false); reload(); }
  };
  return (
    <div className="print:hidden">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="flex-1 text-sm font-semibold">Security — cheque / zamanat · <Ur>ضمانت</Ur></h3>
        {canEdit && <button className="text-xs font-medium text-brand-700 underline" onClick={() => setOpen((x) => !x)}>{open ? "Cancel" : "+ Add"}</button>}
      </div>
      <ul className="space-y-1 text-sm">
        {(data ?? []).map((g) => (
          <li key={g.id} className="flex items-center gap-2 rounded-lg bg-slate-50 px-2 py-1.5">
            <span className="flex-1 min-w-0">
              {g.kind === "cheque"
                ? <><b>Cheque {g.cheque_no}</b>{g.bank ? ` · ${g.bank}` : ""}{g.amount ? ` · ${pkr(g.amount)}` : ""}{g.cheque_date ? ` · ${dOnly(g.cheque_date)}` : ""}</>
                : <><b>{g.guarantor_name}</b>{g.guarantor_phone ? ` · ${g.guarantor_phone}` : ""}{g.guarantor_cnic ? ` · ${g.guarantor_cnic}` : ""}</>}
              {g.note ? <span className="block text-xs text-slate-500">{g.note}</span> : null}
            </span>
            <Badge tone={statusTones[g.status] ?? "slate"}>{g.status}</Badge>
            {canEdit && g.status === "held" && (
              <select className="input !min-h-0 w-auto !py-1 text-xs" value="" onChange={(e) => e.target.value && run(() => api(`/guarantees/${g.id}`, { method: "PATCH", body: { status: e.target.value } }), "Updated").then(reload)}>
                <option value="">Mark…</option><option value="returned">Returned</option><option value="deposited">Deposited</option><option value="bounced">Bounced</option>
              </select>
            )}
          </li>
        ))}
        {!(data ?? []).length && <li className="text-slate-500">Koi security nahi.</li>}
      </ul>
      {open && canEdit && (
        <div className="mt-2 rounded-xl bg-slate-50 p-3">
          <div className="mb-2 flex gap-2">
            {(["cheque", "guarantor"] as const).map((k) => (
              <button key={k} onClick={() => setKind(k)} className={`rounded-lg px-3 py-1 text-sm ${kind === k ? "bg-brand-600 text-white" : "bg-white ring-1 ring-slate-300"}`}>{k === "cheque" ? "Cheque" : "Guarantor"}</button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-2">
            {kind === "cheque" ? <>
              <input className="input" placeholder="Cheque no." value={f.cheque_no ?? ""} onChange={(e) => setF({ ...f, cheque_no: e.target.value })} />
              <input className="input" placeholder="Bank" value={f.bank ?? ""} onChange={(e) => setF({ ...f, bank: e.target.value })} />
              <input className="input" type="number" inputMode="decimal" step="any" min={1} placeholder="Amount (Rs)" value={f.amount ?? ""} onChange={(e) => setF({ ...f, amount: e.target.value })} />
              <input className="input" type="date" value={f.cheque_date ?? ""} onChange={(e) => setF({ ...f, cheque_date: e.target.value })} />
            </> : <>
              <input className="input" placeholder="Guarantor name" value={f.guarantor_name ?? ""} onChange={(e) => setF({ ...f, guarantor_name: e.target.value })} />
              <PhoneInput placeholder="Phone" value={f.guarantor_phone} onChange={(v) => setF({ ...f, guarantor_phone: v })} />
              <CnicInput className="input col-span-2" value={f.guarantor_cnic} onChange={(v) => setF({ ...f, guarantor_cnic: v })} />
            </>}
            <input className="input col-span-2" placeholder="Note (optional)" value={f.note ?? ""} onChange={(e) => setF({ ...f, note: e.target.value })} />
          </div>
          <button className="btn-primary mt-2 w-full" disabled={busy} onClick={submit}>Save security</button>
        </div>
      )}
    </div>
  );
}

/** 🎫 PR-8 on a khata line that came from Parchi Billing. */
function ParchiTag({ p }: { p: any }) {
  return <span className="mr-1 inline-flex items-center gap-0.5 rounded bg-violet-100 px-1.5 py-0.5 text-[11px] font-semibold text-violet-800" title="Parchi Billing se">🎫 PR-{p.id}</span>;
}
/** The parchi's status, same as the Parchi Book: paid (a payment cleared it), part paid, or unpaid. */
function ParchiStatus({ p }: { p: any }) {
  if (p.status === "paid") return <span className="inline-block rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800" title={p.paid_by ? `${p.paid_by} se` : "Payment se clear"}>✓ Paid{p.paid_by ? ` · ${p.paid_by}` : ""}</span>;
  if (p.status === "part") return <span className="inline-block rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800">{pkr(p.unpaid)} baqi</span>;
  if (p.status === "unpaid") return <span className="inline-block rounded-full bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-700">Unpaid</span>;
  return null;
}
