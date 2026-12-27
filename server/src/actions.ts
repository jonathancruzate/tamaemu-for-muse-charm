// TamaEmu (Charm App) server actions.
//
// Storage model: one user-supplied ROM and one save slot. Bytes live in
// ctx.blobs, one blob per 512 KiB chunk; the DB rows carry only metadata and
// chunk keys. Uploads are chunked base64 (romUploadBegin/Chunk/Commit and
// the save equivalents) so the agent can store a ROM the owner sends in chat,
// and the wide-layout file picker can use the same path. Downloads hand the
// client signed blob URLs to concatenate; the agent-facing chunk downloads
// return base64 directly.
//
// No ROM is bundled with this app and none is seeded here.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, eq, lt } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
  CHUNK_SIZE,
  SIZE_TOLERANCE,
  chunkCountFor,
  expectedChunkSize,
  inQuietHours,
  isStaleUpload,
  parseHHMM,
  sizeMatches,
  unreferencedKeys,
  viewerAllowed,
} from "./logic";

export { CHUNK_SIZE };
const MAX_ROM_SIZE = 16 * 1024 * 1024;
const MAX_PART_SIZE = 16 * 1024 * 1024;
export const GAP_CAP_SECONDS = 7 * 24 * 3600;

export const DEVICES = [
  { name: "ps", title: "Tamagotchi P's", romSize: 8 * 1024 * 1024 },
  { name: "idl", title: "Tamagotchi iD L", romSize: 8 * 1024 * 1024 },
  { name: "id", title: "Tamagotchi iD", romSize: 4 * 1024 * 1024 },
  { name: "id-melody", title: "Tamagotchi iD Melody", romSize: 4 * 1024 * 1024 },
  { name: "4u", title: "Tamagotchi 4U+", romSize: 8 * 1024 * 1024 },
  { name: "4u-plain", title: "Tamagotchi 4U", romSize: 8 * 1024 * 1024 },
  { name: "plus-color", title: "Tamagotchi Plus Color", romSize: 4 * 1024 * 1024 },
  { name: "plus-color-hexa", title: "Tamagotchi Plus Color (Hexagontchi)", romSize: 4 * 1024 * 1024 },
] as const;

const deviceName = z.enum([
  "ps", "idl", "id", "id-melody", "4u", "4u-plain", "plus-color", "plus-color-hexa",
]);

export const BORDERS = [
  "teal-dots", "classic-grey", "color-accent", "nineties", "blue-glitter", "polka-dot",
  "amoled-black",
] as const;
const borderName = z.enum(BORDERS);

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "sha256 must be 64 lowercase hex characters");
const partName = z.enum(["rom", "flash", "ram", "session"]);

const romInfo = z.object({
  name: z.string(),
  device: z.string(),
  deviceTitle: z.string(),
  size: z.number(),
  sha256: z.string(),
  chunkCount: z.number(),
  storedAtMs: z.number(),
  expectedRomSize: z.number(),
  sizeMatchesDevice: z.boolean(),
  sizeCandidateDevices: z.array(z.string()),
});

const saveInfo = z.object({
  device: z.string(),
  romSha256: z.string(),
  flashSize: z.number(),
  ramSize: z.number(),
  sessionSize: z.number(),
  emuRtcSeconds: z.number(),
  gapAppliedSeconds: z.number(),
  savedAtMs: z.number(),
});

const chunkRef = z.object({ index: z.number(), size: z.number(), url: z.string() });
const partPlan = z.object({ part: z.string(), size: z.number(), chunkCount: z.number() });

type RomMeta = { name: string; device: string; size: number; sha256: string };
type SaveMeta = {
  device: string;
  romSha256: string;
  flashSize: number;
  ramSize: number;
  sessionSize: number;
  emuRtcSeconds: number;
  gapAppliedSeconds: number;
  savedAtMs: number | null;
};

function deviceTitle(name: string): string {
  return DEVICES.find((d) => d.name === name)?.title ?? name;
}
function expectedRomSize(name: string): number {
  return DEVICES.find((d) => d.name === name)?.romSize ?? 0;
}
/**
 * Every action is owner-only: this Space holds the owner's own ROM dump
 * and save, so a shared/peer/guest viewer gets nothing, including the
 * signed chunk URLs. Internal no-viewer lanes (his Muse, schedules)
 * remain allowed; see viewerAllowed in logic.ts.
 */
function requireOwner(ctx: Ctx): void {
  if (!viewerAllowed(ctx.viewer)) {
    throw new Error("TamaEmu is private to its owner.");
  }
}

type Db = ReturnType<Ctx["db"]>;

/** Run row changes as one atomic batch; blob deletes happen after. */
async function runBatch(db: Db, statements: BatchItem<"sqlite">[]): Promise<void> {
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function loadRom(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.rom).limit(1);
  return rows[0] ?? null;
}
async function loadSave(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.saveState).limit(1);
  return rows[0] ?? null;
}

function toRomInfo(row: typeof schema.rom.$inferSelect): z.infer<typeof romInfo> {
  const expected = expectedRomSize(row.device);
  return {
    name: row.name,
    device: row.device,
    deviceTitle: deviceTitle(row.device),
    size: row.size,
    sha256: row.sha256,
    chunkCount: row.chunkCount,
    storedAtMs: row.storedAtMs,
    expectedRomSize: expected,
    sizeMatchesDevice: sizeMatches(row.size, expected),
    sizeCandidateDevices: DEVICES.filter((d) => Math.abs(d.romSize - row.size) <= SIZE_TOLERANCE).map((d) => d.name),
  };
}
function toSaveInfo(row: typeof schema.saveState.$inferSelect): z.infer<typeof saveInfo> {
  return {
    device: row.device,
    romSha256: row.romSha256,
    flashSize: row.flashSize,
    ramSize: row.ramSize,
    sessionSize: row.sessionSize,
    emuRtcSeconds: row.emuRtcSeconds,
    gapAppliedSeconds: row.gapAppliedSeconds,
    savedAtMs: row.savedAtMs,
  };
}

function partsForRom(meta: RomMeta): { part: string; size: number }[] {
  return [{ part: "rom", size: meta.size }];
}
function partsForSave(meta: SaveMeta): { part: string; size: number }[] {
  const parts: { part: string; size: number }[] = [];
  if (meta.flashSize > 0) parts.push({ part: "flash", size: meta.flashSize });
  if (meta.ramSize > 0) parts.push({ part: "ram", size: meta.ramSize });
  if (meta.sessionSize > 0) parts.push({ part: "session", size: meta.sessionSize });
  return parts;
}

async function beginUpload(
  ctx: Ctx,
  kind: "rom" | "save" | "save-import",
  meta: RomMeta | SaveMeta,
  parts: { part: string; size: number }[],
) {
  // Sweep abandoned uploads (a lost begin/chunk response, a closed app)
  // so staged chunks never pile up with no cleanup path.
  await cleanupStaleUploads(ctx).catch(() => 0);
  const db = ctx.db<typeof schema>();
  const uploadId = crypto.randomUUID();
  await db.insert(schema.uploads).values({
    id: uploadId,
    kind,
    meta: JSON.stringify(meta),
    createdAtMs: Date.now(),
  });
  return {
    uploadId,
    chunkSize: CHUNK_SIZE,
    parts: parts.map((p) => ({ part: p.part, size: p.size, chunkCount: chunkCountFor(p.size) })),
  };
}

