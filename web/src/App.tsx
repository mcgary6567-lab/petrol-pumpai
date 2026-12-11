import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from "react";
import { CancelHost } from "./components/CancelEntry";
import { AskHost } from "./components/Ask";
import { PinPrompt } from "./components/PinPrompt";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { api, getToken, setToken, setMediaToken } from "./lib/api";
import { ToastProvider, Loading } from "./components/ui";
import Layout from "./components/Layout";
import { LightboxHost } from "./components/Capture";
import { UpdateBanner } from "./components/UpdateBanner";
import { PageBoundary } from "./components/PageBoundary";
import Login from "./pages/Login"; // sign-in is the first screen an unauthenticated user needs — keep it eager
import { loadLookups } from "./lib/lookups";
import { loadProducts } from "./lib/format";
/**
 * A page's script went missing after an update (the phone still runs the old version, whose page files the server no
 * longer has): reload ONCE to get the new version instead of leaving a blank screen. Never loops — a second failure
 * within a minute is shown as an error.
 */
function retryImport<T>(load: () => Promise<T>): Promise<T> {
  // a page's code could not download — the server is busy for a minute (e.g. restarting after an update) or the net is
  // weak. The browser remembers a failed page load until the app reloads, so: keep the sidebar and a spinner on screen,
  // wait until the server answers again, then reload once. A second failure within a minute shows the
  // "Page load nahi hua · dobara koshish" card (PageBoundary) — never a blank white screen.
  return load().catch(async (e) => {
    let last = 0;
    try { last = Number(sessionStorage.getItem("pumpai_chunk_reload") || 0); } catch { /* storage blocked */ }
    if (navigator.onLine === false || Date.now() - last < 60_000) throw e;
    try { sessionStorage.setItem("pumpai_chunk_reload", String(Date.now())); } catch { /* storage blocked */ }
    for (let i = 0; i < 15; i++) {
      try { if ((await fetch("/api/health", { cache: "no-store" })).ok) break; } catch { /* still down */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
    window.location.reload();
    return new Promise<T>(() => { /* the page is reloading */ });
  });
}
// every other page is code-split (React.lazy): the browser only downloads a screen's JS when it's first opened, so
// sign-in and first paint stay fast on the phones/tablets this PWA targets instead of pulling all ~60 pages up front.
const Help = lazy(() => retryImport(() => import("./pages/Help")));
const Dashboard = lazy(() => retryImport(() => import("./pages/Dashboard")));
const Inbox = lazy(() => retryImport(() => import("./pages/Inbox")));
const Customers = lazy(() => retryImport(() => import("./pages/Customers")));
const Khata = lazy(() => retryImport(() => import("./pages/Khata")));
const ParchiBilling = lazy(() => retryImport(() => import("./pages/ParchiBilling")));
const Orders = lazy(() => retryImport(() => import("./pages/Orders")));
const Complaints = lazy(() => retryImport(() => import("./pages/Complaints")));
const Campaigns = lazy(() => retryImport(() => import("./pages/Campaigns")));
const Pos = lazy(() => retryImport(() => import("./pages/Pos")));
const Shifts = lazy(() => retryImport(() => import("./pages/Shifts")));
const Stock = lazy(() => retryImport(() => import("./pages/Stock")));
const DipCharts = lazy(() => retryImport(() => import("./pages/DipCharts")));
const Prices = lazy(() => retryImport(() => import("./pages/Prices")));
const Alerts = lazy(() => retryImport(() => import("./pages/Alerts")));
const Automations = lazy(() => retryImport(() => import("./pages/Automations")));
const SettingsPage = lazy(() => retryImport(() => import("./pages/Settings")));
const Lists = lazy(() => retryImport(() => import("./pages/Lists")));
const Users = lazy(() => retryImport(() => import("./pages/Users")));
const Wholesale = lazy(() => retryImport(() => import("./pages/Wholesale")));
const Expenses = lazy(() => retryImport(() => import("./pages/Expenses")));
const Property = lazy(() => retryImport(() => import("./pages/Property")));
const Reports = lazy(() => retryImport(() => import("./pages/Reports")));
const Suppliers = lazy(() => retryImport(() => import("./pages/Suppliers")));
const Carriage = lazy(() => retryImport(() => import("./pages/Carriage")));
const TankerTrack = lazy(() => retryImport(() => import("./pages/TankerTrack")));
const TankerDriver = lazy(() => retryImport(() => import("./pages/TankerDriver")));
const TankerClient = lazy(() => retryImport(() => import("./pages/TankerClient")));
const Staff = lazy(() => retryImport(() => import("./pages/Staff")));
const MyAccount = lazy(() => retryImport(() => import("./pages/MyAccount")));
const Cards = lazy(() => retryImport(() => import("./pages/Cards")));
const Cash = lazy(() => retryImport(() => import("./pages/Cash")));
const Shop = lazy(() => retryImport(() => import("./pages/Shop")));
const Compliance = lazy(() => retryImport(() => import("./pages/Compliance")));
const ChecklistPage = lazy(() => retryImport(() => import("./pages/ChecklistPage")));
const Insights = lazy(() => retryImport(() => import("./pages/Insights")));
const Bookings = lazy(() => retryImport(() => import("./pages/Bookings")));
const Register = lazy(() => retryImport(() => import("./pages/Register")));
const Prepaid = lazy(() => retryImport(() => import("./pages/Prepaid")));
const CouponSheet = lazy(() => retryImport(() => import("./pages/Prepaid")).then((m) => ({ default: m.CouponSheet })));
const Team = lazy(() => retryImport(() => import("./pages/Team")));
const Accounts = lazy(() => retryImport(() => import("./pages/Accounts")));
const Setup = lazy(() => retryImport(() => import("./pages/Setup")));
const Audit = lazy(() => retryImport(() => import("./pages/Audit")));
const SecurityScore = lazy(() => retryImport(() => import("./pages/SecurityScore")));
const Machines = lazy(() => retryImport(() => import("./pages/Machines")));
const Cashier = lazy(() => retryImport(() => import("./pages/Cashier")));
const Suggestions = lazy(() => retryImport(() => import("./pages/Suggestions")));
const CardPending = lazy(() => retryImport(() => import("./pages/CardPending")));
const OwnerReport = lazy(() => retryImport(() => import("./pages/OwnerReport")));
const DiscountReport = lazy(() => retryImport(() => import("./pages/DiscountReport")));
const OtherEntries = lazy(() => retryImport(() => import("./pages/OtherEntries")));
const Investors = lazy(() => retryImport(() => import("./pages/Investors")));
const Corrections = lazy(() => retryImport(() => import("./pages/Corrections")));
const SalesHistory = lazy(() => retryImport(() => import("./pages/SalesHistory")));
const OpeningBalances = lazy(() => retryImport(() => import("./pages/OpeningBalances")));
const GoLive = lazy(() => retryImport(() => import("./pages/GoLive")));
const Margins = lazy(() => retryImport(() => import("./pages/Margins")));
const ProfitExplainer = lazy(() => retryImport(() => import("./pages/ProfitExplainer")));
const Roster = lazy(() => retryImport(() => import("./pages/Roster")));
const Kiosk = lazy(() => retryImport(() => import("./pages/Kiosk")));
import { loadBranding, applyBrand, setPumpSlug, applyPumpManifest } from "./lib/brand";
import { useParams } from "react-router-dom";
import { useAsaan } from "./components/Asaan";
const AsaanHome = lazy(() => retryImport(() => import("./components/Asaan")).then((m) => ({ default: m.AsaanHome })));
const TanksLevel = lazy(() => retryImport(() => import("./components/Asaan")).then((m) => ({ default: m.TanksLevel })));
const AsaanOwnerHome = lazy(() => retryImport(() => import("./components/Asaan")).then((m) => ({ default: m.AsaanOwnerHome })));
const AsaanCloseShift = lazy(() => retryImport(() => import("./components/Asaan")).then((m) => ({ default: m.AsaanCloseShift })));

/** A pump's own sign-in link (/p/<slug>): remember the pump, then show its sign-in page. */
function PumpLink() {
  const { slug } = useParams();
  setPumpSlug(slug ?? null);
  return <Navigate to={`/login?pump=${encodeURIComponent(slug ?? "")}`} replace />;
}
const Activate = lazy(() => retryImport(() => import("./pages/Activate")));
const AttendPublic = lazy(() => retryImport(() => import("./pages/AttendPublic")));
const Platform = lazy(() => retryImport(() => import("./pages/Platform")));
const Migrate = lazy(() => retryImport(() => import("./pages/Migrate")));

loadBranding().catch(() => {});

type User = { id: number; name: string; email: string; role: "admin" | "manager" | "salesman" | "wholesale" | "cashier"; tenant_id: number; station_id: number | null; station_name: string | null };
type Account = { saas: boolean; locked?: boolean; status?: string; days_left?: number };
type Modules = { wholesale: boolean; investors: boolean; pos: boolean; khata: boolean; tankers: boolean };
type Auth = {
  user: User | null; tenant: { id: number; name: string; color?: string | null; logo_url?: string | null } | null; permissions: string[]; account: Account; modules: Modules;
  can: (perm: string) => boolean; login: (token: string) => Promise<void>; logout: () => void; refresh: () => Promise<void>;
};
export const ROLE_LABEL: Record<string, string> = { admin: "Admin (CEO)", manager: "Manager", salesman: "Salesman", wholesale: "Wholesale Officer", cashier: "Cashier", staff: "Staff (no login)" };
const AuthCtx = createContext<Auth>(null as unknown as Auth);
export const useAuth = () => useContext(AuthCtx);
/** After sign-in the whole app wears the pump's own brand: colour + tab title (the logo/name come from `tenant` in Layout). */
function brandFor(t: { name?: string; color?: string | null; slug?: string | null } | null) {
  if (!t) return;
  if (t.color) applyBrand(t.color);
  if (t.name) document.title = t.name; // the pump's own name only — the installed app's title bar already carries the app name
  if (t.slug) { setPumpSlug(t.slug); applyPumpManifest(t.slug, t.name); } // the signed-in pump becomes this device's pump
}

function AuthProvider({ children }: { children: ReactNode }) {
  const empty = { user: null, tenant: null, permissions: [] as string[], account: { saas: false } as Account, modules: { wholesale: false, investors: false, pos: true, khata: true, tankers: false } as Modules, ready: true };
  const [state, setState] = useState<{ user: User | null; tenant: Auth["tenant"]; permissions: string[]; account: Account; modules: Modules; ready: boolean }>({ ...empty, ready: false });
  const load = async () => {
    if (!getToken()) return setState(empty);
    try {
      const me = await api("/me");
      setMediaToken(me.media_token);
      loadLookups().catch(() => {}); // admin-managed lists for every dropdown
      loadProducts().catch(() => {}); // admin-managed fuel products
      brandFor(me.tenant);
      setState({ user: me.user, tenant: me.tenant, permissions: me.permissions, account: me.account ?? { saas: false }, modules: { pos: true, khata: true, tankers: false, ...(me.modules ?? { wholesale: false, investors: false }) }, ready: true });
    } catch {
      setState(empty);
    }
  };
  useEffect(() => { load(); }, []);
  // rights can be changed by the admin at any time: pick them up when the app comes back to the screen
  useEffect(() => {
    const again = () => { if (document.visibilityState === "visible" && getToken()) api("/me").then((me) => { setMediaToken(me.media_token); setState((s) => ({ ...s, user: me.user, tenant: me.tenant, permissions: me.permissions, modules: me.modules ? { pos: true, khata: true, tankers: false, ...me.modules } : s.modules })); }).catch(() => {}); };
    document.addEventListener("visibilitychange", again);
    const t = setInterval(again, 5 * 60_000);
    return () => { document.removeEventListener("visibilitychange", again); clearInterval(t); };
  }, []);
  const value: Auth = {
    user: state.user, tenant: state.tenant, permissions: state.permissions, account: state.account, modules: state.modules,
    can: (perm) => state.permissions.includes(perm),
    login: async (token) => { setToken(token); await load(); },
    logout: () => { setToken(null); setState(empty); },
    refresh: load,
  };
  if (!state.ready) return <Loading />;
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

function Protected({ children }: { children: ReactNode }) {
  const { user, account } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  // SaaS: a locked pump (trial over / suspended) only sees the activate screen
  if (account.saas && account.locked) return <Activate />;
  return <>{children}</>;
}

/** Route guard: shows a friendly "no access" page instead of the screen. */
function Need({ perm, mod, children }: { perm: string; mod?: keyof Modules; children: ReactNode }) {
  const { can, user, modules } = useAuth();
  if (mod && !modules[mod]) return (
    <div className="card mx-auto mt-10 max-w-md p-6 text-center">
      <div className="text-4xl">🧩</div>
      <h1 className="mt-2 text-lg font-semibold">Ye module band hai</h1>
      <p className="mt-1 text-sm text-slate-600">{mod === "pos" ? "POS (counter sale)" : mod === "khata" ? "Customers & khata" : mod === "tankers" ? "Tanker tracking" : mod} is pump par on nahi. Zaroorat ho to support se on karwayein.</p>
    </div>
  );
  if (perm.split("|").some(can)) return <>{children}</>;
  return (
    <div className="card mx-auto mt-10 max-w-md p-6 text-center">
      <div className="text-4xl">🔒</div>
      <h1 className="mt-2 text-lg font-semibold">No access</h1>
      <p className="mt-1 text-sm text-slate-600">Your role ({ROLE_LABEL[user?.role ?? ""]}) can't open this page. Ask your admin if you need access.</p>
    </div>
  );
}

/** Managers/admins land on the dashboard; other roles land on their main screen. */
function Home() {
  const { can, modules } = useAuth();
  const [asaan] = useAsaan();
  // owner / manager in Asaan mode: four ledger cards; the full dashboard stays one tap away (/dashboard)
  if (can("dashboard.view")) return asaan ? <Suspense fallback={null}><AsaanOwnerHome /></Suspense> : <Dashboard />;
  // salesman / cashier in Asaan mode: the big-button home instead of jumping straight into a busy screen
  if (asaan) return <Suspense fallback={null}><AsaanHome /></Suspense>;
  return <Navigate to={can("wholesale.view") ? "/wholesale" : can("cashier.desk") ? "/cashier" : modules.pos ? "/pos" : "/shifts"} replace />;
}

/* ERP tables: box the money columns (Debit / Credit / Balance / Baqaya / We owe) by header text — adds class "money" to
   that header and to the same column in every body / footer row, re-applied whenever the DOM changes. */
const MONEY_HEAD = /^(debit|credit|balance|baqaya|baqi|we owe|dr|cr|amount|raqam)\b/i;
function tagMoneyColumns(root: ParentNode = document) {
  for (const t of root.querySelectorAll<HTMLTableElement>("table:not(.plain)")) {
    const head = t.tHead?.rows[t.tHead.rows.length - 1]; if (!head) continue;
    const cols: number[] = []; let ci = 0;
    for (const th of Array.from(head.cells)) { const txt = (th.textContent ?? "").trim(); if (MONEY_HEAD.test(txt)) { cols.push(ci); th.classList.add("money"); } else th.classList.remove("money"); ci += th.colSpan || 1; }
    if (!cols.length) continue;
    for (const sec of [...Array.from(t.tBodies), ...(t.tFoot ? [t.tFoot] : [])]) for (const tr of Array.from(sec.rows)) {
      let c = 0;
      for (const td of Array.from(tr.cells)) { const span = td.colSpan || 1; const hit = span === 1 && cols.includes(c); td.classList.toggle("money", hit); c += span; }
    }
  }
}
function useMoneyColumns() {
  useEffect(() => {
    let raf = 0;
    const run = () => { raf = 0; tagMoneyColumns(); };
    const mo = new MutationObserver(() => { if (!raf) raf = requestAnimationFrame(run); });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    run();
    return () => { mo.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, []);
}

export default function App() {
  useMoneyColumns();
  return (
    <ToastProvider>
      <AuthProvider>
        <UpdateBanner />
        <LightboxHost />
        <PinPrompt />
        <CancelHost />
        <AskHost />
        <BrowserRouter>
          <PageBoundary>
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="/a/:token" element={<AttendPublic />} />
            <Route path="/t/:token" element={<TankerDriver />} />
            <Route path="/c/:token" element={<TankerClient />} />
            <Route path="/p/:slug" element={<PumpLink />} />
            <Route path="/setup" element={<Setup />} />
            <Route path="/signup" element={<Setup signup />} />
            <Route path="/platform" element={<Platform />} />
            <Route path="/migrate" element={<Migrate />} />
            <Route element={<Protected><Layout /></Protected>}>
              <Route index element={<Home />} />
              <Route path="inbox" element={<Need perm="whatsapp.inbox"><Inbox /></Need>} />
              <Route path="inbox/:id" element={<Need perm="whatsapp.inbox"><Inbox /></Need>} />
              <Route path="customers" element={<Need perm="customers.edit"><Customers /></Need>} />
              <Route path="customers/:id" element={<Need perm="customers.edit"><Customers /></Need>} />
              <Route path="khata" element={<Need perm="khata.manage"><Khata /></Need>} />
              <Route path="parchi" element={<Need perm="khata.manage"><ParchiBilling /></Need>} />
              <Route path="orders" element={<Need perm="orders.manage"><Orders /></Need>} />
              <Route path="complaints" element={<Need perm="complaints.manage"><Complaints /></Need>} />
              <Route path="campaigns" element={<Need perm="campaigns.manage"><Campaigns /></Need>} />
              <Route path="pos" element={<Need perm="sales.create" mod="pos"><Pos /></Need>} />
              <Route path="dashboard" element={<Need perm="dashboard.view"><Dashboard /></Need>} />
              <Route path="tanks-level" element={<Suspense fallback={null}><TanksLevel /></Suspense>} />
              <Route path="shift-band/:id" element={<Need perm="shifts.manage"><Suspense fallback={null}><AsaanCloseShift /></Suspense></Need>} />
              <Route path="shifts" element={<Need perm="shifts.manage"><Shifts /></Need>} />
              <Route path="stock" element={<Need perm="stock.manage"><Stock /></Need>} />
              <Route path="dip-charts" element={<Need perm="stock.manage"><DipCharts /></Need>} />
              <Route path="prices" element={<Need perm="prices.update"><Prices /></Need>} />
              <Route path="alerts" element={<Need perm="alerts.view"><Alerts /></Need>} />
              <Route path="automations" element={<Need perm="automations.manage"><Automations /></Need>} />
              <Route path="wholesale" element={<Need perm="wholesale.view"><Wholesale /></Need>} />
              <Route path="wholesale/:id" element={<Need perm="wholesale.view"><Wholesale /></Need>} />
              <Route path="carriage" element={<Need perm="carriage.view"><Carriage /></Need>} />
              <Route path="tankers" element={<Need perm="stock.manage" mod="tankers"><TankerTrack /></Need>} />
              <Route path="carriage/:id" element={<Need perm="carriage.view"><Carriage /></Need>} />
              <Route path="expenses" element={<Need perm="expenses.view"><Expenses /></Need>} />
              <Route path="property" element={<Need perm="expenses.view"><Property /></Need>} />
              <Route path="reports" element={<Need perm="reports.view"><Reports /></Need>} />
              <Route path="sales-history" element={<Need perm="sales.view"><SalesHistory /></Need>} />
              <Route path="owner-report" element={<Need perm="reports.view"><OwnerReport /></Need>} />
              <Route path="discounts-report" element={<Need perm="reports.view"><DiscountReport /></Need>} />
              <Route path="other-entries" element={<Need perm="other_entries.manage"><OtherEntries /></Need>} />
              <Route path="investors" element={<Need perm="investors.manage"><Investors /></Need>} />
              <Route path="corrections" element={<Need perm="corrections.manage"><Corrections /></Need>} />
              <Route path="opening-balances" element={<Need perm="opening.manage"><OpeningBalances /></Need>} />
              <Route path="go-live" element={<Need perm="settings.manage"><GoLive /></Need>} />
              <Route path="margins" element={<Need perm="reports.view"><Margins /></Need>} />
              <Route path="profit" element={<Need perm="reports.view"><ProfitExplainer /></Need>} />
              <Route path="help" element={<Help />} />
              <Route path="suppliers" element={<Need perm="suppliers.manage"><Suppliers /></Need>} />
              <Route path="users" element={<Need perm="users.manage"><Users /></Need>} />
              <Route path="settings" element={<Need perm="settings.manage"><SettingsPage /></Need>} />
              <Route path="lists" element={<Need perm="settings.manage"><Lists /></Need>} />
              <Route path="staff" element={<Need perm="staff.manage"><Staff /></Need>} />
              <Route path="kiosk" element={<Need perm="staff.manage"><Kiosk /></Need>} />
              <Route path="roster" element={<Need perm="staff.manage"><Roster /></Need>} />
              <Route path="my-account" element={<MyAccount />} />
              <Route path="cash" element={<Need perm="expenses.view|cash.book"><Cash /></Need>} />
              <Route path="cashier" element={<Need perm="cashier.desk"><Cashier /></Need>} />
              <Route path="shop" element={<Need perm="stock.manage"><Shop /></Need>} />
              <Route path="compliance" element={<Need perm="alerts.view"><Compliance /></Need>} />
              <Route path="checklist" element={<Need perm="sales.create"><ChecklistPage /></Need>} />
              <Route path="insights" element={<Need perm="reports.view"><Insights /></Need>} />
              <Route path="suggestions" element={<Need perm="dashboard.view|wholesale.view"><Suggestions /></Need>} />
              <Route path="bookings" element={<Need perm="sales.create" mod="pos"><Bookings /></Need>} />
              <Route path="register" element={<Need perm="stock.manage"><Register /></Need>} />
              <Route path="prepaid" element={<Need perm="khata.manage"><Prepaid /></Need>} />
              <Route path="card-pending" element={<Need perm="khata.clear_pending"><CardPending /></Need>} />
              <Route path="team" element={<Need perm="staff.manage"><Team /></Need>} />
              <Route path="accounts" element={<Need perm="reports.view"><Accounts /></Need>} />
              <Route path="audit" element={<Need perm="audit.view"><Audit /></Need>} />
              <Route path="security" element={<Need perm="settings.manage"><SecurityScore /></Need>} />
              <Route path="machines" element={<Need perm="sales.create"><Machines /></Need>} />
            </Route>
            <Route path="/cards/:id" element={<Protected><Need perm="khata.manage"><Cards /></Need></Protected>} />
            <Route path="/coupons/:batch" element={<Protected><Need perm="khata.manage"><CouponSheet /></Need></Protected>} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          </PageBoundary>
        </BrowserRouter>
      </AuthProvider>
    </ToastProvider>
  );
}
