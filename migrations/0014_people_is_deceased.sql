-- Menandai orang meninggal walau tahun wafat belum diketahui (kartu 🪦). Sudah diterapkan di D1.
ALTER TABLE people ADD COLUMN is_deceased INTEGER NOT NULL DEFAULT 0 CHECK (is_deceased IN (0, 1));
-- Orang yang sudah punya data wafat dianggap meninggal.
UPDATE people SET is_deceased = 1 WHERE death_precision <> 'unknown' OR death_date IS NOT NULL;
