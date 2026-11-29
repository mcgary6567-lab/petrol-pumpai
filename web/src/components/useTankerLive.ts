/**
 * The running tanker trips, kept current: the server answers /tanker-trips/live?v=N as soon as anything changes
 * (a point arrives, a trip opens / closes), so the screen updates at once without polling every few seconds.
 * On an error (no net, server restarting) it waits a little and tries again.
 */
import { useEffect, useState } from "react";
import { api } from "../lib/api";

export function useTankerLive(enabled = true) {
  const [data, setData] = useState<{ version: number; active: any[] } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true, v: number | null = null;
    (async () => {
      while (alive) {
        // a hidden tab asks nothing; it catches up the moment it is shown again
        if (document.hidden) { await new Promise<void>((res) => { const f = () => { if (!document.hidden) { document.removeEventListener("visibilitychange", f); res(); } }; document.addEventListener("visibilitychange", f); }); v = null; if (!alive) break; }
        try {
          const r: { version: number; active: any[] } = await api<{ version: number; active: any[] }>(`/tanker-trips/live${v != null ? `?v=${v}` : ""}`);
          if (!alive) break;
          setData(r);
          // the same version back means the 25 s wait ran out with no change: ask again; a new one means a change
          v = r.version;
        } catch { await new Promise((res) => setTimeout(res, 10_000)); }
        await new Promise((res) => setTimeout(res, 300));
      }
    })();
    return () => { alive = false; };
  }, [enabled]);
  return data;
}
