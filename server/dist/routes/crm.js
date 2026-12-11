import { parchiBook } from "./parchi.js";
import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { all, get, run, tx, now, pkStart, pkEnd, pkDate } from "../db.js";
import { linkPhotos, proofPhotos, proofCol, requireProof, isCheque } from "./capture.js";
import { bankAccountFor, accountIdField, chequeToRegister } from "./banks.js";
import { h, parse, tid, requirePerm, requireAny, can } from "../auth.js";
import { AppError, createAlert, assertNoDuplicateParty, khataEntry, normalizePhone, paymentLink, pkr, dueText, recordSale, audit, round2, currentPrices, logKhataRate } from "../services.js";
import { setKhataOpening } from "./opening.js";
import { productSchema } from "../products.js";
import { assertLookup } from "./lookups.js";
import { sendWhatsApp } from "../whatsapp/cloud.js";
import { billLink, sendKhataBill, prevMonth, receiptUrl } from "../billing.js";
import { PRODUCTS } from "../config.js";
import { backdateAt } from "./backoffice.js";
import { writeCampaign } from "../ai/agent.js";
import { announce } from "../notifications.js";
const TYPE_LABEL = { retail: "Customer", fleet: "Fleet", farmer: "Farmer", business: "Business", police: "Police", school: "School", government: "Govt. office", hospital: "Hospital" };
const TYPE_ICON = { police: "🚓", school: "🏫", government: "🏛️", hospital: "🚑", fleet: "🚚", farmer: "🚜", business: "🏢", retail: "🚗" };
export const crm = Router();
function ownCustomer(tenantId, id) {
    const c = get("SELECT * FROM customers WHERE id=? AND tenant_id=?", id, tenantId);
    if (!c)
        throw new AppError(404, "Customer not found");
    return c;
}
/* ---------------- Customers ---------------- */
crm.get("/customers", requirePerm("customers.view"), h((req) => {
    const q = `%${String(req.query.q ?? "").trim()}%`;
    const seg = String(req.query.segment ?? "");
    const act = req.query.all === "1" ? "" : "AND c.active=1"; // archived customers hidden unless asked for
    return all(`SELECT c.*, (SELECT COUNT(*) FROM vehicles v WHERE v.customer_id=c.id) vehicles,
       (SELECT ROUND(SUM(amount)) FROM sales s WHERE s.customer_id=c.id AND s.created_at >= date('now','-30 day')) spend_30d
     FROM customers c WHERE c.tenant_id=? AND (c.name LIKE ? OR c.phone LIKE ? OR EXISTS (SELECT 1 FROM vehicles v WHERE v.customer_id=c.id AND v.plate_no LIKE ?)) ${seg ? "AND c.segment=?" : ""} ${act}
     ORDER BY c.last_visit_at DESC NULLS LAST, c.id DESC LIMIT 500`, ...(seg ? [tid(req), q, q, q, seg] : [tid(req), q, q, q]));
}));
/** Archive a customer (hidden from the POS, lists and campaigns) or bring one back. History stays. */
/** A yes/no that also takes the 1 / 0 the database keeps (an untouched checkbox sends the stored number back). */
const flag = z.union([z.boolean(), z.number()]).transform((v) => Boolean(v));
crm.post("/customers/:id/archive", requirePerm("customers.edit"), h((req) => {
    const b = parse(z.object({ archived: flag }), req.body);
    const c = ownCustomer(tid(req), Number(req.params.id));
    if (b.archived && Math.abs(c.balance ?? 0) > 0.5)
        throw new AppError(400, `Settle the khata first — ${c.name} ${c.balance > 0 ? "owes" : "has advance"} Rs ${Math.abs(Math.round(c.balance)).toLocaleString()}`);
    if (b.archived && (c.wallet_balance ?? 0) > 0.5)
        throw new AppError(400, `Refund the wallet first — Rs ${Math.round(c.wallet_balance).toLocaleString()} left`);
    run("UPDATE customers SET active=? WHERE id=? AND tenant_id=?", b.archived ? 0 : 1, c.id, tid(req));
    audit(tid(req), req.user, b.archived ? "customer_archive" : "customer_restore", `customer:${c.id}`, { name: c.name });
    return { ok: true };
}));
const customerBody = z.object({
    name: z.string().min(2), phone: z.string().min(10), type: z.string().max(40).default("retail"), // one of Settings → Lists → Customer types
    city: z.string().optional().nullable(), credit_limit: z.number().min(0).default(0), opt_in: flag.default(true), notes: z.string().optional().nullable(),
});
const vehicleBody = z.object({ plate_no: z.string().min(3).max(40), fuel: productSchema().optional().nullable(), daily_limit_l: z.number().positive().optional().nullable() });
/** Add a customer or a khata (credit) account, optionally with its vehicles, and tell the team. */
crm.post("/customers", requirePerm("customers.create"), h(async (req) => {
    const b = parse(customerBody.extend({
        vehicles: z.array(vehicleBody).max(50).optional(),
        // old balance brought in with the account: "due" = they owe us, "advance" = cash they paid us up front (eaten by their khata sales)
        opening_balance: z.number().min(0).max(100_000_000).optional(), opening_kind: z.enum(["due", "advance"]).default("due"),
        // an advance received today names how it came, so cash / the bank account / the ledger get the money; no method = old (go-live) advance
        opening_method: z.string().max(40).optional().nullable(), opening_account_id: accountIdField,
    }), req.body);
    assertLookup(tid(req), "customer_type", b.type);
    assertNoDuplicateParty("customers", tid(req), b.name, b.phone, "Customer");
    if (b.credit_limit > 0 && !can(req.user, "credit.set_limit"))
        throw new AppError(403, "Only the admin can give khata credit");
    if (b.opening_balance && !can(req.user, "credit.set_limit"))
        throw new AppError(403, "Only the admin can set an opening balance");
    const openingAmt = b.opening_balance ? (b.opening_kind === "advance" ? -b.opening_balance : b.opening_balance) : 0;
    const liveAdvance = openingAmt < 0 && b.opening_method ? { method: b.opening_method, account_id: bankAccountFor(tid(req), b.opening_account_id, b.opening_method) } : null;
    if (liveAdvance && isCheque(liveAdvance.method))
        throw new AppError(400, "A cheque advance goes through Receive payment (cheque register) after the account is opened");
    if (liveAdvance && !liveAdvance.account_id && !/^cash$/i.test(liveAdvance.method.trim()))
        throw new AppError(400, `${liveAdvance.method}: choose the bank / wallet account the advance came into`);
    const phone = normalizePhone(b.phone);
    if (get("SELECT id FROM customers WHERE tenant_id=? AND phone=?", tid(req), phone))
        throw new AppError(400, "A customer with this phone already exists");
    const id = tx(() => {
        const { id } = run("INSERT INTO customers (tenant_id,name,phone,type,city,credit_limit,opt_in,notes,created_at) VALUES (?,?,?,?,?,?,?,?,?)", tid(req), b.name, phone, b.type, b.city ?? null, b.credit_limit, b.opt_in ? 1 : 0, b.notes ?? null, now());
        for (const v of b.vehicles ?? [])
            run("INSERT INTO vehicles (customer_id,plate_no,fuel,daily_limit_l) VALUES (?,?,?,?)", id, v.plate_no.toUpperCase().trim(), v.fuel ?? null, v.daily_limit_l ?? null);
        if (liveAdvance) {
            // today's money: a normal khata receipt (cash book / bank statement / ledger Dr Cash-Bank, Cr Khata receivable)
            khataEntry(id, "credit", -openingAmt, liveAdvance.method, "Advance received at account opening", liveAdvance.account_id);
            audit(tid(req), req.user, "khata_advance_received", `customer:${id}`, { amount: -openingAmt, method: liveAdvance.method, account_id: liveAdvance.account_id });
        }
        else if (openingAmt) {
            setKhataOpening(tid(req), id, openingAmt, now());
            audit(tid(req), req.user, "khata_opening", `customer:${id}`, { amount: openingAmt, kind: b.opening_kind });
        }
        return id;
    });
    const plates = (b.vehicles ?? []).map((v) => v.plate_no.toUpperCase().trim());
    if (b.credit_limit > 0)
        await announce(tid(req), req.user.id, ["salesman", "manager", "admin"], { type: "new_khata", data: { customer_id: id },
            title: `📒 New khata account: ${TYPE_ICON[b.type] ?? ""} ${b.name}`,
            body: `${TYPE_LABEL[b.type] ?? b.type}${b.city ? ` · ${b.city}` : ""}. Ab POS par "Khata" mein mil jayega.${plates.length ? `\nGaariyan: ${plates.join(", ")}` : ""}` });
    else
        await announce(tid(req), req.user.id, ["manager", "admin"], { type: "new_customer", data: { customer_id: id },
            title: `New customer: ${b.name}`, body: `${TYPE_LABEL[b.type] ?? b.type} · added by ${req.user.name}` });
    return { ...get("SELECT * FROM customers WHERE id=?", id), vehicles: all("SELECT * FROM vehicles WHERE customer_id=?", id) };
}));
crm.patch("/customers/:id", requirePerm("customers.edit"), h(async (req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    const b = parse(customerBody.partial(), req.body);
    assertLookup(tid(req), "customer_type", b.type);
    if (b.credit_limit !== undefined && b.credit_limit !== c.credit_limit && !can(req.user, "credit.set_limit"))
        throw new AppError(403, "Only the admin can change credit limits");
    const m = { ...c, ...b, phone: b.phone ? normalizePhone(b.phone) : c.phone, opt_in: b.opt_in === undefined ? c.opt_in : b.opt_in ? 1 : 0 };
    run("UPDATE customers SET name=?, phone=?, type=?, city=?, credit_limit=?, opt_in=?, notes=? WHERE id=?", m.name, m.phone, m.type, m.city ?? null, m.credit_limit, m.opt_in, m.notes ?? null, c.id);
    // khata opened or closed: the salesmen need to know straight away
    if (c.credit_limit <= 0 && m.credit_limit > 0)
        await announce(tid(req), req.user.id, ["salesman", "manager", "admin"], { type: "new_khata", data: { customer_id: c.id },
            title: `📒 Khata opened: ${TYPE_ICON[m.type] ?? ""} ${m.name}`, body: `Ab POS par "Khata" mein mil jayega.` });
    if (c.credit_limit > 0 && m.credit_limit <= 0)
        await announce(tid(req), req.user.id, ["salesman", "manager", "admin"], { type: "khata_closed", data: { customer_id: c.id },
            title: `⛔ Khata closed: ${m.name}`, body: `Is account par ab udhaar tel na dein.` });
    return get("SELECT * FROM customers WHERE id=?", c.id);
}));
/** CEO-only: set a khata customer's special fuel rate per product — "fixed" (bill at this rate) or "minus" (pump rate − value).
 *  A null/0 value for a product clears its special rate (back to the pump rate). Applies only to that customer's future khata fills. */
