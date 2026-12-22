import type { Header, PMTiles } from "pmtiles";

export const ASPECT_SECTORS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
export type AspectSector = (typeof ASPECT_SECTORS)[number];

export const ASPECT_LABELS_DE: Record<AspectSector, string> = {
  N: "Nord",
  NE: "Nordost",
  E: "Ost",
  SE: "Südost",
  S: "Süd",
  SW: "Südwest",
  W: "West",
  NW: "Nordwest"
};

export interface TerrainSample {
  lon: number;
  lat: number;
  elevM: number;
  slopeSmoothDeg: number;
  slopeRawDeg: number;
  aspectDeg: number | null;
  aspectSector: AspectSector | null;
  zoom: number;
  mPerPx: number;
}

interface DecodedTile {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const EARTH_CIRCUMFERENCE_M = 40075016.68557849;

export function aspectToSector(aspectDeg: number | null): AspectSector | null {
  if (aspectDeg === null || !Number.isFinite(aspectDeg)) return null;
  const idx = Math.floor((((aspectDeg % 360) + 360) % 360 + 22.5) / 45) % 8;
  return ASPECT_SECTORS[idx];
}

export function slopeClassBadge(slopeDeg: number): { bg: string; fg: string; label: string } {
  if (slopeDeg >= 45) return { bg: "#8e24aa", fg: "#ffffff", label: "Extrem (45°+)" };
  if (slopeDeg >= 40) return { bg: "#e31a1c", fg: "#ffffff", label: "Sehr steil (40–45°)" };
  if (slopeDeg >= 35) return { bg: "#f39200", fg: "#111827", label: "Steil (35–40°)" };
  if (slopeDeg >= 30) return { bg: "#fae019", fg: "#111827", label: "Mäßig steil (30–35°)" };
  if (slopeDeg >= 27) return { bg: "#fff380", fg: "#111827", label: "Übergang (27–30°)" };
  return { bg: "#334155", fg: "#f8fafc", label: "Flach (< 27°)" };
}

function hornSlopeAndAspect(
  patch3: number[][],
  mPerPx: number
): { slopeDeg: number; aspectDeg: number | null } {
  const nw = patch3[0][0], n = patch3[0][1], ne = patch3[0][2];
  const w = patch3[1][0], e = patch3[1][2];
  const sw = patch3[2][0], s = patch3[2][1], se = patch3[2][2];

  const dzDx = ((ne + 2 * e + se) - (nw + 2 * w + sw)) / (8 * mPerPx);
  // Positive y-Richtung ist Nord (kleinerer Zeilenindex im Bild)
  const dzDyNorth = ((nw + 2 * n + ne) - (sw + 2 * s + se)) / (8 * mPerPx);
  const slopeDeg = (Math.atan(Math.hypot(dzDx, dzDyNorth)) * 180) / Math.PI;

  if (slopeDeg < 0.2) {
    return { slopeDeg, aspectDeg: null };
  }
  const dEast = -dzDx;
  const dNorth = -dzDyNorth;
  const aspectDeg = ((Math.atan2(dEast, dNorth) * 180) / Math.PI + 360) % 360;
  return { slopeDeg, aspectDeg };
}

async function decodePngBytes(bytes: ArrayBuffer): Promise<DecodedTile> {
  const blob = new Blob([bytes], { type: "image/png" });
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Canvas 2D Kontext nicht verfügbar");
  }

  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
  } else {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("PNG-Kachel konnte nicht dekodiert werden"));
        el.src = url;
      });
      canvas.width = img.width;
      canvas.height = img.height;
      ctx.drawImage(img, 0, 0);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { width: canvas.width, height: canvas.height, data: imageData.data };
}

export class TerrainSampler {
  private readonly archive: PMTiles;
  private readonly cache = new Map<string, Promise<DecodedTile | null>>();
  private header: Header | null = null;
  private readonly maxCacheEntries = 64;

  constructor(archive: PMTiles) {
    this.archive = archive;
  }

  async init(): Promise<Header> {
    if (!this.header) {
      this.header = await this.archive.getHeader();
    }
    return this.header;
  }

