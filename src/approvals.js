// Alur usulan untuk API: ajukan perubahan, daftar usulan (dengan privasi), setujui, tolak, batal, dan "setujui satu rantai".
// Mesin dasarnya ada di proposals.js (status, cascade) dan apply.js (menerapkan isi usulan).
//   - Contributor (atau Owner/Admin bila perubahan butuh pihak kedua) mengajukan lewat submitChange.
//   - Contributor hanya melihat usulannya sendiri; Owner/Admin melihat semua. Viewer tidak melihat apa pun.
//   - Tanggal di before/after disamarkan lewat redactSnapshot (V2) menurut peran PEMBACA, bukan pengaju.

import { forTree, getMembership } from './db.js';
import { can } from './permissions.js';
import { approveAndApply, validateAfter } from './apply.js';
import { cancelProposal, createProposal, decideProposal, expireDue } from './proposals.js';
import { redactSnapshot } from './privacy.js';
import { viewerOf } from './trees.js';
import { newId, sqlTime } from './audit.js';

export const HISTORY_LIMIT = 100;
const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
const PERSON_FIELDS = ['display_name', 'gender', 'confirmation', 'source_note', 'birth_date', 'birth_precision', 'death_date', 'death_precision'];

// Nilai "sebelum" untuk usulan edit/arsip, dari baris orang saat ini (nilai MENTAH; disamarkan saat dibaca di listProposals).
async function beforeOf(db, treeId, kind, targetPersonId, after) {
  if (kind !== 'person_edit' && kind !== 'archive') return { ok: true, before: null, target: null };
  if (typeof targetPersonId !== 'string' || !targetPersonId) return fail('target_not_found');
  const row = await forTree(db, treeId).first('SELECT * FROM people WHERE tree_id = ?1 AND id = ?2', [targetPersonId]);
  if (!row) return fail('target_not_found');
  if (row.archived_at != null) return fail('target_archived');
  const before = kind === 'person_edit' ? Object.fromEntries(Object.keys(after).filter((k) => PERSON_FIELDS.includes(k)).map((k) => [k, row[k] ?? null])) : { display_name: row.display_name };
  return { ok: true, before, target: targetPersonId };
}

// Ajukan perubahan. Isi divalidasi bentuknya dulu supaya pengaju langsung dapat galat yang jelas.
export async function submitChange(db, { treeId, actorId, kind, targetPersonId = null, after, sourceNote = null, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m || !can(m.role, 'person.propose')) return fail('forbidden');
  const v = validateAfter(kind, after);
  if (!v.ok) return v;
  const b = await beforeOf(db, treeId, kind, targetPersonId, after);
  if (!b.ok) return b;
  const r = await createProposal(db, { treeId, proposerId: actorId, kind, targetPersonId: b.target, before: b.before, after, sourceNote, now });
  return r.ok ? { ok: true, status: 'pending', proposalId: r.id, newPersonId: r.newPersonId, dependsOn: r.dependsOn, expiresAt: r.expiresAt, rev: 1 } : r;
}

