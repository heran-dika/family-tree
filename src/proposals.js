// Mesin proposal: pembuatan, keputusan, pembatalan, kedaluwarsa, dan penandaan "perlu diajukan ulang".
// Status: pending -> approved | rejected | cancelled | expired | stale. Semua status selain pending final.
// Setiap perubahan status dan catatan audit-nya ditulis dalam satu db.batch() (atomik).
// Modul ini TIDAK menerapkan isi usulan ke data orang/relasi; itu langkah terpisah per jenis usulan.

import { forTree, getMembership } from './db.js';
import { can, canDecideProposal } from './permissions.js';
import { auditStmt, newId, sqlTime } from './audit.js';

export const EXPIRY_DAYS = 30; // U5 di PRD: usulan, belum dikonfirmasi
export const MAX_REASON = 300;
export const MAX_SOURCE_NOTE = 500;
export const MAX_PENDING_PER_PROPOSER = 30; // [Menebak] pagar supaya rantai tidak jadi spam antrean Owner
export const KINDS = [
  'person_edit',
  'person_create',
  'partnership',
  'parent_child',
  'archive',
  'archive_restore',
  'merge',
  'unmerge',
];

const fail = (code) => ({ ok: false, code });
const chars = (s) => [...s].length; // hitung karakter, sama dengan length() di SQLite
const notPending = (status) => fail(status === 'expired' ? 'expired' : 'not_pending');

const AUDIT_COLS =
  'INSERT INTO audit_events (id, tree_id, actor_id, action, target_type, target_id, before_json, after_json, approval_note)';
const SYS_AUDIT = (action) =>
  `${AUDIT_COLS} SELECT lower(hex(randomblob(16))), tree_id, NULL, '${action}', 'proposal', id, NULL, NULL, NULL FROM proposals WHERE`;

export function cleanReason(reason) {
  const v = typeof reason === 'string' ? reason.trim() : '';
  if (!v) return fail('reason_required');
  if (chars(v) > MAX_REASON) return fail('reason_too_long');
  return { ok: true, value: v };
}

// Aturan keputusan murni (tanpa database). Urutan: izin, status, pengaju sendiri, alasan tolak.
export function checkDecision({ role, deciderId, proposerId, status, action, reason }) {
  if (!can(role, 'proposal.decide')) return fail('forbidden');
  if (status !== 'pending') return notPending(status);
  if (!canDecideProposal({ role, deciderId, proposerId })) return fail('self_approval');
  if (action === 'reject') {
    const r = cleanReason(reason);
    return r.ok ? { ok: true, reason: r.value } : r;
  }
  return { ok: true, reason: null };
}

// Id orang yang dirujuk usulan (hanya field id; isi usulan divalidasi penuh saat diterapkan).
const refIds = (kind, after) => {
  const o = after ?? {};
  const ids = kind === 'parent_child' ? [o.parent_id, o.child_id] : kind === 'partnership' ? [o.person_a, o.person_b] : [];
  return [...new Set(ids.filter((x) => typeof x === 'string' && x))];
};
const makesPerson = (kind, after) => kind === 'person_create' || ((kind === 'parent_child' || kind === 'partnership') && after?.new_person != null);