crm.post("/customers/:id/khata-rates", requirePerm("customers.edit"), h((req) => {
    if (!can(req.user, "credit.set_limit"))
        throw new AppError(403, "Sirf CEO/admin khata customer ko special rate de sakta hai");
    const c = ownCustomer(tid(req), Number(req.params.id));
    const b = parse(z.object({ rates: z.record(z.string().max(20), z.object({ mode: z.enum(["fixed", "minus"]), value: z.number().min(0) }).nullable()) }), req.body);
    const cur = c.khata_rates ? JSON.parse(c.khata_rates) : {};
    for (const [p, v] of Object.entries(b.rates)) {
        const before = cur[p] ? { ...cur[p] } : null;
        if (!v || !(v.value > 0))
            delete cur[p];
        else
            cur[p] = { mode: v.mode, value: round2(v.value) };
        const after = cur[p] ?? null;
        if ((before?.mode ?? null) !== (after?.mode ?? null) || Math.abs((before?.value ?? 0) - (after?.value ?? 0)) > 0.004)
            logKhataRate(tid(req), c.id, p, before, after, req.user.name);
    }
    const json = Object.keys(cur).length ? JSON.stringify(cur) : null;
    run("UPDATE customers SET khata_rates=? WHERE id=? AND tenant_id=?", json, c.id, tid(req));
    audit(tid(req), req.user, "khata_rate_set", `customer:${c.id}`, { name: c.name, rates: cur });
    return get("SELECT * FROM customers WHERE id=?", c.id);
}));
/**
 * CEO: change khata special rates for many customers in one go (like the wholesale "sab clients ka rate badlo").
 *  - mode "delta": every special card moves by +/- Rs per litre. Fixed rate → rate + delta; "pump − X" → X − delta (the
 *    effective rate moves by the same rupees). A "pump − X" whose X drops to 0 or below goes back to the plain pump rate.
 *  - mode "set": give the same card (fixed rate, or pump − X; null = back to pump rate) to every khata customer in scope.
 * scope "carded" = only customers who already have a special rate for that fuel; "all" = every active khata account.
 * Customers with no special rate already follow the pump (board) rate, so a pump price change needs nothing here.
 * Only future khata fills use the new card; each customer can be told on WhatsApp.
 */
