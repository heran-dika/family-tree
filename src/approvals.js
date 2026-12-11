// Alur usulan untuk API: ajukan perubahan, daftar usulan (dengan privasi), setujui, tolak, batal, dan "setujui satu rantai".
// Mesin dasarnya ada di proposals.js (status, cascade) dan apply.js (menerapkan isi usulan).
//   - Contributor (atau Owner/Admin bila perubahan butuh pihak kedua) mengajukan lewat submitChange.
//   - Contributor hanya melihat usulannya sendiri; Owner/Admin melihat semua. Viewer tidak melihat apa pun.
//   - Tanggal di before/after disamarkan lewat redactSnapshot (V2) menurut peran PEMBACA, bukan pengaju.

import { forTree, getMembership } from './db.js';
import { newId } from './audit.js';
import { can } from './permissions.js';
import { approveAndApply, validateAfter } from './apply.js';
import { cancelProposal, createProposal, decideProposal, expireDue } from './proposals.js';
import { redactSnapshot } from './privacy.js';
import { viewerOf } from './trees.js';

export const HISTORY_LIMIT = 100;
const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
const PERSON_FIELDS = ['display_name', 'gender', 'confirmation', 'source_note', 'birth_date', 'birth_precision', 'death_date', 'death_precision', 'is_deceased'];

// Ajukan perubahan. Isi divalidasi bentuknya dulu supaya pengaju langsung dapat galat yang jelas.
export async function submitChange(db, { treeId, actorId, kind, targetPersonId = null, after, sourceNote = null, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m || !can(m.role, 'person.propose')) return fail('forbidden');
  const v = validateAfter(kind, after);
  if (!v.ok) return v;
  let before = null;
  if (kind === 'person_edit' || kind === 'archive') {
    if (typeof targetPersonId !== 'string' || !targetPersonId) return fail('target_not_found');
    const row = await forTree(db, treeId).first('SELECT * FROM people WHERE tree_id = ?1 AND id = ?2', [targetPersonId]);
    if (!row) return fail('target_not_found');
    if (row.archived_at != null) return fail('target_archived');
    // nilai MENTAH saat ini; disamarkan saat dibaca (listProposals)
    before = kind === 'person_edit' ? Object.fromEntries(Object.keys(after).filter((k) => PERSON_FIELDS.includes(k)).map((k) => [k, row[k] ?? null])) : { display_name: row.display_name };
  } else targetPersonId = null;
  const r = await createProposal(db, { treeId, proposerId: actorId, kind, targetPersonId, before, after, sourceNote, now });
  return r.ok ? { ok: true, status: 'pending', proposalId: r.id, newPersonId: r.newPersonId, dependsOn: r.dependsOn, expiresAt: r.expiresAt } : r;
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
  const cols = 'p.*, a.display_name AS proposer_name, d.display_name AS decider_name, a.email AS proposer_email, d.email AS decider_email';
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
  const kidsSet = (id) => {
    const seen = new Set();
    const walk = (x) => { for (const k of kidsOf.get(x) ?? []) if (live.has(k) && !seen.has(k)) { seen.add(k); walk(k); } };
    walk(id);
    return seen;
  };
  const revOf = new Map(rows.map((r) => [r.id, r.rev ?? 1]));
  // rantai untuk "Setujui semua": usulan ini dan semua turunannya yang menunggu, beserta versinya (dikirim balik sebagai `revs`)
  const chainOf = (id) => Object.fromEntries([id, ...kidsSet(id)].map((x) => [x, revOf.get(x) ?? 1]));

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
    return {
      id: r.id, kind: r.kind, status: r.status, mine: r.proposer_id === actorId,
      proposerName: r.proposer_name || 'Anggota', decidedByName: r.decider_name || null, ...(manager ? { proposerEmail: r.proposer_email, decidedByEmail: r.decider_email } : {}),
      createdAt: r.created_at, expiresAt: r.expires_at, decidedAt: r.decided_at ?? null,
      rejectionReason: r.rejection_reason ?? null, sourceNote: r.source_note ?? null,
      targetPersonId: r.target_person_id ?? null, newPersonId: r.new_person_id ?? null,
      dependsOn: parentsOf.get(r.id) ?? [], descendants: r.status === 'pending' ? kidsSet(r.id).size : 0,
      rev: r.rev ?? 1, ...(r.status === 'pending' ? { chain: chainOf(r.id) } : {}),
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
  const pend = new Set((await t.all("SELECT id FROM proposals WHERE tree_id = ?1 AND status = 'pending'")).map((r) => r.id));
  const chain = new Set([proposalId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const d of deps) if (chain.has(d.depends_on_id) && pend.has(d.proposal_id) && !chain.has(d.proposal_id)) { chain.add(d.proposal_id); grew = true; }
  }
  // kunci versi: setiap usulan di rantai harus disertai versi yang sama dengan sekarang; diperiksa SEBELUM ada yang disetujui
  if (revs === null || typeof revs !== 'object' || Array.isArray(revs)) return fail('rev_required');
  const cur = new Map((await t.all("SELECT id, rev FROM proposals WHERE tree_id = ?1 AND status = 'pending'")).map((r) => [r.id, r.rev]));
  for (const id of chain) if (!Number.isInteger(revs[id])) return fail('rev_required');
  for (const id of chain) if (cur.get(id) !== revs[id]) return fail('proposal_changed');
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

// Rangka usulan: bagian yang menentukan SIAPA dan APA yang disasar. Tidak boleh berubah saat diedit; hanya isi (nama, tahun,
// jenis hubungan, peran, status, dan sebagainya) yang boleh. Mengganti sasaran = batalkan lalu ajukan baru.
const canon = (x) => JSON.stringify(x, (_k, val) => (val && typeof val === 'object' && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : 1))) : val));
const skeleton = (a) => JSON.stringify([a?.action ?? null, a?.parent_id ?? null, a?.child_id ?? null, a?.person_a ?? null, a?.person_b ?? null, a?.partnership_id ?? null, a?.edge_id ?? null, a?.new_person != null]);

