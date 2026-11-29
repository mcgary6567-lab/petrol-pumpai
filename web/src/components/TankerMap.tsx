/**
 * OpenStreetMap (Leaflet) with every running tanker; a chosen trip also shows its route. Loaded on its own (lazy), so
 * the map library is only downloaded where a map is shown.
 */
import { useEffect, useMemo, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TANKER_STATE as STATE } from "./tankerState";

const pin = (color: string, label: string) => L.divIcon({ className: "", iconSize: [1, 1], iconAnchor: [0, 0],
  html: `<div style="transform:translate(-50%,-100%);display:flex;flex-direction:column;align-items:center"><div style="background:${color};color:#fff;font:600 11px system-ui;padding:2px 6px;border-radius:6px;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.35)">🚚 ${label}</div><div style="width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-top:8px solid ${color}"></div></div>` });

/** OpenStreetMap with every running tanker; a chosen trip also shows its route. */
export default function TankerMap({ trips, route, sel, onSel, className = "h-[360px] sm:h-[440px]" }: { trips: any[]; route?: any; sel?: number | null; onSel?: (id: number) => void; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const fitted = useRef("");
  useEffect(() => {
    if (!box.current || map.current) return;
    map.current = L.map(box.current, { zoomControl: true }).setView([31.52, 74.35], 7);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap", referrerPolicy: "strict-origin-when-cross-origin" } as any).addTo(map.current);
    layer.current = L.layerGroup().addTo(map.current);
    return () => { map.current?.remove(); map.current = null; };
  }, []);
  const pts = useMemo(() => (route?.points ?? []).map((p: any) => [p.lat, p.lng] as [number, number]), [route]);
  useEffect(() => {
    const m = map.current, g = layer.current; if (!m || !g) return;
    g.clearLayers();
    const all: [number, number][] = [];
    for (const r of trips) if (r.last_lat != null) {
      const s = STATE[r.state] ?? STATE.planned;
      L.marker([r.last_lat, r.last_lng], { icon: pin(s.dot, r.tanker_no) }).on("click", () => onSel?.(r.id)).addTo(g);
      all.push([r.last_lat, r.last_lng]);
    }
    if (sel && pts.length) {
      L.polyline(pts, { color: "#7c3aed", weight: 4, opacity: 0.8 }).addTo(g);
      L.circleMarker(pts[0], { radius: 6, color: "#059669", fillOpacity: 1 }).bindTooltip("Shuru").addTo(g);
      const t = route?.trip; if (t && t.status !== "running" && t.last_lat != null) L.marker([t.last_lat, t.last_lng], { icon: pin("#7c3aed", t.tanker_no) }).addTo(g);
    }
    const key = `${sel}:${sel ? pts.length > 0 : all.length}`;
    if (fitted.current !== key) {
      const b = sel && pts.length ? pts : all;
      if (b.length === 1) m.setView(b[0], 13); else if (b.length > 1) m.fitBounds(L.latLngBounds(b), { padding: [30, 30] });
      fitted.current = key;
    }
  }, [trips, pts, sel, route, onSel]);
  return <div ref={box} className={`relative z-0 w-full overflow-hidden rounded-xl border border-slate-200 ${className}`} aria-label="Tankers ka naqsha" />;
}