crm.post("/customers/khata-rates/bulk", requirePerm("customers.edit"), h(async (req) => {
    if (!can(req.user, "credit.set_limit"))
        throw new AppError(403, "Sirf CEO/admin khata rates badal sakta hai");
    const t = tid(req);
    const card = z.object({ mode: z.enum(["fixed", "minus"]), value: z.number().min(0).max(100_000) }).nullable();
    const b = parse(z.object({
        mode: z.enum(["delta", "set"]),
        deltas: z.record(z.string().max(20), z.number().min(-100_000).max(100_000)).optional(),
        cards: z.record(z.string().max(20), card).optional(),
        scope: z.enum(["carded", "all"]).default("carded"),
        customer_ids: z.array(z.number().int().positive()).max(5000).optional(),
        note: z.string().trim().max(120).optional().nullable(),
        notify: z.boolean().optional(),
    }), req.body);
    const changes = b.mode === "delta"
        ? Object.fromEntries(Object.entries(b.deltas ?? {}).filter(([, v]) => v !== 0))
        : Object.fromEntries(Object.entries(b.cards ?? {}).filter(([, v]) => v === null || v.value > 0));
    if (!Object.keys(changes).length)
        throw new AppError(400, "Kam se kam ek fuel ka change daalein");
    const pump = Object.fromEntries(Object.entries(currentPrices(t)).map(([p, v]) => [p, Number(v.price)]));
    const only = b.customer_ids?.length ? new Set(b.customer_ids) : null;
    const rows = all("SELECT id, name, khata_rates FROM customers WHERE tenant_id=? AND active=1 AND (credit_limit > 0 OR balance < -0.5 OR khata_rates IS NOT NULL) ORDER BY id", t)
        .filter((c) => !only || only.has(c.id));
    const count = {};
    const lines = {};
    const eff = (p, r) => {
        const base = pump[p] ?? 0;
        if (!r)
            return base;
        const v = r.mode === "minus" ? base - r.value : r.value;
        return round2(base > 0 ? Math.min(base, v) : v);
    };
    tx(() => {
        for (const c of rows) {
            let cur = {};
            try {
                cur = c.khata_rates ? JSON.parse(c.khata_rates) : {};
            }
            catch {
                cur = {};
            }
            let touched = false;
            for (const [p, ch] of Object.entries(changes)) {
                const had = cur[p];
                if (b.scope === "carded" && !had)
                    continue;
                const before = eff(p, had);
                if (b.mode === "delta") {
                    if (!had)
                        continue; // no card: already on the pump rate
                    const d = round2(ch);
                    const next = had.mode === "minus" ? { mode: "minus", value: round2(had.value - d) } : { mode: "fixed", value: round2(had.value + d) };
                    if (!(next.value > 0)) {
                        delete cur[p];
                        (count[p] ??= { updated: 0, cleared: 0 }).cleared++;
                    }
                    else {
                        cur[p] = next;
                        (count[p] ??= { updated: 0, cleared: 0 }).updated++;
                    }
                }
                else {
                    const want = ch;
                    if (!want) {
                        if (!had)
                            continue;
                        delete cur[p];
                        (count[p] ??= { updated: 0, cleared: 0 }).cleared++;
                    }
                    else {
                        if (had && had.mode === want.mode && Math.abs(had.value - want.value) < 0.005)
                            continue;
                        cur[p] = { mode: want.mode, value: round2(want.value) };
                        (count[p] ??= { updated: 0, cleared: 0 }).updated++;
                    }
                }
                touched = true;
                logKhataRate(t, c.id, p, had ?? null, cur[p] ?? null, req.user.name, b.note || (b.mode === "delta" ? `Sab ka rate ${ch >= 0 ? "+" : ""}${ch}` : "Sab ko ek rate"));
                const after = eff(p, cur[p]);
                if (Math.abs(after - before) > 0.005)
                    (lines[c.id] ??= []).push(`${PRODUCTS[p] ?? p}: Rs ${after}/L (pehle Rs ${before})`);
            }
            if (touched)
                run("UPDATE customers SET khata_rates=? WHERE id=? AND tenant_id=?", Object.keys(cur).length ? JSON.stringify(cur) : null, c.id, t);
        }
    });
    audit(t, req.user, "khata_rate_bulk", "customers", { mode: b.mode, scope: b.scope, changes, note: b.note ?? null, count });
    let notified = 0;
    if (b.notify) {
        const pumpName = get("SELECT name FROM tenants WHERE id=?", t)?.name ?? "";
        for (const [id, ls] of Object.entries(lines)) {
            const c = get("SELECT * FROM customers WHERE id=? AND tenant_id=?", Number(id), t);
            if (!c?.phone)
                continue;
            try {
                await sendWhatsApp(t, c, `${c.name}\n⛽ Aap ka naya khata rate (${pkDate()}):\n${ls.join("\n")}\n— ${pumpName}`, "system", { kind: "khata_rate" });
                notified++;
            }
            catch { /* keep going */ }
        }
    }
    return { ok: true, changed: count, customers: Object.keys(lines).length, notified };
}));
/** Parchi rows on the khata ledger carry their parchi: item, litres / qty, rate and the same paid / unpaid status as the
 *  Parchi Book (a parchi is always a charge here; "paid" means a payment has cleared it). Payments tied to parchiyan
 *  name them. Read-only. */
function withParchi(t, customerId, rows) {
    if (!rows.some((r) => /^(PR-|PARCHI-)/.test(String(r.ref ?? "")) || r.type === "credit"))
        return rows;
    const book = new Map();
    if (rows.some((r) => /^(PR-|PARCHI-)/.test(String(r.ref ?? ""))))
        for (const p of parchiBook(t, { customer_id: customerId }, { all: true }).rows)
            if (p.khata_id && p.status !== "void")
                book.set(p.khata_id, { id: p.id, kind: p.kind, product: p.product ?? null, item_name: p.item_name ?? null, qty: p.qty, rate: p.rate, status: p.status, unpaid: p.unpaid, paid_by: p.paid_by ?? null });
    const pays = new Map();
    for (const a of all("SELECT khata_id, GROUP_CONCAT('PR-'||parchi_id, ', ') ps FROM parchi_alloc WHERE tenant_id=? AND customer_id=? GROUP BY khata_id", t, customerId))
        pays.set(a.khata_id, a.ps);
    return rows.map((r) => ({ ...r, ...(book.has(r.id) ? { parchi: book.get(r.id) } : {}), ...(pays.has(r.id) ? { pays_parchi: pays.get(r.id) } : {}) }));
}
crm.get("/customers/:id", requirePerm("customers.view"), h((req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    return {
        ...c,
        vehicles: all("SELECT * FROM vehicles WHERE customer_id=?", c.id),
        ledger: withParchi(tid(req), c.id, all(`SELECT k.*, ${proofCol("'khata:'||k.id")} FROM khata_ledger k WHERE k.customer_id=? ORDER BY k.id DESC LIMIT 100`, c.id)),
        sales: all("SELECT s.*, st.name station_name FROM sales s JOIN stations st ON st.id=s.station_id WHERE customer_id=? ORDER BY s.id DESC LIMIT 50", c.id),
        orders: all("SELECT * FROM orders WHERE customer_id=? ORDER BY id DESC LIMIT 20", c.id),
        complaints: all("SELECT * FROM complaints WHERE customer_id=? ORDER BY id DESC LIMIT 20", c.id),
        conversation: get("SELECT * FROM conversations WHERE customer_id=?", c.id) ?? null,
    };
}));
/** One khata ledger entry with every input filled in — for the "View" panel on the customer page. If the entry came
 *  from a POS sale (ref SALE-/LATE-), the whole sale (litres, rate, discount, baqi cash / shop saman, Khareed, who entered
 *  it, when) is returned too, with a signed print link. */
