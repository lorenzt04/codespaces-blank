import maplibregl from "maplibre-gl";
import "./tours.css";

interface TourItem {
  id: string; source: "ODH" | "OSM"; kind: "skitour" | "pistentour";
  name: string; area: string; mun: string; lon: number; lat: number;
  minElevM: number | null; maxElevM: number | null; gainM: number | null; lossM: number | null;
  distKm: number | null; durationMin: number | null; diff: string;
  aspects: string[]; desc: string; img: string | null; url: string | null;
  lines: [number, number][][]; microRegionId: string; microRegionName: string;
}
interface DangerRating { mainValue?: string | number; validTimePeriod?: string; elevation?: { lowerBound?: string | number; upperBound?: string | number }; aspects?: string[]; }
interface AvProblem { problemType?: string; validTimePeriod?: string; elevation?: { lowerBound?: string | number; upperBound?: string | number }; aspects?: string[]; }
interface Bulletin { regions?: { regionID?: string }[]; dangerRatings?: DangerRating[]; avalancheProblems?: AvProblem[]; }
interface CaamlDoc { bulletins?: Bulletin[]; }
type Period = "tag" | "vm" | "nm";

const TOURS_LAYERS = ["tours-lines-casing", "tours-lines", "tours-selected", "tours-points-halo", "tours-points"] as const;
const ASP_TO_EN: Record<string, string> = { N: "N", NO: "NE", O: "E", SO: "SE", S: "S", SW: "SW", W: "W", NW: "NW" };
const SUN_SET: Record<Period, string[]> = { tag: [], vm: ["O", "SO", "S"], nm: ["S", "SW", "W"] };
const HINT: Record<Period, string> = {
  tag: "Ganztags · Gesamtüberblick über alle Expositionen (Winter-Sonnenstand).",
  vm: "Vormittag · Wintersonne auf O / SO / S; Nord- & Nordosthänge bleiben kalt.",
  nm: "Nachmittag · Wintersonne auf S / SW / W (Erwärmung / Firn & Nassschnee beachten).",
};
const LV_COLOR: Record<number, [string, string]> = {
  0: ["#64748b", "#ffffff"], 1: ["#ccff66", "#0f172a"], 2: ["#ffff00", "#0f172a"],
  3: ["#ff9900", "#0f172a"], 4: ["#ff0000", "#ffffff"], 5: ["#800000", "#ffffff"],
};
const LV_LABEL: Record<number, string> = { 0: "?", 1: "1", 2: "2", 3: "3", 4: "4", 5: "5" };

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const safeUrl = (u?: string | null) => { try { return u && /^https?:\/\//i.test(u) ? new URL(u).href : null; } catch { return null; } };
const dnum = (v: unknown): number => {
  if (typeof v === "number") return v >= 1 && v <= 5 ? Math.round(v) : 0;
  const s = String(v || "").toLowerCase();
  return ({ low: 1, moderate: 2, considerable: 3, high: 4, very_high: 5, "no_rating": 0 } as Record<string, number>)[s] ?? 0;
};
const elevHit = (elev: { lowerBound?: string | number; upperBound?: string | number } | undefined, minE: number | null, maxE: number | null): boolean => {
  if (!elev || (elev.lowerBound == null && elev.upperBound == null)) return true;
  if (minE == null && maxE == null) return true;
  const lo = elev.lowerBound != null && /^\d+$/.test(String(elev.lowerBound)) ? Number(elev.lowerBound) : -Infinity;
  const hi = elev.upperBound != null && /^\d+$/.test(String(elev.upperBound)) ? Number(elev.upperBound) : Infinity;
  const tLo = minE ?? maxE ?? 0, tHi = maxE ?? minE ?? 9999;
  return tHi >= lo && tLo <= hi;
};
const periodMatch = (vp: string | undefined, p: Period): boolean => {
  if (!vp || vp === "all_day" || p === "tag") return true;
  return p === "vm" ? vp === "earlier" : vp === "later";
};

function evalRisk(t: TourItem, bulMap: Map<string, Bulletin>, p: Period): { level: number; aspHit: boolean; note: string } {
  const b = t.microRegionId ? bulMap.get(t.microRegionId) : undefined;
  if (!b) return { level: 0, aspHit: false, note: "Kein Bulletin für Region" };
  let lv = 0, aspHit = false;
  const tAspEn = new Set(t.aspects.map((a) => ASP_TO_EN[a] || a));
  for (const r of b.dangerRatings ?? []) {
    if (!periodMatch(r.validTimePeriod, p)) continue;
    if (!elevHit(r.elevation, t.minElevM, t.maxElevM)) continue;
    const rl = dnum(r.mainValue);
    if (rl > lv) lv = rl;
    if (tAspEn.size && r.aspects?.some((a) => tAspEn.has(a))) aspHit = true;
  }
  for (const pr of b.avalancheProblems ?? []) {
    if (!periodMatch(pr.validTimePeriod, p)) continue;
    if (!elevHit(pr.elevation, t.minElevM, t.maxElevM)) continue;
    if (tAspEn.size && pr.aspects?.some((a) => tAspEn.has(a))) aspHit = true;
  }
  const tag = lv === 0 ? "Keine Stufe" : lv <= 2 ? (aspHit ? "Problem-Expo beachten" : "Eher günstig") : lv === 3 ? (aspHit ? "Kritisch (Expo+Stufe 3)" : "Vorsicht (Stufe 3)") : "Sehr kritisch";
  return { level: lv, aspHit, note: t.maxElevM == null && lv > 0 ? `${tag} · Höhe offen` : tag };
}

async function fetchCached<T>(rel: string, cacheName: string): Promise<T | null> {
  const url = new URL(rel, window.location.href).href;
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const cl = r.clone();
    try { if ("caches" in window) await (await caches.open(cacheName)).put(url, cl); } catch {}
    return (await r.json()) as T;
  } catch {
    try { const h = "caches" in window ? await (await caches.open(cacheName)).match(url) : null; return h ? (await h.json()) as T : null; } catch { return null; }
  }
}

export function setupToursMode(map: maplibregl.Map): void {
  if (document.getElementById("tours-panel")) return;
  const panel = document.createElement("aside");
  panel.id = "tours-panel";
  panel.innerHTML = `<div class="tours-head"><div><h3 class="tours-title">Tourenplanung</h3><div class="tours-sub">ODH + OSM · Live-Lawinen-Check (CAAML)</div></div></div>`
    + `<div class="tours-sec"><div class="tours-lbl">Tageszeit &amp; Wintersonne</div><div id="tours-period-slot"></div><div id="tours-sun-hint" class="tours-note">${HINT.tag}</div></div>`
    + `<div class="tours-sec"><label class="toggle-row" style="margin:0"><span>Sonneneinstrahlung (3D-Schatten)</span><input type="checkbox" id="chk-tours-sun" checked /></label>`
    + `<label class="toggle-row" style="margin:5px 0 0"><span>Hangneigung anzeigen</span><input type="checkbox" id="chk-tours-slope" checked /></label>`
    + `<label class="toggle-row" style="margin:5px 0 0"><span>Nur passende Sonnen-Expo</span><input type="checkbox" id="chk-tours-sun-only" /></label></div>`
    + `<div class="tours-sec"><div class="tours-lbl">Südtiroler Touren</div><div class="tours-controls">`
    + `<input id="tours-q" class="tours-input" type="search" placeholder="Tour, Tal oder Ort suchen…" />`
    + `<div class="tours-row"><select id="tours-kind" class="tours-sel"><option value="all">Alle Typen</option><option value="skitour">Skitouren</option><option value="pistentour">Pistentouren</option></select>`
    + `<select id="tours-src" class="tours-sel"><option value="all">ODH + OSM</option><option value="ODH">Nur ODH</option><option value="OSM">Nur OSM</option></select></div>`
    + `<select id="tours-sort" class="tours-sel"><option value="smart">Sortierung: Sonne / Warnstufe</option><option value="name">Name (A–Z)</option><option value="gain">Höhenmeter ↓</option><option value="risk">Warnstufe ↑</option></select></div>`
    + `<div id="tours-stats" class="tours-stats">Lade Tourendaten…</div>`
    + `<div id="tours-list" class="tours-scroll"></div>`
    + `<div class="tours-disc">Orientierungshilfe aus offenen Daten &amp; CAAML-Regionen — ersetzt nicht den vollständigen Lawinenbericht und die Beurteilung im Gelände.</div></div>`;
  document.body.appendChild(panel);

  let period: Period = "tag";
  let tours: TourItem[] = [];
  const bulMap = new Map<string, Bulletin>();
  let selectedId = "";
  let popup: maplibregl.Popup | null = null;

  const parsePeriod = (raw: string): Period => {
    const t = raw.toLowerCase();
    return t.includes("vm") || t.includes("am") || t.includes("vor") ? "vm" : t.includes("nm") || t.includes("pm") || t.includes("nach") ? "nm" : "tag";
  };
  const slot = document.getElementById("tours-period-slot")!;
  const hintEl = document.getElementById("tours-sun-hint")!;
  const ps = document.querySelector(".period-switch");
  if (ps) {
    slot.appendChild(ps);
    ps.addEventListener("click", (ev) => {
      const btn = (ev.target as HTMLElement).closest("button");
      if (btn) { period = parsePeriod((btn.dataset.period || "") + " " + (btn.textContent || "")); hintEl.textContent = HINT[period]; render(); }
    });
  } else {
    slot.innerHTML = `<div class="tours-fallback-ps"><button data-p="tag" class="active">Tag</button><button data-p="vm">Vm</button><button data-p="nm">Nm</button></div>`;
    slot.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      slot.querySelectorAll("button").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      period = (b.dataset.p as Period) || "tag";
      hintEl.textContent = HINT[period];
      render();
    }));
  }

  const sunMaster = document.getElementById("chk-sun-hillshade") as HTMLInputElement | null;
  const sunLocal = document.getElementById("chk-tours-sun") as HTMLInputElement | null;
  if (sunMaster && sunLocal) {
    sunLocal.checked = sunMaster.checked;
    sunLocal.addEventListener("change", () => { sunMaster.checked = sunLocal.checked; sunMaster.dispatchEvent(new Event("change")); });
    sunMaster.addEventListener("change", () => { sunLocal.checked = sunMaster.checked; });
  }
  const slopeMaster = document.getElementById("chk-slope") as HTMLInputElement | null;
  const slopeLocal = document.getElementById("chk-tours-slope") as HTMLInputElement | null;
  if (slopeMaster && slopeLocal) {
    slopeLocal.checked = slopeMaster.checked;
    slopeLocal.addEventListener("change", () => { slopeMaster.checked = slopeLocal.checked; slopeMaster.dispatchEvent(new Event("change")); });
  }

  const syncLayerVis = () => {
    const on = document.body.classList.contains("mode-tours");
    for (const id of TOURS_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
  };

  const buildGeo = (items: TourItem[]): GeoJSON.FeatureCollection => {
    const feats: GeoJSON.Feature[] = [];
    for (const t of items) {
      const r = evalRisk(t, bulMap, period);
      const col = (LV_COLOR[r.level] || LV_COLOR[0])[0];
      const props = { id: t.id, name: t.name, lv: r.level, col, kind: t.kind, source: t.source };
      if (t.lines.length) {
        feats.push({ type: "Feature", properties: props, geometry: { type: "MultiLineString", coordinates: t.lines } });
      }
      feats.push({ type: "Feature", properties: props, geometry: { type: "Point", coordinates: [t.lon, t.lat] } });
    }
    return { type: "FeatureCollection", features: feats };
  };

  const openTour = (t: TourItem) => {
    selectedId = t.id;
    if (map.getLayer("tours-selected")) map.setFilter("tours-selected", ["==", ["get", "id"], t.id]);
    const pad = window.innerWidth > 760 ? { left: 375, top: 80, right: 60, bottom: 70 } : { left: 30, top: 70, right: 30, bottom: 260 };
    if (t.lines.length) {
      const b = new maplibregl.LngLatBounds([t.lon, t.lat], [t.lon, t.lat]);
      for (const s of t.lines) for (const pt of s) b.extend(pt);
      map.fitBounds(b, { padding: pad, maxZoom: 13.8, duration: 600 });
    } else {
      map.flyTo({ center: [t.lon, t.lat], zoom: 12.6, padding: pad, duration: 600 });
    }
    const r = evalRisk(t, bulMap, period);
    const [bg, fg] = LV_COLOR[r.level] || LV_COLOR[0];
    const meta = [
      t.gainM ? `↑ ${t.gainM} Hm` : "",
      t.maxElevM ? `Max ${t.maxElevM} m` : "",
      t.distKm ? `${t.distKm} km` : "",
      t.durationMin ? `${Math.floor(t.durationMin / 60)}:${String(t.durationMin % 60).padStart(2, "0")} h` : "",
      t.diff || "",
      t.aspects.length ? `Expo: ${t.aspects.join("/")}` : "Expo: offen",
    ].filter(Boolean).join(" · ");
    const sgUrl = `https://www.skitourenguru.ch/index.php/de/search?q=${encodeURIComponent(t.name)}`;
    const ext = safeUrl(t.url), img = safeUrl(t.img);
    const html = `<div class="tours-pop">`
      + `<div style="display:flex;justify-content:space-between;gap:6px;align-items:flex-start"><strong>${esc(t.name)}</strong><span class="tours-badge" style="background:${bg};color:${fg}">${LV_LABEL[r.level]}</span></div>`
      + (t.area ? `<div style="color:#475569;font-size:10.5px">${esc(t.area)}${t.microRegionName ? ` · ${esc(t.microRegionName)}` : ""}</div>` : "")
      + `<div style="margin-top:4px;font-size:11px">${esc(meta)}</div>`
      + `<div style="margin-top:3px;font-size:10.5px;color:#334155"><strong>Check:</strong> ${esc(r.note)}</div>`
      + (img ? `<img src="${esc(img)}" alt="" loading="lazy" style="width:100%;max-height:95px;object-fit:cover;border-radius:6px;margin-top:5px" />` : "")
      + (t.desc ? `<div style="margin-top:4px;font-size:10.5px;color:#475569">${esc(t.desc)}</div>` : "")
      + `<div class="tours-pop-btns"><button type="button" class="tours-pop-btn" data-fly3d="1">3D-Planer ↗</button>`
      + `<a class="tours-pop-btn sec" href="${esc(sgUrl)}" target="_blank" rel="noopener noreferrer">Skitourenguru ↗</a>`
      + (ext ? `<a class="tours-pop-btn sec" href="${esc(ext)}" target="_blank" rel="noopener noreferrer">${t.source === "OSM" ? "OSM" : "Info"} ↗</a>` : "")
      + `</div></div>`;
    popup?.remove();
    popup = new maplibregl.Popup({ closeButton: true, maxWidth: "270px" }).setLngLat([t.lon, t.lat]).setHTML(html).addTo(map);
    popup.getElement()?.querySelector("[data-fly3d]")?.addEventListener("click", () => {
      popup?.remove();
      (document.getElementById("tab-planner") as HTMLButtonElement | null)?.click();
      setTimeout(() => map.flyTo({ center: [t.lon, t.lat], zoom: 13.4, pitch: 54, bearing: 0, duration: 900 }), 140);
    });
    document.querySelectorAll(".tours-card").forEach((c) => c.classList.toggle("selected", (c as HTMLElement).dataset.id === t.id));
  };

  const ensureLayers = () => {
    if (map.getSource("tours-src")) return;
    map.addSource("tours-src", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({ id: "tours-lines-casing", type: "line", source: "tours-src", filter: ["==", ["geometry-type"], "MultiLineString"], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": "#0f172a", "line-width": 5, "line-opacity": 0.72 } });
    map.addLayer({ id: "tours-lines", type: "line", source: "tours-src", filter: ["==", ["geometry-type"], "MultiLineString"], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": ["get", "col"], "line-width": 3, "line-opacity": 0.92 } });
    map.addLayer({ id: "tours-selected", type: "line", source: "tours-src", filter: ["==", ["get", "id"], ""], layout: { "line-cap": "round", "line-join": "round", visibility: "none" }, paint: { "line-color": "#38bdf8", "line-width": 5.5, "line-opacity": 0.95 } });
    map.addLayer({ id: "tours-points-halo", type: "circle", source: "tours-src", filter: ["==", ["geometry-type"], "Point"], layout: { visibility: "none" }, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 5, 13, 8.5], "circle-color": "#0f172a", "circle-opacity": 0.85 } });
    map.addLayer({ id: "tours-points", type: "circle", source: "tours-src", filter: ["==", ["geometry-type"], "Point"], layout: { visibility: "none" }, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 3.6, 13, 6.2], "circle-color": ["get", "col"], "circle-stroke-width": 1.2, "circle-stroke-color": "#ffffff" } });
    for (const lid of ["tours-points", "tours-lines"] as const) {
      map.on("mouseenter", lid, () => { if (document.body.classList.contains("mode-tours")) map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", lid, () => { map.getCanvas().style.cursor = ""; });
      map.on("click", lid, (e) => {
        if (!document.body.classList.contains("mode-tours")) return;
        const id = String(e.features?.[0]?.properties?.id || "");
        const t = tours.find((x) => x.id === id);
        if (t) openTour(t);
      });
    }
    syncLayerVis();
  };

  const render = () => {
    const q = (document.getElementById("tours-q") as HTMLInputElement).value.trim().toLowerCase();
    const kf = (document.getElementById("tours-kind") as HTMLSelectElement).value;
    const sf = (document.getElementById("tours-src") as HTMLSelectElement).value;
    const srt = (document.getElementById("tours-sort") as HTMLSelectElement).value;
    const sunOnly = (document.getElementById("chk-tours-sun-only") as HTMLInputElement).checked;
    const sunSet = SUN_SET[period];

    const enriched = tours
      .filter((t) => (kf === "all" || t.kind === kf) && (sf === "all" || t.source === sf))
      .filter((t) => !q || `${t.name} ${t.area} ${t.mun} ${t.microRegionName}`.toLowerCase().includes(q))
      .map((t) => {
        const risk = evalRisk(t, bulMap, period);
        const sunMatch = period === "tag" || (t.aspects.length > 0 && t.aspects.some((a) => sunSet.includes(a)));
        const hasExpo = t.aspects.length > 0;
        return { t, risk, sunMatch, hasExpo };
      })
      .filter((x) => !sunOnly || period === "tag" || x.sunMatch);

    enriched.sort((a, b) => {
      if (srt === "name") return a.t.name.localeCompare(b.t.name, "de");
      if (srt === "gain") return (b.t.gainM ?? -1) - (a.t.gainM ?? -1);
      if (srt === "risk") return (a.risk.level || 9) - (b.risk.level || 9) || a.t.name.localeCompare(b.t.name, "de");
      if (period !== "tag" && a.sunMatch !== b.sunMatch) return a.sunMatch ? -1 : 1;
      return (a.risk.level || 9) - (b.risk.level || 9) || (b.t.lines.length - a.t.lines.length) || a.t.name.localeCompare(b.t.name, "de");
    });

    ensureLayers();
    const src = map.getSource("tours-src") as maplibregl.GeoJSONSource | undefined;
    src?.setData(buildGeo(enriched.map((x) => x.t)));

    const stats = document.getElementById("tours-stats")!;
    const withExpo = enriched.filter((x) => x.hasExpo).length;
    stats.textContent = `${enriched.length} von ${tours.length} Touren · ${withExpo} mit Exposition` + (period !== "tag" ? ` · ${enriched.filter((x) => x.sunMatch).length} im Sonnenfenster` : "");

    const listEl = document.getElementById("tours-list")!;
    listEl.innerHTML = enriched.slice(0, 120).map(({ t, risk, sunMatch, hasExpo }) => {
      const [bg, fg] = LV_COLOR[risk.level] || LV_COLOR[0];
      const sunChip = period !== "tag" && hasExpo ? (sunMatch ? `<span class="tours-chip sun">☀ Sonne ${period.toUpperCase()}</span>` : `<span class="tours-chip shade">Schatten</span>`) : "";
      return `<button type="button" class="tours-card${t.id === selectedId ? " selected" : ""}${period !== "tag" && hasExpo && !sunMatch ? " sun-dim" : ""}" data-id="${esc(t.id)}">`
        + `<div class="tours-ctop"><div class="tours-cname">${esc(t.name)}</div><span class="tours-badge" style="background:${bg};color:${fg}">${LV_LABEL[risk.level]}</span></div>`
        + `<div class="tours-meta">`
        + (t.gainM ? `<span>↑ ${t.gainM} Hm</span>` : "")
        + (t.maxElevM ? `<span>${t.maxElevM} m</span>` : "")
        + (t.distKm ? `<span>${t.distKm} km</span>` : "")
        + (t.aspects.length ? `<span>${esc(t.aspects.join("/"))}</span>` : "")
        + (t.kind === "pistentour" ? `<span class="tours-chip">Piste</span>` : "")
        + `<span class="tours-chip">${t.source}</span>${sunChip}`
        + `</div></button>`;
    }).join("") || `<div class="tours-note">Keine Treffer für diesen Filter.</div>`;
    listEl.querySelectorAll(".tours-card").forEach((el) => el.addEventListener("click", () => {
      const t = tours.find((x) => x.id === (el as HTMLElement).dataset.id);
      if (t) openTour(t);
    }));
  };

  ["tours-q", "tours-kind", "tours-src", "tours-sort", "chk-tours-sun-only"].forEach((id) => {
    document.getElementById(id)?.addEventListener(id === "tours-q" ? "input" : "change", render);
  });

  window.addEventListener("app-mode-change", (ev) => {
    const mode = (ev as CustomEvent<string>).detail;
    syncLayerVis();
    if (mode !== "tours") popup?.remove();
    if (mode === "overview" && ps) {
      const dayBtn = Array.from(ps.querySelectorAll("button")).find((b) => /tag|all|day/i.test((b.dataset.period || "") + " " + (b.textContent || "")));
      if (dayBtn && !dayBtn.classList.contains("active")) dayBtn.click();
    }
    if (mode === "tours" && map.getLayer("slope-layer") && slopeLocal) {
      map.setLayoutProperty("slope-layer", "visibility", slopeLocal.checked ? "visible" : "none");
    }
  });

  Promise.all([
    fetchCached<{ items?: TourItem[] }>("./data/tours.json", "skitour-tours-v1"),
    fetchCached<CaamlDoc>("./data/caaml_v6.json", "skitour-caaml-v1"),
  ]).then(([tDoc, cDoc]) => {
    tours = Array.isArray(tDoc?.items) ? tDoc!.items : [];
    for (const b of cDoc?.bulletins ?? []) {
      for (const r of b.regions ?? []) if (r.regionID) bulMap.set(r.regionID, b);
    }
    render();
  });
}