// Usulan yang membuat orang baru mendapat id orang itu SEKARANG (new_person_id), bukan saat disetujui. Dengan begitu
// usulan lain dari pengaju yang sama bisa merujuk kartu yang masih menunggu: itu menjadi dependensi (proposal_deps).
// Rujukan ke id yang tidak dikenal sengaja tidak ditolak di sini (penerapan menolaknya dengan person_not_found).
export async function createProposal(
  db,
  { treeId, proposerId, kind, targetPersonId = null, before = null, after, sourceNote = null, now = new Date() }
) {
  const m = await getMembership(db, treeId, proposerId);
  if (!m || !can(m.role, 'person.propose')) return fail('forbidden');
  if (!KINDS.includes(kind)) return fail('bad_kind');
  if (after === null || typeof after !== 'object') return fail('after_required');
  if (sourceNote !== null && chars(sourceNote) > MAX_SOURCE_NOTE) return fail('note_too_long');
  const t = forTree(db, treeId);
  if (targetPersonId && !(await t.first('SELECT id FROM people WHERE tree_id = ?1 AND id = ?2', [targetPersonId]))) {
    return fail('target_not_found');
  }
  const nowSql = sqlTime(now);
  const pend = await t.first(
    "SELECT COUNT(*) AS n FROM proposals WHERE tree_id = ?1 AND proposer_id = ?2 AND status = 'pending' AND expires_at > ?3",
    [proposerId, nowSql]
  );
  if (pend.n >= MAX_PENDING_PER_PROPOSER) return fail('too_many_pending');

  // dependensi: id yang belum ada di people tetapi dibuat oleh usulan menunggu milik pengaju yang sama
  const deps = [];
  for (const rid of refIds(kind, after)) {
    if (await t.first('SELECT id FROM people WHERE tree_id = ?1 AND id = ?2', [rid])) continue;
    const parent = await t.first(
      "SELECT id FROM proposals WHERE tree_id = ?1 AND new_person_id = ?2 AND proposer_id = ?3 AND status = 'pending' AND expires_at > ?4",
      [rid, proposerId, nowSql]
    );
    if (parent) deps.push(parent.id);
  }
  const id = newId();
  const newPersonId = makesPerson(kind, after) ? newId() : null;
  const expiresAt = sqlTime(new Date(now.getTime() + EXPIRY_DAYS * 86400000));
  // Induk harus masih pending TEPAT saat usulan ini masuk; bila induk baru saja ditutup (balapan), usulan tidak dibuat.
  const ph = deps.map((_, i) => `?${i + 11}`).join(', ');
  const parentsOk = deps.length ? `(SELECT COUNT(*) FROM proposals WHERE tree_id = ?1 AND status = 'pending' AND id IN (${ph})) = ${deps.length}` : '1 = 1';
  const res = await db.batch([
    t.stmt(
      `INSERT INTO proposals (id, tree_id, kind, target_person_id, before_json, after_json, source_note, proposer_id, expires_at, new_person_id) SELECT ?2, ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10 WHERE ${parentsOk}`,
      [id, kind, targetPersonId, before === null ? null : JSON.stringify(before), JSON.stringify(after), sourceNote, proposerId, expiresAt, newPersonId, ...deps]
    ),
    ...deps.map((d) => t.stmt('INSERT INTO proposal_deps (tree_id, proposal_id, depends_on_id) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM proposals WHERE tree_id = ?1 AND id = ?2)', [id, d])),
    t.stmt(
      `${AUDIT_COLS} SELECT ?2, ?1, ?3, 'proposal.create', 'proposal', ?2, NULL, ?4, NULL WHERE EXISTS (SELECT 1 FROM proposals WHERE tree_id = ?1 AND id = ?2)`,
      [id, proposerId, JSON.stringify({ kind, targetPersonId, dependsOn: deps })]
    ),
  ]);
  if (res[0].meta.changes !== 1) return fail('parent_not_pending');
  return { ok: true, id, expiresAt, newPersonId, dependsOn: deps };
}

// Turunan (transitif) dari usulan-usulan yang cocok dengan `seed` (SQL yang mengembalikan kolom id, memakai ?1 dan parameter sesudahnya).
const DESC = (seed) =>
  `WITH RECURSIVE d(id) AS (SELECT x.proposal_id FROM proposal_deps x WHERE x.tree_id = ?1 AND x.depends_on_id IN (${seed}) UNION SELECT x.proposal_id FROM proposal_deps x JOIN d ON x.depends_on_id = d.id WHERE x.tree_id = ?1)`;