async function loadUploadRow(ctx: Ctx, uploadId: string) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.uploads).where(eq(schema.uploads.id, uploadId)).limit(1);
  return rows[0] ?? null;
}

async function loadUpload(ctx: Ctx, uploadId: string, kind: string) {
  const upload = await loadUploadRow(ctx, uploadId);
  if (!upload || upload.kind !== kind || isStaleUpload(upload.createdAtMs, Date.now())) {
    throw new Error("Unknown or expired upload; start again with the Begin action.");
  }
  return upload;
}

/**
 * If this upload already committed (its response was lost and the client
 * retried), return the stored commit result instead of failing or
 * committing twice. Commits keep a marker row for this, swept with the
 * stale-upload cleanup after a day.
 */
async function committedResult<T>(ctx: Ctx, uploadId: string, kind: string): Promise<T | null> {
  const upload = await loadUploadRow(ctx, uploadId);
  if (!upload || upload.kind !== `committed:${kind}`) return null;
  try {
    return JSON.parse(upload.meta) as T;
  } catch {
    return null;
  }
}

function commitMarkerStatements(
  db: Db,
  uploadId: string,
  kind: string,
  result: unknown,
): BatchItem<"sqlite">[] {
  return [
    db.delete(schema.uploadChunks).where(eq(schema.uploadChunks.uploadId, uploadId)),
    db
      .update(schema.uploads)
      .set({ kind: `committed:${kind}`, meta: JSON.stringify(result) })
      .where(eq(schema.uploads.id, uploadId)),
  ];
}

/** Delete staged uploads older than the TTL, blobs included. Committed
 *  markers have no chunk rows left, so their live blobs are never touched. */
async function cleanupStaleUploads(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const stale = await db.select().from(schema.uploads).where(lt(schema.uploads.createdAtMs, cutoff));
  if (stale.length === 0) return 0;
  const statements: BatchItem<"sqlite">[] = [];
  for (const upload of stale) {
    if (!upload.kind.startsWith("committed:")) {
      const chunks = await db
        .select()
        .from(schema.uploadChunks)
        .where(eq(schema.uploadChunks.uploadId, upload.id));
      await deleteBlobs(ctx, chunks.map((c) => c.blobKey));
    }
    statements.push(
      db.delete(schema.uploadChunks).where(eq(schema.uploadChunks.uploadId, upload.id)),
      db.delete(schema.uploads).where(eq(schema.uploads.id, upload.id)),
    );
  }
  await runBatch(db, statements);
  return stale.length;
}

async function putChunk(
  ctx: Ctx,
  uploadId: string,
  kind: string,
  part: string,
  index: number,
  dataBase64: string,
  parts: { part: string; size: number }[],
) {
  const plan = parts.find((p) => p.part === part);
  if (!plan) throw new Error(`Part ${part} is not part of this upload.`);
  if (index < 0 || index >= chunkCountFor(plan.size)) {
    throw new Error(`Chunk index ${index} is out of range for part ${part}.`);
  }
  const bytes = decodeBase64(dataBase64);
  const expected = expectedChunkSize(plan.size, index);
  if (bytes.length !== expected) {
    throw new Error(`Chunk ${part}/${index} decoded to ${bytes.length} bytes, expected ${expected}.`);
  }
  const blobKey = `uploads/${uploadId}/${part}/${index}`;
  await ctx.blobs.put(blobKey, bytes, { contentType: "application/octet-stream" });
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.uploadChunks)
    .values({ uploadId, part, idx: index, blobKey, size: bytes.length })
    .onConflictDoUpdate({
      target: [schema.uploadChunks.uploadId, schema.uploadChunks.part, schema.uploadChunks.idx],
      set: { blobKey, size: bytes.length },
    });
  return { ok: true as const, part, index, size: bytes.length };
}

async function verifiedChunks(
  ctx: Ctx,
  uploadId: string,
  parts: { part: string; size: number }[],
): Promise<Map<string, { idx: number; blobKey: string; size: number }[]>> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.uploadChunks)
    .where(eq(schema.uploadChunks.uploadId, uploadId))
    .orderBy(asc(schema.uploadChunks.idx));
  const byPart = new Map<string, { idx: number; blobKey: string; size: number }[]>();
  for (const plan of parts) {
    const chunks = rows.filter((r) => r.part === plan.part).sort((a, b) => a.idx - b.idx);
    const want = chunkCountFor(plan.size);
    if (chunks.length !== want) {
      throw new Error(`Upload incomplete: part ${plan.part} has ${chunks.length} of ${want} chunks.`);
    }
    for (let i = 0; i < want; i++) {
      const chunk = chunks[i];
      if (!chunk || chunk.idx !== i || chunk.size !== expectedChunkSize(plan.size, i)) {
        throw new Error(`Upload chunk ${plan.part}/${i} is missing or the wrong size.`);
      }
    }
    byPart.set(plan.part, chunks);
  }
  return byPart;
}

async function deleteBlobs(ctx: Ctx, keys: string[]) {
  // Parallel, best-effort: a missing blob must not block replacing or
  // deleting state, and serial deletes made commits crawl.
  await Promise.all(
    [...new Set(keys)].map(async (key) => {
      try {
        await ctx.blobs.delete(key);
      } catch {
        // Already gone is fine.
      }
    }),
  );
}

const saveBackupInfo = z.object({
  save: saveInfo,
  backedUpAtMs: z.number(),
});
type SaveBackup = z.infer<typeof saveBackupInfo>;

async function loadSaveBackup(ctx: Ctx): Promise<SaveBackup | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, "saveBackup"))
    .limit(1);
  const raw = rows[0]?.value;
  if (!raw) return null;
  try {
    const parsed = saveBackupInfo.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function loadBackupChunks(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  return db.select().from(schema.backupChunks).where(eq(schema.backupChunks.slot, "save"));
}

/**
 * Statements that snapshot the current save into the backup slot (chunk
 * rows only; the blobs are shared, so this is free) before it is replaced
 * or deleted. Included in the same atomic batch as the replacement, so
 * there is no window where neither save exists.
 */
function snapshotSaveStatements(
  db: Db,
  saveRow: typeof schema.saveState.$inferSelect,
  chunks: { part: string; idx: number; blobKey: string; size: number }[],
  backedUpAtMs: number,
): BatchItem<"sqlite">[] {
  const meta: SaveBackup = { save: toSaveInfo(saveRow), backedUpAtMs };
  const statements: BatchItem<"sqlite">[] = [
    db.delete(schema.backupChunks).where(eq(schema.backupChunks.slot, "save")),
    db
      .insert(schema.settings)
      .values({ key: "saveBackup", value: JSON.stringify(meta) })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value: JSON.stringify(meta) } }),
  ];
  for (const chunk of chunks) {
    statements.push(
      db.insert(schema.backupChunks).values({
        slot: "save",
        part: chunk.part,
        idx: chunk.idx,
        blobKey: chunk.blobKey,
        size: chunk.size,
      }),
    );
  }
  return statements;
}

