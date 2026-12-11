/**
 * The app's own confirm / ask / notice windows — used instead of the browser's grey confirm(), prompt() and alert()
 * boxes. Open one from anywhere with `await askConfirm("…")`, `await askText("…")` or `tell("…")`.
 *   askConfirm → true only when the person presses the action button (Cancel, ✕, Escape and a backdrop tap are all "no")
 *   askText    → the text typed, or null when they cancel (nothing is ever saved on a cancel)
 *   tell       → a notice with one OK button
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, HelpCircle, Info, PencilLine, X } from "lucide-react";

type Tone = "normal" | "danger";
type Opts = { title?: string; ok?: string; cancel?: string; tone?: Tone; placeholder?: string; required?: boolean; minLength?: number; type?: "text" | "number" | "password"; hint?: string };
type Req = { kind: "confirm" | "text" | "tell"; message: string; def?: string; opts: Opts; done: (v: any) => void };

let push: ((r: Req) => void) | null = null;
/** words that mean something is being removed / stopped — those windows get the red button */
const DANGER = /\b(delete|remove|void|suspend|disconnect|unlink|reject|cancel|write\b.*\boff|sign\b.*\bout|restore|lost)\b|hata|mansookh|khatam|band ho/i;

export const askConfirm = (message: string, opts: Opts = {}): Promise<boolean> =>
  push ? new Promise((done) => push!({ kind: "confirm", message, opts, done })) : Promise.resolve(window.confirm(message));
export const askText = (message: string, def: string | number | null = "", opts: Opts = {}): Promise<string | null> =>
  push ? new Promise((done) => push!({ kind: "text", message, def: def == null ? "" : String(def), opts, done })) : Promise.resolve(window.prompt(message, def == null ? "" : String(def)));
export const tell = (message: string, opts: Opts = {}): Promise<void> =>
  push ? new Promise((done) => push!({ kind: "tell", message, opts, done })) : Promise.resolve(window.alert(message));

export function AskHost() {
  const [queue, setQueue] = useState<Req[]>([]);
  useEffect(() => {
    push = (r) => setQueue((q) => [...q, r]);
    return () => { push = null; };
  }, []);
  const cur = queue[0];
  if (!cur) return null;
  const finish = (v: any) => { cur.done(v); setQueue((q) => q.slice(1)); };
  return <AskWindow key={queue.length + cur.message} req={cur} finish={finish} />;
}

function AskWindow({ req, finish }: { req: Req; finish: (v: any) => void }) {
  const { kind, message, opts } = req;
  const [val, setVal] = useState(req.def ?? "");
  const okRef = useRef<HTMLButtonElement>(null);
  const no = kind === "confirm" ? false : kind === "text" ? null : undefined;
  const danger = (opts.tone ?? (kind === "confirm" && DANGER.test(message) ? "danger" : "normal")) === "danger";
  const min = opts.minLength ?? (opts.required ? 1 : 0);
  const canOk = kind !== "text" || val.trim().length >= min;
  const yes = () => { if (canOk) finish(kind === "confirm" ? true : kind === "text" ? val : undefined); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); finish(no); } };
    window.addEventListener("keydown", onKey, true);
    if (kind !== "text") okRef.current?.focus();
    return () => window.removeEventListener("keydown", onKey, true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const Icon = kind === "text" ? PencilLine : kind === "tell" ? Info : danger ? AlertTriangle : HelpCircle;
  const title = opts.title ?? (kind === "text" ? "Likhein" : kind === "tell" ? "Ittila" : "Tasdeeq karein");
  const titleUr = kind === "text" ? "لکھیں" : kind === "tell" ? "اطلاع" : "تصدیق کریں";
  const lines = message.split("\n").map((s) => s.trim()).filter(Boolean);
  return createPortal(
    <div className="fixed inset-0 z-[70] flex animate-fade-in items-center justify-center bg-slate-900/50 p-4 backdrop-blur-[2px] print:hidden" role="alertdialog" aria-modal="true" aria-label={title}
      onMouseDown={(e) => { if (e.target === e.currentTarget) finish(no); }}>
      <form className="w-full max-w-md animate-slide-up overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-slate-900/10 dark:bg-slate-800" onSubmit={(e) => { e.preventDefault(); yes(); }}>
        <div className="flex items-start gap-3 p-5">
          <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full ${danger ? "bg-red-100 text-red-600" : kind === "tell" ? "bg-sky-100 text-sky-600" : "bg-brand-100 text-brand-700"}`}><Icon size={22} /></span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">{title} · <span lang="ur" className="font-urdu text-sm font-normal text-slate-500">{titleUr}</span></h2>
              <button type="button" onClick={() => finish(no)} className="-m-1.5 rounded-lg p-2 text-slate-400 hover:bg-slate-100" aria-label="Close"><X size={18} /></button>
            </div>
            <div className="mt-1.5 space-y-1.5 break-words text-sm leading-relaxed text-slate-700 dark:text-slate-200">{lines.map((l, i) => <p key={i}>{l}</p>)}</div>
            {kind === "text" && (
              <input className="input mt-3" autoFocus type={opts.type === "password" ? "password" : "text"} inputMode={opts.type === "number" ? "decimal" : undefined} autoComplete="off"
                placeholder={opts.placeholder} value={val} onChange={(e) => setVal(e.target.value)} onFocus={(e) => e.target.select()} />
            )}
            {opts.hint && <p className="mt-2 text-xs text-slate-500">{opts.hint}</p>}
          </div>
        </div>
        <div className="flex flex-col-reverse gap-2 bg-slate-50 px-5 py-3 sm:flex-row sm:justify-end dark:bg-slate-900/40">
          {kind !== "tell" && <button type="button" className="btn-secondary min-h-10" onClick={() => finish(no)}>{opts.cancel ?? "Nahi, wapas"}</button>}
          <button ref={okRef} type="submit" disabled={!canOk} className={`btn-primary min-h-10 ${danger ? "!bg-red-600 hover:!bg-red-700" : ""}`}>{opts.ok ?? (kind === "tell" ? "Theek hai" : kind === "text" ? "Theek hai, aage" : danger ? "Haan, kar dein" : "Haan, theek hai")}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
