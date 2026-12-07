-- Kunci versi usulan (PRD v1.7 D10). SUDAH diterapkan langsung di D1 produksi (diverifikasi 7 Desember 2026 lewat pragma_table_info).
-- File ini hanya catatan repo. Jangan dijalankan ulang di D1 produksi: SQLite tidak punya ADD COLUMN IF NOT EXISTS.
ALTER TABLE proposals ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
