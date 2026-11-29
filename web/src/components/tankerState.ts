/** How a tanker trip looks right now (shared by the Tanker tracking page and the dashboard card). */
export const TANKER_STATE: Record<string, { label: string; ur: string; cls: string; dot: string }> = {
  moving: { label: "Chal raha hai", ur: "چل رہا", cls: "bg-emerald-100 text-emerald-800", dot: "#059669" },
  stopped: { label: "Ruka hua", ur: "رکا ہوا", cls: "bg-amber-100 text-amber-800", dot: "#d97706" },
  silent: { label: "Location nahi aa rahi", ur: "لوکیشن بند", cls: "bg-slate-200 text-slate-700", dot: "#64748b" },
  waiting: { label: "Driver ne shuru nahi kiya", ur: "شروع نہیں", cls: "bg-sky-100 text-sky-800", dot: "#0284c7" },
  planned: { label: "Driver ne shuru nahi kiya", ur: "شروع نہیں", cls: "bg-sky-100 text-sky-800", dot: "#0284c7" },
  arrived: { label: "Pohanch gaya", ur: "پہنچ گیا", cls: "bg-emerald-100 text-emerald-800", dot: "#059669" },
  cancelled: { label: "Cancel", ur: "منسوخ", cls: "bg-rose-100 text-rose-700", dot: "#e11d48" },
};