// ---- edit usulan oleh pengaju ----
// Boleh: isi kartu (nama, tanggal, jenis kelamin, catatan), jenis dan peran relasi, status dan tahun pasangan.
// TIDAK boleh: mengganti siapa orang tua/anak/pasangannya atau aksinya. Itu mengubah dependensi, jadi batalkan lalu ajukan ulang.
// Id orang baru (new_person_id), dependensi, dan masa berlaku tidak berubah, jadi kartu di belakangnya tetap utuh.
const canon = (x) => JSON.stringify(x, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const parse0 = (x) => { try { return JSON.parse(x); } catch { return null; } };
export function sameEnds(kind, a, b) {
  if (!a || !b || a.action !== b.action) return false;
  const k = (o, keys) => canon(keys.map((x) => o[x] ?? null));
  if (kind === 'parent_child') {
    if (a.action !== 'create') return a.edge_id === b.edge_id;
    return k(a, ['parent_id', 'child_id']) === k(b, ['parent_id', 'child_id']) && (a.new_person != null) === (b.new_person != null);
  }
  if (kind === 'partnership') {
    if (a.action !== 'create') return a.partnership_id === b.partnership_id;
    return k(a, ['person_a', 'person_b']) === k(b, ['person_a', 'person_b']) && (a.new_person != null) === (b.new_person != null);
  }
  return true;
}

export async function editProposal(db, { treeId, proposalId, actorId, after, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m || !can(m.role, 'person.propose')) return fail('forbidden');
  await expireDue(db, treeId, now);
  const t = forTree(db, treeId);
  const q = await t.first('SELECT kind, status, proposer_id, after_json, target_person_id, rev FROM proposals WHERE tree_id = ?1 AND id = ?2', [proposalId]);
  if (!q) return fail('not_found');
  if (q.proposer_id !== actorId) return fail('forbidden');
  if (q.status !== 'pending') return fail(q.status === 'expired' ? 'expired' : 'not_pending');
  const v = validateAfter(q.kind, after);
  if (!v.ok) return v;
  const old = parse0(q.after_json);
  if (!sameEnds(q.kind, old, after)) return fail('ends_changed');
  if (canon(old) === canon(after)) return fail('no_change');
  const b = await beforeOf(db, treeId, q.kind, q.target_person_id, after);
  if (!b.ok) return b;
  // Atomik: hanya berlaku bila usulan masih pending dengan rev yang sama seperti yang dibaca di atas.
  // Penyetuju yang membawa rev lama akan ditolak (proposal_changed) oleh pagar di approveAndApply.
  const cond = "tree_id = ?1 AND id = ?2 AND status = 'pending' AND proposer_id = ?3 AND rev = ?4 AND expires_at > ?5";
  const args = [proposalId, actorId, q.rev, sqlTime(now)];
  const newAfter = JSON.stringify(after);
  const res = await db.batch([
    t.stmt(`INSERT INTO audit_events (id, tree_id, actor_id, action, target_type, target_id, before_json, after_json, approval_note) SELECT ?6, tree_id, ?3, 'proposal.edit', 'proposal', id, after_json, ?7, NULL FROM proposals WHERE ${cond}`, [...args, newId(), newAfter]),
    t.stmt(`UPDATE proposals SET after_json = ?6, before_json = ?7, rev = rev + 1 WHERE ${cond}`, [...args, newAfter, b.before === null ? null : JSON.stringify(b.before)]),
  ]);
  return res[1].meta.changes === 1 ? { ok: true, status: 'pending', rev: q.rev + 1 } : fail('not_pending');
}

// Menyamarkan satu snapshot tanggal. Presisi ikut direset bila tanggalnya hilang, supaya tidak membocorkan "ada tanggal lengkap".
function mask(snap, person, viewer, now) {
  if (!snap || typeof snap !== 'object') return snap;
  const r = redactSnapshot(snap, person, viewer, now);
  if (!r) return null;
  const out = { ...r.values };
  if (r.masked.includes('birth_date') && out.birth_date === null && 'birth_precision' in out) out.birth_precision = 'unknown';
  return out;
}
const parse = (s) => { try { return s == null ? null : JSON.parse(s); } catch { return null; } };

export async function listProposals(db, { treeId, actorId, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m || !can(m.role, 'person.propose')) return fail('forbidden');
  await expireDue(db, treeId, now);
  const t = forTree(db, treeId);
  const manager = can(m.role, 'proposal.decide');
  const own = manager ? '' : ' AND p.proposer_id = ?2';
  const own2 = manager ? [] : [actorId];
  const cols = 'p.*, a.display_name AS proposer_name, d.display_name AS decider_name';
  const from = 'FROM proposals p JOIN accounts a ON a.id = p.proposer_id LEFT JOIN accounts d ON d.id = p.decided_by';
  const pending = await t.all(`SELECT ${cols} ${from} WHERE p.tree_id = ?1 AND p.status = 'pending'${own} ORDER BY p.created_at, p.id`, own2);
  const history = await t.all(`SELECT ${cols} ${from} WHERE p.tree_id = ?1 AND p.status <> 'pending'${own} ORDER BY COALESCE(p.decided_at, p.created_at) DESC, p.id LIMIT ${HISTORY_LIMIT}`, own2);
  const rows = [...pending, ...history];

  const deps = await t.all('SELECT proposal_id, depends_on_id FROM proposal_deps WHERE tree_id = ?1');
  const parentsOf = new Map();
  const kidsOf = new Map();
  for (const d of deps) {
    (parentsOf.get(d.proposal_id) ?? parentsOf.set(d.proposal_id, []).get(d.proposal_id)).push(d.depends_on_id);
    (kidsOf.get(d.depends_on_id) ?? kidsOf.set(d.depends_on_id, []).get(d.depends_on_id)).push(d.proposal_id);
  }
  const live = new Set(pending.map((r) => r.id));
  const revOf = new Map(pending.map((r) => [r.id, r.rev]));
  const kidsSet = (id) => {
    const seen = new Set();
    const walk = (x) => { for (const k of kidsOf.get(x) ?? []) if (live.has(k) && !seen.has(k)) { seen.add(k); walk(k); } };
    walk(id);
    return seen;
  };

  // orang yang jadi sasaran usulan (untuk menentukan tingkat tanggal yang boleh dilihat pembaca)
  const targets = [...new Set(rows.map((r) => r.target_person_id).filter(Boolean))];
  const people = new Map();
  for (let i = 0; i < targets.length; i += 90) {
    const chunk = targets.slice(i, i + 90);
    for (const p of await t.all(`SELECT * FROM people WHERE tree_id = ?1 AND id IN (${chunk.map((_, j) => `?${j + 2}`).join(', ')})`, chunk)) people.set(p.id, p);
  }
  const viewer = await viewerOf(t, m.role, actorId);
  const items = rows.map((r) => {
    const after = parse(r.after_json);
    const before = parse(r.before_json);
    const target = r.target_person_id ? people.get(r.target_person_id) ?? null : null;
    let shownAfter = after;
    if ((r.kind === 'person_create' || r.kind === 'person_edit') && after) shownAfter = mask(after, target, viewer, now);
    else if (after?.new_person) shownAfter = { ...after, new_person: mask(after.new_person, null, viewer, now) };
    const kids = r.status === 'pending' ? kidsSet(r.id) : new Set();
    return {
      id: r.id, kind: r.kind, status: r.status, mine: r.proposer_id === actorId, rev: r.rev,
      proposerName: r.proposer_name || 'Anggota', decidedByName: r.decider_name || null,
      createdAt: r.created_at, expiresAt: r.expires_at, decidedAt: r.decided_at ?? null,
      rejectionReason: r.rejection_reason ?? null, sourceNote: r.source_note ?? null,
      targetPersonId: r.target_person_id ?? null, newPersonId: r.new_person_id ?? null,
      dependsOn: parentsOf.get(r.id) ?? [], descendants: kids.size,
      // untuk 'Setujui semua': rev SELURUH rantai (induk + turunan) yang dilihat pembaca; kirim apa adanya sebagai `revs`
      ...(kids.size ? { chain: Object.fromEntries([[r.id, r.rev], ...[...kids].map((k) => [k, revOf.get(k)])]) } : {}),
      before: target && before ? mask(before, target, viewer, now) : before, after: shownAfter,
    };
  });
  return { ok: true, proposals: items };
}

// Setujui satu usulan beserta SEMUA turunannya yang masih menunggu, berurutan (induk dulu). Bukan atomik antar usulan:
// bila satu gagal (mis. siklus), yang sudah disetujui tetap berlaku dan sisanya tetap menunggu; hasilnya melaporkan di mana berhenti.
export async function approveChain(db, { treeId, proposalId, deciderId, revs, now = new Date() }) {
  const m = await getMembership(db, treeId, deciderId);
  if (!m || !can(m.role, 'proposal.decide')) return fail('forbidden');
  await expireDue(db, treeId, now);
  const t = forTree(db, treeId);
  const root = await t.first('SELECT id, status FROM proposals WHERE tree_id = ?1 AND id = ?2', [proposalId]);
  if (!root) return fail('not_found');
  if (root.status !== 'pending') return fail(root.status === 'expired' ? 'expired' : 'not_pending');
  const deps = await t.all('SELECT proposal_id, depends_on_id FROM proposal_deps WHERE tree_id = ?1');
  const revNow = new Map((await t.all("SELECT id, rev FROM proposals WHERE tree_id = ?1 AND status = 'pending'")).map((r) => [r.id, r.rev]));
  const pend = new Set(revNow.keys());
  const chain = new Set([proposalId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of deps) if (chain.has(d.depends_on_id) && pend.has(d.proposal_id) && !chain.has(d.proposal_id)) { chain.add(d.proposal_id); grew = true; }
  }
  // Penyetuju harus melihat SELURUH rantai persis seperti sekarang: usulan yang diedit, atau turunan baru yang belum dilihat, menolak semuanya.
  if (revs === null || typeof revs !== 'object' || Array.isArray(revs)) return fail('rev_required');
  for (const id of chain) if (!Object.hasOwn(revs, id) || revs[id] !== revNow.get(id)) return fail('proposal_changed', { approved: [], failedAt: id });
  const approved = [];
  const results = [];
  const left = new Set(chain);
  while (left.size) {
    // urutan topologis: ambil usulan yang semua induknya di dalam rantai sudah disetujui
    const next = [...left].find((id) => deps.filter((d) => d.proposal_id === id && chain.has(d.depends_on_id)).every((d) => approved.includes(d.depends_on_id)));
    if (!next) return fail('blocked_by_parent', { approved, failedAt: [...left][0] });
    const r = await approveAndApply(db, { treeId, proposalId: next, deciderId, rev: revs[next], now });
    if (!r.ok) return fail(r.code, { approved, failedAt: next });
    approved.push(next);
    results.push({ id: next, ...r });
    left.delete(next);
  }
  return { ok: true, approved, results };
}

export async function decideChange(db, { treeId, proposalId, actorId, action, reason = null, after, rev, revs, now = new Date() }) {
  if (action === 'edit') return editProposal(db, { treeId, proposalId, actorId, after, now });
  if (action === 'cancel') return cancelProposal(db, { treeId, proposalId, actorId, now });
  if (action === 'approve' || action === 'approve_chain' || action === 'reject') {
    // Menyetujui/menolak harus membawa nomor revisi yang dilihat penyetuju, supaya tidak menyetujui isi yang sudah diubah pengaju.
    const m = await getMembership(db, treeId, actorId);
    if (!m || !can(m.role, 'proposal.decide')) return fail('forbidden');
    if (action === 'approve_chain') return approveChain(db, { treeId, proposalId, deciderId: actorId, revs, now });
    if (!Number.isInteger(rev)) return fail('rev_required');
    if (action === 'approve') return approveAndApply(db, { treeId, proposalId, deciderId: actorId, rev, now });
    const cur = await forTree(db, treeId).first('SELECT rev FROM proposals WHERE tree_id = ?1 AND id = ?2', [proposalId]);
    if (!cur) return fail('not_found');
    if (cur.rev !== rev) return fail('proposal_changed');
    return decideProposal(db, { treeId, proposalId, deciderId: actorId, action: 'reject', reason, now });
  }
  return fail('bad_action');
}
