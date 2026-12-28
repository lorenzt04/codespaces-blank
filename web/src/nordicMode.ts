import type maplibregl from "maplibre-gl";
import { SKI_NORDIC_LAYER_IDS } from "./pisteLayer";

type NordicDiffFilter = "all" | "easy" | "intermediate" | "advanced" | "unknown";

interface NordicSegmentStats {
  diff: string;
  km: number;
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

export interface NordicStatusData {
  status?: "pending" | "live" | "demo";
  updatedAt?: string;
  source?: string;
  openKm?: number | null;
  tempAirC?: number | null;
  tempSnowC?: number | null;
  snowDepthCm?: number | null;
  snowCondition?: string;
  groomingStatus?: string;
  note?: string;
}

function haversineKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function esc(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatKm(km: number): string {
  return `${km.toLocaleString("de-DE", { maximumFractionDigits: km >= 100 ? 0 : 1 })} km`;
}

function diffMatches(diff: string, filter: NordicDiffFilter): boolean {
  if (filter === "all") return true;
  if (filter === "easy") return diff === "novice" || diff === "easy";
  if (filter === "intermediate") return diff === "intermediate";
  if (filter === "advanced") return diff === "advanced" || diff === "expert";
  return diff === "unknown";
}

function buildMapLibreFilter(filter: NordicDiffFilter): maplibregl.FilterSpecification {
  if (filter === "all") return ["==", ["get", "kind"], "nordic"];
  if (filter === "easy") {
    return ["all", ["==", ["get", "kind"], "nordic"], ["in", ["get", "diff"], ["literal", ["novice", "easy"]]]];
  }
  if (filter === "intermediate") {
    return ["all", ["==", ["get", "kind"], "nordic"], ["==", ["get", "diff"], "intermediate"]];
  }
  if (filter === "advanced") {
    return ["all", ["==", ["get", "kind"], "nordic"], ["in", ["get", "diff"], ["literal", ["advanced", "expert"]]]];
  }
  return ["all", ["==", ["get", "kind"], "nordic"], ["==", ["get", "diff"], "unknown"]];
}

export function setupNordicMode(map: maplibregl.Map): void {
  let segments: NordicSegmentStats[] = [];
  let totalKm = 0;
  let nordicBounds: [[number, number], [number, number]] | null = null;
  let activeFilter: NordicDiffFilter = "all";
  let statusLoaded = false;
  let statusData: NordicStatusData | null = null;
  let collapsed = false;

  let panel = document.getElementById("nordic-panel");
  if (!panel) {
    panel = document.createElement("aside");
    panel.id = "nordic-panel";
    panel.innerHTML =
      `<div class="nordic-head">` +
      `  <div><h3 class="nordic-title">Nordic · Langlauf</h3><div class="nordic-sub">Südtirol · OSM-Loipennetz</div></div>` +
      `  <button id="nordic-toggle-btn" class="icon-btn" aria-label="Panel ein-/ausklappen" title="Ein-/ausklappen">–</button>` +
      `</div>` +
      `<div id="nordic-body">` +
      `  <div class="nordic-grid">` +
      `    <div class="nordic-stat">` +
      `      <div class="nordic-stat-lbl">Loipen im Bild</div>` +
      `      <div id="nordic-stat-view" class="nordic-stat-val">Lade …</div>` +
      `      <div id="nordic-stat-view-cnt" class="nordic-stat-hint">–</div>` +
      `    </div>` +
      `    <div class="nordic-stat">` +
      `      <div class="nordic-stat-lbl">Netz gesamt (OSM)</div>` +
      `      <div id="nordic-stat-total" class="nordic-stat-val">Lade …</div>` +
      `      <div id="nordic-stat-total-cnt" class="nordic-stat-hint">–</div>` +
      `    </div>` +
      `  </div>` +
      `  <div class="nordic-section">` +
      `    <div class="nordic-sec-head"><span>Schnee, Wetter &amp; Status</span><span id="nordic-live-badge" class="nordic-badge-pending">Ausstehend</span></div>` +
      `    <div id="nordic-cond-grid" class="nordic-grid nordic-grid-sm">` +
      `      <div class="nordic-cond"><span class="nordic-cond-lbl">Offene Loipen</span><strong id="nordic-open-km">–</strong></div>` +
      `      <div class="nordic-cond"><span class="nordic-cond-lbl">Luft / Schnee</span><strong id="nordic-temp">–</strong></div>` +
      `      <div class="nordic-cond"><span class="nordic-cond-lbl">Schneehöhe</span><strong id="nordic-depth">–</strong></div>` +
      `      <div class="nordic-cond"><span class="nordic-cond-lbl">Bedingungen / Spur</span><strong id="nordic-condition">–</strong></div>` +
      `    </div>` +
      `    <div id="nordic-status-note" class="nordic-note">Live-Wetter- und Präparierungsdaten folgen im nächsten Schritt über <code>nordic_status.json</code>.</div>` +
      `  </div>` +
      `  <div class="nordic-section">` +
      `    <div class="nordic-sec-head"><span>Schwierigkeit filtern</span></div>` +
      `    <div class="nordic-filters">` +
      `      <button class="nordic-chip active" data-ndiff="all">Alle</button>` +
      `      <button class="nordic-chip" data-ndiff="easy"><i style="background:#2563eb"></i>Leicht</button>` +
      `      <button class="nordic-chip" data-ndiff="intermediate"><i style="background:#dc2626"></i>Mittel</button>` +
      `      <button class="nordic-chip" data-ndiff="advanced"><i style="background:#111827;border:1px solid #64748b"></i>Schwer</button>` +
      `      <button class="nordic-chip" data-ndiff="unknown"><i style="background:#0d9488"></i>Ohne Einst.</button>` +
      `    </div>` +
      `  </div>` +
      `  <div class="nordic-section">` +
      `    <label class="toggle-row" style="margin:0;">` +
      `      <span>Relief-Schummerung</span>` +
      `      <input type="checkbox" id="chk-nordic-hillshade" />` +
      `    </label>` +
      `    <button id="btn-nordic-fit" class="wide-btn secondary-btn" style="margin-top:8px;">Ganz Südtirol (Loipen)</button>` +
      `    <div class="nordic-note" style="margin-top:6px;">Klicke eine Loipe auf der Karte für Name &amp; Schwierigkeitsgrad.</div>` +
      `  </div>` +
      `</div>`;
    document.body.appendChild(panel);
  }

  const updateViewportStats = (): void => {
    const viewEl = document.getElementById("nordic-stat-view");
    const viewCntEl = document.getElementById("nordic-stat-view-cnt");
    const totalEl = document.getElementById("nordic-stat-total");
    const totalCntEl = document.getElementById("nordic-stat-total-cnt");
    if (!viewEl || !viewCntEl || !totalEl || !totalCntEl) return;

    if (segments.length === 0) {
      viewEl.textContent = "Lade …";
      totalEl.textContent = "Lade …";
      return;
    }

    const b = map.getBounds();
    const w = b.getWest(), s = b.getSouth(), e = b.getEast(), n = b.getNorth();
    let vKm = 0;
    let vCnt = 0;
    let fTotalKm = 0;
    let fTotalCnt = 0;

    for (const seg of segments) {
      if (!diffMatches(seg.diff, activeFilter)) continue;
      fTotalKm += seg.km;
      fTotalCnt++;
      if (seg.maxLon >= w && seg.minLon <= e && seg.maxLat >= s && seg.minLat <= n) {
        vKm += seg.km;
        vCnt++;
      }
    }

    viewEl.textContent = formatKm(vKm);
    viewCntEl.textContent = `${vCnt} Abschnitte`;
    totalEl.textContent = formatKm(activeFilter === "all" ? totalKm : fTotalKm);
    totalCntEl.textContent =
      activeFilter === "all"
        ? `${fTotalCnt} Abschnitte`
        : `${fTotalCnt} gefiltert`;
  };

  const renderNordicStatus = (): void => {
    const badgeEl = document.getElementById("nordic-live-badge");
    const openEl = document.getElementById("nordic-open-km");
    const tempEl = document.getElementById("nordic-temp");
    const depthEl = document.getElementById("nordic-depth");
    const condEl = document.getElementById("nordic-condition");
    const noteEl = document.getElementById("nordic-status-note");
    if (!badgeEl || !openEl || !tempEl || !depthEl || !condEl || !noteEl) return;

    if (!statusData || statusData.status === "pending") {
      badgeEl.textContent = "Ausstehend";
      badgeEl.className = "nordic-badge-pending";
      openEl.textContent = "Noch nicht verbunden";
      tempEl.textContent = "Noch nicht verbunden";
      depthEl.textContent = "–";
      condEl.textContent = "–";
      noteEl.innerHTML = esc(
        statusData?.note ??
          "Live-Wetter- und Loipenstatus-Daten folgen im nächsten Schritt."
      );
      return;
    }

    badgeEl.textContent = statusData.status === "demo" ? "Demo" : "Live";
    badgeEl.className = statusData.status === "demo" ? "nordic-badge-pending" : "nordic-badge-live";
    openEl.textContent =
      typeof statusData.openKm === "number" ? formatKm(statusData.openKm) : "–";
    const tAir =
      typeof statusData.tempAirC === "number" ? `${statusData.tempAirC.toFixed(0)} °C` : "–";
    const tSnow =
      typeof statusData.tempSnowC === "number" ? ` / ${statusData.tempSnowC.toFixed(0)} °C` : "";
    tempEl.textContent = `${tAir}${tSnow}`;
    depthEl.textContent =
      typeof statusData.snowDepthCm === "number" ? `${Math.round(statusData.snowDepthCm)} cm` : "–";
    condEl.textContent =
      [statusData.snowCondition, statusData.groomingStatus].filter(Boolean).join(" · ") || "–";
    const metaParts = [statusData.source, statusData.updatedAt].filter(Boolean).join(" · ");
    noteEl.textContent = [statusData.note, metaParts].filter(Boolean).join(" — ") || "";
  };

  const loadNordicStatusOnce = async (): Promise<void> => {
    if (statusLoaded) return;
    statusLoaded = true;
    try {
      const url = new URL("./data/nordic_status.json", window.location.href).href;
      const resp = await fetch(url, { cache: "no-store" });
      if (!resp.ok) {
        renderNordicStatus();
        return;
      }
      const ct = resp.headers.get("content-type") ?? "";
      if (!ct.includes("application/json")) {
        renderNordicStatus();
        return;
      }
      const data = (await resp.json()) as unknown;
      if (data && typeof data === "object" && !Array.isArray(data)) {
        statusData = data as NordicStatusData;
      }
    } catch {
      statusData = null;
    }
    renderNordicStatus();
  };

  const indexSkipisten = (fc: GeoJSON.FeatureCollection): void => {
    const next: NordicSegmentStats[] = [];
    let sum = 0;
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;

    for (const f of fc.features ?? []) {
      const props = (f.properties ?? {}) as Record<string, unknown>;
      if (String(props.kind ?? "") !== "nordic") continue;
      if (f.geometry?.type !== "LineString") continue;
      const coords = f.geometry.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;

      let km = 0;
      let sMinLon = Infinity, sMinLat = Infinity, sMaxLon = -Infinity, sMaxLat = -Infinity;
      for (let i = 0; i < coords.length; i++) {
        const [lon, lat] = coords[i];
        if (lon < sMinLon) sMinLon = lon;
        if (lon > sMaxLon) sMaxLon = lon;
        if (lat < sMinLat) sMinLat = lat;
        if (lat > sMaxLat) sMaxLat = lat;
        if (i > 0) {
          km += haversineKm(coords[i - 1][0], coords[i - 1][1], lon, lat);
        }
      }
      if (sMinLon < minLon) minLon = sMinLon;
      if (sMaxLon > maxLon) maxLon = sMaxLon;
      if (sMinLat < minLat) minLat = sMinLat;
      if (sMaxLat > maxLat) maxLat = sMaxLat;

      sum += km;
      next.push({
        diff: String(props.diff ?? "unknown"),
        km,
        minLon: sMinLon,
        minLat: sMinLat,
        maxLon: sMaxLon,
        maxLat: sMaxLat
      });
    }

    segments = next;
    totalKm = sum;
    nordicBounds = Number.isFinite(minLon) ? [[minLon, minLat], [maxLon, maxLat]] : null;
    updateViewportStats();
  };

  window.addEventListener("skipisten-ready", (ev) => {
    const fc = (ev as CustomEvent<GeoJSON.FeatureCollection>).detail;
    if (fc) indexSkipisten(fc);
  });

  window.addEventListener("app-mode-change", (ev) => {
    const mode = (ev as CustomEvent<string>).detail;
    if (mode === "nordic") {
      void loadNordicStatusOnce();
      updateViewportStats();
    }
  });

  map.on("moveend", () => {
    if (document.body.classList.contains("mode-nordic")) {
      updateViewportStats();
    }
  });

  // UI-Steuerung
  const toggleBtn = document.getElementById("nordic-toggle-btn");
  const bodyEl = document.getElementById("nordic-body");
  toggleBtn?.addEventListener("click", () => {
    collapsed = !collapsed;
    if (bodyEl) bodyEl.style.display = collapsed ? "none" : "";
    if (toggleBtn) toggleBtn.textContent = collapsed ? "+" : "–";
  });

  document.getElementById("chk-nordic-hillshade")?.addEventListener("change", (ev) => {
    if (!document.body.classList.contains("mode-nordic")) return;
    const on = (ev.target as HTMLInputElement).checked;
    for (const id of ["hillshade-layer", "overview-hillshade-layer"]) {
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
    }
  });

  document.getElementById("btn-nordic-fit")?.addEventListener("click", () => {
    const target: [[number, number], [number, number]] = nordicBounds ?? [[10.35, 46.2], [12.26, 47.12]];
    map.fitBounds(target, { padding: { top: 68, bottom: 32, left: 32, right: 32 }, duration: 450 });
  });

  const filterBtns = Array.from(document.querySelectorAll<HTMLButtonElement>(".nordic-chip"));
  for (const btn of filterBtns) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.ndiff as NordicDiffFilter | undefined;
      if (!next) return;
      activeFilter = next;
      for (const b of filterBtns) b.classList.toggle("active", b === btn);
      const expr = buildMapLibreFilter(activeFilter);
      for (const id of SKI_NORDIC_LAYER_IDS) {
        if (map.getLayer(id)) map.setFilter(id, expr);
      }
      updateViewportStats();
    });
  }

  renderNordicStatus();
}
