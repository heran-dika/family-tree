// Membaca audit log pohon (PRD P1-3). Hanya Owner/Admin ('audit.read'). Hanya baca: tidak ada jalur ubah atau hapus.
// Filter: pelaku, tindakan (persis), rentang tanggal (UTC, inklusif), jenis persetujuan. Halaman berkursor (terbaru dulu).
// Nilai sebelum/sesudah lewat redactSnapshot (V2). Tidak pernah mengirim email pelaku, hanya nama tampilan.

import { forTree, getMembership } from './db.js';
import { can } from './permissions.js';
import { redactSnapshot } from './privacy.js';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;
export const APPROVALS = ['proposal', 'bootstrap', 'direct'];

const fail = (code) => ({ ok: false, code });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const validDay = (s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };
const CURSOR = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})~([\w-]{1,64})$/;
const parse = (s) => { try { return s == null ? null : JSON.parse(s); } catch { return null; } };
const iso = (t) => `${t.replace(' ', 'T')}Z`;

export async function listAudit(db, { treeId, actorId, actor, action, from, to, approval, cursor, limit }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m || !can(m.role, 'audit.read')) return fail('forbidden');
  const where = ['e.tree_id = ?1'];
  const p = [];
  const arg = (v) => { p.push(v); return `?${p.length + 1}`; };
  const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
  if (actor != null) { if (!str(actor, 64)) return fail('invalid_filter'); where.push(`e.actor_id = ${arg(actor)}`); }
  if (action != null) { if (!str(action, 64) || !/^[a-z_.]+$/.test(action)) return fail('invalid_filter'); where.push(`e.action = ${arg(action)}`); }
  if (from != null) { if (!DAY.test(from) || !validDay(from)) return fail('invalid_filter'); where.push(`e.created_at >= ${arg(`${from} 00:00:00`)}`); }
  if (to != null) {
    if (!DAY.test(to) || !validDay(to)) return fail('invalid_filter');
    const next = new Date(`${to}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    where.push(`e.created_at < ${arg(`${next.toISOString().slice(0, 10)} 00:00:00`)}`);
  }
  if (from != null && to != null && from > to) return fail('invalid_filter');
  if (approval != null) {
    if (!APPROVALS.includes(approval)) return fail('invalid_filter');
    // catatan persetujuan pada peristiwa proposal.* berisi alasan tolak (teks bebas): tidak boleh dianggap penanda
    const notProposal = "e.action NOT LIKE 'proposal.%'";
    if (approval === 'proposal') where.push(`${notProposal} AND e.approval_note LIKE 'proposal:%'`);
    else if (approval === 'bootstrap') where.push(`${notProposal} AND e.approval_note = 'bootstrap'`);
    else where.push(`${notProposal} AND e.approval_note IS NULL`);
  }
  if (cursor != null) {
    const c = typeof cursor === 'string' ? CURSOR.exec(cursor) : null;
    if (!c) return fail('invalid_filter');
    const a = arg(c[1]); const b = arg(c[2]);
    where.push(`(e.created_at < ${a} OR (e.created_at = ${a} AND e.id < ${b}))`);
  }
  const lim = Number.isInteger(limit) ? Math.min(MAX_LIMIT, Math.max(1, limit)) : DEFAULT_LIMIT;
  const rows = await forTree(db, treeId).all(
    `SELECT e.id, e.actor_id, a.display_name, e.action, e.target_type, e.target_id, e.before_json, e.after_json, e.approval_note, e.created_at FROM audit_events e LEFT JOIN accounts a ON a.id = e.actor_id WHERE ${where.join(' AND ')} ORDER BY e.created_at DESC, e.id DESC LIMIT ${lim + 1}`,
    p
  );
  const page = rows.slice(0, lim);
  const viewer = { role: m.role };
  const shown = (s) => { const v = parse(s); return v && typeof v === 'object' ? redactSnapshot(v, null, viewer)?.values ?? null : null; };
  const items = page.map((r) => {
    const sys = r.action.startsWith('proposal.');
    const n = r.approval_note;
    return {
      id: r.id, at: iso(r.created_at),
      actorId: r.actor_id ?? null, actorName: r.actor_id ? r.display_name || 'Anggota' : 'Sistem',
      action: r.action, targetType: r.target_type ?? null, targetId: r.target_id ?? null,
      approval: sys ? null : n === null ? 'direct' : n === 'bootstrap' ? 'bootstrap' : n.startsWith('proposal:') ? 'proposal' : null,
      proposalId: !sys && n?.startsWith('proposal:') ? n.slice(9) : null,
      note: sys ? n ?? null : null,
      before: shown(r.before_json), after: shown(r.after_json),
    };
  });
  const last = page[page.length - 1];
  return { ok: true, items, next: rows.length > lim && last ? `${last.created_at}~${last.id}` : null };
}
