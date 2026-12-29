import type maplibregl from "maplibre-gl";

const HINT: Record<string, string> = {
  tag: "Ganztags · Gesamtüberblick über alle Expositionen.",
  vm: "Vormittag · Morgensonne auf Ost-/Südosthängen; Schattenhänge bleiben länger kühl.",
  nm: "Nachmittag · Stärkste Erwärmung auf Süd-/Südwest-/Westhängen (Firn & Nassschnee beachten)."
};

export function setupToursMode(map: maplibregl.Map): void {
  if (document.getElementById("tours-panel")) return;
  const panel = document.createElement("aside");
  panel.id = "tours-panel";
  panel.innerHTML = `<div class="tours-head"><div><h3 class="tours-title">Tourenplanung</h3><div class="tours-sub">Tageszeit, Sonneneinstrahlung &amp; Touren</div></div></div>`
    + `<div class="tours-sec"><div class="tours-lbl">Tageszeit (Tag / Vm / Nm)</div><div id="tours-period-slot"></div><div id="tours-sun-hint" class="tours-note">${HINT.tag}</div></div>`
    + `<div class="tours-sec"><label class="toggle-row" style="margin:0"><span>Sonneneinstrahlung (3D-Schatten)</span><input type="checkbox" id="chk-tours-sun" checked /></label>`
    + `<label class="toggle-row" style="margin:6px 0 0"><span>Hangneigung anzeigen</span><input type="checkbox" id="chk-tours-slope" checked /></label></div>`
    + `<div class="tours-sec"><div class="tours-lbl">Tourenkatalog</div><div class="tours-note">Im nächsten Schritt werden hier konkrete Südtiroler Touren gefetcht und nach Tageszeit &amp; Sonneneinstrahlung gefiltert.</div>`
    + `<button id="btn-tours-go-planner" class="wide-btn secondary-btn" style="margin-top:8px">In den 3D-Skitourenplaner</button></div>`;
  document.body.appendChild(panel);

  // Bestehenden Tag/Vm/Nm-Schalter sauber inkl. Event-Listenern hierher verschieben
  const ps = document.querySelector(".period-switch");
  const slot = document.getElementById("tours-period-slot");
  const hint = document.getElementById("tours-sun-hint");
  const syncSunHint = (label?: string) => {
    const t = (label || "").toLowerCase();
    if (hint) hint.textContent = t.includes("vm") || t.includes("am") || t.includes("vor") ? HINT.vm : t.includes("nm") || t.includes("pm") || t.includes("nach") ? HINT.nm : HINT.tag;
  };
  if (ps && slot) {
    slot.appendChild(ps);
    ps.addEventListener("click", (ev) => {
      const btn = (ev.target as HTMLElement).closest("button");
      if (btn) syncSunHint(btn.dataset.period || btn.textContent || "");
    });
  } else if (slot) {
    slot.innerHTML = `<div class="tours-note">Tag/Vm/Nm-Umschalter nicht gefunden.</div>`;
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
  document.getElementById("btn-tours-go-planner")?.addEventListener("click", () => {
    (document.getElementById("tab-planner") as HTMLButtonElement | null)?.click();
  });

  window.addEventListener("app-mode-change", (ev) => {
    const mode = (ev as CustomEvent<string>).detail;
    // In Lawinenlage immer wieder auf "Tag" zurücksetzen, da Tag/Vm/Nm jetzt in Touren wohnt
    if (mode === "overview" && ps) {
      const btns = Array.from(ps.querySelectorAll("button"));
      const dayBtn = btns.find((b) => /tag|all|day/i.test((b.dataset.period || "") + " " + (b.textContent || "")));
      if (dayBtn && !dayBtn.classList.contains("active")) dayBtn.click();
    }
    if (mode === "tours" && map.getLayer("slope-layer") && slopeLocal) {
      map.setLayoutProperty("slope-layer", "visibility", slopeLocal.checked ? "visible" : "none");
    }
  });
}
