CREATE TABLE backup_chunks (
  slot TEXT NOT NULL,
  part TEXT NOT NULL,
  idx INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (slot, part, idx)
);
