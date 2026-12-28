import type { RangeResponse, Source } from "pmtiles";

export type PackKey =
  | "terrain"
  | "slope"
  | "caaml"
  | "regions"
  | "osm"
  | "zones"
  | "meta"
  | "overview_terrain"
  | "overview_slope"
  | `terrain:${string}`
  | `slope:${string}`;

export interface OfflineRecord {
  key: PackKey;
  blob?: Blob;
  text?: string;
  label: string;
  sizeBytes: number;
  updatedAt: string;
}

const DB_NAME = "skitour-offline-v1";
const DB_VERSION = 1;
const STORE_NAME = "items";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB konnte nicht geöffnet werden."));
  });
}

export async function putOfflineItem(record: OfflineRecord): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Speichern in IndexedDB fehlgeschlagen."));
    });
  } finally {
    db.close();
  }
}

export async function getOfflineItem(key: PackKey): Promise<OfflineRecord | null> {
  const db = await openDb();
  try {
    return await new Promise<OfflineRecord | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as OfflineRecord | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error("Lesen aus IndexedDB fehlgeschlagen."));
    });
  } finally {
    db.close();
  }
}

export async function listOfflineRecords(): Promise<Omit<OfflineRecord, "blob" | "text">[]> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = (req.result as OfflineRecord[] | undefined) ?? [];
        resolve(
          rows.map(({ key, label, sizeBytes, updatedAt }) => ({
            key,
            label,
            sizeBytes,
            updatedAt
          }))
        );
      };
      req.onerror = () => reject(req.error ?? new Error("Auflisten aus IndexedDB fehlgeschlagen."));
    });
  } finally {
    db.close();
  }
}

export async function deleteOfflineItem(key: PackKey): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Löschen aus IndexedDB fehlgeschlagen."));
    });
  } finally {
    db.close();
  }
}

export async function clearOfflineStore(): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Löschen aus IndexedDB fehlgeschlagen."));
    });
  } finally {
    db.close();
  }
}

export async function estimateStorage(): Promise<{
  usageMb: number;
  quotaMb: number;
  persisted: boolean;
}> {
  let usage = 0;
  let quota = 0;
  let persisted = false;
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      usage = est.usage ?? 0;
      quota = est.quota ?? 0;
    }
    if (navigator.storage?.persisted) {
      persisted = await navigator.storage.persisted();
    }
  } catch {
    // Browser ohne StorageManager
  }
  return {
    usageMb: usage / (1024 * 1024),
    quotaMb: quota / (1024 * 1024),
    persisted
  };
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Ermöglicht echtes Random-Access-Lesen aus einem offline in IndexedDB
 * gespeicherten PMTiles-Blob – komplett ohne Service-Worker-Range-Hacks.
 */
export class BlobPMTilesSource implements Source {
  private readonly blob: Blob;
  private readonly key: string;

  constructor(blob: Blob, key: string) {
    this.blob = blob;
    this.key = key;
  }

  getKey(): string {
    return this.key;
  }

  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const data = await this.blob.slice(offset, offset + length).arrayBuffer();
    return { data };
  }
}
