import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { FileSpreadsheet } from "lucide-react";
import { useApi } from "../lib/api";
import { IdTag, Empty, ListTools, Loading, Pager, PageHeader, useListFilter, usePaged } from "../components/ui";
import { Ur } from "../components/VoiceShell";
import { dt, num, pkr } from "../lib/format";
import { useAuth } from "../App";
import { LateBadge } from "../components/LateBadge";

const today = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
const PRODUCT: Record<string, string> = { PMG: "Petrol", HSD: "Diesel", HOBC: "Hi-Octane", CNG: "CNG", LPG: "LPG" };

/** Every fuel sale in a date range: search by customer / gaari / slip / salesman, chips per method and product, totals, CSV. */
export default function SalesHistory() {
  const { can } = useAuth();
  const [from, setFrom] = useState(today()), [to, setTo] = useState(today());
  const [q, setQ] = useState(""), [dq, setDq] = useState("");
  const [method, setMethod] = useState("all"), [product, setProduct] = useState("all"), [station, setStation] = useState("");
  const [lateOnly, setLateOnly] = useState(false); // entries typed more than an hour after the moment they are dated for
  useEffect(() => { const h = setTimeout(() => setDq(q.trim()), 300); return () => clearTimeout(h); }, [q]);
  const params = new URLSearchParams({ from, to, limit: "500" });
  if (dq) params.set("q", dq); if (station) params.set("station_id", station);
  const { data } = useApi<any>(`/sales/history?${params}`);
  const stations = useApi<any>("/stations");
  const rows = useListFilter<any>(data?.rows, { keep: (r) => (method === "all" || r.payment_method === method) && (product === "all" || r.product === product)
    && (!lateOnly || (!!r.entered_at && Date.parse(r.entered_at) - Date.parse(r.created_at) > 3600_000)) });
  const methods: string[] = [...new Set<string>((data?.rows ?? []).map((r: any) => String(r.payment_method)))];
  const products: string[] = [...new Set<string>((data?.rows ?? []).map((r: any) => String(r.product)))];
  const shownAmt = rows.reduce((a, r) => a + r.amount, 0), shownL = rows.reduce((a, r) => a + r.litres, 0);
  const paged = usePaged(rows, 10);
  const csv = () => {
    const esc = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
    const lines = [["Date", "Station", "Product", "Litres", "Rate", "Amount", "Method", "Customer", "Vehicle", "Slip", "Salesman"].map(esc).join(","),
      ...rows.map((r) => [dt(r.created_at), r.station_name, PRODUCT[r.product] ?? r.product, r.litres, r.rate, r.amount, r.payment_method, r.customer_name ?? "", r.vehicle_no ?? "", r.slip_no ?? "", r.attendant ?? ""].map(esc).join(","))];
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" })); a.download = `sales-${from}-${to}.csv`; a.click();
  };
  return (
    <div className="space-y-4">
      <PageHeader title="Sales history · سیل کی تاریخ" subtitle="Har fuel sale — customer, gaari number, slip ya salesman se dhoondein; date range, method aur product ke hisaab se."
        actions={<button className="btn-secondary" onClick={csv} disabled={!rows.length}><FileSpreadsheet size={15} /> CSV</button>} />
      <ListTools q={q} onQ={setQ} placeholder="Customer, gaari no, slip, salesman, amount…" from={from} to={to} onFrom={setFrom} onTo={setTo}
        chips={[{ k: "all", label: "All" }, ...methods.map((m) => ({ k: m, label: m }))]} chip={method} onChip={setMethod}
        shown={rows.length} total={data?.rows?.length}
        right={<>
          <button type="button" onClick={() => setLateOnly((v) => !v)} className={`rounded-full px-2.5 py-1 text-xs font-semibold ${lateOnly ? "bg-amber-600 text-white" : "bg-amber-50 text-amber-800"}`} aria-pressed={lateOnly}>⏱ Sirf baad mein darj</button>
          {products.length > 1 && <div className="flex gap-1">{["all", ...products].map((p) => <button key={p} type="button" onClick={() => setProduct(p)} className={`rounded-full px-2.5 py-1 text-xs font-semibold ${product === p ? "bg-slate-800 text-white" : "bg-slate-100 text-slate-600"}`}>{p === "all" ? "Sab fuel" : PRODUCT[p] ?? p}</button>)}</div>}
          {(stations.data?.length ?? 0) > 1 && <select className="input w-auto" aria-label="Station" value={station} onChange={(e) => setStation(e.target.value)}><option value="">All stations</option>{stations.data.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}
        </>} />
      {!data ? <Loading /> : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="card p-3"><div className="text-xs text-slate-500">Sales · <Ur>سیلز</Ur></div><div className="text-xl font-bold tabular-nums">{rows.length}</div></div>
            <div className="card p-3"><div className="text-xs text-slate-500">Litres</div><div className="text-xl font-bold tabular-nums">{num(shownL, 1)} L</div></div>
            <div className="card p-3"><div className="text-xs text-slate-500">Amount · <Ur>رقم</Ur></div><div className="text-xl font-bold tabular-nums">{pkr(shownAmt)}</div></div>
            <div className="card p-3"><div className="text-xs text-slate-500">Range total (server)</div><div className="text-xl font-bold tabular-nums">{pkr(data.totals.amount)}</div><div className="text-[11px] text-slate-500">{data.totals.n} sales · {num(data.totals.litres, 0)} L{data.rows.length >= data.limit ? ` · pehli ${data.limit} dikh rahi hain` : ""}</div></div>
          </div>
          {data.baqi?.n > 0 && <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-200"><b>Parchi baqi (cash / saman):</b> {pkr(data.baqi.amount)} · {num(data.baqi.litres, 2)} L ({data.baqi.n} sale) — yeh khate mein gaya aur customer ko tel ki jagah cash / saman diya. Nozzle ki sale nahi, is liye upar "Amount" aur "Litres" mein shamil nahi.</div>}
          {data.totals.by_method?.length > 1 && <div className="flex flex-wrap gap-2 text-xs">{data.totals.by_method.map((m: any) => <span key={m.method} className="rounded-full bg-slate-100 px-2.5 py-1">{m.method}: <b className="tabular-nums">{pkr(m.amount)}</b> ({m.n})</span>)}</div>}
          {!rows.length ? <Empty>Is range me koi sale nahi mili · <Ur>کوئی سیل نہیں ملی</Ur></Empty> : (
            <div className="card overflow-x-auto">
              {/* phone: one card per sale (no sideways scroll of a 10-column table) */}
              <ul className="divide-y divide-slate-100 sm:hidden">
                {paged.slice.map((r) => (
                  <li key={r.id} className="px-3 py-2.5 text-sm">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 font-medium">{PRODUCT[r.product] ?? r.product} · {num(r.litres, 2)} L <span className="font-normal text-slate-500">@ {r.rate}</span></span>
                      <span className="shrink-0 font-semibold tabular-nums">{pkr(r.amount)}</span>
                    </div>
                    {r.cash_back_litres > 0 && <div className="text-xs text-amber-800">+ parchi baqi {num(r.cash_back_litres, 2)} L ({pkr(Math.round(r.cash_back_litres * r.rate))}) — {r.items_cost > 0 ? "saman" : "cash"} diya · khate mein kul {pkr(Math.round((r.litres + r.cash_back_litres) * r.rate))}</div>}
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                      <span>{dt(r.created_at)}</span><LateBadge at={r.created_at} typed={r.entered_at} /><span className="capitalize">· {r.payment_method}</span>{r.station_name && <span>· {r.station_name}</span>}
                      {r.discount ? <span className="text-rose-600">· disc {pkr(r.discount)}</span> : null}
                    </div>
                    {(r.customer_name || r.vehicle_no || r.slip_no || r.attendant) && (
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                        {r.customer_name && <span>{r.customer_id && can("customers.view") ? <Link className="text-brand-700 underline" to={`/customers/${r.customer_id}`}>{r.customer_name}</Link> : r.customer_name}</span>}
                        {r.vehicle_no && <span>· {r.vehicle_no}</span>}{r.slip_no && <span>· slip {r.slip_no}</span>}{r.attendant && <span>· {r.attendant}</span>}
                        {can("entries.edit") && <Link className="text-brand-700 underline" to={`/corrections?sale=${r.id}`}>fix</Link>}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <table className="hidden w-full min-w-[760px] text-sm sm:table">
                <thead><tr><th className="th">Date</th><th className="th">ID</th><th className="th">Station</th><th className="th">Fuel</th><th className="th text-right">Litres</th><th className="th text-right">Rate</th><th className="th text-right">Amount</th><th className="th">Method</th><th className="th">Customer / gaari</th><th className="th">Slip</th><th className="th">Salesman</th></tr></thead>
                <tbody>{paged.slice.map((r) => (
                  <tr key={r.id} className="border-t border-slate-100 hover:bg-slate-50">
                    <td className="td whitespace-nowrap">{dt(r.created_at)}{r.at_close ? <span className="ml-1 rounded bg-slate-100 px-1 text-[11px]">close</span> : null}<LateBadge at={r.created_at} typed={r.entered_at} className="ml-1" /></td>
                    <td className="td"><IdTag id={`S-${r.id}`} /></td><td className="td">{r.station_name}</td><td className="td">{PRODUCT[r.product] ?? r.product}</td>
                    <td className="td text-right tabular-nums">{num(r.litres, 2)}{r.cash_back_litres > 0 && <span className="block whitespace-nowrap text-[11px] text-amber-800">+ {num(r.cash_back_litres, 2)} baqi</span>}</td><td className="td text-right tabular-nums">{r.rate}</td>
                    <td className="td text-right font-semibold tabular-nums">{pkr(r.amount)}{r.discount ? <span className="block text-[11px] font-normal text-rose-600">disc {pkr(r.discount)}</span> : null}
                      {r.cash_back_litres > 0 && <span className="block whitespace-nowrap text-[11px] font-normal text-amber-800" title="Parchi ka jo hissa tel ki jagah cash / saman mein diya — khate mein gaya, nozzle ki sale nahi">+ {pkr(Math.round(r.cash_back_litres * r.rate))} {r.items_cost > 0 ? "saman" : "cash"} · kul {pkr(Math.round((r.litres + r.cash_back_litres) * r.rate))}</span>}</td>
                    <td className="td">{r.payment_method}</td>
                    <td className="td">{r.customer_id && can("customers.view") ? <Link className="text-brand-700 underline" to={`/customers/${r.customer_id}`}>{r.customer_name}</Link> : r.customer_name ?? ""}{r.vehicle_no ? <span className="block text-xs text-slate-500">{r.vehicle_no}</span> : null}</td>
                    <td className="td">{r.slip_no ?? ""}</td>
                    <td className="td">{r.attendant ?? ""}{can("entries.edit") ? <Link className="ml-2 text-xs text-brand-700 underline" to={`/corrections?sale=${r.id}`}>fix</Link> : null}</td>
                  </tr>
                ))}</tbody>
              </table>
              <Pager {...paged} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
