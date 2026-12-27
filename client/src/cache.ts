// Local byte cache (IndexedDB) for the verified ROM and the last save's
// flash image, so repeat opens skip the multi-megabyte chunk download and
// the full-ROM hash. Keys carry the ROM sha256 (and, for flash, the save
// timestamp), so a changed ROM or save can never serve stale bytes. Every
// operation is best-effort with a timeout: a slow or unavailable IndexedDB
// (quota, private mode, WebView quirks) just falls back to the network.

const DB_NAME = "tamaemu-cache";
const STORE = "bytes";
function withTimeout<T>(promise: Promise<T>, fallback: T, timeoutMs: number): Promise<T> {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), timeoutMs)),
  ]);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  });
}

export async function cacheGet(key: string, expectedSize: number): Promise<Uint8Array | null> {
  return withTimeout(
    (async () => {
      const db = await openDb();
      try {
        const value = await new Promise<unknown>((resolve, reject) => {
          const request = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error ?? new Error("cache read failed"));
        });
        if (value instanceof Uint8Array && value.length === expectedSize) return value;
        if (value instanceof ArrayBuffer && value.byteLength === expectedSize) {
          return new Uint8Array(value);
        }
        return null;
      } finally {
        db.close();
      }
    })(),
    null,
    3000,
  );
}

export interface LatestFlash {
  romSha256: string;
  savedAtMs: number;
  bytes: Uint8Array;
}

const LATEST_FLASH_KEY = "flash:latest";

/**
 * The newest save flash with its identity attached, readable before the
 * boot metadata arrives so the IndexedDB read overlaps the network call
 * instead of stacking after it. Callers must still match romSha256 and
 * savedAtMs against the server save before trusting the bytes.
 */
export async function cacheGetLatestFlash(): Promise<LatestFlash | null> {
  return withTimeout(
    (async () => {
      const db = await openDb();
      try {
        const value = await new Promise<unknown>((resolve, reject) => {
          const request = db.transaction(STORE, "readonly").objectStore(STORE).get(LATEST_FLASH_KEY);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error ?? new Error("cache read failed"));
        });
        if (
          value !== null &&
          typeof value === "object" &&
          "romSha256" in value &&
          "savedAtMs" in value &&
          "bytes" in value
        ) {
          const entry = value as { romSha256: unknown; savedAtMs: unknown; bytes: unknown };
          if (
            typeof entry.romSha256 === "string" &&
            typeof entry.savedAtMs === "number" &&
            entry.bytes instanceof Uint8Array
          ) {
            return {
              romSha256: entry.romSha256,
              savedAtMs: entry.savedAtMs,
              bytes: entry.bytes,
            };
          }
        }
        return null;
      } finally {
        db.close();
      }
    })(),
    null,
    3000,
  );
}

export async function cachePutLatestFlash(entry: LatestFlash): Promise<void> {
  await withTimeout(
    (async () => {
      const db = await openDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE, "readwrite");
          const store = tx.objectStore(STORE);
          store.put(entry, LATEST_FLASH_KEY);
          // Drop the older per-timestamp flash entries; latest replaces them.
          const cursorRequest = store.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const existing = String(cursor.key);
            if (existing.startsWith("flash:") && existing !== LATEST_FLASH_KEY) cursor.delete();
            cursor.continue();
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("cache write failed"));
        });
      } finally {
        db.close();
      }
    })(),
    undefined,
    4000,
  );
}

export async function cachePut(key: string, bytes: Uint8Array): Promise<void> {
  await withTimeout(
    (async () => {
      const db = await openDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE, "readwrite");
          const store = tx.objectStore(STORE);
          store.put(bytes, key);
          // Keep only the newest flash image: older save timestamps are dead
          // weight against the WebView storage quota.
          if (key.startsWith("flash:")) {
            const cursorRequest = store.openCursor();
            cursorRequest.onsuccess = () => {
              const cursor = cursorRequest.result;
              if (!cursor) return;
              const existing = String(cursor.key);
              if (existing.startsWith("flash:") && existing !== key) cursor.delete();
              cursor.continue();
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("cache write failed"));
        });
      } finally {
        db.close();
      }
    })(),
    undefined,
    4000,
  );
}
