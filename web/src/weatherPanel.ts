import type maplibregl from "maplibre-gl";
import "./weather.css";

interface WxStation { id: string; name: string; lon: number; lat: number; elevM: number | null; updatedAt: string | null; tempC: number | null; snowTempC: number | null; windKmh: number | null; windUnit?: string; windDirDeg: number | null; rhPct: number | null; snowCm: number | null; precipMm: number | null; }
interface WxDay { date: string; tMin: number | null; tMax: number | null; text: string; precipProb: number | null; zeroDegM: number | null; }
interface WxForecast { id: string; name: string; lon: number | null; lat: number | null; updatedAt: string | null; days: WxDay[]; }
interface WxBundle { source: string; fetchedAt: string; updatedAt: string | null; summary: { title: string; today: string; tomorrow: string; evolution: string }; stations: WxStation[]; forecasts: WxForecast[]; }

const CACHE = "skitour-weather-v1", URL_REL = "./data/weather.json";
const esc = (s: string) => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const distKm = (a: number, b: number, c: number, d: number) => { const r = Math.PI / 180, p = Math.sin(((d-b)*r)/2)**2 + Math.cos(b*r)*Math.cos(d*r)*Math.sin(((c-a)*r)/2)**2; return 12742 * Math.atan2(Math.sqrt(p), Math.sqrt(1-p)); };
const dirTxt = (deg: number | null) => deg === null ? "" : ["N","NO","O","SO","S","SW","W","NW"][Math.round((((deg % 360) + 360) % 360) / 45) % 8];

async function loadWx(): Promise<WxBundle | null> {
  const url = new URL(URL_REL, window.location.href).href;
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const cl = r.clone();
    try { if ("caches" in window) await (await caches.open(CACHE)).put(url, cl); } catch {}
    return (await r.json()) as WxBundle;
  } catch {
    try { const h = "caches" in window ? await (await caches.open(CACHE)).match(url) : null; return h ? (await h.json()) as WxBundle : null; } catch { return null; }
  }
}

export function setupWeatherPanel(map: maplibregl.Map): void {
  if (document.getElementById("wx-widget")) return;
  const root = document.createElement("div");
  root.id = "wx-widget";
  root.innerHTML = `<div id="wx-card" class="hidden"></div><button id="wx-btn" type="button">Wetter …</button>`;
  document.body.appendChild(root);
  const btn = document.getElementById("wx-btn")!, card = document.getElementById("wx-card")!;
  let data: WxBundle | null = null, open = false;

  const render = (): void => {
    if (!data || data.stations.length === 0) { btn.textContent = "Wetter: –"; card.innerHTML = `<div class="wx-sub">Keine Wetterdaten geladen.</div>`; return; }
    const c = map.getCenter();
    const st = data.stations.map((s) => ({ s, d: distKm(c.lng, c.lat, s.lon, s.lat) })).sort((a, b) => a.d - b.d)[0];
    const fc = data.forecasts.filter((f) => f.lon !== null && f.lat !== null).map((f) => ({ f, d: distKm(c.lng, c.lat, f.lon!, f.lat!) })).sort((a, b) => a.d - b.d)[0]?.f;
    const tStr = st.s.tempC !== null ? `${st.s.tempC.toFixed(0)} °C` : "–";
    btn.textContent = `Wetter · ${tStr}`;
    const upd = st.s.updatedAt ? new Date(st.s.updatedAt).toLocaleString("de-AT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
    const windStr = st.s.windKmh !== null ? `${Math.round(st.s.windKmh)} ${st.s.windUnit || "km/h"} ${dirTxt(st.s.windDirDeg)}`.trim() : "–";
    const fcDays = (fc?.days ?? []).slice(0, 3).map((d) => `<div><strong>${esc(d.date.slice(5) || "Tag")}:</strong> ${d.tMin ?? "–"}° / ${d.tMax ?? "–"}°${d.zeroDegM ? ` · 0° ${Math.round(d.zeroDegM)} m` : ""}${d.text ? ` · ${esc(d.text.slice(0, 60))}` : ""}</div>`).join("");
    const sumTxt = data.summary?.today || data.summary?.title || "";
    card.innerHTML = `<div class="wx-head"><div><div class="wx-title">${esc(st.s.name)}${st.s.elevM ? ` (${Math.round(st.s.elevM)} m)` : ""}</div><div class="wx-sub">${st.d.toFixed(1)} km entfernt${upd ? ` · ${esc(upd)}` : ""}</div></div><button id="wx-close" class="icon-btn" aria-label="Schließen">×</button></div>`
      + `<div class="wx-grid"><div class="wx-cell"><span>Lufttemp.</span><strong>${esc(tStr)}</strong></div><div class="wx-cell"><span>Wind</span><strong>${esc(windStr)}</strong></div><div class="wx-cell"><span>Schnee</span><strong>${st.s.snowCm !== null ? `${Math.round(st.s.snowCm)} cm` : "–"}</strong></div><div class="wx-cell"><span>Feuchte / NS</span><strong>${st.s.rhPct !== null ? `${Math.round(st.s.rhPct)}%` : "–"}${st.s.precipMm !== null ? ` · ${st.s.precipMm} mm` : ""}</strong></div></div>`
      + (fcDays || sumTxt ? `<div class="wx-fc">${fc ? `<div style="font-weight:700;margin-bottom:3px;color:#f8fafc">Prognose ${esc(fc.name)}</div>` : ""}${fcDays}${!fcDays && sumTxt ? esc(sumTxt.slice(0, 180)) : ""}</div>` : "")
      + `<div class="wx-src">Quelle: ${esc(data.source)}</div>`;
    card.querySelector("#wx-close")?.addEventListener("click", () => { open = false; card.classList.add("hidden"); });
  };

  btn.addEventListener("click", () => { open = !open; card.classList.toggle("hidden", !open); if (open) render(); });
  map.on("moveend", () => { if (document.body.classList.contains("mode-planner")) render(); });
  void loadWx().then((b) => { data = b; render(); });
}
