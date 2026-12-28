import maplibregl from "maplibre-gl";

export const SKI_PISTE_LAYER_IDS = [
  "skipisten-piste-area-fill",
  "skipisten-piste-area-outline",
  "skipisten-piste-casing",
  "skipisten-piste-line",
  "skipisten-freeride-line",
  "skipisten-lift-casing",
  "skipisten-lift-line"
] as const;

export const SKI_NORDIC_LAYER_IDS = [
  "skipisten-nordic-casing",
  "skipisten-nordic-line"
] as const;

const CACHE_NAME = "skitour-skipisten-v2";
const DATA_REL_URL = "./data/skipisten.geojson";
const DEFAULT_PISTE_WIDTH_M = 30;

const DIFF_LABELS_DE: Record<string, string> = {
  novice: "Grün (Anfänger)",
  easy: "Blau (leicht)",
  intermediate: "Rot (mittel)",
  advanced: "Schwarz (schwer)",
  expert: "Schwarz (extrem)",
  freeride: "Skiroute / Freeride",
  unknown: "Ohne Einstufung"
};

const LIFT_LABELS_DE: Record<string, string> = {
  gondola: "Gondelbahn",
  cable_car: "Seilbahn",
  chair_lift: "Sessellift",
  drag_lift: "Schlepplift",
  "t-bar": "Bügellift",
  "j-bar": "J-Bar-Lift",
  platter: "Tellerlift",
  rope_tow: "Seillift",
  magic_carpet: "Zauberteppich",
  mixed_lift: "Kombibahn",
  funicular: "Standseilbahn"
};

// Breite in Metern -> CSS-Pixel (Web-Mercator bei 46,65° N; 512 px/Tile in MapLibre)
const PISTE_WIDTH_PX_EXPR = [
  "interpolate",
  ["exponential", 2],
  ["zoom"],
  9, 1.8,
  11, 2.2,
  13, ["max", 3.2, ["*", ["coalesce", ["get", "width_m"], DEFAULT_PISTE_WIDTH_M], 0.1525]],
  15, ["*", ["coalesce", ["get", "width_m"], DEFAULT_PISTE_WIDTH_M], 0.6098],
  18, ["*", ["coalesce", ["get", "width_m"], DEFAULT_PISTE_WIDTH_M], 4.8789]
] as unknown as maplibregl.DataDrivenPropertyValueSpecification<number>;

const PISTE_FILL_COLOR_EXPR = [
  "match",
  ["get", "diff"],
  "novice", "#16a34a",
  "easy", "#2563eb",
  "intermediate", "#dc2626",
  "advanced", "#111827",
  "expert", "#09090b",
  "#3b82f6"
] as unknown as maplibregl.DataDrivenPropertyValueSpecification<string>;

const PISTE_EDGE_COLOR_EXPR = [
  "match",
  ["get", "diff"],
  "novice", "#15803d",
  "easy", "#1d4ed8",
  "intermediate", "#b91c1c",
  "advanced", "#f8fafc",
  "expert", "#f8fafc",
  "#2563eb"
] as unknown as maplibregl.DataDrivenPropertyValueSpecification<string>;

function esc(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function fetchSkipistenGeoJson(): Promise<GeoJSON.FeatureCollection> {
  const url = new URL(DATA_REL_URL, window.location.href).href;
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const clone = resp.clone();
    try {
      if ("caches" in window) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(url, clone);
      }
    } catch {
      // Cache API im Privatmodus ggf. eingeschränkt
    }
    return (await resp.json()) as GeoJSON.FeatureCollection;
  } catch (netErr) {
    try {
      if ("caches" in window) {
        const cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(url);
        if (hit) return (await hit.json()) as GeoJSON.FeatureCollection;
      }
    } catch {
      // kein Offline-Cache verfügbar
    }
    throw netErr;
  }
}

function findBeforeLayerId(map: maplibregl.Map): string | undefined {
  const layers = map.getStyle()?.layers ?? [];
  const baseMaxIdx = Math.max(
    layers.findIndex((l) => l.id === "slope-layer"),
    layers.findIndex((l) => l.id === "hillshade-layer"),
    layers.findIndex((l) => l.id === "region-packs-active")
  );
  const candidates = ["pistes-layer", "skitours-layer", "route-line", "av-overview-fill"];
  return candidates.find((id) => {
    const idx = layers.findIndex((l) => l.id === id);
    return idx !== -1 && (id === "av-overview-fill" || idx > baseMaxIdx);
  });
}

