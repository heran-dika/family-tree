-- Waktu terakhir anggota membuka pohon, dan nomor revisi usulan (naik tiap diedit pengaju). Sudah diterapkan di D1.
ALTER TABLE memberships ADD COLUMN last_seen_at TEXT;
ALTER TABLE proposals ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