crm.get("/customers/:id/ledger/:lid/detail", requirePerm("khata.manage"), h((req) => {
    const t = tid(req);
    const c = ownCustomer(t, Number(req.params.id));
    const k = get(`SELECT k.*, ${proofCol("'khata:'||k.id")}, st.name station_name FROM khata_ledger k LEFT JOIN stations st ON st.id=k.station_id WHERE k.id=? AND k.customer_id=?`, Number(req.params.lid), c.id);
    if (!k)
        throw new AppError(404, "Entry nahi mili");
    const ref = String(k.ref ?? "");
    const saleId = /^(?:SALE|LATE)-(\d+)$/.exec(ref)?.[1];
    const sale = saleId ? get(`SELECT s.*, st.name station_name, u.name created_by_name FROM sales s JOIN stations st ON st.id=s.station_id LEFT JOIN users u ON u.id=s.created_by WHERE s.id=? AND st.tenant_id=?`, Number(saleId), t) : null;
    const canEditSale = Boolean(sale && sale.created_by && !["coupon", "wallet", "loyalty", "wholesale"].includes(sale.payment_method) && !sale.pending);
    // how the money moved on this ledger line: a payment (credit) carries the method in its ref; an "advance wapas" refund
    // (debit, ref refund:<method>) carries it after the colon; a plain charge moves no cash (just the khata).
    const method = k.type === "credit" ? (k.ref || "Cash") : ref.startsWith("refund:") ? (ref.slice("refund:".length) || "Cash") : null;
    const accountName = k.account_id ? (() => { const a = get("SELECT bank, title, account_no FROM bank_accounts WHERE id=? AND tenant_id=?", k.account_id, t); return a ? `${a.bank}${a.title ? ` · ${a.title}` : ""}${a.account_no ? ` ·${String(a.account_no).slice(-4)}` : ""}` : null; })() : null;
    return {
        entry: k, sale: sale ?? null, method, account_name: accountName, is_refund: ref.startsWith("refund:"),
        customer: { id: c.id, name: c.name, phone: c.phone, balance: c.balance, credit_limit: c.credit_limit },
        print_url: sale && sale.payment_method === "khata" ? receiptUrl(t, "f", sale.id) : null,
        can_whatsapp: Boolean(c.phone),
        can_edit_sale: canEditSale,
        // a manual charge / payment / refund is edited via the khata full-edit tool (it also carries a mirroring cashier voucher along)
        can_edit_entry: !/^(?:SALE|SHOP|oth-|open:|LATE)/.test(ref) && !k.product,
    };
}));
/** Resend one khata entry to the customer on WhatsApp (works regardless of the auto-receipt setting). */
crm.post("/customers/:id/ledger/:lid/whatsapp", requirePerm("khata.manage"), h(async (req) => {
    const t = tid(req);
    const c = ownCustomer(t, Number(req.params.id));
    if (!c.phone)
        throw new AppError(400, "Is customer ka WhatsApp number nahi — pehle number add karein");
    const k = get(`SELECT k.*, st.name station_name FROM khata_ledger k LEFT JOIN stations st ON st.id=k.station_id WHERE k.id=? AND k.customer_id=?`, Number(req.params.lid), c.id);
    if (!k)
        throw new AppError(404, "Entry nahi mili");
    const saleId = /^(?:SALE|LATE)-(\d+)$/.exec(String(k.ref ?? ""))?.[1];
    const sale = saleId ? get("SELECT * FROM sales s JOIN stations st ON st.id=s.station_id WHERE s.id=? AND st.tenant_id=?", Number(saleId), t) : null;
    const when = new Date(k.created_at).toLocaleString("en-PK", { timeZone: "Asia/Karachi", dateStyle: "medium", timeStyle: "short" });
    const baqi = sale && (sale.cash_back_litres ?? 0) > 0
        ? `Parchi ${round2((sale.litres ?? 0) + (sale.cash_back_litres ?? 0))} L: ${round2(sale.litres ?? 0)} L tel + ${round2(sale.cash_back_litres)} L baqi (${[sale.cash_back > 0 && `cash ${pkr(sale.cash_back)}`, (sale.items_cost ?? 0) > 0 && `saman ${pkr(sale.items_cost)}${sale.items_note ? ` ${sale.items_note}` : ""}`, (sale.khareed ?? 0) > 0 && `Khareed ${pkr(sale.khareed)}`].filter(Boolean).join(", ")})`
        : "";
    const text = [
        `⛽ ${k.station_name ?? "Fuel"} — ${when}`,
        k.type === "credit" ? `Payment mili: ${pkr(k.amount)}`
            : k.product ? `${PRODUCTS[k.product] ?? k.product}: ${round2(k.litres ?? 0)} L × Rs ${k.rate} = ${pkr(k.amount)}`
                : `${k.note ?? "Charge"}: ${pkr(k.amount)}`,
        baqi,
        [k.vehicle_no && `Gaari ${k.vehicle_no}`, k.slip_no && `Slip ${k.slip_no}`].filter(Boolean).join(" · "),
        `📒 Khata balance: ${pkr(c.balance)}${c.credit_limit ? ` (limit ${pkr(c.credit_limit)})` : ""}`,
        "Shukriya! 🙏",
    ].filter(Boolean).join("\n");
    await sendWhatsApp(t, c, text, "system", { kind: "khata_entry", ledger_id: k.id });
    return { ok: true };
}));
crm.post("/customers/:id/vehicles", requirePerm("customers.create"), h(async (req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    const b = parse(vehicleBody, req.body);
    const plate = b.plate_no.toUpperCase().trim();
    if (get("SELECT id FROM vehicles WHERE customer_id=? AND plate_no=?", c.id, plate))
        throw new AppError(400, "This vehicle is already on the account");
    const v = get("SELECT * FROM vehicles WHERE id=?", run("INSERT INTO vehicles (customer_id,plate_no,fuel,daily_limit_l) VALUES (?,?,?,?)", c.id, plate, b.fuel ?? null, b.daily_limit_l ?? null).id);
    if (c.credit_limit > 0)
        await announce(tid(req), req.user.id, ["salesman", "manager"], { type: "new_vehicle", data: { customer_id: c.id },
            title: `🚗 New vehicle on ${c.name}'s khata`, body: `${plate} ab is khate par tel le sakti hai.` });
    return v;
}));
/** Change a vehicle's fuel or daily litre limit. */
crm.patch("/customers/:id/vehicles/:vid", requirePerm("customers.edit"), h((req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    const b = parse(vehicleBody.omit({ plate_no: true }), req.body);
    run("UPDATE vehicles SET fuel=?, daily_limit_l=? WHERE id=? AND customer_id=?", b.fuel ?? null, b.daily_limit_l ?? null, Number(req.params.vid), c.id);
    return get("SELECT * FROM vehicles WHERE id=? AND customer_id=?", Number(req.params.vid), c.id);
}));
crm.delete("/customers/:id/vehicles/:vid", requirePerm("customers.edit"), h((req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    run("DELETE FROM vehicles WHERE id=? AND customer_id=?", Number(req.params.vid), c.id);
    return { ok: true };
}));
/* ---------------- Khata ---------------- */
crm.post("/customers/:id/khata", requireAny("khata.manage", "cash.receive"), h(async (req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    const b = parse(z.object({ type: z.enum(["debit", "credit", "refund"]), amount: z.number().positive(), note: z.string().optional(), method: z.string().optional(), notify: z.boolean().default(true), photo_ids: proofPhotos, account_id: accountIdField,
        cheque_bank: z.string().max(80).optional().nullable(), cheque_no: z.string().max(30).optional().nullable(), cheque_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
        entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable() }), req.body);
    // a missed entry recorded on its real (past) date — CEO/manager only, never a closed day (see backdateAt)
    const at = backdateAt(req, tid(req), b.entry_date);
    if (b.type === "credit" && !b.method)
        b.method = "Cash"; // a payment with no method is cash — every book reads it the same way
    if (b.type === "debit")
        b.method = undefined; // a charge moves no cash/bank (the ledger books it as income); cash given to a customer goes through Other entries → party khata
    if (b.type !== "credit" && !can(req.user, "khata.manage"))
        throw new AppError(403, "The cashier can only receive payments");
    // returning a customer's advance in cash/bank: a debit that actually pays money out (ref "refund:<method>")
    if (b.type === "refund") {
        if (isCheque(b.method))
            throw new AppError(400, "Advance cash ya bank/online se wapas karein (cheque se nahi)");
        const method = b.method || "Cash";
        const accountId = bankAccountFor(tid(req), b.account_id, method);
        if (!/^cash$/i.test(method.trim()) && !accountId)
            throw new AppError(400, `${method}: bank / wallet account chunein`);
        const updated = khataEntry(c.id, "debit", b.amount, `refund:${method}`, b.note ?? "Advance returned", accountId, at);
        if (b.photo_ids?.length)
            linkPhotos(tid(req), b.photo_ids, `khata:${get("SELECT MAX(id) id FROM khata_ledger WHERE customer_id=?", c.id).id}`);
        if (b.notify && c.phone)
            await sendWhatsApp(tid(req), updated, `💸 ${updated.name}, aap ka advance ${pkr(b.amount)} wapas kar diya gaya (${method}). Naya khata balance: ${dueText(updated.balance)}.`, "system", { kind: "refund_receipt" }).catch(() => undefined);
        return updated;
    }
    if (b.type === "credit" && isCheque(b.method))
        requireProof(tid(req), b.photo_ids, "cheque");
    // a cheque not yet in the bank waits in the cheque register; the khata goes down when it clears
    if (b.type === "credit" && isCheque(b.method) && !b.account_id) {
        const id = chequeToRegister(tid(req), { direction: "in", party_type: "khata", party_id: c.id, party_name: c.name, amount: b.amount, bank: b.cheque_bank, cheque_no: b.cheque_no, cheque_date: b.cheque_date, note: b.note, by: req.user.name });
        linkPhotos(tid(req), b.photo_ids, `chq:${id}`);
        if (b.notify)
            await sendWhatsApp(tid(req), c, `✅ Shukriya ${c.name}! ${pkr(b.amount)} ka cheque mil gaya. Clear hone par khate mein jama ho jayega.`, "system", { kind: "payment_receipt" });
        return { ...get("SELECT * FROM customers WHERE id=?", c.id), cheque_pending: true, cheque_id: id };
    }
    const updated = khataEntry(c.id, b.type, b.amount, b.method ?? null, b.note ?? null, b.type === "credit" ? bankAccountFor(tid(req), b.account_id, b.method) : null, at);
    const khataId = get("SELECT MAX(id) id FROM khata_ledger WHERE customer_id=?", c.id).id;
    if (b.photo_ids?.length)
        linkPhotos(tid(req), b.photo_ids, `khata:${khataId}`);
    if (b.notify && b.type === "credit")
        await sendWhatsApp(tid(req), updated, `✅ Shukriya ${updated.name}! ${pkr(b.amount)} ki payment mil gayi${b.method ? ` (${b.method})` : ""}. Naya khata balance: ${dueText(updated.balance)}.`, "system", { kind: "payment_receipt" });
    return { ...updated, khata_id: khataId }; // the new khata row (Parchi Book ties a payment to chosen parchiyan by it)
}));
/** Khata statement / monthly bill: every fuel entry with litres, the rate at that time, vehicle and slip, plus payments. */
/** A khata debit that is goods / fuel we gave (bill line), not a refund, opening balance or investor transfer. */
export const isBilledDebit = (ref) => !/^(refund:|xfer:|open:)/i.test(String(ref ?? "").trim());
export function khataStatement(tenantId, id, from, to) {
    const c = ownCustomer(tenantId, id);
    const before = from ? get("SELECT COALESCE(SUM(CASE WHEN type='debit' THEN amount ELSE -amount END),0) b FROM khata_ledger WHERE customer_id=? AND created_at < ?", c.id, pkStart(from)).b : 0;
    let bal = before;
    const lines = all(`SELECT k.*, ${proofCol("'khata:'||k.id")}, s.name station_name FROM khata_ledger k LEFT JOIN stations s ON s.id=k.station_id
     WHERE k.customer_id=? ${from ? "AND k.created_at >= ?" : ""} ${to ? "AND k.created_at < ?" : ""} ORDER BY k.created_at, k.id`, ...[c.id, ...(from ? [pkStart(from)] : []), ...(to ? [pkEnd(to)] : [])]).map((l) => { bal += l.type === "debit" ? l.amount : -l.amount; return { ...l, balance: Math.round(bal * 100) / 100 }; });
    const fuel = lines.filter((l) => l.type === "debit");
    return {
        customer: { id: c.id, name: c.name, type: c.type, phone: c.phone, city: c.city, credit_limit: c.credit_limit, balance: c.balance, khata_blocked: c.khata_blocked },
        from: from ?? null, to: to ?? null, opening_balance: before, closing_balance: bal, lines,
        totals: {
            by_product: Object.values(fuel.reduce((a, l) => {
                const k = l.product ?? "Other";
                a[k] ??= { product: k, litres: 0, amount: 0, entries: 0 };
                a[k].litres += l.litres ?? 0;
                a[k].amount += l.amount;
                a[k].entries++;
                return a;
            }, {})),
            charged: round2(fuel.reduce((a, l) => a + l.amount, 0)),
            // what we actually gave (fuel / shop / slips): a refund of an advance, an opening balance or an advance moved to
            // investor capital is a debit on the khata but not a bill line
            billed: round2(fuel.filter((l) => isBilledDebit(l.ref)).reduce((a, l) => a + l.amount, 0)),
            paid: round2(lines.filter((l) => l.type === "credit").reduce((a, l) => a + l.amount, 0)),
        },
    };
}
/* QR cards: one for the account and one for each vehicle, scanned at the POS */
const CARD_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newCode = () => Array.from(crypto.randomBytes(8), (x) => CARD_CHARS[x % CARD_CHARS.length]).join("");
crm.get("/customers/:id/cards", requirePerm("khata.manage"), h((req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    if (!(c.credit_limit > 0))
        throw new AppError(400, "QR cards are for khata accounts");
    if (!c.card_code)
        run("UPDATE customers SET card_code=? WHERE id=?", newCode(), c.id);
    for (const v of all("SELECT id FROM vehicles WHERE customer_id=? AND card_code IS NULL", c.id))
        run("UPDATE vehicles SET card_code=? WHERE id=?", newCode(), v.id);
    return {
        business: get("SELECT name FROM tenants WHERE id=?", tid(req)).name,
        customer: { id: c.id, name: c.name, type: c.type, city: c.city },
        account_code: get("SELECT card_code FROM customers WHERE id=?", c.id).card_code,
        vehicles: all("SELECT id, plate_no, card_code code FROM vehicles WHERE customer_id=? ORDER BY plate_no", c.id),
    };
}));
/** Lost card: give the account (or one vehicle) a new code; the old card stops working. */
crm.post("/customers/:id/cards/reissue", requirePerm("khata.manage"), h((req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    const b = parse(z.object({ vehicle_id: z.number().optional() }), req.body);
    if (b.vehicle_id)
        run("UPDATE vehicles SET card_code=? WHERE id=? AND customer_id=?", newCode(), b.vehicle_id, c.id);
    else
        run("UPDATE customers SET card_code=? WHERE id=?", newCode(), c.id);
    return { ok: true };
}));
/* Monthly bill: printable link + WhatsApp */
const monthQ = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() });
const linkQ = monthQ.extend({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), mode: z.enum(["bill", "statement"]).optional() });
/** Printable link: a month, or any day range (from..to); mode "bill" lists only what we gave (no payments). */
crm.get("/customers/:id/bill-link", requirePerm("khata.manage"), h((req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    const q = parse(linkQ, req.query);
    const period = q.from && q.to ? `${q.from}..${q.to}` : (q.month ?? pkDate().slice(0, 7));
    return { month: q.month ?? period.slice(0, 7), period, mode: q.mode ?? "statement", url: billLink(tid(req), "k", c.id, period, q.mode ?? "statement") };
}));
crm.post("/customers/:id/send-bill", requirePerm("khata.manage"), h(async (req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    return sendKhataBill(tid(req), c.id, parse(monthQ, req.body).month ?? prevMonth());
}));
const dateQ = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
crm.get("/customers/:id/statement", requirePerm("khata.manage"), h((req) => {
    const q = parse(dateQ, req.query);
    return khataStatement(tid(req), Number(req.params.id), q.from, q.to);
}));
crm.get("/customers/:id/statement.csv", requirePerm("khata.manage"), (req, res, next) => {
    try {
        const q = parse(dateQ, req.query);
        const s = khataStatement(tid(req), Number(req.params.id), q.from, q.to);
        const esc = (v) => `"${typeof v === "string" && /^[=+@-]/.test(v) ? "'" : ""}${String(v ?? "").replaceAll('"', '""')}"`; // ' stops Excel running a text cell as a formula
        const out = [
            [`Khata statement — ${s.customer.name}`, s.from ?? "start", s.to ?? "today"].map(esc).join(","),
            ["Opening balance", s.opening_balance].map(esc).join(","),
            ["Date", "Time", "Vehicle", "Slip no.", "Product", "Litres", "Rate (Rs/L)", "Charged", "Paid", "Balance", "Station", "Note"].map(esc).join(","),
            ...s.lines.map((l) => [l.created_at.slice(0, 10), new Date(l.created_at).toLocaleTimeString("en-PK", { timeZone: "Asia/Karachi", hour: "2-digit", minute: "2-digit" }),
                l.vehicle_no, l.slip_no, l.product, l.litres, l.rate, l.type === "debit" ? l.amount : "", l.type === "credit" ? l.amount : "", l.balance, l.station_name, l.type === "credit" ? (l.ref ?? l.note) : ""].map(esc).join(",")),
            ["Closing balance (due)", s.closing_balance].map(esc).join(","),
        ].join("\n");
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="khata-${s.customer.name.replace(/[^\w-]+/g, "_")}.csv"`);
        res.send("\uFEFF" + out);
    }
    catch (e) {
        next(e);
    }
});
crm.post("/customers/:id/remind", requirePerm("khata.manage"), h(async (req) => {
    const c = ownCustomer(tid(req), Number(req.params.id));
    if (c.balance <= 0)
        throw new AppError(400, "No balance due");
    const link = paymentLink(c, c.balance);
    await sendWhatsApp(tid(req), c, `Assalam-o-Alaikum ${c.name}! 📒 Aap ka khata balance ${pkr(c.balance)} hai.${link ? `\nPay karein: ${link}` : "\nMeharbani kar ke jald ada kar dein. Shukriya!"}`, "agent", { kind: "khata_reminder" });
    return { ok: true, link };
}));
crm.get("/khata", requirePerm("khata.manage"), h((req) => all(`SELECT c.id, c.name, c.phone, c.type, c.balance, c.credit_limit, c.risk_score, c.khata_blocked,
     (SELECT MAX(created_at) FROM khata_ledger k WHERE k.customer_id=c.id AND k.type='credit') last_payment
   FROM customers c WHERE c.tenant_id=? AND (c.balance > 0 OR c.credit_limit > 0) ORDER BY c.balance DESC`, tid(req))));
/**
 * Khata aging: how old each customer's unpaid balance is. Payments clear the OLDEST charges first (FIFO), so what
 * is left is aged by the date of the charge it belongs to — true 0-30 / 31-60 / 61-90 / 90+ day buckets, not just
 * "days since the last payment". Used for the owner's monthly report and vasooli planning.
 */
const AGING_BUCKETS = ["0-30 days", "31-60 days", "61-90 days", "90+ days"];
export function khataAging(t) {
    const now = Date.now();
    const bucketOf = (days) => (days <= 30 ? 0 : days <= 60 ? 1 : days <= 90 ? 2 : 3);
    const custs = all("SELECT id, name, phone, type, balance, credit_limit FROM customers WHERE tenant_id=? AND balance > 0.009 ORDER BY balance DESC", t);
    const totals = [0, 0, 0, 0];
    const list = custs.map((c) => {
        // walk the ledger oldest-first; each payment eats the oldest open charges
        const rows = all("SELECT type, amount, created_at FROM khata_ledger WHERE customer_id=? ORDER BY created_at, id", c.id);
        const open = [];
        // money paid with nothing open to clear (an advance) is kept and clears the next charges — it used to be dropped,
        // so a customer who paid ahead showed his later charges as unpaid (aging 7,100 against a balance of 2,100)
        let advance = 0;
        for (const r of rows) {
            if (r.type === "debit") {
                const use = Math.min(advance, r.amount);
                advance -= use;
                open.push({ at: Date.parse(r.created_at), left: r.amount - use });
            }
            else {
                let pay = r.amount;
                for (const o of open) {
                    if (pay <= 0)
                        break;
                    const take = Math.min(o.left, pay);
                    o.left -= take;
                    pay -= take;
                }
                advance += pay;
            }
        }
        // never age more than the balance actually owed: if the ledger and the balance disagree, the newest charges go first
        let excess = Math.max(0, open.reduce((x, o) => x + o.left, 0) - c.balance);
        for (let i = open.length - 1; i >= 0 && excess > 0.009; i--) {
            const cut = Math.min(open[i].left, excess);
            open[i].left -= cut;
            excess -= cut;
        }
        const buckets = [0, 0, 0, 0];
        let placed = 0;
        for (const o of open)
            if (o.left > 0.009) {
                buckets[bucketOf(Math.floor((now - o.at) / 86_400_000))] += o.left;
                placed += o.left;
            }
        // any balance the ledger does not explain (e.g. an opening balance) is treated as the oldest
        const residual = round2(c.balance - placed);
        if (residual > 0.009)
            buckets[3] += residual;
        for (let i = 0; i < 4; i++) {
            buckets[i] = round2(buckets[i]);
            totals[i] += buckets[i];
        }
        const overdue = round2(buckets[1] + buckets[2] + buckets[3]);
        return { id: c.id, name: c.name, phone: c.phone, type: c.type, balance: round2(c.balance), credit_limit: c.credit_limit, buckets, overdue };
    });
    return {
        buckets: AGING_BUCKETS.map((b, i) => ({ bucket: b, amount: round2(totals[i]) })),
        total: round2(totals.reduce((a, v) => a + v, 0)),
        overdue: round2(totals[1] + totals[2] + totals[3]),
        list: list.sort((a, b) => b.overdue - a.overdue || b.balance - a.balance),
    };
}
crm.get("/khata/aging", requirePerm("khata.manage"), h((req) => khataAging(tid(req))));
/**
 * "Sirf parchi entry": the customer brings a parchi but takes neither fuel nor cash — the amount only goes on his khata
 * (agreed between the pump and its own customer). Nothing leaves a tank, the bag or the bank: it is a khata charge,
 * booked Khata receivable ← Other income (see ledger.ts), so the books stay level. Litres / rate / fuel, when written,
 * are kept in the note only — never in the litres column — so no fuel report counts them as fuel sold.
 * Manager / CEO only; every entry raises an alert for the owner.
 */
crm.post("/customers/:id/parchi", requirePerm("khata.manage"), h((req) => {
    const t = tid(req);
    if (!["admin", "manager"].includes(req.user.role))
        throw new AppError(403, "Sirf manager ya CEO parchi entry kar sakte hain");
    const c = ownCustomer(t, Number(req.params.id));
    const b = parse(z.object({
        amount: z.number().positive().max(100_000_000), slip_no: z.string().trim().max(40).optional().nullable(), vehicle_no: z.string().trim().max(30).optional().nullable(),
        product: productSchema().optional().nullable(), litres: z.number().positive().max(200_000).optional().nullable(), rate: z.number().positive().max(100_000).optional().nullable(),
        note: z.string().trim().max(200).optional().nullable(), photo_ids: proofPhotos, entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
    }), req.body);
    const at = backdateAt(req, t, b.entry_date) ?? now();
    const fuel = b.product ? (PRODUCTS[b.product] ?? b.product) : null;
    const what = [fuel && b.litres ? `${b.litres} L ${fuel}` : fuel, b.rate ? `@ Rs ${b.rate}` : null].filter(Boolean).join(" ");
    const note = ["Parchi entry (na tail, na cash)", what, b.note].filter(Boolean).join(" · ");
    const id = tx(() => {
        const k = run("INSERT INTO khata_ledger (customer_id,type,amount,ref,note,vehicle_no,slip_no,created_at) VALUES (?,?,?,?,?,?,?,?)", c.id, "debit", round2(b.amount), "PARCHI", note, b.vehicle_no || null, b.slip_no || null, at).id;
        run("UPDATE khata_ledger SET ref=? WHERE id=?", `PARCHI-${k}`, k);
        // also in the Parchi Book (Parchi Billing)
        run(`INSERT INTO parchi_lines (tenant_id,customer_id,khata_id,parchi_date,slip_no,vehicle_no,kind,product,item_name,qty,rate,amount,note,created_by,created_at)
      VALUES (?,?,?,?,?,?,'other',?,?,1,?,?,?,?,?)`, t, c.id, k, new Date(Date.parse(at) + 5 * 3600_000).toISOString().slice(0, 10), b.slip_no || null, b.vehicle_no || null, b.product ?? null, what || "Parchi", round2(b.amount), round2(b.amount), note, req.user.name, now());
        run("UPDATE customers SET balance = balance + ? WHERE id=?", round2(b.amount), c.id);
        if (b.photo_ids?.length)
            linkPhotos(t, b.photo_ids, `khata:${k}`);
        audit(t, req.user, "khata:parchi entry", `K-${k}`, { customer: c.name, amount: b.amount, slip: b.slip_no ?? null });
        return k;
    });
    createAlert(t, { type: "khata_parchi", severity: "info", title: `Parchi entry: ${pkr(b.amount)} — ${c.name}`,
        body: `${req.user.name} ne ${c.name} ke khate mein ${pkr(b.amount)} likha (na tail diya, na cash)${b.slip_no ? ` · slip ${b.slip_no}` : ""}${b.vehicle_no ? ` · ${b.vehicle_no}` : ""}. ID K-${id}.` });
    return { id, entry_id: `K-${id}`, balance: get("SELECT balance FROM customers WHERE id=?", c.id).balance };
}));
/** Every parchi entry in a period (who, which customer, how much) — the owner's check on them. */
crm.get("/khata/parchi-entries", requirePerm("khata.manage"), h((req) => {
    const t = tid(req);
    const q = parse(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }), req.query);
    const rows = all(`SELECT k.id, k.amount, k.note, k.slip_no, k.vehicle_no, k.created_at, c.id customer_id, c.name customer,
      (SELECT a.user_name FROM audit_log a WHERE a.tenant_id=c.tenant_id AND a.ref='K-'||k.id AND a.action='khata:parchi entry' LIMIT 1) by_name
    FROM khata_ledger k JOIN customers c ON c.id=k.customer_id WHERE c.tenant_id=? AND k.ref LIKE 'PARCHI-%'
    ${q.from ? "AND k.created_at >= ?" : ""} ${q.to ? "AND k.created_at < ?" : ""} ORDER BY k.created_at DESC, k.id DESC LIMIT 500`, ...[t, ...(q.from ? [pkStart(q.from)] : []), ...(q.to ? [pkEnd(q.to)] : [])]);
    return { rows, total: round2(rows.reduce((a, r) => a + r.amount, 0)) };
}));
/**
 * AI-style credit-limit review: suggest raising limits for reliable payers who keep hitting the cap, and lowering
 * them for high-risk / long-overdue accounts. The owner (credit.set_limit) approves each with one tap.
 */
const niceLimit = (n) => Math.max(1000, Math.round(n / 1000) * 1000);
crm.get("/khata/limit-review", requirePerm("khata.manage"), h((req) => {
    const t = tid(req), DAY = 86_400_000;
    const custs = all("SELECT id, name, type, balance, credit_limit, risk_score, khata_blocked FROM customers WHERE tenant_id=? AND credit_limit > 0 AND active=1", t);
    const out = [];
    for (const c of custs) {
        const lastPay = get("SELECT MAX(created_at) d FROM khata_ledger WHERE customer_id=? AND type='credit'", c.id)?.d;
        const daysSince = lastPay ? Math.floor((Date.now() - Date.parse(lastPay)) / DAY) : null;
        const util = c.credit_limit > 0 ? c.balance / c.credit_limit : 0;
        if (!c.khata_blocked && (c.risk_score ?? 0) < 30 && util >= 0.8 && (daysSince == null || daysSince <= 20)) {
            const suggested = niceLimit(c.credit_limit * 1.3);
            if (suggested > c.credit_limit)
                out.push({ id: c.id, name: c.name, type: c.type, balance: round2(c.balance), credit_limit: c.credit_limit, risk_score: Math.round(c.risk_score ?? 0), suggested_limit: suggested, direction: "raise", reason: "Reliable payer, often near the limit" });
        }
        else if (((c.risk_score ?? 0) >= 70 || (daysSince != null && daysSince > 60)) && c.balance >= 0) {
            const suggested = Math.max(niceLimit(c.balance), niceLimit(c.credit_limit * 0.6));
            if (suggested < c.credit_limit)
                out.push({ id: c.id, name: c.name, type: c.type, balance: round2(c.balance), credit_limit: c.credit_limit, risk_score: Math.round(c.risk_score ?? 0), suggested_limit: suggested, direction: "lower", reason: daysSince != null && daysSince > 60 ? `No payment for ${daysSince} days` : "High credit-risk score" });
        }
    }
    return out.sort((a, b) => (a.direction === b.direction ? b.balance - a.balance : a.direction === "lower" ? -1 : 1));
}));
/* ---------------- Khata security: post-dated cheques & guarantors ---------------- */
crm.get("/customers/:id/guarantees", requirePerm("khata.manage"), h((req) => all("SELECT * FROM khata_guarantees WHERE customer_id=? AND tenant_id=? ORDER BY CASE status WHEN 'held' THEN 0 ELSE 1 END, id DESC", Number(req.params.id), tid(req))));
crm.post("/customers/:id/guarantees", requirePerm("khata.manage"), h(async (req) => {
    const t = tid(req), cid = Number(req.params.id);
    if (!get("SELECT id FROM customers WHERE id=? AND tenant_id=?", cid, t))
        throw new AppError(404, "Customer not found");
    const b = parse(z.object({
        kind: z.enum(["cheque", "guarantor"]),
        bank: z.string().max(60).optional().nullable(), cheque_no: z.string().max(40).optional().nullable(), amount: z.number().positive().optional().nullable(),
        cheque_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
        guarantor_name: z.string().max(80).optional().nullable(), guarantor_phone: z.string().max(20).optional().nullable(), guarantor_cnic: z.string().max(20).optional().nullable(),
        note: z.string().max(300).optional().nullable(), photo_id: z.number().int().positive().optional().nullable(),
    }), req.body);
    if (b.kind === "cheque" && !b.cheque_no)
        throw new AppError(400, "Cheque number is needed");
    if (b.kind === "guarantor" && !b.guarantor_name)
        throw new AppError(400, "Guarantor name is needed");
    const { id } = run(`INSERT INTO khata_guarantees (tenant_id,customer_id,kind,bank,cheque_no,amount,cheque_date,guarantor_name,guarantor_phone,guarantor_cnic,note,status,photo_id,created_by,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'held',?,?,?)`, t, cid, b.kind, b.bank ?? null, b.cheque_no ?? null, b.amount ?? null, b.cheque_date ?? null, b.guarantor_name ?? null, b.guarantor_phone ?? null, b.guarantor_cnic ?? null, b.note ?? null, b.photo_id ?? null, req.user.id, now());
    if (b.photo_id)
        linkPhotos(t, [b.photo_id], `guarantee:${id}`);
    return get("SELECT * FROM khata_guarantees WHERE id=?", id);
}));
crm.patch("/guarantees/:id", requirePerm("khata.manage"), h((req) => {
    const b = parse(z.object({ status: z.enum(["held", "returned", "bounced", "deposited"]), note: z.string().max(300).optional() }), req.body);
    const g = get("SELECT * FROM khata_guarantees WHERE id=? AND tenant_id=?", Number(req.params.id), tid(req));
    if (!g)
        throw new AppError(404, "Not found");
    run("UPDATE khata_guarantees SET status=?, note=COALESCE(?,note) WHERE id=?", b.status, b.note ?? null, g.id);
    return get("SELECT * FROM khata_guarantees WHERE id=?", g.id);
}));
/* ---------------- Orders (from WhatsApp AI or manual) ---------------- */
crm.get("/orders", requirePerm("orders.manage"), h((req) => all(`SELECT o.*, c.name customer_name, c.phone FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.tenant_id=? ORDER BY o.id DESC LIMIT 200`, tid(req))));
const statusText = {
    confirmed: "✅ confirm ho gaya hai", dispatched: "🚚 rawana ho gaya hai", delivered: "📦 deliver ho gaya hai. Shukriya!", cancelled: "❌ cancel kar diya gaya hai",
};
crm.patch("/orders/:id", requirePerm("orders.manage"), h(async (req) => {
    const b = parse(z.object({ status: z.enum(["pending", "confirmed", "dispatched", "delivered", "cancelled"]), station_id: z.number().optional(), note: z.string().optional() }), req.body);
    const o = get("SELECT * FROM orders WHERE id=? AND tenant_id=?", Number(req.params.id), tid(req));
    if (!o)
        throw new AppError(404, "Order not found");
    if (o.status === "delivered" || o.status === "cancelled")
        throw new AppError(400, `Order already ${o.status}`);
    if (b.status === "delivered") {
        const stationId = b.station_id ?? get("SELECT id FROM stations WHERE tenant_id=? ORDER BY id LIMIT 1", tid(req)).id;
        recordSale(tid(req), { station_id: stationId, product: o.product, litres: o.litres, customer_id: o.customer_id,
            payment_method: o.payment === "khata" ? "khata" : o.payment === "digital" ? "raast" : "cash" });
    }
    run("UPDATE orders SET status=? WHERE id=?", b.status, o.id);
    const c = get("SELECT * FROM customers WHERE id=?", o.customer_id);
    if (statusText[b.status])
        await sendWhatsApp(tid(req), c, `Order #${o.id} (${o.litres}L ${o.product}) ${statusText[b.status]}${b.note ? `\n${b.note}` : ""}`, "system", { kind: "order_status" });
    return get("SELECT * FROM orders WHERE id=?", o.id);
}));
/* ---------------- Complaints ---------------- */
crm.get("/complaints", requirePerm("complaints.manage"), h((req) => all(`SELECT k.*, c.name customer_name, c.phone FROM complaints k LEFT JOIN customers c ON c.id=k.customer_id WHERE k.tenant_id=? ORDER BY k.id DESC LIMIT 200`, tid(req))));
crm.patch("/complaints/:id", requirePerm("complaints.manage"), h(async (req) => {
    const b = parse(z.object({ status: z.enum(["open", "in_progress", "resolved"]), reply: z.string().optional() }), req.body);
    const k = get("SELECT * FROM complaints WHERE id=? AND tenant_id=?", Number(req.params.id), tid(req));
    if (!k)
        throw new AppError(404, "Complaint not found");
    run("UPDATE complaints SET status=? WHERE id=?", b.status, k.id);
    if (k.customer_id && (b.reply || b.status === "resolved")) {
        const c = get("SELECT * FROM customers WHERE id=?", k.customer_id);
        await sendWhatsApp(tid(req), c, b.reply ?? `Aap ki shikayat C-${k.id} hal kar di gayi hai. Shukriya aap ke sabr ka! 🙏`, "agent", { kind: "complaint_update" });
    }
    return get("SELECT * FROM complaints WHERE id=?", k.id);
}));
/* ---------------- Campaigns ---------------- */
const SEGMENTS = {
    all: "1=1", VIP: "segment='VIP'", "At risk": "churn_score >= 0.6", Fleet: "type='fleet'", Agri: "type='farmer'",
    Regular: "segment='Regular'", New: "segment='New'", Debtors: "balance > 0",
};
crm.get("/campaigns", requirePerm("campaigns.manage"), h((req) => ({
    campaigns: all("SELECT * FROM campaigns WHERE tenant_id=? ORDER BY id DESC", tid(req)),
    segments: Object.keys(SEGMENTS).map((s) => ({ key: s, count: get(`SELECT COUNT(*) n FROM customers WHERE tenant_id=? AND active=1 AND opt_in=1 AND ${SEGMENTS[s]}`, tid(req)).n })),
})));
crm.post("/campaigns/ai-write", requirePerm("campaigns.manage"), h((req) => {
    const b = parse(z.object({ goal: z.string().min(3), segment: z.string() }), req.body);
    return writeCampaign(tid(req), b.goal, b.segment);
}));
crm.post("/campaigns", requirePerm("campaigns.manage"), h(async (req) => {
    const b = parse(z.object({ name: z.string().min(2), segment: z.string().refine((s) => s in SEGMENTS, "Unknown segment"), message: z.string().min(5).max(1000), send_now: z.boolean().default(false) }), req.body);
    const t = tid(req);
    const { id } = run("INSERT INTO campaigns (tenant_id,name,segment,message,status,created_at) VALUES (?,?,?,?,?,?)", t, b.name, b.segment, b.message, "draft", now());
    if (b.send_now)
        await sendCampaign(t, id);
    return get("SELECT * FROM campaigns WHERE id=?", id);
}));
crm.post("/campaigns/:id/send", requirePerm("campaigns.manage"), h(async (req) => {
    await sendCampaign(tid(req), Number(req.params.id));
    return get("SELECT * FROM campaigns WHERE id=?", Number(req.params.id));
}));
async function sendCampaign(tenantId, id) {
    const camp = get("SELECT * FROM campaigns WHERE id=? AND tenant_id=?", id, tenantId);
    if (!camp)
        throw new AppError(404, "Campaign not found");
    if (camp.status === "sent")
        throw new AppError(400, "Campaign already sent");
    const audience = all(`SELECT * FROM customers WHERE tenant_id=? AND active=1 AND opt_in=1 AND ${SEGMENTS[camp.segment] ?? "0"}`, tenantId);
    run("UPDATE campaigns SET status='sending' WHERE id=?", id);
    let sent = 0;
    for (const c of audience) {
        const text = camp.message.replaceAll("{name}", String(c.name).split(" ")[0]).replaceAll("{balance}", pkr(c.balance)).replaceAll("{points}", String(c.loyalty_points));
        await sendWhatsApp(tenantId, c, text, "campaign", { kind: "campaign", campaign_id: id });
        sent++;
    }
    run("UPDATE campaigns SET status='sent', sent_count=?, sent_at=? WHERE id=?", sent, now(), id);
}