async function chunkRefs(
  ctx: Ctx,
  chunks: { idx: number; blobKey: string; size: number }[],
): Promise<z.infer<typeof chunkRef>[]> {
  // Signed URLs in parallel: serially minting 17 of them was a visible
  // slice of every boot. A missing chunk blob must not 500 the whole
  // read: the client sees an incomplete part and protects the save.
  const sorted = [...chunks].sort((a, b) => a.idx - b.idx);
  const refs = await Promise.all(
    sorted.map(async (chunk) => {
      try {
        return { index: chunk.idx, size: chunk.size, url: await ctx.blobs.getUrl(chunk.blobKey) };
      } catch {
        return null;
      }
    }),
  );
  return refs.filter((r): r is z.infer<typeof chunkRef> => r !== null);
}

const beginResponse = z.object({
  uploadId: z.string(),
  chunkSize: z.number(),
  parts: z.array(partPlan),
});
const chunkResponse = z.object({
  ok: z.literal(true),
  part: z.string(),
  index: z.number(),
  size: z.number(),
});
const chunkRequest = z.object({
  uploadId: z.string().min(1),
  part: partName,
  index: z.number().int().min(0).max(64),
  dataBase64: z.string().min(1).max(1024 * 1024),
});

// Background check-in notifications and clock catch-up are OPT-IN only
// By default the emulator pauses on close and
// resumes exactly where it left off on open, like a normal Space, with no
// background automation and no ageing. Only when the owner explicitly turns the
// optional mode on (catchUp setting plus notifications) does reopening fast-forward the clock and an external hourly
// checker read notificationCheck and ping the owner as if the pet were alive in the
// background. The pet's real hunger/happiness live inside the opaque
// flash save and are NOT readable here; every need below is an estimate
// from elapsed real time since the last save plus local time of day, and
// the response says so plainly.
type NotificationSettings = {
  enabled: boolean;
  quietStart: string;
  quietEnd: string;
  timezone: string;
  lastNotifiedKey: string | null;
  lastNotifiedKind: string | null;
  lastNotifiedAtMs: number | null;
};

const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  // Off by default: background check-ins are part of the optional mode.
  enabled: false,
  quietStart: "22:00",
  quietEnd: "07:00",
  timezone: "America/New_York",
  lastNotifiedKey: null,
  lastNotifiedKind: null,
  lastNotifiedAtMs: null,
};

const notificationSettingsInfo = z.object({
  enabled: z.boolean(),
  quietStart: z.string(),
  quietEnd: z.string(),
  timezone: z.string(),
  lastNotifiedKey: z.string().nullable(),
  lastNotifiedKind: z.string().nullable(),
  lastNotifiedAtMs: z.number().nullable(),
});

function parseNotificationSettings(raw: string | undefined): NotificationSettings {
  if (!raw) return { ...DEFAULT_NOTIFICATIONS };
  try {
    const parsed = JSON.parse(raw) as Partial<NotificationSettings>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_NOTIFICATIONS.enabled,
      quietStart: typeof parsed.quietStart === "string" ? parsed.quietStart : DEFAULT_NOTIFICATIONS.quietStart,
      quietEnd: typeof parsed.quietEnd === "string" ? parsed.quietEnd : DEFAULT_NOTIFICATIONS.quietEnd,
      timezone: typeof parsed.timezone === "string" ? parsed.timezone : DEFAULT_NOTIFICATIONS.timezone,
      lastNotifiedKey: typeof parsed.lastNotifiedKey === "string" ? parsed.lastNotifiedKey : null,
      lastNotifiedKind: typeof parsed.lastNotifiedKind === "string" ? parsed.lastNotifiedKind : null,
      lastNotifiedAtMs: typeof parsed.lastNotifiedAtMs === "number" ? parsed.lastNotifiedAtMs : null,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATIONS };
  }
}

async function loadNotificationSettings(ctx: Ctx): Promise<NotificationSettings> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, "notifications"))
    .limit(1);
  return parseNotificationSettings(rows[0]?.value);
}

async function storeNotificationSettings(ctx: Ctx, settings: NotificationSettings) {
  const db = ctx.db<typeof schema>();
  const value = JSON.stringify(settings);
  await db
    .insert(schema.settings)
    .values({ key: "notifications", value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
  ctx.invalidateQueries();
}

// Catch-up loading (fast-forwarding the emulated clock by the elapsed
// real-time gap on reopen) is off unless explicitly opted in. Absent row
// means off, so existing installs return to pause/resume by default.
async function loadCatchUp(ctx: Ctx): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, "catchUp"))
    .limit(1);
  return rows[0]?.value === "1";
}

