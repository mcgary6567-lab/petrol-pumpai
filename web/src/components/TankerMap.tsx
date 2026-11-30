/**
 * OpenStreetMap (Leaflet) for tanker tracking: every running tanker, saved places (circles), a chosen trip's route with
 * its stops, a replay cursor, and tap-to-pick a point (for a new place). Loaded on its own (lazy), so the map library
 * is only downloaded where a map is shown.
 */
import { useEffect, useMemo, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { TANKER_STATE as STATE } from "./tankerState";

const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
const pin = (color: string, label: string) => L.divIcon({ className: "", iconSize: [1, 1], iconAnchor: [0, 0],
  html: `<div style="transform:translate(-50%,-100%);display:flex;flex-direction:column;align-items:center"><div style="background:${color};color:#fff;font:600 11px system-ui;padding:2px 6px;border-radius:6px;white-space:nowrap;box-shadow:0 1px 4px rgba(0,0,0,.35)">🚚 ${esc(label)}</div><div style="width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-top:8px solid ${color}"></div></div>` });
const PLACE_COLOR: Record<string, string> = { depot: "#7c3aed", pump: "#059669", client: "#0284c7", other: "#64748b", suspect: "#e11d48" };
const PLACE_ICON: Record<string, string> = { depot: "🏭", pump: "⛽", client: "🏢", other: "📍", suspect: "⚠️" };
const BASE_KEY = "pumpai.tankerMap.base";

type Props = {
  trips: any[]; route?: any; sel?: number | null; onSel?: (id: number) => void; className?: string;
  places?: any[]; cursor?: number | null; onPick?: (p: { lat: number; lng: number }) => void; picked?: { lat: number; lng: number; radius_m?: number } | null;
  /** several routes on one map (one tanker's day): each its own colour, with its stops */
  routes?: { points: { lat: number; lng: number }[]; color: string; label: string; stops?: any[] }[];
};
export default function TankerMap({ trips, route, sel, onSel, className = "h-[360px] sm:h-[440px]", places = [], cursor = null, onPick, picked = null, routes = [] }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const fitted = useRef("");
  const pickRef = useRef(onPick); pickRef.current = onPick;
  useEffect(() => {
    if (!box.current || map.current) return;
    map.current = L.map(box.current, { zoomControl: true }).setView([31.52, 74.35], 7);
    // road map (OpenStreetMap) or satellite photo (Esri World Imagery, with place names on top) — the choice is remembered
    const roads = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap", referrerPolicy: "strict-origin-when-cross-origin" } as any);
    const sat = L.layerGroup([
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 18, attribution: "Tiles © Esri — Esri, Maxar, Earthstar Geographics" }),
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 18 }),
    ]);
    let base = "roads"; try { base = localStorage.getItem(BASE_KEY) || "roads"; } catch { /* storage blocked */ }
    (base === "sat" ? sat : roads).addTo(map.current);
    L.control.layers({ "🗺 Naqsha": roads, "🛰 Satellite": sat }, undefined, { position: "topright" }).addTo(map.current);
    map.current.on("baselayerchange", (e: any) => { try { localStorage.setItem(BASE_KEY, e.layer === sat ? "sat" : "roads"); } catch { /* storage blocked */ } });
    layer.current = L.layerGroup().addTo(map.current);
    map.current.on("click", (e: L.LeafletMouseEvent) => pickRef.current?.({ lat: Math.round(e.latlng.lat * 1e6) / 1e6, lng: Math.round(e.latlng.lng * 1e6) / 1e6 }));
    return () => { map.current?.remove(); map.current = null; };
  }, []);
  useEffect(() => { if (box.current) box.current.style.cursor = onPick ? "crosshair" : ""; }, [onPick]);
  const pts = useMemo(() => (route?.points ?? []).map((p: any) => [p.lat, p.lng] as [number, number]), [route]);
  useEffect(() => {
    const m = map.current, g = layer.current; if (!m || !g) return;
    g.clearLayers();
    for (const pl of places) {
      const c = PLACE_COLOR[pl.kind] ?? PLACE_COLOR.other;
      L.circle([pl.lat, pl.lng], { radius: pl.radius_m, color: c, weight: 1.5, fillOpacity: 0.12 }).bindTooltip(`${PLACE_ICON[pl.kind] ?? "📍"} ${esc(pl.name)}`).addTo(g);
    }
    if (picked) L.circle([picked.lat, picked.lng], { radius: picked.radius_m ?? 300, color: "#e11d48", weight: 2, dashArray: "4 4", fillOpacity: 0.1 }).addTo(g);
    const all: [number, number][] = [];
    // each trip's plan: start → its drops → destination, as a dashed line, so a new trip shows where it is going
    // even before it moves (a straight line between the points — the actual road shows once the tanker drives it)
    const byId = new Map(places.map((p) => [p.id, p]));
    for (const r of trips) {
      if (r.status === "arrived" || r.status === "cancelled") continue;
      const from = r.from_place_id ? byId.get(r.from_place_id) : null;
      const toPl = r.to_place_id ? byId.get(r.to_place_id) : null;
      const to = toPl ? [toPl.lat, toPl.lng] : r.to_lat != null ? [r.to_lat, r.to_lng] : null;
      const plan = [from ? [from.lat, from.lng] : null, ...(r.drops ?? []).filter((d: any) => d.lat != null).map((d: any) => [d.lat, d.lng]), to]
        .filter(Boolean) as [number, number][];
      if (plan.length < 2) continue;
      const s = STATE[r.state] ?? STATE.planned;
      const on = sel === r.id;
      L.polyline(plan, { color: on ? "#7c3aed" : s.dot, weight: on ? 3 : 2.5, opacity: on ? 0.75 : 0.6, dashArray: "8 7" })
        .bindTooltip(`${esc(r.tanker_no)}: ${esc(from?.name ?? r.from_place ?? "Shuru")} → ${esc(toPl?.name ?? r.to_place ?? "Manzil")} (seedhi line, asal rasta nahi)`).on("click", () => onSel?.(r.id)).addTo(g);
      L.circleMarker(plan[0], { radius: 5, color: "#059669", fillColor: "#fff", fillOpacity: 1, weight: 2.5 }).bindTooltip(`Shuru · ${esc(from?.name ?? r.from_place ?? "")}`).addTo(g);
      L.marker(plan[plan.length - 1], { icon: L.divIcon({ className: "", iconSize: [1, 1], iconAnchor: [0, 0], html: '<div style="transform:translate(-30%,-95%);font-size:20px;line-height:1">🏁</div>' }) })
        .bindTooltip(`Manzil · ${esc(toPl?.name ?? r.to_place ?? "")}`).addTo(g);
      all.push(...plan);
    }
    for (const r of trips) if (r.last_lat != null && !(sel && r.id === sel && cursor != null)) {
      const s = STATE[r.state] ?? STATE.planned;
      L.marker([r.last_lat, r.last_lng], { icon: pin(s.dot, r.tanker_no) }).on("click", () => onSel?.(r.id)).addTo(g);
      all.push([r.last_lat, r.last_lng]);
    }
    if (sel && pts.length) {
      const upto = cursor != null ? pts.slice(0, Math.max(1, cursor + 1)) : pts;
      if (cursor != null) L.polyline(pts, { color: "#c4b5fd", weight: 3, opacity: 0.6 }).addTo(g);
      L.polyline(upto, { color: "#7c3aed", weight: 4, opacity: 0.85 }).addTo(g);
      L.circleMarker(pts[0], { radius: 6, color: "#059669", fillOpacity: 1 }).bindTooltip("Shuru").addTo(g);
      for (const s of route?.stops ?? []) L.circleMarker([s.lat, s.lng], { radius: 7, color: s.place_id ? "#0284c7" : "#dc2626", fillOpacity: 0.85 })
        .bindTooltip(`${s.place_id ? esc(s.place_name ?? "") : "Anjaan jagah"} · ${Math.round(s.minutes)} min ruka`).addTo(g);
      const t = route?.trip;
      if (cursor != null) L.marker(upto[upto.length - 1], { icon: pin("#7c3aed", t?.tanker_no ?? "") }).addTo(g);
      else if (t && t.status !== "running" && t.last_lat != null) L.marker([t.last_lat, t.last_lng], { icon: pin("#7c3aed", t.tanker_no) }).addTo(g);
    }
    const multi: [number, number][] = [];
    for (const r of routes) {
      const ll = r.points.map((p) => [p.lat, p.lng] as [number, number]);
      if (!ll.length) continue;
      L.polyline(ll, { color: r.color, weight: 4, opacity: 0.85 }).bindTooltip(esc(r.label)).addTo(g);
      L.circleMarker(ll[0], { radius: 5, color: r.color, fillOpacity: 1 }).bindTooltip(`${esc(r.label)} · shuru`).addTo(g);
      L.marker(ll[ll.length - 1], { icon: pin(r.color, r.label) }).addTo(g);
      for (const s of r.stops ?? []) L.circleMarker([s.lat, s.lng], { radius: 6, color: s.place_id ? "#0284c7" : "#dc2626", fillOpacity: 0.85 })
        .bindTooltip(`${s.place_id ? esc(s.place_name ?? "") : "Anjaan jagah"} · ${Math.round(s.minutes)} min`).addTo(g);
      multi.push(...ll);
    }
    const key = `${sel}:${sel ? pts.length > 0 : all.length}:${places.length}:${routes.length}:${multi.length}`;
    if (fitted.current !== key) {
      const b = multi.length ? multi : sel && pts.length ? pts : all.length ? all : places.map((p) => [p.lat, p.lng] as [number, number]);
      if (b.length === 1) m.setView(b[0], 13); else if (b.length > 1) m.fitBounds(L.latLngBounds(b), { padding: [30, 30] });
      fitted.current = key;
    }
  }, [trips, pts, sel, route, onSel, places, cursor, picked, routes]);
  return <div ref={box} className={`relative z-0 w-full overflow-hidden rounded-xl border border-slate-200 ${className}`} aria-label="Tankers ka naqsha" />;
}
