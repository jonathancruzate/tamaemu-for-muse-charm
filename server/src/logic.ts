// Pure helpers for TamaEmu actions, kept separate so they can be unit
// tested without a database or blob store (see tests/).

export const CHUNK_SIZE = 512 * 1024;
/** ROM dumps sometimes carry a small header/trailer; within this, the
 *  size still identifies the model and the core pads/truncates safely. */
export const SIZE_TOLERANCE = 64 * 1024;
/** Staged uploads older than this are abandoned and cleaned up. */
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export function chunkCountFor(size: number): number {
  return size === 0 ? 0 : Math.ceil(size / CHUNK_SIZE);
}

export function expectedChunkSize(total: number, index: number): number {
  return Math.min(CHUNK_SIZE, total - index * CHUNK_SIZE);
}

export function sizeMatches(size: number, expected: number): boolean {
  return expected > 0 && Math.abs(size - expected) <= SIZE_TOLERANCE;
}

export function parseHHMM(value: string): number {
  const [h = 0, m = 0] = value.split(":").map(Number);
  return h * 60 + m;
}

export function inQuietHours(minutes: number, quietStart: string, quietEnd: string): boolean {
  const start = parseHHMM(quietStart);
  const end = parseHHMM(quietEnd);
  if (start === end) return false;
  return start > end ? minutes >= start || minutes < end : minutes >= start && minutes < end;
}

/**
 * Owner gate for a personal, single-user Space holding a copyrighted ROM
 * dump and its save. A verified viewer who is not the owner (shared,
 * peer, or guest access) is refused. No viewer at all means an internal
 * lane (the owner's Muse acting through its tools, a schedule, or a
 * spawned task), which the platform only starts for the owner, so it is
 * allowed; the owner's own page and chat carry isOwner=true.
 */
export function viewerAllowed(viewer: { isOwner: boolean } | undefined): boolean {
  return viewer === undefined || viewer.isOwner === true;
}

/**
 * Blob keys that may be deleted after a commit: keys that were referenced
 * before and are referenced by neither the new current slot nor the
 * backup snapshot. Anything still referenced must survive, even if the
 * commit replaced the slot that used to point at it.
 */
export function unreferencedKeys(before: string[], stillReferenced: string[]): string[] {
  const keep = new Set(stillReferenced);
  return [...new Set(before)].filter((key) => !keep.has(key));
}

export function isStaleUpload(createdAtMs: number, nowMs: number): boolean {
  return nowMs - createdAtMs > UPLOAD_TTL_MS;
}