function localClock(nowMs: number, timezone: string): { minutes: number; dateKey: string; hhmm: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(nowMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  return {
    minutes: hour * 60 + minute,
    dateKey: `${get("year")}-${get("month")}-${get("day")}`,
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

function fmtHours(hours: number): string {
  if (hours < 36) return `about ${Math.max(1, Math.round(hours))} hours`;
  return `about ${Math.round(hours / 24)} days`;
}

const saveMetaRequest = z.object({
  device: deviceName,
  romSha256: sha256Hex,
  flashSize: z.number().int().min(0).max(MAX_PART_SIZE),
  // A0RAM tops out at 32 KiB and the session snapshot is small; caps far
  // above both still reject a corrupt or hostile part size early.
  ramSize: z.number().int().min(0).max(1024 * 1024),
  sessionSize: z.number().int().min(0).max(1024 * 1024),
  emuRtcSeconds: z.number().min(0),
  gapAppliedSeconds: z.number().int().min(0).default(0),
});

const statusResponse = z.object({
  rom: romInfo.nullable(),
  save: saveInfo.nullable(),
  saveBackup: saveBackupInfo.nullable(),
  border: z.string(),
  vibration: z.boolean(),
  catchUp: z.boolean(),
  notifications: notificationSettingsInfo,
  devices: z.array(z.object({ name: z.string(), title: z.string(), romSize: z.number() })),
  borders: z.array(z.string()),
  chunkSize: z.number(),
  gapCapSeconds: z.number(),
  staleUploads: z.number(),
  serverNowMs: z.number(),
});

const saveParts = z.object({
  flash: z.array(chunkRef),
  ram: z.array(chunkRef),
  session: z.array(chunkRef),
});

/** Status in three parallel reads (ROM, save, one settings sweep). */
async function loadStatus(ctx: Ctx): Promise<z.infer<typeof statusResponse>> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const [romRow, saveRow, settingRows, uploadRows] = await Promise.all([
    loadRom(ctx),
    loadSave(ctx),
    db.select().from(schema.settings),
    db.select({ createdAtMs: schema.uploads.createdAtMs }).from(schema.uploads),
  ]);
  const setting = new Map(settingRows.map((r) => [r.key, r.value]));
  let saveBackup: SaveBackup | null = null;
  const rawBackup = setting.get("saveBackup");
  if (rawBackup) {
    try {
      const parsed = saveBackupInfo.safeParse(JSON.parse(rawBackup));
      if (parsed.success) saveBackup = parsed.data;
    } catch {
      saveBackup = null;
    }
  }
  const borderValue = setting.get("border");
  return {
    rom: romRow ? toRomInfo(romRow) : null,
    save: saveRow ? toSaveInfo(saveRow) : null,
    saveBackup,
    border: (BORDERS as readonly string[]).includes(borderValue ?? "")
      ? (borderValue as string)
      : "teal-dots",
    vibration: setting.get("vibration") !== "0",
    catchUp: setting.get("catchUp") === "1",
    notifications: parseNotificationSettings(setting.get("notifications")),
    devices: DEVICES.map((d) => ({ name: d.name, title: d.title, romSize: d.romSize })),
    borders: [...BORDERS],
    chunkSize: CHUNK_SIZE,
    gapCapSeconds: GAP_CAP_SECONDS,
    staleUploads: uploadRows.filter((r) => isStaleUpload(r.createdAtMs, now)).length,
    serverNowMs: now,
  };
}

/** Save slot with signed chunk URLs and the elapsed gap, for boot. */
async function loadSaveRead(ctx: Ctx) {
  const now = Date.now();
  const saveRow = await loadSave(ctx);
  if (!saveRow) {
    return {
      save: null,
      gapSeconds: 0,
      cappedGapSeconds: 0,
      gapCapSeconds: GAP_CAP_SECONDS,
      serverNowMs: now,
      parts: { flash: [], ram: [], session: [] },
    };
  }
  const db = ctx.db<typeof schema>();
  const chunks = await db.select().from(schema.saveChunks).orderBy(asc(schema.saveChunks.idx));
  const gapSeconds = Math.max(0, Math.floor((now - saveRow.savedAtMs) / 1000));
  const [flash, ram, session] = await Promise.all([
    chunkRefs(ctx, chunks.filter((c) => c.part === "flash")),
    chunkRefs(ctx, chunks.filter((c) => c.part === "ram")),
    chunkRefs(ctx, chunks.filter((c) => c.part === "session")),
  ]);
  return {
    save: toSaveInfo(saveRow),
    gapSeconds,
    cappedGapSeconds: Math.min(gapSeconds, GAP_CAP_SECONDS),
    gapCapSeconds: GAP_CAP_SECONDS,
    serverNowMs: now,
    parts: { flash, ram, session },
  };
}

export const Actions = {
  emuStatus: defineAction({
    description:
      "Reports emulator status: stored ROM (name, size, device, size-matched candidate models), save slot and its recoverable backup (last saved, sizes), chosen border, vibration setting, catch-up loading setting (off by default: pause on close, resume on open), notification settings, stale upload count, supported devices, and server time.",
    request: z.object({}),
    response: statusResponse,
    async handler(ctx) {
      requireOwner(ctx);
      return loadStatus(ctx);
    },
  }),

  bootInfo: defineAction({
    description:
      "One-round-trip boot read for the app: everything emuStatus reports plus the save slot's signed chunk URLs and elapsed gap, so opening the app never waits on two serial calls.",
    request: z.object({}),
    response: statusResponse.extend({
      gapSeconds: z.number(),
      cappedGapSeconds: z.number(),
      saveParts,
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const [status, saveRead] = await Promise.all([loadStatus(ctx), loadSaveRead(ctx)]);
      return {
        ...status,
        gapSeconds: saveRead.gapSeconds,
        cappedGapSeconds: saveRead.cappedGapSeconds,
        saveParts: saveRead.parts,
      };
    },
  }),

  setBorder: defineAction({
    description: "Persists the chosen shell border style so it survives reopen.",
    request: z.object({ border: borderName }),
    response: z.object({ ok: z.literal(true), border: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; border: string }> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.settings)
        .values({ key: "border", value: args.border })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value: args.border } });
      ctx.invalidateQueries();
      return { ok: true, border: args.border };
    },
  }),

  setVibration: defineAction({
    description: "Persists whether button presses and shortcuts buzz the Charm.",
    request: z.object({ vibration: z.boolean() }),
    response: z.object({ ok: z.literal(true), vibration: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; vibration: boolean }> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const value = args.vibration ? "1" : "0";
      await db
        .insert(schema.settings)
        .values({ key: "vibration", value })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
      ctx.invalidateQueries();
      return { ok: true, vibration: args.vibration };
    },
  }),

  setCatchUp: defineAction({
    description:
      "Persists the opt-in catch-up loading setting. Off (the default) means the emulator pauses on close and resumes exactly where it left off on open; on means reopening fast-forwards the emulated clock by the elapsed real time (capped at 7 days), as part of the optional background mode in the TamaEmu skill.",
    request: z.object({ catchUp: z.boolean() }),
    response: z.object({ ok: z.literal(true), catchUp: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; catchUp: boolean }> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const value = args.catchUp ? "1" : "0";
      await db
        .insert(schema.settings)
        .values({ key: "catchUp", value })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
      ctx.invalidateQueries();
      return { ok: true, catchUp: args.catchUp };
    },
  }),

  notificationSettings: defineAction({
    description:
      "Reads background check-in notification settings: enabled, quiet hours (default 10:00 PM to 7:00 AM America/New_York), timezone, and the last notified dedupe key/kind/time.",
    request: z.object({}),
    response: z.object({ notifications: notificationSettingsInfo }),
    async handler(ctx) {
      requireOwner(ctx);
      return { notifications: await loadNotificationSettings(ctx) };
    },
  }),

  setNotifications: defineAction({
    description:
      "Updates background check-in notification settings (any subset of enabled, quietStart/quietEnd as HH:MM 24-hour, timezone as an IANA name); omitted fields keep their current values.",
    request: z.object({
      enabled: z.boolean().optional(),
      quietStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "quietStart must be HH:MM").optional(),
      quietEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "quietEnd must be HH:MM").optional(),
      timezone: z.string().trim().min(1).max(64).optional(),
    }),
    response: z.object({ ok: z.literal(true), notifications: notificationSettingsInfo }),
    async handler(ctx, args): Promise<{ ok: true; notifications: NotificationSettings }> {
      requireOwner(ctx);
      if (args.timezone !== undefined) {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: args.timezone });
        } catch {
          throw new Error(`Unknown timezone: ${args.timezone}`);
        }
      }
      const next: NotificationSettings = {
        ...(await loadNotificationSettings(ctx)),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(args.quietStart !== undefined ? { quietStart: args.quietStart } : {}),
        ...(args.quietEnd !== undefined ? { quietEnd: args.quietEnd } : {}),
        ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
      };
      await storeNotificationSettings(ctx, next);
      return { ok: true, notifications: next };
    },
  }),

  notificationCheck: defineAction({
    description:
      "Hourly-checker read: ROM/save presence, last saved time, emulated RTC seconds, elapsed real time since the last save, quiet-hours state, an honest elapsed-time estimate of pet needs (real hunger/happiness are opaque inside the save), a dedupe key, and shouldNotify with a suggested message; after actually sending, record it with markNotified.",
    request: z.object({}),
    response: z.object({
      serverNowMs: z.number(),
      notifications: notificationSettingsInfo,
      catchUp: z.boolean(),
      inQuietHours: z.boolean(),
      localTime: z.string(),
      romPresent: z.boolean(),
      rom: romInfo.nullable(),
      savePresent: z.boolean(),
      save: saveInfo.nullable(),
      lastSavedMs: z.number().nullable(),
      emuRtcSeconds: z.number().nullable(),
      elapsedSinceSaveSeconds: z.number().nullable(),
      cappedElapsedSeconds: z.number().nullable(),
      gapCapSeconds: z.number(),
      estimate: z.object({
        basis: z.string(),
        petStateOpaque: z.literal(true),
        estimatedState: z.string(),
        needs: z.array(
          z.object({ kind: z.string(), level: z.string(), reason: z.string() }),
        ),
        summary: z.string(),
      }),
      notification: z.object({
        shouldNotify: z.boolean(),
        reason: z.string(),
        kind: z.string().nullable(),
        level: z.string().nullable(),
        dedupeKey: z.string().nullable(),
        suggestedMessage: z.string().nullable(),
        nextCheckInSeconds: z.number().nullable(),
      }),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const nowMs = Date.now();
      const settings = await loadNotificationSettings(ctx);
      const catchUp = await loadCatchUp(ctx);
      const romRow = await loadRom(ctx);
      const saveRow = await loadSave(ctx);
      const clock = localClock(nowMs, settings.timezone);
      const quiet = inQuietHours(clock.minutes, settings.quietStart, settings.quietEnd);
      const basis =
        "Estimate only: real hunger, happiness, and sleep state are inside the opaque flash save and cannot be read here. " +
        "Derived from elapsed real time since the last save and local time of day; the emulated RTC is counted seconds with no wall-clock epoch, " +
        "so local time stands in for her clock. " +
        (catchUp
          ? "Catch-up loading is on, so opening the app ages her by the elapsed gap (capped) and writes a fresh save, which resets this estimate."
          : "Catch-up loading is off (the default pause/resume mode), so she is paused exactly where she left off and does not age while closed; these estimates only apply if the optional background mode is turned on.");

      const elapsed = saveRow ? Math.max(0, Math.floor((nowMs - saveRow.savedAtMs) / 1000)) : null;
      const elapsedHours = elapsed === null ? null : elapsed / 3600;

      let estimatedState = "no-rom";
      let summary = "No ROM is stored, so there is no pet to check in on.";
      const needs: { kind: string; level: string; reason: string }[] = [];
      let kind: string | null = null;
      let level: string | null = null;
      let dedupeKey: string | null = null;
      let suggestedMessage: string | null = null;
      let nextCheckInSeconds: number | null = null;

      if (romRow && !saveRow) {
        estimatedState = "not-started";
        summary = "A ROM is stored but no save exists yet; she has not hatched or the clock has not started.";
        needs.push({
          kind: "first-open",
          level: "info",
          reason: "No save slot yet, so no ageing or care cadence has begun.",
        });
        kind = "not-started";
        level = "info";
        dedupeKey = `not-started:${romRow.sha256}`;
        suggestedMessage =
          "Your Tamagotchi is loaded but has not started yet. Open TamaEmu on the Charm to hatch her and start her clock.";
      } else if (romRow && saveRow && elapsed !== null && elapsedHours !== null) {
        const saveClock = localClock(saveRow.savedAtMs, settings.timezone);
        const buckets = [4, 10, 24, 72];
        const bucket = [...buckets].reverse().find((b) => elapsedHours >= b) ?? null;
        const nextBucket = buckets.find((b) => elapsedHours < b) ?? null;
        nextCheckInSeconds =
          nextBucket === null ? null : Math.max(0, Math.floor(nextBucket * 3600 - elapsed));

        if (quiet) {
          estimatedState = "likely-asleep";
          summary = `Last checked in ${fmtHours(elapsedHours)} ago; by local time she is likely asleep, so no ping until quiet hours end.`;
          needs.push({
            kind: "sleep",
            level: "info",
            reason: "Inside quiet hours; a color Tamagotchi is normally asleep overnight and needs no care until morning.",
          });
          const endMinutes = parseHHMM(settings.quietEnd);
          const untilEnd = (endMinutes - clock.minutes + 1440) % 1440;
          nextCheckInSeconds = untilEnd * 60;
        } else if (elapsedHours >= 2) {
          estimatedState = "likely-awake-wants-attention";
          summary = `Last checked in ${fmtHours(elapsedHours)} ago; on a typical P's care cadence she likely wants food or attention by now.`;
          needs.push({
            kind: "attention",
            level: elapsedHours >= 24 ? "urgent" : elapsedHours >= 10 ? "high" : elapsedHours >= 4 ? "normal" : "low",
            reason:
              "Hunger and happiness typically want attention after a few awake hours; the exact meters are not readable from the save.",
          });
        } else {
          estimatedState = "likely-awake-content";
          summary =
            elapsedHours < 1
              ? "Checked in less than an hour ago; she should still be content."
              : `Checked in ${fmtHours(elapsedHours)} ago; she should still be content.`;
        }

        // Morning wake: first awake hours of a new local day since the
        // last save, unless a long-absence bucket matters more.
        const morningEnd = parseHHMM(settings.quietEnd) + 120;
        const isMorningWake =
          !quiet &&
          clock.minutes >= parseHHMM(settings.quietEnd) &&
          clock.minutes < morningEnd &&
          saveClock.dateKey !== clock.dateKey &&
          elapsedHours >= 2 &&
          (bucket === null || bucket < 24);

        if (isMorningWake) {
          kind = "morning-wake";
          level = "normal";
          dedupeKey = `morning-wake:${clock.dateKey}:${romRow.sha256.slice(0, 12)}`;
          suggestedMessage =
            "Good morning from your Tamagotchi. She should be waking up around now and will want breakfast and a check-in when you open TamaEmu.";
        } else if (bucket !== null) {
          kind = `attention-${bucket}h`;
          level = bucket >= 24 ? "urgent" : bucket >= 10 ? "high" : "normal";
          dedupeKey = `${romRow.sha256.slice(0, 12)}:${saveRow.savedAtMs}:${kind}`;
          suggestedMessage =
            bucket >= 24
              ? `It has been ${fmtHours(elapsedHours)} since you last checked on your Tamagotchi. She has been aging on her own clock in the meantime and probably needs real care now. Open TamaEmu on the Charm.`
              : `Your Tamagotchi has been on her own for ${fmtHours(elapsedHours)} since you last checked in. She probably wants food or attention by now. Open TamaEmu on the Charm.`;
        }
      }

      let shouldNotify = false;
      let reason = "recently-checked-in";
      if (!romRow) reason = "no-rom";
      else if (kind === null) reason = quiet ? "quiet-hours" : "recently-checked-in";
      else if (!settings.enabled) reason = "disabled";
      else if (quiet) reason = "quiet-hours";
      else if (dedupeKey !== null && dedupeKey === settings.lastNotifiedKey) reason = "already-notified";
      else {
        shouldNotify = true;
        reason = "ready";
      }

      return {
        serverNowMs: nowMs,
        notifications: settings,
        catchUp,
        inQuietHours: quiet,
        localTime: clock.hhmm,
        romPresent: romRow !== null,
        rom: romRow ? toRomInfo(romRow) : null,
        savePresent: saveRow !== null,
        save: saveRow ? toSaveInfo(saveRow) : null,
        lastSavedMs: saveRow ? saveRow.savedAtMs : null,
        emuRtcSeconds: saveRow ? saveRow.emuRtcSeconds : null,
        elapsedSinceSaveSeconds: elapsed,
        cappedElapsedSeconds: elapsed === null ? null : Math.min(elapsed, GAP_CAP_SECONDS),
        gapCapSeconds: GAP_CAP_SECONDS,
        estimate: { basis, petStateOpaque: true as const, estimatedState, needs, summary },
        notification: {
          shouldNotify,
          reason,
          kind,
          level,
          dedupeKey,
          suggestedMessage,
          nextCheckInSeconds,
        },
      };
    },
  }),

  markNotified: defineAction({
    description:
      "Records that a check-in notification was actually sent, storing its dedupe key and kind so notificationCheck does not ask for the same ping again; call only after sending.",
    request: z.object({
      dedupeKey: z.string().trim().min(1).max(200),
      kind: z.string().trim().min(1).max(64),
    }),
    response: z.object({ ok: z.literal(true), notifications: notificationSettingsInfo }),
    async handler(ctx, args): Promise<{ ok: true; notifications: NotificationSettings }> {
      requireOwner(ctx);
      const next: NotificationSettings = {
        ...(await loadNotificationSettings(ctx)),
        lastNotifiedKey: args.dedupeKey,
        lastNotifiedKind: args.kind,
        lastNotifiedAtMs: Date.now(),
      };
      await storeNotificationSettings(ctx, next);
      return { ok: true, notifications: next };
    },
  }),

  romUploadBegin: defineAction({
    description:
      "Starts a chunked ROM upload: give the ROM file name, device model, exact byte size, and sha256; then send 512 KiB base64 chunks with romUploadChunk and finish with romUploadCommit.",
    request: z.object({
      name: z.string().trim().min(1).max(200),
      device: deviceName,
      size: z.number().int().min(1).max(MAX_ROM_SIZE),
      sha256: sha256Hex,
    }),
    response: beginResponse,
    async handler(ctx, args) {
      requireOwner(ctx);
      const meta: RomMeta = { name: args.name, device: args.device, size: args.size, sha256: args.sha256 };
      return beginUpload(ctx, "rom", meta, partsForRom(meta));
    },
  }),

  romUploadChunk: defineAction({
    description: "Uploads one 512 KiB base64 chunk of the ROM (part must be \"rom\").",
    request: chunkRequest,
    response: chunkResponse,
    async handler(ctx, args) {
      requireOwner(ctx);
      const upload = await loadUpload(ctx, args.uploadId, "rom");
      const meta = JSON.parse(upload.meta) as RomMeta;
      return putChunk(ctx, args.uploadId, "rom", args.part, args.index, args.dataBase64, partsForRom(meta));
    },
  }),

  romUploadCommit: defineAction({
    description:
      "Finishes a ROM upload atomically, replacing any stored ROM; a save belonging to a different ROM is moved to the recoverable backup slot, not destroyed. Safe to retry: a repeated commit returns the first result. Returns the stored ROM identity.",
    request: z.object({ uploadId: z.string().min(1) }),
    response: z.object({ rom: romInfo, saveCleared: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const done = await committedResult<{ rom: z.infer<typeof romInfo>; saveCleared: boolean }>(
        ctx,
        args.uploadId,
        "rom",
      );
      if (done) return done;
      const upload = await loadUpload(ctx, args.uploadId, "rom");
      const meta = JSON.parse(upload.meta) as RomMeta;
      const byPart = await verifiedChunks(ctx, args.uploadId, partsForRom(meta));
      const chunks = byPart.get("rom") ?? [];
      const db = ctx.db<typeof schema>();
      const [oldChunks, saveRow, saveChunks, backupChunks] = await Promise.all([
        db.select().from(schema.romChunks),
        loadSave(ctx),
        db.select().from(schema.saveChunks),
        loadBackupChunks(ctx),
      ]);
      const saveCleared =
        saveRow !== null && (saveRow.romSha256 !== meta.sha256 || saveRow.device !== meta.device);
      const storedAtMs = Date.now();
      const result = {
        rom: toRomInfo({
          id: 1,
          name: meta.name,
          device: meta.device,
          size: meta.size,
          sha256: meta.sha256,
          chunkCount: chunks.length,
          storedAtMs,
        }),
        saveCleared,
      };
      // One atomic batch: new ROM in, mismatched save snapshotted to the
      // backup slot and cleared, upload marked committed. Old blobs are
      // deleted only after this lands, and never while still referenced.
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.romChunks),
        db.delete(schema.rom),
        db.insert(schema.rom).values({
          id: 1,
          name: meta.name,
          device: meta.device,
          size: meta.size,
          sha256: meta.sha256,
          chunkCount: chunks.length,
          storedAtMs,
        }),
        ...chunks.map((chunk) =>
          db.insert(schema.romChunks).values({ idx: chunk.idx, blobKey: chunk.blobKey, size: chunk.size }),
        ),
      ];
      if (saveCleared && saveRow) {
        statements.push(
          ...snapshotSaveStatements(db, saveRow, saveChunks, storedAtMs),
          db.delete(schema.saveChunks),
          db.delete(schema.saveState),
        );
      }
      statements.push(...commitMarkerStatements(db, args.uploadId, "rom", result));
      await runBatch(db, statements);
      const stillReferenced = [
        ...chunks.map((c) => c.blobKey),
        ...(saveCleared ? saveChunks.map((c) => c.blobKey) : []),
      ];
      const before = [
        ...oldChunks.map((c) => c.blobKey),
        ...(saveCleared ? backupChunks.map((c) => c.blobKey) : []),
      ];
      await deleteBlobs(ctx, unreferencedKeys(before, stillReferenced));
      ctx.invalidateQueries();
      return result;
    },
  }),

  romDelete: defineAction({
    description:
      "Deletes the stored ROM and its save slot; the save is first moved to the recoverable backup slot (restoreSaveBackup brings it back).",
    request: z.object({}),
    response: z.object({ ok: z.literal(true), hadRom: z.boolean() }),
    async handler(ctx): Promise<{ ok: true; hadRom: boolean }> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [romRow, romChunks, saveRow, saveChunks, backupChunks] = await Promise.all([
        loadRom(ctx),
        db.select().from(schema.romChunks),
        loadSave(ctx),
        db.select().from(schema.saveChunks),
        loadBackupChunks(ctx),
      ]);
      const statements: BatchItem<"sqlite">[] = [];
      if (saveRow) {
        statements.push(...snapshotSaveStatements(db, saveRow, saveChunks, Date.now()));
      }
      statements.push(
        db.delete(schema.romChunks),
        db.delete(schema.rom),
        db.delete(schema.saveChunks),
        db.delete(schema.saveState),
      );
      await runBatch(db, statements);
      const stillReferenced = saveRow ? saveChunks.map((c) => c.blobKey) : backupChunks.map((c) => c.blobKey);
      await deleteBlobs(
        ctx,
        unreferencedKeys(
          [...romChunks.map((c) => c.blobKey), ...backupChunks.map((c) => c.blobKey)],
          stillReferenced,
        ),
      );
      ctx.invalidateQueries();
      return { ok: true, hadRom: romRow !== null };
    },
  }),

  romRead: defineAction({
    description: "Returns the stored ROM identity plus signed chunk URLs the client concatenates to boot.",
    request: z.object({}),
    response: z.object({
      rom: romInfo.nullable(),
      chunks: z.array(chunkRef),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const romRow = await loadRom(ctx);
      if (!romRow) return { rom: null, chunks: [] };
      const db = ctx.db<typeof schema>();
      const chunks = await db.select().from(schema.romChunks).orderBy(asc(schema.romChunks.idx));
      return { rom: toRomInfo(romRow), chunks: await chunkRefs(ctx, chunks) };
    },
  }),

  romDownloadChunk: defineAction({
    description: "Returns a signed URL for one stored ROM chunk, for agent-side retrieval or verification.",
    request: z.object({ index: z.number().int().min(0).max(64) }),
    response: z.object({ index: z.number(), size: z.number(), url: z.string() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.romChunks)
        .where(eq(schema.romChunks.idx, args.index))
        .limit(1);
      const chunk = rows[0];
      if (!chunk) throw new Error("No ROM chunk at that index; is a ROM stored?");
      return { index: chunk.idx, size: chunk.size, url: await ctx.blobs.getUrl(chunk.blobKey) };
    },
  }),

  saveWriteBegin: defineAction({
    description:
      "Starts a chunked save write (flash/ram/session parts). flashSize 0 keeps the previously stored flash; ram and session replace. Used by autosave and by the agent.",
    request: saveMetaRequest,
    response: beginResponse,
    async handler(ctx, args) {
      requireOwner(ctx);
      const meta: SaveMeta = { ...args, savedAtMs: null };
      return beginUpload(ctx, "save", meta, partsForSave(meta));
    },
  }),

  saveWriteChunk: defineAction({
    description: "Uploads one 512 KiB base64 chunk of a save part (flash, ram, or session).",
    request: chunkRequest,
    response: chunkResponse,
    async handler(ctx, args) {
      requireOwner(ctx);
      const upload = await loadUpload(ctx, args.uploadId, "save");
      const meta = JSON.parse(upload.meta) as SaveMeta;
      return putChunk(ctx, args.uploadId, "save", args.part, args.index, args.dataBase64, partsForSave(meta));
    },
  }),

  saveWriteCommit: defineAction({
    description: "Finishes a save write and stamps the save time server-side for clock catch-up.",
    request: z.object({ uploadId: z.string().min(1) }),
    response: z.object({ save: saveInfo }),
    async handler(ctx, args) {
      requireOwner(ctx);
      return { save: await commitSave(ctx, args.uploadId, "save") };
    },
  }),

  saveImportBegin: defineAction({
    description:
      "Starts importing a save through the agent: same parts as saveWrite but flash is required and savedAtMs may carry the original save time so ageing catch-up applies from then.",
    request: saveMetaRequest.extend({
      flashSize: z.number().int().min(1).max(MAX_PART_SIZE),
      savedAtMs: z.number().int().min(0).optional(),
    }),
    response: beginResponse,
    async handler(ctx, args) {
      requireOwner(ctx);
      const meta: SaveMeta = { ...args, savedAtMs: args.savedAtMs ?? null };
      return beginUpload(ctx, "save-import", meta, partsForSave(meta));
    },
  }),

  saveImportChunk: defineAction({
    description: "Uploads one 512 KiB base64 chunk of an imported save part.",
    request: chunkRequest,
    response: chunkResponse,
    async handler(ctx, args) {
      requireOwner(ctx);
      const upload = await loadUpload(ctx, args.uploadId, "save-import");
      const meta = JSON.parse(upload.meta) as SaveMeta;
      return putChunk(ctx, args.uploadId, "save-import", args.part, args.index, args.dataBase64, partsForSave(meta));
    },
  }),

  saveImportCommit: defineAction({
    description: "Finishes a save import, replacing the save slot.",
    request: z.object({ uploadId: z.string().min(1) }),
    response: z.object({ save: saveInfo }),
    async handler(ctx, args) {
      requireOwner(ctx);
      return { save: await commitSave(ctx, args.uploadId, "save-import") };
    },
  }),

  saveRead: defineAction({
    description:
      "Returns the save slot with signed chunk URLs per part and the elapsed real-time gap since it was saved (capped value included) for clock fast-forward on reopen.",
    request: z.object({}),
    response: z.object({
      save: saveInfo.nullable(),
      gapSeconds: z.number(),
      cappedGapSeconds: z.number(),
      gapCapSeconds: z.number(),
      serverNowMs: z.number(),
      parts: z.object({
        flash: z.array(chunkRef),
        ram: z.array(chunkRef),
        session: z.array(chunkRef),
      }),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      return loadSaveRead(ctx);
    },
  }),

  saveDelete: defineAction({
    description:
      "Deletes the save slot, keeping the stored ROM; the deleted save moves to the recoverable backup slot (restoreSaveBackup brings it back).",
    request: z.object({}),
    response: z.object({ ok: z.literal(true), hadSave: z.boolean() }),
    async handler(ctx): Promise<{ ok: true; hadSave: boolean }> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [saveRow, saveChunks, backupChunks] = await Promise.all([
        loadSave(ctx),
        db.select().from(schema.saveChunks),
        loadBackupChunks(ctx),
      ]);
      const statements: BatchItem<"sqlite">[] = [];
      if (saveRow) {
        statements.push(...snapshotSaveStatements(db, saveRow, saveChunks, Date.now()));
      }
      statements.push(db.delete(schema.saveChunks), db.delete(schema.saveState));
      await runBatch(db, statements);
      const stillReferenced = saveRow
        ? saveChunks.map((c) => c.blobKey)
        : backupChunks.map((c) => c.blobKey);
      await deleteBlobs(
        ctx,
        unreferencedKeys(backupChunks.map((c) => c.blobKey), stillReferenced),
      );
      ctx.invalidateQueries();
      return { ok: true, hadSave: saveRow !== null };
    },
  }),

  restoreSaveBackup: defineAction({
    description:
      "Swaps the current save slot with the recoverable backup slot (the previous save, snapshotted before every commit or delete), so restoring is itself reversible. Returns the now-current save.",
    request: z.object({}),
    response: z.object({ save: saveInfo }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const [backup, backupChunks, saveRow, saveChunks] = await Promise.all([
        loadSaveBackup(ctx),
        loadBackupChunks(ctx),
        loadSave(ctx),
        db.select().from(schema.saveChunks),
      ]);
      if (!backup) throw new Error("There is no backup save to restore.");
      for (const part of ["flash", "ram", "session"] as const) {
        const size =
          part === "flash"
            ? backup.save.flashSize
            : part === "ram"
              ? backup.save.ramSize
              : backup.save.sessionSize;
        const total = backupChunks
          .filter((c) => c.part === part)
          .reduce((sum, c) => sum + c.size, 0);
        if (total !== size) {
          throw new Error(`Backup save part ${part} is incomplete (${total} of ${size} bytes).`);
        }
      }
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.saveChunks),
        db.delete(schema.backupChunks).where(eq(schema.backupChunks.slot, "save")),
        db.delete(schema.saveState),
        db.insert(schema.saveState).values({ id: 1, ...backup.save }),
        ...backupChunks.map((chunk) =>
          db.insert(schema.saveChunks).values({
            part: chunk.part,
            idx: chunk.idx,
            blobKey: chunk.blobKey,
            size: chunk.size,
          }),
        ),
      ];
      if (saveRow) {
        statements.push(...snapshotSaveStatements(db, saveRow, saveChunks, Date.now()));
      } else {
        statements.push(
          db.delete(schema.settings).where(eq(schema.settings.key, "saveBackup")),
        );
      }
      await runBatch(db, statements);
      ctx.invalidateQueries();
      return { save: backup.save };
    },
  }),

  uploadsCleanup: defineAction({
    description:
      "Deletes staged chunked uploads older than a day (abandoned begins, lost responses) and reports how many were removed; live ROM/save blobs are never touched.",
    request: z.object({}),
    response: z.object({ ok: z.literal(true), removed: z.number() }),
    async handler(ctx): Promise<{ ok: true; removed: number }> {
      requireOwner(ctx);
      const removed = await cleanupStaleUploads(ctx);
      if (removed > 0) ctx.invalidateQueries();
      return { ok: true, removed };
    },
  }),

  saveExport: defineAction({
    description:
      "Exports the save slot manifest for the agent: format, device, part sizes, save time, and signed chunk URLs; saveExportChunk returns the same chunk URLs one at a time.",
    request: z.object({}),
    response: z.object({
      format: z.string(),
      save: saveInfo.nullable(),
      chunkSize: z.number(),
      parts: z.array(
        z.object({ part: z.string(), size: z.number(), chunks: z.array(chunkRef) }),
      ),
    }),
    async handler(ctx) {
      requireOwner(ctx);
      const saveRow = await loadSave(ctx);
      if (!saveRow) return { format: "tamaemu-save/1", save: null, chunkSize: CHUNK_SIZE, parts: [] };
      const db = ctx.db<typeof schema>();
      const chunks = await db.select().from(schema.saveChunks).orderBy(asc(schema.saveChunks.idx));
      const sizes: Record<string, number> = {
        flash: saveRow.flashSize,
        ram: saveRow.ramSize,
        session: saveRow.sessionSize,
      };
      const parts = await Promise.all(
        ["flash", "ram", "session"].map(async (part) => ({
          part,
          size: sizes[part] ?? 0,
          chunks: await chunkRefs(ctx, chunks.filter((c) => c.part === part)),
        })),
      );
      return { format: "tamaemu-save/1", save: toSaveInfo(saveRow), chunkSize: CHUNK_SIZE, parts };
    },
  }),

  saveExportChunk: defineAction({
    description: "Returns a signed URL for one save part chunk for agent-side export.",
    request: z.object({
      part: z.enum(["flash", "ram", "session"]),
      index: z.number().int().min(0).max(64),
    }),
    response: z.object({
      part: z.string(),
      index: z.number(),
      size: z.number(),
      url: z.string(),
    }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.saveChunks);
      const chunk = rows.find((r) => r.part === args.part && r.idx === args.index);
      if (!chunk) throw new Error("No save chunk at that part/index; is a save stored?");
      return {
        part: chunk.part,
        index: chunk.idx,
        size: chunk.size,
        url: await ctx.blobs.getUrl(chunk.blobKey),
      };
    },
  }),

  uploadAbort: defineAction({
    description: "Abandons a chunked upload and deletes its staged chunks.",
    request: z.object({ uploadId: z.string().min(1) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      const upload = await loadUploadRow(ctx, args.uploadId);
      // A committed upload's chunks are the live ROM/save; aborting it
      // must never delete them.
      if (upload && !upload.kind.startsWith("committed:")) {
        const chunks = await db
          .select()
          .from(schema.uploadChunks)
          .where(eq(schema.uploadChunks.uploadId, args.uploadId));
        await runBatch(db, [
          db.delete(schema.uploadChunks).where(eq(schema.uploadChunks.uploadId, args.uploadId)),
          db.delete(schema.uploads).where(eq(schema.uploads.id, args.uploadId)),
        ]);
        await deleteBlobs(ctx, chunks.map((c) => c.blobKey));
      }
      return { ok: true };
    },
  }),
} satisfies ActionsModule;

