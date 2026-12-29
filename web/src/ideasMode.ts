import {
  DANGER_MAP,
  findMicroRegion,
  lookupBulletinRegionName,
  type CaamlData,
  type MicroRegionsGeoJson
} from "./avalancheMatcher";

export type IdeaCategory = "avs" | "night" | "local" | "nordic";
type IdeaFilter = "all" | "upcoming" | IdeaCategory;

export interface IdeaEntry {
  id: string;
  category: IdeaCategory;
  title: string;
  subtitle?: string;
  date?: string | null; // YYYY-MM-DD (z. B. für AVS-Sektionstouren)
  weekdays?: number[]; // 0=So .. 6=Sa (z. B. 2=Di, 4=Do)
  scheduleText?: string;
  location?: string;
  meetingPoint?: string;
  leader?: string;
  elevationGainM?: number | null;
  coords?: [number, number] | null; // [lon, lat]
  zoom?: number | null;
  mapTarget?: "planner" | "nordic";
  url?: string | null;
  urlLabel?: string;
  verified?: boolean;
  notes?: string;
  tags?: string[];
  isCustom?: boolean;
}

interface IdeasFile {
  meta?: {
    title?: string;
    note?: string;
  };
  ideas?: IdeaEntry[];
}

export interface IdeasControllerOptions {
  getData: () => { caaml: CaamlData; regions: MicroRegionsGeoJson; treelineM: number };
  onOpenInPlanner: (lon: number | null, lat: number | null, zoom?: number) => void;
  onOpenInNordic: (lon: number | null, lat: number | null, zoom?: number) => void;
}

export interface IdeasController {
  refresh: () => void;
}

const CACHE_NAME = "skitour-ideas-v1";
const DATA_REL_URL = "./data/ideas.json";
const LS_CUSTOM_IDEAS = "skitour_custom_ideas_v1";

const WEEKDAYS_DE = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"];

const CATEGORY_META: Record<IdeaCategory, { label: string; cls: string }> = {
  avs: { label: "AVS Feldthurns", cls: "idea-cat-avs" },
  night: { label: "Nachtskitour", cls: "idea-cat-night" },
  local: { label: "Hausberg", cls: "idea-cat-local" },
  nordic: { label: "Nordic", cls: "idea-cat-nordic" }
};

function esc(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeHttpUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed).href;
  } catch {
    return null;
  }
}

function loadCustomIdeas(): IdeaEntry[] {
  try {
    const raw = localStorage.getItem(LS_CUSTOM_IDEAS);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as IdeaEntry[]) : [];
  } catch {
    return [];
  }
}

function saveCustomIdeas(items: IdeaEntry[]): void {
  try {
    localStorage.setItem(LS_CUSTOM_IDEAS, JSON.stringify(items));
  } catch {
    // Speicher ggf. voll oder im Privatmodus gesperrt
  }
}

