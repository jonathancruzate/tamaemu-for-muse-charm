// Chunked transfer helpers between the client and the artifact backend.
// ROM and save bytes move in 512 KiB chunks: uploads as base64 through
// actions, downloads as signed blob URLs concatenated client-side.

import { bytesToBase64 } from "@hatch/space-sdk/client";
import { api } from "./api";
import { isRetryableHttpStatus, withRetry } from "./retry";

export const CHUNK_SIZE = 512 * 1024;

export function encodeBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

export function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface ChunkRef {
  index: number;
  size: number;
  url: string;
}

/**
 * Fetch chunk URLs in parallel (8 at a time) and concatenate in index
 * order. Bodies are streamed so onProgress reports real bytes received,
 * which drives the loading bar on the Charm. Each chunk retries up to
 * three times with a stall timeout, so one dropped or hung fetch no
 * longer fails (or freezes) the whole multi-megabyte load.
 */
export async function downloadChunks(
  refs: ChunkRef[],
  onProgress?: (doneBytes: number, totalBytes: number) => void,
): Promise<Uint8Array> {
  const sorted = [...refs].sort((a, b) => a.index - b.index);
  const total = sorted.reduce((sum, r) => sum + r.size, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  const offsets = sorted.map((r) => {
    const at = offset;
    offset += r.size;
    return at;
  });
  // Progress is summed from per-chunk received counts, so a retried chunk
  // restarting at zero never double-counts or runs past 100%.
  const receivedPerChunk = new Array<number>(sorted.length).fill(0);
  const report = () => {
    onProgress?.(receivedPerChunk.reduce((sum, n) => sum + n, 0), total);
  };

  async function fetchChunk(i: number): Promise<void> {
    const ref = sorted[i];
    const at = offsets[i];
    if (!ref || at === undefined) return;
    await withRetry(
      async () => {
        receivedPerChunk[i] = 0;
        report();
        const controller = new AbortController();
        const stallTimer = setTimeout(() => controller.abort(), 25_000);
        try {
          const response = await fetch(ref.url, { signal: controller.signal });
          if (!response.ok) {
            const error = new Error(
              `Chunk ${ref.index} download failed (HTTP ${response.status}).`,
            ) as Error & { status?: number };
            error.status = response.status;
            throw error;
          }
          let received = 0;
          if (response.body) {
            const reader = response.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value) continue;
              if (received + value.length > ref.size) {
                throw new Error(`Chunk ${ref.index} arrived larger than expected ${ref.size} bytes.`);
              }
              out.set(value, at + received);
              received += value.length;
              receivedPerChunk[i] = received;
              report();
            }
          } else {
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (bytes.length !== ref.size) {
              throw new Error(`Chunk ${ref.index} arrived as ${bytes.length} bytes, expected ${ref.size}.`);
            }
            out.set(bytes, at);
            received = bytes.length;
            receivedPerChunk[i] = received;
            report();
          }
          if (received !== ref.size) {
            throw new Error(`Chunk ${ref.index} arrived as ${received} bytes, expected ${ref.size}.`);
          }
        } finally {
          clearTimeout(stallTimer);
        }
      },
      {
        attempts: 3,
        baseDelayMs: 500,
        shouldRetry: (error) => {
          const status = (error as { status?: number } | null)?.status;
          return status === undefined || isRetryableHttpStatus(status);
        },
      },
    );
  }

  let next = 0;
  async function worker(): Promise<void> {
    while (next < sorted.length) {
      const i = next++;
      await fetchChunk(i);
    }
  }
  const workers = Math.max(1, Math.min(8, sorted.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return out;
}

type PartName = "rom" | "flash" | "ram" | "session";

async function uploadParts(
  uploadId: string,
  parts: { part: PartName; bytes: Uint8Array }[],
  sendChunk: (args: {
    uploadId: string;
    part: PartName;
    index: number;
    dataBase64: string;
  }) => Promise<unknown>,
  onProgress?: (doneBytes: number, totalBytes: number) => void,
): Promise<void> {
  const total = parts.reduce((sum, p) => sum + p.bytes.length, 0);
  const tasks: { part: PartName; index: number; slice: Uint8Array }[] = [];
  for (const { part, bytes } of parts) {
    const count = Math.ceil(bytes.length / CHUNK_SIZE);
    for (let index = 0; index < count; index++) {
      tasks.push({
        part,
        index,
        slice: bytes.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
      });
    }
  }
  // Four chunks in flight: a dirty-flash autosave is 16 chunks, and serial
  // uploads kept the Charm busy long after the save started.
  let done = 0;
  let next = 0;
  async function worker(): Promise<void> {
    while (next < tasks.length) {
      const task = tasks[next++];
      if (!task) return;
      const dataBase64 = encodeBase64(task.slice);
      // Chunk puts are idempotent (same upload-scoped key), so retrying a
      // dropped chunk is safe and saves restarting the whole save.
      await withRetry(
        () => sendChunk({ uploadId, part: task.part, index: task.index, dataBase64 }),
        { attempts: 3, baseDelayMs: 500 },
      );
      done += task.slice.length;
      onProgress?.(done, total);
    }
  }
  const workers = Math.max(1, Math.min(4, tasks.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
}

export async function uploadRom(
  name: string,
  device: string,
  bytes: Uint8Array,
  onProgress?: (doneBytes: number, totalBytes: number) => void,
): Promise<void> {
  const sha256 = await sha256Hex(bytes);
  const begin = await api.romUploadBegin({
    name,
    device: device as Parameters<typeof api.romUploadBegin>[0]["device"],
    size: bytes.length,
    sha256,
  });
  try {
    await uploadParts(begin.uploadId, [{ part: "rom", bytes }], (args) => api.romUploadChunk(args), onProgress);
    await withRetry(() => api.romUploadCommit({ uploadId: begin.uploadId }), { attempts: 3, baseDelayMs: 500 });
  } catch (error) {
    await api.uploadAbort({ uploadId: begin.uploadId }).catch(() => {});
    throw error;
  }
}

export interface SaveParts {
  device: string;
  romSha256: string;
  flash: Uint8Array | null;
  ram: Uint8Array;
  session: Uint8Array | null;
  emuRtcSeconds: number;
  gapAppliedSeconds: number;
}

/** Returns the server-stamped save time, which keys the local flash cache. */
export async function writeSave(save: SaveParts): Promise<number> {
  const begin = await api.saveWriteBegin({
    device: save.device as Parameters<typeof api.saveWriteBegin>[0]["device"],
    romSha256: save.romSha256,
    flashSize: save.flash?.length ?? 0,
    ramSize: save.ram.length,
    sessionSize: save.session?.length ?? 0,
    emuRtcSeconds: save.emuRtcSeconds,
    gapAppliedSeconds: save.gapAppliedSeconds,
  });
  const parts: { part: PartName; bytes: Uint8Array }[] = [];
  if (save.flash) parts.push({ part: "flash", bytes: save.flash });
  if (save.ram.length > 0) parts.push({ part: "ram", bytes: save.ram });
  if (save.session) parts.push({ part: "session", bytes: save.session });
  try {
    await uploadParts(begin.uploadId, parts, (args) => api.saveWriteChunk(args));
    const committed = await withRetry(() => api.saveWriteCommit({ uploadId: begin.uploadId }), { attempts: 3, baseDelayMs: 500 });
    return committed.save.savedAtMs;
  } catch (error) {
    await api.uploadAbort({ uploadId: begin.uploadId }).catch(() => {});
    throw error;
  }
}

export async function importSave(
  save: SaveParts & { flash: Uint8Array; savedAtMs?: number },
): Promise<void> {
  const begin = await api.saveImportBegin({
    device: save.device as Parameters<typeof api.saveImportBegin>[0]["device"],
    romSha256: save.romSha256,
    flashSize: save.flash.length,
    ramSize: save.ram.length,
    sessionSize: save.session?.length ?? 0,
    emuRtcSeconds: save.emuRtcSeconds,
    gapAppliedSeconds: save.gapAppliedSeconds,
    ...(save.savedAtMs !== undefined ? { savedAtMs: save.savedAtMs } : {}),
  });
  const parts: { part: PartName; bytes: Uint8Array }[] = [{ part: "flash", bytes: save.flash }];
  if (save.ram.length > 0) parts.push({ part: "ram", bytes: save.ram });
  if (save.session) parts.push({ part: "session", bytes: save.session });
  try {
    await uploadParts(begin.uploadId, parts, (args) => api.saveImportChunk(args));
    await withRetry(() => api.saveImportCommit({ uploadId: begin.uploadId }), { attempts: 3, baseDelayMs: 500 });
  } catch (error) {
    await api.uploadAbort({ uploadId: begin.uploadId }).catch(() => {});
    throw error;
  }
}