  private getDecodedTile(z: number, x: number, y: number): Promise<DecodedTile | null> {
    const n = Math.pow(2, z);
    if (x < 0 || y < 0 || x >= n || y >= n) {
      return Promise.resolve(null);
    }
    const key = `${z}/${x}/${y}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }

    const promise = this.archive
      .getZxy(z, x, y)
      .then((res) => (res ? decodePngBytes(res.data.slice(0)) : null))
      .catch(() => null);
    this.cache.set(key, promise);
    return promise;
  }

  async sample(lon: number, lat: number): Promise<TerrainSample | null> {
    const header = await this.init();
    const z = header.maxZoom;
    const n = Math.pow(2, z);
    const latClamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
    const latRad = (latClamped * Math.PI) / 180;

    const xTileF = ((lon + 180) / 360) * n;
    const yTileF = ((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n;
    const tx = Math.floor(xTileF);
    const ty = Math.floor(yTileF);

    const centerTile = await this.getDecodedTile(z, tx, ty);
    if (!centerTile) return null;

    const tileSize = centerTile.width;
    const cx = Math.min(tileSize - 1, Math.max(0, Math.floor((xTileF - tx) * tileSize)));
    const cy = Math.min(centerTile.height - 1, Math.max(0, Math.floor((yTileF - ty) * centerTile.height)));

    const baseX = tx * tileSize + cx;
    const baseY = ty * tileSize + cy;

    // 5x5-Umgebung laden (inkl. nahtlosem Wechsel über Kachelgrenzen)
    const patch5: (number | null)[][] = [];
    for (let dy = -2; dy <= 2; dy++) {
      const row: (number | null)[] = [];
      for (let dx = -2; dx <= 2; dx++) {
        const gx = baseX + dx;
        const gy = baseY + dy;
        const ntx = Math.floor(gx / tileSize);
        const nty = Math.floor(gy / tileSize);
        const npx = ((gx % tileSize) + tileSize) % tileSize;
        const npy = ((gy % tileSize) + tileSize) % tileSize;
        const tile = await this.getDecodedTile(z, ntx, nty);
        if (!tile) {
          row.push(null);
        } else {
          const idx = (npy * tile.width + npx) * 4;
          const elev = tile.data[idx] * 256 + tile.data[idx + 1] + tile.data[idx + 2] / 256 - 32768;
          row.push(elev);
        }
      }
      patch5.push(row);
    }

    const centerElev = patch5[2][2];
    if (centerElev === null) return null;

    // Rand-NaNs auf Zentrumswert klemmen (kein Klippen-Artefakt am Gebietsrand)
    const grid5: number[][] = patch5.map((r) => r.map((v) => (v === null ? centerElev : v)));
    const raw3: number[][] = [
      [grid5[1][1], grid5[1][2], grid5[1][3]],
      [grid5[2][1], grid5[2][2], grid5[2][3]],
      [grid5[3][1], grid5[3][2], grid5[3][3]]
    ];

    // Separable [1,2,1]/4 Binomial-Glättung (lässt geneigte Ebenen exakt invariant!)
    const smooth3: number[][] = [];
    for (let oy = 0; oy < 3; oy++) {
      const sRow: number[] = [];
      for (let ox = 0; ox < 3; ox++) {
        const val =
          (grid5[oy][ox] + 2 * grid5[oy][ox + 1] + grid5[oy][ox + 2] +
            2 * grid5[oy + 1][ox] + 4 * grid5[oy + 1][ox + 1] + 2 * grid5[oy + 1][ox + 2] +
            grid5[oy + 2][ox] + 2 * grid5[oy + 2][ox + 1] + grid5[oy + 2][ox + 2]) / 16;
        sRow.push(val);
      }
      smooth3.push(sRow);
    }

    const mPerPx = (EARTH_CIRCUMFERENCE_M * Math.cos(latRad)) / (tileSize * n);
    const rawResult = hornSlopeAndAspect(raw3, mPerPx);
    const smoothResult = hornSlopeAndAspect(smooth3, mPerPx);

    return {
      lon,
      lat,
      elevM: centerElev,
      slopeSmoothDeg: smoothResult.slopeDeg,
      slopeRawDeg: rawResult.slopeDeg,
      aspectDeg: smoothResult.aspectDeg,
      aspectSector: aspectToSector(smoothResult.aspectDeg),
      zoom: z,
      mPerPx
    };
  }
}