// Kedaluwarsa dijalankan "malas": dipanggil sebelum membaca daftar atau memutuskan. Tanpa Cron.
// Turunan usulan yang kedaluwarsa ikut kedaluwarsa (kartu di belakang kartu yang mati tidak boleh tersisa). Urutan: turunan dulu, lalu induk.
export async function expireDue(db, treeId, now = new Date()) {
  const t = forTree(db, treeId);
  const due = "SELECT id FROM proposals WHERE tree_id = ?1 AND status = 'pending' AND expires_at <= ?2";
  const cond = "tree_id = ?1 AND status = 'pending' AND expires_at <= ?2";
  const dcond = "tree_id = ?1 AND status = 'pending' AND id IN (SELECT id FROM d)";
  const res = await db.batch([
    t.stmt(`${DESC(due)} ${SYS_AUDIT('proposal.expire')} ${dcond}`, [sqlTime(now)]),
    t.stmt(`${DESC(due)} UPDATE proposals SET status = 'expired' WHERE ${dcond}`, [sqlTime(now)]),
    t.stmt(`${SYS_AUDIT('proposal.expire')} ${cond}`, [sqlTime(now)]),
    t.stmt(`UPDATE proposals SET status = 'expired' WHERE ${cond}`, [sqlTime(now)]),
  ]);
  return res[1].meta.changes + res[3].meta.changes;
}

// Panggil saat data orang berubah (mis. setelah usulan lain disetujui atau Admin mengubah langsung).
// Usulan pending lain yang menyasar orang itu menjadi "stale" (Perlu diajukan ulang).
export async function markStale(db, treeId, personId, exceptProposalId = null) {
  const t = forTree(db, treeId);
  const cond = "tree_id = ?1 AND status = 'pending' AND target_person_id = ?2 AND id <> ?3";
  const args = [personId, exceptProposalId ?? ''];
  const res = await db.batch([
    t.stmt(`${SYS_AUDIT('proposal.stale')} ${cond}`, args),
    t.stmt(`UPDATE proposals SET status = 'stale' WHERE ${cond}`, args),
  ]);
  return res[1].meta.changes;
}

// Pernyataan penutupan proposal (UPDATE status + audit). Dipisah supaya bisa digabung ke batch lain
// (mis. penerapan usulan). Audit hanya masuk bila pembaruan ini yang benar-benar menutup proposal.
// `rev` (opsional): bila diberikan, penutupan hanya berhasil bila usulan belum diedit pengaju sejak dibaca (kunci versi).
const revSql = (rev) => (Number.isInteger(rev) ? ` AND rev = ${rev}` : '');
export function closeStmts(t, { proposalId, actorId, status, action, reason, now, rev }) {
  const at = sqlTime(now);
  return [
    t.stmt(
      `UPDATE proposals SET status = ?2, decided_by = ?3, decided_at = ?4, rejection_reason = ?5 WHERE tree_id = ?1 AND id = ?6 AND status = 'pending'${revSql(rev)}`,
      [status, actorId, at, status === 'rejected' ? reason : null, proposalId]
    ),
    t.stmt(
      `${AUDIT_COLS} SELECT lower(hex(randomblob(16))), tree_id, ?2, ?3, 'proposal', id, before_json, after_json, ?4 FROM proposals WHERE tree_id = ?1 AND id = ?5 AND status = ?6 AND decided_by = ?2 AND decided_at = ?7`,
      [actorId, action, reason, proposalId, status, at]
    ),
  ];
}