function buildPopupHtml(props: Record<string, unknown>): string {
  const kind = String(props.kind ?? "");
  const name = props.name ? String(props.name) : "";
  const ref = props.ref ? String(props.ref) : "";
  const diff = props.diff ? String(props.diff) : "";
  const aw = props.aw ? String(props.aw) : "";
  const widthM = typeof props.width_m === "number" ? props.width_m : null;

  let typeLabel = "Skipiste";
  let badge = "";
  let badgeBg = "#2563eb";
  const badgeFg = "#fff";

  if (kind === "lift") {
    typeLabel = LIFT_LABELS_DE[aw] ?? "Aufstiegsanlage";
    badge = "LIFT";
    badgeBg = "#334155";
  } else if (kind === "nordic") {
    typeLabel = "Langlaufloipe";
    badge = DIFF_LABELS_DE[diff] ?? "Loipe";
    if (diff === "novice") badgeBg = "#16a34a";
    else if (diff === "easy") badgeBg = "#2563eb";
    else if (diff === "intermediate") badgeBg = "#dc2626";
    else if (diff === "advanced" || diff === "expert") badgeBg = "#111827";
    else badgeBg = "#0d9488";
  } else {
    typeLabel =
      diff === "freeride"
        ? "Skiroute"
        : kind === "piste_area"
          ? "Skipiste · Fläche (OSM)"
          : widthM !== null
            ? `Skipiste · ~${widthM} m breit`
            : `Skipiste · Korridor (~${DEFAULT_PISTE_WIDTH_M} m)`;
    badge = DIFF_LABELS_DE[diff] ?? "Piste";
    if (diff === "novice") badgeBg = "#16a34a";
    else if (diff === "intermediate") badgeBg = "#dc2626";
    else if (diff === "advanced" || diff === "expert") badgeBg = "#111827";
    else if (diff === "freeride") badgeBg = "#ea580c";
    else badgeBg = "#2563eb";
  }

  const title = name || (ref ? `${diff === "freeride" ? "Skiroute" : "Skipiste"} ${ref}` : "Skipiste");
  const cleanTitle = kind === "lift" ? (name || (ref ? `${typeLabel} ${ref}` : typeLabel)) : kind === "nordic" ? (name || (ref ? `Loipe ${ref}` : typeLabel)) : title;
  const refHtml = ref && name ? ` <span style="opacity:.75;font-weight:600">(${esc(ref)})</span>` : "";

  return (
    `<div style="font-size:12px;line-height:1.35;color:#0f172a;padding:1px 2px;">` +
    `<div style="font-weight:700;margin-bottom:3px;">${esc(cleanTitle)}${refHtml}</div>` +
    `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">` +
    `<span style="background:${badgeBg};color:${badgeFg};padding:1px 6px;border-radius:4px;font-size:10.5px;font-weight:700;">${esc(badge)}</span>` +
    `<span style="color:#475569;font-size:11px;">${esc(typeLabel)}</span>` +
    `</div></div>`
  );
}