// Pengaju mengubah isi usulannya sendiri selama masih menunggu. Status tetap pending, masa berlaku tidak diperpanjang,
// dependensi (kartu di belakangnya) tidak berubah. Dicatat di audit (proposal.edit) dengan isi lama dan baru.
export async function editProposal(db, { treeId, proposalId, actorId, after, sourceNote, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m || !can(m.role, 'person.propose')) return fail('forbidden');
  const t = forTree(db, treeId);
  await expireDue(db, treeId, now);
  const p = await t.first('SELECT kind, target_person_id, after_json, source_note, proposer_id, status FROM proposals WHERE tree_id = ?1 AND id = ?2', [proposalId]);
  if (!p) return fail('not_found');
  if (p.proposer_id !== actorId) return fail('forbidden');
  if (p.status !== 'pending') return fail(p.status === 'expired' ? 'expired' : 'not_pending');
  const v = validateAfter(p.kind, after);
  if (!v.ok) return v;
  let old = null;
  try { old = JSON.parse(p.after_json); } catch { /* dianggap rusak: rangka tidak akan cocok */ }
  if (skeleton(old) !== skeleton(after)) return fail('ends_changed');
  if (sourceNote !== undefined && sourceNote !== null && (typeof sourceNote !== 'string' || [...sourceNote].length > 500)) return fail('note_too_long');
  let before = null;
  if (p.kind === 'person_edit') {
    const row = await t.first('SELECT * FROM people WHERE tree_id = ?1 AND id = ?2', [p.target_person_id]);
    if (!row) return fail('target_not_found');
    if (row.archived_at != null) return fail('target_archived');
    before = Object.fromEntries(Object.keys(after).filter((k) => PERSON_FIELDS.includes(k)).map((k) => [k, row[k] ?? null]));
  }
  const newAfter = JSON.stringify(after);
  const note = typeof sourceNote === 'string' ? sourceNote.trim() || null : null;
  if (canon(old) === canon(after) && (note === null || note === p.source_note)) return fail('no_change');
  const res = await db.batch([
    t.stmt(
      "UPDATE proposals SET after_json = ?2, before_json = COALESCE(?3, before_json), source_note = COALESCE(?4, source_note), rev = rev + 1 WHERE tree_id = ?1 AND id = ?5 AND proposer_id = ?6 AND status = 'pending'",
      [newAfter, before ? JSON.stringify(before) : null, note, proposalId, actorId]
    ),
    t.stmt(
      "INSERT INTO audit_events (id, tree_id, actor_id, action, target_type, target_id, before_json, after_json, approval_note) SELECT ?2, ?1, ?3, 'proposal.edit', 'proposal', ?4, ?5, ?6, NULL WHERE EXISTS (SELECT 1 FROM proposals WHERE tree_id = ?1 AND id = ?4 AND status = 'pending' AND after_json = ?6)",
      [newId(), actorId, proposalId, p.after_json, newAfter]
    ),
  ]);
  return res[0].meta.changes === 1 ? { ok: true, status: 'pending', proposalId } : fail('not_pending');
}

export async function decideChange(db, { treeId, proposalId, actorId, action, reason = null, after, sourceNote, rev, revs, now = new Date() }) {
  if (action === 'edit') return editProposal(db, { treeId, proposalId, actorId, after, sourceNote, now });
  // setuju dan tolak WAJIB menyertakan versi usulan yang dilihat pemutus (kunci versi): pengaju bisa mengedit kapan saja selagi menunggu
  if ((action === 'approve' || action === 'reject') && !Number.isInteger(rev)) return fail('rev_required');
  if (action === 'approve') return approveAndApply(db, { treeId, proposalId, deciderId: actorId, rev, now });
  if (action === 'approve_chain') return approveChain(db, { treeId, proposalId, deciderId: actorId, revs, now });
  if (action === 'reject') return decideProposal(db, { treeId, proposalId, deciderId: actorId, action: 'reject', reason, rev, now });
  if (action === 'cancel') return cancelProposal(db, { treeId, proposalId, actorId, now });
  return fail('bad_action');
}