async function commitSave(
  ctx: Ctx,
  uploadId: string,
  kind: "save" | "save-import",
): Promise<z.infer<typeof saveInfo>> {
  const done = await committedResult<{ save: z.infer<typeof saveInfo> }>(ctx, uploadId, kind);
  if (done) return done.save;
  const upload = await loadUpload(ctx, uploadId, kind);
  const meta = JSON.parse(upload.meta) as SaveMeta;
  const byPart = await verifiedChunks(ctx, uploadId, partsForSave(meta));
  const db = ctx.db<typeof schema>();
  const [old, oldChunks, backupChunks] = await Promise.all([
    loadSave(ctx),
    db.select().from(schema.saveChunks),
    loadBackupChunks(ctx),
  ]);

  // flashSize 0 on a normal save write means "flash unchanged, keep stored".
  const keepFlash = kind === "save" && meta.flashSize === 0 && old !== null && old.flashSize > 0;
  const keptFlashChunks = keepFlash ? oldChunks.filter((c) => c.part === "flash") : [];
  const newChunks: { part: string; idx: number; blobKey: string; size: number }[] = [
    ...keptFlashChunks.map((c) => ({ part: "flash", idx: c.idx, blobKey: c.blobKey, size: c.size })),
  ];
  for (const part of ["flash", "ram", "session"] as const) {
    if (part === "flash" && keepFlash) continue;
    for (const chunk of byPart.get(part) ?? []) {
      newChunks.push({ part, idx: chunk.idx, blobKey: chunk.blobKey, size: chunk.size });
    }
  }

  const savedAtMs = meta.savedAtMs ?? Date.now();
  const save = toSaveInfo({
    id: 1,
    device: meta.device,
    romSha256: meta.romSha256,
    flashSize: keepFlash && old ? old.flashSize : meta.flashSize,
    ramSize: meta.ramSize,
    sessionSize: meta.sessionSize,
    emuRtcSeconds: meta.emuRtcSeconds,
    gapAppliedSeconds: meta.gapAppliedSeconds,
    savedAtMs,
  });

  // One atomic batch: previous save snapshotted to the backup slot, new
  // save in, upload marked committed. A failure anywhere leaves the old
  // save fully intact; old blobs are deleted only after the batch lands
  // and only when neither the new save nor the backup references them.
  const statements: BatchItem<"sqlite">[] = [];
  if (old) statements.push(...snapshotSaveStatements(db, old, oldChunks, Date.now()));
  statements.push(
    db.delete(schema.saveChunks),
    db.delete(schema.saveState),
    db.insert(schema.saveState).values({ id: 1, ...save }),
    ...newChunks.map((chunk) => db.insert(schema.saveChunks).values(chunk)),
    ...commitMarkerStatements(db, uploadId, kind, { save }),
  );
  await runBatch(db, statements);
  const stillReferenced = [
    ...newChunks.map((c) => c.blobKey),
    ...(old ? oldChunks.map((c) => c.blobKey) : backupChunks.map((c) => c.blobKey)),
  ];
  await deleteBlobs(
    ctx,
    unreferencedKeys(backupChunks.map((c) => c.blobKey), stillReferenced),
  );
  ctx.invalidateQueries();
  return save;
}
