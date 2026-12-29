import maplibregl from "maplibre-gl";

export const WEBCAM_LAYER_IDS = ["webcams-halo", "webcams-dot"] as const;
interface WebcamItem { id: string; name: string; lon: number; lat: number; elevM: number | null; url: string; img?: string | null; }
const CACHE = "skitour-webcams-v1";
const esc = (s: string) => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const safeUrl = (u?: string | null) => { try { return u && /^https?:\/\//i.test(u) ? new URL(u).href : null; } catch { return null; } };

export function setupWebcamLayer(map: maplibregl.Map): void {
  const lp = document.getElementById("layer-panel");
  if (lp && !document.getElementById("chk-webcams")) {
    const lbl = document.createElement("label");
    lbl.className = "toggle-row";
    lbl.innerHTML = `<span>Webcams (Links)</span><input type="checkbox" id="chk-webcams" checked />`;
    lp.appendChild(lbl);
    lbl.querySelector("input")?.addEventListener("change", (ev) => {
      const on = (ev.target as HTMLInputElement).checked && (document.body.classList.contains("mode-planner") || document.body.classList.contains("mode-tours"));
      for (const id of WEBCAM_LAYER_IDS) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
    });
  }
  const url = new URL("./data/webcams.json", window.location.href).href;
  fetch(url).then(async (r) => { if (!r.ok) throw 0; const cl = r.clone(); try { if ("caches" in window) await (await caches.open(CACHE)).put(url, cl); } catch {} return r.json(); })
    .catch(async () => { const h = "caches" in window ? await (await caches.open(CACHE)).match(url) : null; return h ? h.json() : { items: [] }; })
    .then((raw: { items?: WebcamItem[] }) => {
      const items = Array.isArray(raw?.items) ? raw.items : [];
      if (!items.length || map.getSource("webcams")) return;
      const fc: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: items.map((w) => ({ type: "Feature", properties: { name: w.name, elevM: w.elevM ?? "", url: w.url, img: w.img ?? "" }, geometry: { type: "Point", coordinates: [w.lon, w.lat] } })) };
      map.addSource("webcams", { type: "geojson", data: fc });
      const vis = (document.body.classList.contains("mode-planner") || document.body.classList.contains("mode-tours")) && ((document.getElementById("chk-webcams") as HTMLInputElement | null)?.checked ?? true) ? "visible" : "none";
      map.addLayer({ id: "webcams-halo", type: "circle", source: "webcams", minzoom: 9, layout: { visibility: vis }, paint: { "circle-radius": ["interpolate",["linear"],["zoom"],9,4.5,13,7.5], "circle-color": "#ffffff", "circle-opacity": 0.9 } });
      map.addLayer({ id: "webcams-dot", type: "circle", source: "webcams", minzoom: 9, layout: { visibility: vis }, paint: { "circle-radius": ["interpolate",["linear"],["zoom"],9,3.0,13,5.2], "circle-color": "#0ea5e9", "circle-stroke-width": 1, "circle-stroke-color": "#0f172a" } });
      map.on("mouseenter", "webcams-dot", () => { if (document.body.classList.contains("mode-planner") || document.body.classList.contains("mode-tours")) map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", "webcams-dot", () => { map.getCanvas().style.cursor = ""; });
      map.on("click", "webcams-dot", (e) => {
        if (!document.body.classList.contains("mode-planner") && !document.body.classList.contains("mode-tours")) return;
        const p = (e.features?.[0]?.properties ?? {}) as Record<string, unknown>;
        const href = safeUrl(String(p.url ?? "")), img = safeUrl(String(p.img ?? ""));
        const html = `<div style="font-size:12px;color:#0f172a;max-width:220px"><div style="font-weight:700;margin-bottom:4px">📷 ${esc(String(p.name ?? "Webcam"))}${p.elevM ? ` <span style="font-weight:400;color:#475569">(${esc(String(p.elevM))} m)</span>` : ""}</div>${img ? `<img src="${esc(img)}" alt="" loading="lazy" style="width:100%;max-height:110px;object-fit:cover;border-radius:6px;margin-bottom:5px" />` : ""}${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#0284c7;color:#fff;padding:4px 8px;border-radius:6px;text-decoration:none;font-weight:700;font-size:11px">Webcam öffnen ↗</a>` : ""}</div>`;
        new maplibregl.Popup({ closeButton: true, closeOnClick: true, maxWidth: "240px" }).setLngLat(e.lngLat).setHTML(html).addTo(map);
      });
    }).catch(() => {});
}
