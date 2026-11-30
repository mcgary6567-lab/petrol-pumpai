import { api, useApi } from "../lib/api";
import { Loading, Modal, useAction } from "./ui";
import { Ur } from "./VoiceShell";
import { num, pkr } from "../lib/format";
import { useAuth } from "../App";

/**
 * What the dashboard's "Shop stock loss" is made of: every shop stock count (adjustment) of the month — item, how many
 * more / fewer, at what cost, who and why. A count that only fixed a typing mistake (wrong opening stock, stock typed on
 * the edit form) is not a real loss: the CEO marks it "Durusti" and it leaves the profit & loss (booked to go-live equity).
 */
export function ShopStockLoss({ month, onClose, onChanged }: { month?: string; onClose: () => void; onChanged?: () => void }) {
  const { data, reload } = useApi<any>(`/shop/adjustments${month ? `?month=${month}` : ""}`);
  const { user } = useAuth();
  const ceo = user?.role === "admin";
  const { busy, run } = useAction();
  const flip = async (r: any) => {
    if (await run(() => api(`/shop/moves/${r.id}/correction`, { body: { on: !r.correction } }), r.correction ? "Wapas nuqsan mein" : "Durusti — nuqsan se nikal diya")) { reload(); onChanged?.(); }
  };
  const when = (iso: string) => new Date(iso).toLocaleString("en-PK", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <Modal open onClose={onClose} title="Shop stock loss — tafseel · شاپ اسٹاک کا نقصان" wide>
      {!data ? <Loading /> : <div className="space-y-3 text-sm">
        <p className="text-slate-600">Shop item ka <b>stock count</b> (ya item edit karte waqt stock badalna) jitna kam kare, utna <b>kam × cost</b> yahan nuqsan ginta hai; zyada ho to "Other income". Neeche is mahine ke saare counts, bari raqam pehle.</p>
        <div className="grid grid-cols-3 gap-2">
          {[["Nuqsan", data.loss, "text-rose-700"], ["Zyada nikla", data.gain, "text-emerald-700"], ["Durusti (P&L se bahar)", data.corrections, "text-slate-700"]].map(([l, v, c]) => (
            <div key={l as string} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2"><div className="text-xs text-slate-500">{l}</div><div className={`font-bold tabular-nums ${c}`}>{pkr(Math.abs(v as number))}</div></div>))}
        </div>
        {!data.rows.length ? <p className="py-6 text-center text-slate-500">Is mahine koi stock count nahi.</p> : <div className="max-h-[55vh] overflow-auto">
          <table className="w-full min-w-[640px]">
            <thead><tr>{["Item", "Farq", "Cost", "Raqam", "Kab · kis ne · kyun", ""].map((h) => <th key={h} className={`th ${["Farq", "Cost", "Raqam"].includes(h) ? "text-right" : ""}`}>{h}</th>)}</tr></thead>
            <tbody>{data.rows.map((r: any) => (
              <tr key={r.id} className={r.correction ? "opacity-60" : ""}>
                <td className="td">{r.name}{r.station ? <div className="text-[11px] text-slate-500">{r.station}</div> : null}</td>
                <td className={`td text-right tabular-nums ${r.qty < 0 ? "text-rose-700" : "text-emerald-700"}`}>{r.qty > 0 ? "+" : ""}{num(r.qty)} {r.unit}</td>
                <td className="td text-right tabular-nums">{pkr(r.cost ?? 0)}</td>
                <td className={`td text-right font-semibold tabular-nums ${r.correction ? "line-through" : r.value < 0 ? "text-rose-700" : "text-emerald-700"}`}>{pkr(Math.abs(r.value))}</td>
                <td className="td text-xs text-slate-600">{when(r.created_at)} · {r.created_by ?? "—"}<div>{r.note}</div></td>
                <td className="td whitespace-nowrap text-right">{r.correction ? <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-semibold text-slate-700">Durusti</span> : null}
                  {ceo && <button type="button" disabled={busy} onClick={() => flip(r)} className="ml-1 rounded-md border border-slate-200 px-2 py-1 text-xs font-semibold text-violet-700 hover:bg-violet-50">{r.correction ? "Nuqsan hi tha" : "Ghalti ki durusti thi"}</button>}</td>
              </tr>))}</tbody>
          </table>
        </div>}
        <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900"><b>Bari raqam?</b> Aksar wajah: item banate waqt <b>opening stock ghalat</b> likha gaya (maslan 5000 ki jagah 50), ya <b>cost</b> poore carton ki likhi gayi, phir count / edit se stock theek kiya — farq nuqsan ban gaya. Agar asal mein maal gum nahi hua{ceo ? <> to us line par <b>"Ghalti ki durusti thi"</b> dabayein: raqam munafa-nuqsan se nikal jayegi (khata 0 farq rehta hai).</> : <> to CEO se kahein ke usay "durusti" mark kare.</>}</div>
        <p className="text-[11px] text-slate-500"><Ur>آئندہ</Ur> stock count karte waqt bhi "Yeh ghalti ki durusti hai" ka option hai.</p>
      </div>}
    </Modal>
  );
}