// Menolak atau membatalkan usulan menutup SEMUA turunannya yang masih pending dalam batch yang sama (satu entri audit per usulan).
// Pernyataan turunan dijaga "induk masih pending" dan dijalankan SEBELUM penutupan induk; penutupan induk tetap yang terakhir.
// Menyetujui tidak pernah cascade.
function cascadeStmts(t, { proposalId, actorId, status, action, now, rev }) {
  const at = sqlTime(now);
  const why = status === 'rejected' ? 'Usulan induk ditolak' : status === 'cancelled' ? 'Usulan induk dibatalkan' : null;
  const seed = '?2';
  const live = `EXISTS (SELECT 1 FROM proposals WHERE tree_id = ?1 AND id = ?2 AND status = 'pending'${revSql(rev)})`;
  const dcond = `tree_id = ?1 AND status = 'pending' AND id IN (SELECT id FROM d) AND ${live}`;
  return [
    t.stmt(
      `${DESC(seed)} ${AUDIT_COLS} SELECT lower(hex(randomblob(16))), tree_id, ?3, ?4, 'proposal', id, before_json, after_json, ?5 FROM proposals WHERE ${dcond}`,
      [proposalId, actorId, action, why ?? `cascade:${proposalId}`]
    ),
    t.stmt(
      `${DESC(seed)} UPDATE proposals SET status = ?3, decided_by = ?4, decided_at = ?5, rejection_reason = ?6 WHERE ${dcond}`,
      [proposalId, status, actorId, at, status === 'rejected' ? why : null]
    ),
  ];
}

async function closePending(db, t, args, { cascade = false } = {}) {
  const pre = cascade ? cascadeStmts(t, args) : [];
  const res = await db.batch([...pre, ...closeStmts(t, args)]);
  if (res[pre.length].meta.changes !== 1) return fail('not_pending');
  const n = cascade ? res[1].meta.changes : 0;
  return { ok: true, status: args.status, ...(n ? { cascaded: n } : {}) };
}

// Jumlah kartu menunggu di belakang sebuah usulan (untuk peringatan "N kartu ikut ditolak/dibatalkan").
export async function countDescendants(db, treeId, proposalId) {
  const t = forTree(db, treeId);
  const r = await t.first(
    `${DESC('?2')} SELECT COUNT(*) AS n FROM proposals WHERE tree_id = ?1 AND status = 'pending' AND id IN (SELECT id FROM d)`,
    [proposalId]
  );
  return r.n;
}

export async function decideProposal(db, { treeId, proposalId, deciderId, action, reason = null, rev, now = new Date() }) {
  if (action !== 'approve' && action !== 'reject') return fail('bad_action');
  const m = await getMembership(db, treeId, deciderId);
  if (!m) return fail('forbidden');
  const t = forTree(db, treeId);
  await expireDue(db, treeId, now);
  const p = await t.first(Number.isInteger(rev) ? 'SELECT status, proposer_id, rev FROM proposals WHERE tree_id = ?1 AND id = ?2' : 'SELECT status, proposer_id FROM proposals WHERE tree_id = ?1 AND id = ?2', [proposalId]);
  if (!p) return fail('not_found');
  const v = checkDecision({ role: m.role, deciderId, proposerId: p.proposer_id, status: p.status, action, reason });
  if (!v.ok) return v;
  if (Number.isInteger(rev) && p.rev !== rev) return fail('proposal_changed');
  return closePending(db, t, {
    proposalId,
    actorId: deciderId,
    status: action === 'approve' ? 'approved' : 'rejected',
    action: `proposal.${action}`,
    reason: v.reason,
    now,
    rev,
  }, { cascade: action === 'reject' });
}

export async function cancelProposal(db, { treeId, proposalId, actorId, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m || !can(m.role, 'person.propose')) return fail('forbidden');
  const t = forTree(db, treeId);
  await expireDue(db, treeId, now);
  const p = await t.first('SELECT status, proposer_id FROM proposals WHERE tree_id = ?1 AND id = ?2', [proposalId]);
  if (!p) return fail('not_found');
  if (p.proposer_id !== actorId) return fail('forbidden');
  if (p.status !== 'pending') return notPending(p.status);
  return closePending(db, t, { proposalId, actorId, status: 'cancelled', action: 'proposal.cancel', reason: null, now }, { cascade: true });
}
