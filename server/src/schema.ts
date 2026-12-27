import { integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One stored ROM (bring-your-own; nothing is bundled). Bytes live in blobs,
// one blob per upload chunk; rows here only carry metadata and chunk keys.
export const rom = sqliteTable("rom", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  device: text("device").notNull(),
  size: integer("size").notNull(),
  sha256: text("sha256").notNull(),
  chunkCount: integer("chunk_count").notNull(),
  storedAtMs: integer("stored_at_ms").notNull(),
});

export const romChunks = sqliteTable("rom_chunks", {
  idx: integer("idx").primaryKey(),
  blobKey: text("blob_key").notNull(),
  size: integer("size").notNull(),
});

// One save slot for the stored ROM: flash (mutated ROM image), A0RAM, and
// the core session snapshot, each chunked into blobs like the ROM.
export const saveState = sqliteTable("save_state", {
  id: integer("id").primaryKey(),
  device: text("device").notNull(),
  romSha256: text("rom_sha256").notNull(),
  flashSize: integer("flash_size").notNull(),
  ramSize: integer("ram_size").notNull(),
  sessionSize: integer("session_size").notNull(),
  emuRtcSeconds: real("emu_rtc_seconds").notNull(),
  gapAppliedSeconds: integer("gap_applied_seconds").notNull(),
  savedAtMs: integer("saved_at_ms").notNull(),
});

export const saveChunks = sqliteTable("save_chunks", {
  part: text("part").notNull(),
  idx: integer("idx").notNull(),
  blobKey: text("blob_key").notNull(),
  size: integer("size").notNull(),
}, (t) => [primaryKey({ columns: [t.part, t.idx] })]);

// Chunked-upload staging. Chunks are written straight to blobs under
// upload-scoped keys; commit re-points the rom/save chunk rows at them.
export const uploads = sqliteTable("uploads", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  meta: text("meta").notNull(),
  createdAtMs: integer("created_at_ms").notNull(),
});

export const uploadChunks = sqliteTable("upload_chunks", {
  uploadId: text("upload_id").notNull(),
  part: text("part").notNull(),
  idx: integer("idx").notNull(),
  blobKey: text("blob_key").notNull(),
  size: integer("size").notNull(),
}, (t) => [primaryKey({ columns: [t.uploadId, t.part, t.idx] })]);

// Previous save slot, snapshotted (chunk rows only, blobs shared) before
// every save commit/delete so a bad write or accidental delete is
// recoverable. Meta lives in settings under "saveBackup".
export const backupChunks = sqliteTable("backup_chunks", {
  slot: text("slot").notNull(),
  part: text("part").notNull(),
  idx: integer("idx").notNull(),
  blobKey: text("blob_key").notNull(),
  size: integer("size").notNull(),
}, (t) => [primaryKey({ columns: [t.slot, t.part, t.idx] })]);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