async function fetchIdeasFile(): Promise<IdeasFile> {
  const url = new URL(DATA_REL_URL, window.location.href).href;
  try {
    const resp = await fetch(url, { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const clone = resp.clone();
    try {
      if ("caches" in window) {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(url, clone);
      }
    } catch {
      // Cache API ggf. eingeschränkt
    }
    return (await resp.json()) as IdeasFile;
  } catch (netErr) {
    try {
      if ("caches" in window) {
        const cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(url);
        if (hit) return (await hit.json()) as IdeasFile;
      }
    } catch {
      // kein Offline-Cache
    }
    throw netErr;
  }
}

interface TimingInfo {
  sortDays: number;
  badgeText: string | null;
  badgeCls: string;
  isUpcoming: boolean;
}

function computeTiming(item: IdeaEntry, now: Date): TimingInfo {
  const todayMid = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86_400_000;

  if (item.date && /^\d{4}-\d{2}-\d{2}$/.test(item.date)) {
    const [y, m, d] = item.date.split("-").map(Number);
    const targetMid = new Date(y, m - 1, d).getTime();
    const diff = Math.round((targetMid - todayMid) / dayMs);
    const formatted = new Date(y, m - 1, d).toLocaleDateString("de-AT", {
      weekday: "short",
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    });
    if (diff === 0) {
      return { sortDays: 0, badgeText: `Heute · ${formatted}`, badgeCls: "idea-time-today", isUpcoming: true };
    }
    if (diff === 1) {
      return { sortDays: 1, badgeText: `Morgen · ${formatted}`, badgeCls: "idea-time-soon", isUpcoming: true };
    }
    if (diff > 1) {
      return { sortDays: diff, badgeText: `In ${diff} Tagen · ${formatted}`, badgeCls: "idea-time-future", isUpcoming: diff <= 30 };
    }
    return { sortDays: 10000 - diff, badgeText: `Vergangen · ${formatted}`, badgeCls: "idea-time-past", isUpcoming: false };
  }

  if (Array.isArray(item.weekdays) && item.weekdays.length > 0) {
    const todayDow = now.getDay();
    let bestDelta = 7;
    let bestDow = item.weekdays[0];
    for (const wd of item.weekdays) {
      if (!Number.isInteger(wd) || wd < 0 || wd > 6) continue;
      const delta = (wd - todayDow + 7) % 7;
      if (delta < bestDelta) {
        bestDelta = delta;
        bestDow = wd;
      }
    }
    const dayName = WEEKDAYS_DE[bestDow] ?? "";
    if (bestDelta === 0) {
      return { sortDays: 0, badgeText: `Heute (${dayName})`, badgeCls: "idea-time-today", isUpcoming: true };
    }
    if (bestDelta === 1) {
      return { sortDays: 1, badgeText: `Morgen (${dayName})`, badgeCls: "idea-time-soon", isUpcoming: true };
    }
    return { sortDays: bestDelta, badgeText: `Nächster: ${dayName} (in ${bestDelta} T.)`, badgeCls: "idea-time-future", isUpcoming: true };
  }

  return { sortDays: 500, badgeText: null, badgeCls: "", isUpcoming: false };
}

function getDangerBadge(
  coords: [number, number] | null | undefined,
  caaml: CaamlData,
  regions: MicroRegionsGeoJson
): { html: string } {
  if (!coords || coords.length !== 2) return { html: "" };
  const [lon, lat] = coords;
  const reg = findMicroRegion(lon, lat, regions);
  if (!reg) return { html: "" };
  const name = lookupBulletinRegionName(reg.id, caaml) ?? reg.name;
  const bulletin = (caaml.bulletins ?? []).find((b) =>
    (b.regions ?? []).some((r) => String(r.regionID) === reg.id)
  );
  if (!bulletin) return { html: "" };

  const levels = new Set<number>();
  let maxKey: string | null = null;
  let maxLvl = 0;
  for (const dr of bulletin.dangerRatings ?? []) {
    const key = String(dr.mainValue ?? "").toLowerCase();
    const mapped = DANGER_MAP[key];
    if (!mapped) continue;
    levels.add(mapped.level);
    if (mapped.level > maxLvl) {
      maxLvl = mapped.level;
      maxKey = key;
    }
  }
  if (!maxKey) return { html: "" };
  const mapped = DANGER_MAP[maxKey];
  const sorted = Array.from(levels).sort((a, b) => a - b);
  const lvlTxt = sorted.length > 1 ? `Stufe ${sorted[0]}–${sorted[sorted.length - 1]}` : `Stufe ${mapped.level} · ${mapped.label}`;
  const endMs = bulletin.validTime?.endTime ? Date.parse(bulletin.validTime.endTime) : NaN;
  const expired = !Number.isFinite(endMs) || Date.now() > endMs;
  const bg = mapped.level === 5 ? "#262626" : mapped.bg;
  return {
    html:
      `<span class="idea-danger-badge" style="background:${bg};color:${mapped.fg}" title="${esc(name)} (${esc(reg.id)})">` +
      `${esc(lvlTxt)}${expired ? " · abgel." : ""}` +
      `</span>`
  };
}

export function setupIdeasMode(opts: IdeasControllerOptions): IdeasController {
  let baseIdeas: IdeaEntry[] = [];
  let customIdeas: IdeaEntry[] = loadCustomIdeas();
  let metaTitle = "Ideen & AVS Ortsstelle Feldthurns";
  let metaNote = "";
  let activeFilter: IdeaFilter = "all";
  let searchQuery = "";
  let loaded = false;

  let viewEl = document.getElementById("ideas-view");
  if (!viewEl) {
    viewEl = document.createElement("section");
    viewEl.id = "ideas-view";
    viewEl.setAttribute("aria-label", "Tourenideen & AVS Ortsstelle Feldthurns");
    viewEl.innerHTML =
      `<div class="ideas-shell">` +
      `  <header class="ideas-head">` +
      `    <div>` +
      `      <h2 id="ideas-title" class="ideas-title">Ideen &amp; AVS Ortsstelle Feldthurns</h2>` +
      `      <p id="ideas-note" class="ideas-note">Lade Ideenliste …</p>` +
      `    </div>` +
      `    <div class="ideas-head-actions">` +
      `      <button id="btn-ideas-add-toggle" class="av-scope-btn active">+ AVS-Termin / Idee</button>` +
      `      <button id="btn-ideas-export" class="av-scope-btn">JSON exportieren</button>` +
      `    </div>` +
      `  </header>` +
      `  <form id="ideas-form" class="ideas-form hidden">` +
      `    <div class="ideas-form-title">Eigene Tour oder AVS-Feldthurns-Termin speichern (lokal im Browser)</div>` +
      `    <div class="ideas-form-grid">` +
      `      <label>Kategorie<select id="if-cat"><option value="avs">AVS Feldthurns</option><option value="night">Nachtskitour</option><option value="local">Hausberg</option><option value="nordic">Nordic</option></select></label>` +
      `      <label>Titel *<input id="if-title" type="text" required placeholder="z. B. Sektionstour Plose / Jochtal" /></label>` +
      `      <label>Datum (optional)<input id="if-date" type="date" /></label>` +
      `      <label>Oder Wochentag<select id="if-weekday"><option value="">– keiner –</option><option value="1">Montag</option><option value="2">Dienstag</option><option value="3">Mittwoch</option><option value="4">Donnerstag</option><option value="5">Freitag</option><option value="6">Samstag</option><option value="0">Sonntag</option></select></label>` +
      `      <label>Ort / Gebiet<input id="if-loc" type="text" placeholder="z. B. Feldthurns / Vals" /></label>` +
      `      <label>Treffpunkt / Zeit<input id="if-meet" type="text" placeholder="z. B. 07:00 Dorfplatz Feldthurns" /></label>` +
      `      <label>Tourenleiter (optional)<input id="if-leader" type="text" placeholder="Name" /></label>` +
      `      <label>Höhenmeter (optional)<input id="if-elev" type="number" min="0" step="10" placeholder="z. B. 950" /></label>` +
      `      <label>Längengrad Lon (optional)<input id="if-lon" type="number" step="0.0001" placeholder="11.598" /></label>` +
      `      <label>Breitengrad Lat (optional)<input id="if-lat" type="number" step="0.0001" placeholder="46.669" /></label>` +
      `      <label>Link (https://…)<input id="if-url" type="url" placeholder="https://…" /></label>` +
      `      <label>Hinweis / Details<input id="if-notes" type="text" placeholder="Anmeldung, Ausrüstung, Einkehr …" /></label>` +
      `    </div>` +
      `    <div class="ideas-form-actions">` +
      `      <button type="submit" class="av-open-btn" style="width:auto;margin:0;padding:7px 14px;">Speichern</button>` +
      `      <button type="button" id="btn-ideas-cancel" class="av-scope-btn">Abbrechen</button>` +
      `      <span id="ideas-form-msg" class="ideas-form-msg"></span>` +
      `    </div>` +
      `  </form>` +
      `  <div class="ideas-toolbar">` +
      `    <div class="ideas-filters">` +
      `      <button class="idea-chip active" data-ifilter="all">Alle</button>` +
      `      <button class="idea-chip" data-ifilter="upcoming">Heute / Nächste</button>` +
      `      <button class="idea-chip" data-ifilter="avs">AVS Feldthurns</button>` +
      `      <button class="idea-chip" data-ifilter="night">Nachtskitour</button>` +
      `      <button class="idea-chip" data-ifilter="local">Hausberge</button>` +
      `      <button class="idea-chip" data-ifilter="nordic">Nordic</button>` +
      `    </div>` +
      `    <input id="ideas-search" class="ideas-search" type="search" placeholder="Suchen (z. B. Vals, Gitschberg, Feldthurns …)" />` +
      `  </div>` +
      `  <div id="ideas-grid" class="ideas-grid"></div>` +
      `</div>`;
    document.body.appendChild(viewEl);
  }

  const getAllIdeas = (): IdeaEntry[] => [...customIdeas, ...baseIdeas];

  const render = (): void => {
    const titleEl = document.getElementById("ideas-title");
    const noteEl = document.getElementById("ideas-note");
    const gridEl = document.getElementById("ideas-grid");
    if (!titleEl || !noteEl || !gridEl) return;

    titleEl.textContent = metaTitle;
    noteEl.textContent = metaNote || (loaded ? "" : "Lade Ideenliste …");

    const { caaml, regions } = opts.getData();
    const now = new Date();
    const q = searchQuery.trim().toLowerCase();

    const decorated = getAllIdeas()
      .map((item) => ({ item, timing: computeTiming(item, now) }))
      .filter(({ item, timing }) => {
        if (activeFilter === "upcoming" && !timing.isUpcoming) return false;
        if (activeFilter !== "all" && activeFilter !== "upcoming" && item.category !== activeFilter) return false;
        if (q) {
          const hay = [
            item.title,
            item.subtitle ?? "",
            item.location ?? "",
            item.meetingPoint ?? "",
            item.leader ?? "",
            item.notes ?? "",
            (item.tags ?? []).join(" ")
          ].join(" ").toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (a.timing.sortDays !== b.timing.sortDays) return a.timing.sortDays - b.timing.sortDays;
        return a.item.title.localeCompare(b.item.title, "de");
      });

    if (decorated.length === 0) {
      gridEl.innerHTML =
        `<div class="ideas-empty">Keine Einträge für diesen Filter. Passe Suche/Filter an oder lege über <strong>+ AVS-Termin / Idee</strong> einen eigenen Eintrag an.</div>`;
      return;
    }

    gridEl.innerHTML = decorated
      .map(({ item, timing }) => {
        const cat = CATEGORY_META[item.category] ?? CATEGORY_META.local;
        const dangerHtml = getDangerBadge(item.coords, caaml, regions).html;
        const timeHtml = timing.badgeText
          ? `<span class="idea-time-badge ${timing.badgeCls}">${esc(timing.badgeText)}</span>`
          : "";
        const verifyHtml =
          item.verified === false
            ? `<span class="idea-verify-badge">Prüfen</span>`
            : "";
        const customHtml = item.isCustom ? `<span class="idea-custom-badge">Eigener Eintrag</span>` : "";

        const metaLines: string[] = [];
        if (item.scheduleText) metaLines.push(`<strong>Wann:</strong> ${esc(item.scheduleText)}`);
        if (item.location) metaLines.push(`<strong>Gebiet:</strong> ${esc(item.location)}`);
        if (item.meetingPoint) metaLines.push(`<strong>Treffpunkt:</strong> ${esc(item.meetingPoint)}`);
        if (item.leader) metaLines.push(`<strong>Tourenleitung:</strong> ${esc(item.leader)}`);
        if (typeof item.elevationGainM === "number" && item.elevationGainM > 0) {
          metaLines.push(`<strong>Höhenmeter:</strong> ${Math.round(item.elevationGainM)} hm`);
        }

        const tagsHtml = (item.tags ?? [])
          .map((t) => `<span class="idea-tag">#${esc(t)}</span>`)
          .join("");

        const safeUrl = safeHttpUrl(item.url);
        const linkBtn = safeUrl
          ? `<a class="idea-btn idea-btn-sec" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(item.urlLabel || "Link öffnen")}</a>`
          : "";
        const isNordic = item.mapTarget === "nordic" || item.category === "nordic";
        const mapBtnLabel = isNordic ? "Zu Nordic wechseln" : item.coords ? "Auf Karte öffnen" : "Zum Skitourenplaner";
        const delBtn = item.isCustom
          ? `<button class="idea-btn idea-btn-del" data-del-id="${esc(item.id)}" title="Löschen">Löschen</button>`
          : "";

        return (
          `<article class="idea-card">` +
          `  <div class="idea-card-badges">` +
          `    <span class="idea-cat-badge ${cat.cls}">${esc(cat.label)}</span>` +
          timeHtml +
          dangerHtml +
          verifyHtml +
          customHtml +
          `  </div>` +
          `  <h3 class="idea-card-title">${esc(item.title)}</h3>` +
          (item.subtitle ? `<div class="idea-card-sub">${esc(item.subtitle)}</div>` : "") +
          (metaLines.length > 0 ? `<div class="idea-card-meta">${metaLines.map((l) => `<div>${l}</div>`).join("")}</div>` : "") +
          (item.notes ? `<p class="idea-card-notes">${esc(item.notes)}</p>` : "") +
          (tagsHtml ? `<div class="idea-tags">${tagsHtml}</div>` : "") +
          `  <div class="idea-card-actions">` +
          `    <button class="idea-btn idea-btn-pri" data-open-id="${esc(item.id)}">${esc(mapBtnLabel)}</button>` +
          linkBtn +
          delBtn +
          `  </div>` +
          `</article>`
        );
      })
      .join("");

    gridEl.querySelectorAll<HTMLButtonElement>("[data-open-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.openId;
        const found = getAllIdeas().find((x) => x.id === id);
        if (!found) return;
        const lon = found.coords ? found.coords[0] : null;
        const lat = found.coords ? found.coords[1] : null;
        const zoom = typeof found.zoom === "number" ? found.zoom : undefined;
        if (found.mapTarget === "nordic" || found.category === "nordic") {
          opts.onOpenInNordic(lon, lat, zoom);
        } else {
          opts.onOpenInPlanner(lon, lat, zoom);
        }
      });
    });

    gridEl.querySelectorAll<HTMLButtonElement>("[data-del-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.delId;
        if (!id) return;
        customIdeas = customIdeas.filter((x) => x.id !== id);
        saveCustomIdeas(customIdeas);
        render();
      });
    });
  };

  const loadOnce = async (): Promise<void> => {
    if (loaded) return;
    loaded = true;
    try {
      const file = await fetchIdeasFile();
      if (file.meta?.title) metaTitle = file.meta.title;
      if (file.meta?.note) metaNote = file.meta.note;
      baseIdeas = Array.isArray(file.ideas) ? file.ideas : [];
    } catch {
      metaNote = "ideas.json konnte offline nicht geladen werden – eigene Einträge bleiben verfügbar.";
    }
    render();
  };

  // Filter & Suche
  const filterBtns = Array.from(viewEl.querySelectorAll<HTMLButtonElement>(".idea-chip"));
  for (const btn of filterBtns) {
    btn.addEventListener("click", () => {
      const f = btn.dataset.ifilter as IdeaFilter | undefined;
      if (!f) return;
      activeFilter = f;
      for (const b of filterBtns) b.classList.toggle("active", b === btn);
      render();
    });
  }
  document.getElementById("ideas-search")?.addEventListener("input", (ev) => {
    searchQuery = (ev.target as HTMLInputElement).value;
    render();
  });

  // Formular ein-/ausklappen & speichern
  const formEl = document.getElementById("ideas-form") as HTMLFormElement | null;
  const formMsgEl = document.getElementById("ideas-form-msg");
  document.getElementById("btn-ideas-add-toggle")?.addEventListener("click", () => {
    formEl?.classList.toggle("hidden");
  });
  document.getElementById("btn-ideas-cancel")?.addEventListener("click", () => {
    formEl?.classList.add("hidden");
  });
  formEl?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const cat = (document.getElementById("if-cat") as HTMLSelectElement).value as IdeaCategory;
    const title = (document.getElementById("if-title") as HTMLInputElement).value.trim();
    if (!title) return;
    const dateVal = (document.getElementById("if-date") as HTMLInputElement).value.trim();
    const wdVal = (document.getElementById("if-weekday") as HTMLSelectElement).value;
    const loc = (document.getElementById("if-loc") as HTMLInputElement).value.trim();
    const meet = (document.getElementById("if-meet") as HTMLInputElement).value.trim();
    const leader = (document.getElementById("if-leader") as HTMLInputElement).value.trim();
    const elevRaw = (document.getElementById("if-elev") as HTMLInputElement).value.trim();
    const lonRaw = (document.getElementById("if-lon") as HTMLInputElement).value.trim();
    const latRaw = (document.getElementById("if-lat") as HTMLInputElement).value.trim();
    const urlRaw = (document.getElementById("if-url") as HTMLInputElement).value.trim();
    const notes = (document.getElementById("if-notes") as HTMLInputElement).value.trim();

    if (urlRaw && !safeHttpUrl(urlRaw)) {
      if (formMsgEl) formMsgEl.textContent = "Bitte eine gültige http(s)://-URL angeben.";
      return;
    }

    const lon = lonRaw !== "" ? Number(lonRaw) : NaN;
    const lat = latRaw !== "" ? Number(latRaw) : NaN;
    const coords: [number, number] | null = Number.isFinite(lon) && Number.isFinite(lat) ? [lon, lat] : null;
    const elev = elevRaw !== "" ? Number(elevRaw) : NaN;
    const wd = wdVal !== "" ? Number(wdVal) : NaN;

    const entry: IdeaEntry = {
      id: `custom-${Date.now()}`,
      category: cat,
      title,
      date: dateVal || null,
      weekdays: !dateVal && Number.isInteger(wd) ? [wd] : undefined,
      scheduleText: dateVal ? "" : Number.isInteger(wd) ? `${WEEKDAYS_DE[wd]}s` : undefined,
      location: loc || (cat === "avs" ? "AVS Feldthurns" : ""),
      meetingPoint: meet,
      leader,
      elevationGainM: Number.isFinite(elev) && elev > 0 ? Math.round(elev) : null,
      coords,
      zoom: coords ? 12.5 : 11,
      mapTarget: cat === "nordic" ? "nordic" : "planner",
      url: urlRaw ? safeHttpUrl(urlRaw) : null,
      urlLabel: "Offizieller Link",
      verified: true,
      notes,
      tags: cat === "avs" ? ["AVS", "Feldthurns"] : cat === "night" ? ["Nachtskitour"] : [],
      isCustom: true
    };
    customIdeas = [entry, ...customIdeas];
    saveCustomIdeas(customIdeas);
    formEl.reset();
    formEl.classList.add("hidden");
    if (formMsgEl) formMsgEl.textContent = "";
    render();
  });

  // Export aller Ideen (für Übernahme in web/public/data/ideas.json)
  document.getElementById("btn-ideas-export")?.addEventListener("click", () => {
    const cleanIdeas = getAllIdeas().map(({ isCustom: _ignored, ...rest }) => rest);
    const payload = { meta: { title: metaTitle, note: metaNote }, ideas: cleanIdeas };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "ideas.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  window.addEventListener("app-mode-change", (ev) => {
    if ((ev as CustomEvent<string>).detail === "ideas") {
      void loadOnce();
      render();
    }
  });

  return { refresh: render };
}
