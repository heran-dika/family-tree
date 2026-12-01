// Angka tugas per pohon untuk pemindah pohon dan Home (PRD P0-10). Satu query untuk semua pohon akun ini.
//   Owner/Admin : usulan menunggu milik ORANG LAIN + permintaan bergabung menunggu (yang bisa mereka putuskan)
//   Contributor : usulan menunggu miliknya sendiri
//   Viewer      : 0
// Usulan yang sudah lewat batas waktu tidak dihitung (kedaluwarsa dijalankan malas, jadi barisnya bisa masih 'pending').
// Isinya hanya angka: tidak membocorkan nilai profil.
import { sqlTime } from './audit.js';

export async function taskCounts(db, accountId, now = new Date()) {
  const { results } = await db
    .prepare(
      `SELECT m.tree_id AS tree_id,
        CASE
          WHEN m.role IN ('owner', 'admin') THEN
            (SELECT COUNT(*) FROM proposals p WHERE p.tree_id = m.tree_id AND p.status = 'pending' AND p.expires_at > ?2 AND p.proposer_id <> ?1)
            + (SELECT COUNT(*) FROM join_requests j WHERE j.tree_id = m.tree_id AND j.status = 'pending')
          WHEN m.role = 'contributor' THEN
            (SELECT COUNT(*) FROM proposals p WHERE p.tree_id = m.tree_id AND p.status = 'pending' AND p.expires_at > ?2 AND p.proposer_id = ?1)
          ELSE 0
        END AS n
       FROM memberships m WHERE m.account_id = ?1 AND m.status = 'active'`
    )
    .bind(accountId ?? '', sqlTime(now))
    .all();
  return new Map(results.map((r) => [r.tree_id, r.n]));
}
