-- Usulan berantai (Contributor boleh meneruskan kartu di belakang kartu yang masih menunggu persetujuan).
-- new_person_id: id orang yang akan dibuat oleh usulan ini (dibuat saat usulan diajukan, dipakai saat disetujui).
-- proposal_deps: usulan ini merujuk orang yang baru ada bila usulan induk disetujui. Banyak induk boleh (mis. relasi antara dua kartu menunggu).
ALTER TABLE proposals ADD COLUMN new_person_id TEXT;
CREATE TABLE IF NOT EXISTS proposal_deps (
  tree_id TEXT NOT NULL REFERENCES family_trees(id),
  proposal_id TEXT NOT NULL REFERENCES proposals(id),
  depends_on_id TEXT NOT NULL REFERENCES proposals(id),
  PRIMARY KEY (proposal_id, depends_on_id),
  CHECK (proposal_id <> depends_on_id)
);
CREATE INDEX IF NOT EXISTS idx_deps_parent ON proposal_deps (tree_id, depends_on_id);
CREATE INDEX IF NOT EXISTS idx_proposals_newperson ON proposals (tree_id, new_person_id) WHERE new_person_id IS NOT NULL;
