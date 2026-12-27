DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE rom (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  device TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  chunk_count INTEGER NOT NULL,
  stored_at_ms INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE rom_chunks (
  idx INTEGER PRIMARY KEY,
  blob_key TEXT NOT NULL,
  size INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE save_state (
  id INTEGER PRIMARY KEY,
  device TEXT NOT NULL,
  rom_sha256 TEXT NOT NULL,
  flash_size INTEGER NOT NULL,
  ram_size INTEGER NOT NULL,
  session_size INTEGER NOT NULL,
  emu_rtc_seconds REAL NOT NULL,
  gap_applied_seconds INTEGER NOT NULL,
  saved_at_ms INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE save_chunks (
  part TEXT NOT NULL,
  idx INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (part, idx)
);
--> statement-breakpoint
CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  meta TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE upload_chunks (
  upload_id TEXT NOT NULL,
  part TEXT NOT NULL,
  idx INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part, idx)
);
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