export function setupSkipistenLayer(map: maplibregl.Map): void {
  const statusEl = document.getElementById("piste-status");
  if (statusEl) statusEl.textContent = "Lade Südtirol-Pisten & Lifte …";

  void fetchSkipistenGeoJson()
    .then((fc) => {
      const features = Array.isArray(fc.features) ? fc.features : [];
      if (map.getSource("skipisten")) return;

      map.addSource("skipisten", { type: "geojson", data: fc });
      const beforeId = findBeforeLayerId(map);

      const inOverview = document.body.classList.contains("mode-overview");
      const inNordic = document.body.classList.contains("mode-nordic");
      const pistesOn =
        !inOverview &&
        !inNordic &&
        ((document.getElementById("chk-pistes") as HTMLInputElement | null)?.checked ?? true);
      const pVis = pistesOn ? "visible" : "none";
      const nVis = inNordic ? "visible" : "none";

      // 1. Echte OSM-Pistenflächen (leicht durchscheinend)
      map.addLayer(
        {
          id: "skipisten-piste-area-fill",
          type: "fill",
          source: "skipisten",
          minzoom: 9,
          filter: ["==", ["get", "kind"], "piste_area"],
          layout: { visibility: pVis },
          paint: {
            "fill-color": PISTE_FILL_COLOR_EXPR,
            "fill-opacity": ["interpolate", ["linear"], ["zoom"], 9, 0.24, 12, 0.34, 15, 0.36]
          }
        },
        beforeId
      );

      map.addLayer(
        {
          id: "skipisten-piste-area-outline",
          type: "line",
          source: "skipisten",
          minzoom: 9,
          filter: ["==", ["get", "kind"], "piste_area"],
          layout: { visibility: pVis, "line-join": "round" },
          paint: {
            "line-color": PISTE_EDGE_COLOR_EXPR,
            "line-width": ["interpolate", ["linear"], ["zoom"], 9, 0.5, 12, 1.0, 15, 1.6],
            "line-opacity": 0.62
          }
        },
        beforeId
      );

      // 2. Pisten ohne OSM-Polygon: meter-skalierter, leicht durchscheinender Korridor
      const lonePisteFilter: maplibregl.FilterSpecification = [
        "all",
        ["==", ["get", "kind"], "piste"],
        ["!=", ["get", "diff"], "freeride"],
        ["!=", ["get", "in_area"], true]
      ];

      map.addLayer(
        {
          id: "skipisten-piste-line",
          type: "line",
          source: "skipisten",
          minzoom: 9,
          filter: lonePisteFilter,
          layout: { visibility: pVis, "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": PISTE_FILL_COLOR_EXPR,
            "line-width": PISTE_WIDTH_PX_EXPR,
            "line-opacity": ["interpolate", ["linear"], ["zoom"], 9, 0.52, 12, 0.4, 14, 0.32]
          }
        },
        beforeId
      );

      // Feine Außenkanten links & rechts des Korridors (Mitte bleibt durchsichtig)
      map.addLayer(
        {
          id: "skipisten-piste-casing",
          type: "line",
          source: "skipisten",
          minzoom: 11,
          filter: lonePisteFilter,
          layout: { visibility: pVis, "line-cap": "butt", "line-join": "round" },
          paint: {
            "line-color": PISTE_EDGE_COLOR_EXPR,
            "line-gap-width": PISTE_WIDTH_PX_EXPR,
            "line-width": ["interpolate", ["linear"], ["zoom"], 11, 0.6, 13, 1.0, 15, 1.4],
            "line-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0.42, 13, 0.62]
          }
        },
        beforeId
      );

      // 3. Skirouten / Freeride (orange gestrichelt)
      map.addLayer(
        {
          id: "skipisten-freeride-line",
          type: "line",
          source: "skipisten",
          minzoom: 10,
          filter: ["all", ["==", ["get", "kind"], "piste"], ["==", ["get", "diff"], "freeride"]],
          layout: { visibility: pVis, "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": "#ea580c",
            "line-dasharray": [2.2, 1.8],
            "line-opacity": 0.78,
            "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1.5, 13, 2.4, 16, 3.6]
          }
        },
        beforeId
      );

      // 4. Lifte & Seilbahnen
      map.addLayer(
        {
          id: "skipisten-lift-casing",
          type: "line",
          source: "skipisten",
          minzoom: 10,
          filter: ["==", ["get", "kind"], "lift"],
          layout: { visibility: pVis, "line-cap": "butt", "line-join": "round" },
          paint: {
            "line-color": "rgba(255, 255, 255, 0.78)",
            "line-width": ["interpolate", ["linear"], ["zoom"], 10, 2.0, 13, 3.0, 16, 4.2]
          }
        },
        beforeId
      );

      map.addLayer(
        {
          id: "skipisten-lift-line",
          type: "line",
          source: "skipisten",
          minzoom: 10,
          filter: ["==", ["get", "kind"], "lift"],
          layout: { visibility: pVis, "line-cap": "butt", "line-join": "round" },
          paint: {
            "line-color": "#1e293b",
            "line-dasharray": [3.0, 2.0],
            "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1.1, 13, 1.8, 16, 2.7]
          }
        },
        beforeId
      );

      // 5. Langlaufloipen (ausschließlich im Modus "Nordic" sichtbar)
      map.addLayer(
        {
          id: "skipisten-nordic-casing",
          type: "line",
          source: "skipisten",
          minzoom: 8,
          filter: ["==", ["get", "kind"], "nordic"],
          layout: { visibility: nVis, "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": "rgba(255, 255, 255, 0.92)",
            "line-width": ["interpolate", ["linear"], ["zoom"], 8, 2.2, 11, 3.4, 14, 5.2, 16, 6.4],
            "line-opacity": 0.92
          }
        },
        beforeId
      );

      map.addLayer(
        {
          id: "skipisten-nordic-line",
          type: "line",
          source: "skipisten",
          minzoom: 8,
          filter: ["==", ["get", "kind"], "nordic"],
          layout: { visibility: nVis, "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": [
              "match",
              ["get", "diff"],
              "novice", "#16a34a",
              "easy", "#2563eb",
              "intermediate", "#dc2626",
              "advanced", "#111827",
              "expert", "#09090b",
              "#0d9488"
            ],
            "line-width": ["interpolate", ["linear"], ["zoom"], 8, 1.1, 11, 2.0, 14, 3.2, 16, 4.0]
          }
        },
        beforeId
      );

      const alpineInteractive = [
        "skipisten-piste-area-fill",
        "skipisten-piste-line",
        "skipisten-freeride-line",
        "skipisten-lift-line"
      ];
      for (const lid of alpineInteractive) {
        map.on("mouseenter", lid, () => {
          if (document.body.classList.contains("mode-planner")) {
            map.getCanvas().style.cursor = "pointer";
          }
        });
        map.on("mouseleave", lid, () => {
          if (document.body.classList.contains("mode-planner")) {
            map.getCanvas().style.cursor = "";
          }
        });
        map.on("click", lid, (e) => {
          if (!document.body.classList.contains("mode-planner")) return;
          const props = (e.features?.[0]?.properties ?? {}) as Record<string, unknown>;
          new maplibregl.Popup({ closeButton: true, closeOnClick: true, maxWidth: "250px" })
            .setLngLat(e.lngLat)
            .setHTML(buildPopupHtml(props))
            .addTo(map);
        });
      }

      map.on("mouseenter", "skipisten-nordic-line", () => {
        if (document.body.classList.contains("mode-nordic")) {
          map.getCanvas().style.cursor = "pointer";
        }
      });
      map.on("mouseleave", "skipisten-nordic-line", () => {
        if (document.body.classList.contains("mode-nordic")) {
          map.getCanvas().style.cursor = "";
        }
      });
      map.on("click", "skipisten-nordic-line", (e) => {
        if (!document.body.classList.contains("mode-nordic")) return;
        const props = (e.features?.[0]?.properties ?? {}) as Record<string, unknown>;
        new maplibregl.Popup({ closeButton: true, closeOnClick: true, maxWidth: "240px" })
          .setLngLat(e.lngLat)
          .setHTML(buildPopupHtml(props))
          .addTo(map);
      });

      let cA = 0, cP = 0, cL = 0, cN = 0;
      for (const f of features) {
        const p = f.properties ?? {};
        const k = String(p.kind ?? "");
        if (k === "piste_area") cA++;
        else if (k === "piste" && p.in_area !== true) cP++;
        else if (k === "lift") cL++;
        else if (k === "nordic") cN++;
      }
      if (statusEl) {
        statusEl.textContent = `Offline bereit: ${cA} Flächen · ${cP} Korridore · ${cL} Lifte (${cN} Loipen in Nordic)`;
      }

      const nowOverview = document.body.classList.contains("mode-overview");
      const nowNordic = document.body.classList.contains("mode-nordic");
      const nowPistes =
        !nowOverview &&
        !nowNordic &&
        ((document.getElementById("chk-pistes") as HTMLInputElement | null)?.checked ?? true);
      for (const id of SKI_PISTE_LAYER_IDS) {
        if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", nowPistes ? "visible" : "none");
      }
      for (const id of SKI_NORDIC_LAYER_IDS) {
        if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", nowNordic ? "visible" : "none");
      }

      window.dispatchEvent(new CustomEvent("skipisten-ready", { detail: fc }));
    })
    .catch((err) => {
      if (statusEl) {
        statusEl.textContent = `Skipisten nicht geladen: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
}
