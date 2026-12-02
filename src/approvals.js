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
  const countKids = (id) => {
    const seen = new Set();
    const walk = (x) => { for (const k of kidsOf.get(x) ?? []) if (live.has(k) && !seen.has(k)) { seen.add(k); walk(k); } };
    walk(id);
    return seen.size;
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
    return {
      id: r.id, kind: r.kind, status: r.status, mine: r.proposer_id === actorId,
      proposerName: r.proposer_name || 'Anggota', decidedByName: r.decider_name || null,
      createdAt: r.created_at, expiresAt: r.expires_at, decidedAt: r.decided_at ?? null,
      rejectionReason: r.rejection_reason ?? null, sourceNote: r.source_note ?? null,
      targetPersonId: r.target_person_id ?? null, newPersonId: r.new_person_id ?? null,
      dependsOn: parentsOf.get(r.id) ?? [], descendants: r.status === 'pending' ? countKids(r.id) : 0,
      before: target && before ? mask(before, target, viewer, now) : before, after: shownAfter,
    };
  });
  return { ok: true, proposals: items };
}

// Setujui satu usulan beserta SEMUA turunannya yang masih menunggu, berurutan (induk dulu). Bukan atomik antar usulan:
// bila satu gagal (mis. siklus), yang sudah disetujui tetap berlaku dan sisanya tetap menunggu; hasilnya melaporkan di mana berhenti.
export async function approveChain(db, { treeId, proposalId, deciderId, now = new Date() }) {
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
  const approved = [];
  const results = [];
  const left = new Set(chain);
  while (left.size) {
    // urutan topologis: ambil usulan yang semua induknya di dalam rantai sudah disetujui
    const next = [...left].find((id) => deps.filter((d) => d.proposal_id === id && chain.has(d.depends_on_id)).every((d) => approved.includes(d.depends_on_id)));
    if (!next) return fail('blocked_by_parent', { approved, failedAt: [...left][0] });
    const r = await approveAndApply(db, { treeId, proposalId: next, deciderId, now });
    if (!r.ok) return fail(r.code, { approved, failedAt: next });
    approved.push(next);
    results.push({ id: next, ...r });
    left.delete(next);
  }
  return { ok: true, approved, results };
}

export async function decideChange(db, { treeId, proposalId, actorId, action, reason = null, now = new Date() }) {
  if (action === 'approve') return approveAndApply(db, { treeId, proposalId, deciderId: actorId, now });
  if (action === 'approve_chain') return approveChain(db, { treeId, proposalId, deciderId: actorId, now });
  if (action === 'reject') return decideProposal(db, { treeId, proposalId, deciderId: actorId, action: 'reject', reason, now });
  if (action === 'cancel') return cancelProposal(db, { treeId, proposalId, actorId, now });
  return fail('bad_action');
}
