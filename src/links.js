// Sambungan antar pohon (satu arah: anggota viewer_tree melihat source_tree).
// Tanpa persetujuan per orang: orang penghubung, orang tuanya, saudaranya.
// Dengan persetujuan Owner source: seluruh orang aktif, hanya baca, 24 jam. Tidak membuat membership.
import { getMembership, forTree } from './db.js';
import { sha256Hex } from './invitations.js';
import { auditStmt, newId, sqlTime } from './audit.js';

const fail = (code) => ({ ok: false, code });
const hasPerson = (db, t, p) => db.prepare('SELECT 1 FROM people WHERE tree_id = ?1 AND id = ?2 AND archived_at IS NULL').bind(t, p ?? '').first();
const DAY = 24 * 60 * 60 * 1000;
const isOwner = async (db, tree, acc) => (await getMembership(db, tree, acc))?.role === 'owner';
const getLink = (db, id) => db.prepare('SELECT * FROM tree_links WHERE id = ?1').bind(id).first();
const log = (db, tree, actorId, action, targetId) => auditStmt(forTree(db, tree), { actorId, action, targetType: 'tree_link', targetId });

// Owner sumber membuat kode untuk satu kartu: sekali pakai, 7 hari. Hanya hash yang disimpan.
export async function createLinkCode(db, { treeId, actorId, personId, now = new Date() }) {
  if (!(await isOwner(db, treeId, actorId))) return fail('forbidden');
  if (!(await hasPerson(db, treeId, personId))) return fail('person_not_found');
  const code = crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
  await db.prepare('INSERT INTO link_codes (code_hash, tree_id, person_id, expires_at) VALUES (?1,?2,?3,?4)')
    .bind(await sha256Hex(code), treeId, personId, sqlTime(new Date(now.getTime() + 7 * DAY))).run();
  return { ok: true, code };
}

// Owner pohon penampil memasukkan kode; tidak perlu menjadi anggota pohon sumber. Tetap menunggu persetujuan.
export async function requestLink(db, { treeId, actorId, personId, code, now = new Date() }) {
  if (!(await isOwner(db, treeId, actorId))) return fail('forbidden');
  if (!(await hasPerson(db, treeId, personId))) return fail('person_not_found');
  const hash = await sha256Hex(String(code ?? '').trim().toUpperCase());
  const c = await db.prepare('SELECT * FROM link_codes WHERE code_hash = ?1 AND used = 0 AND expires_at > ?2').bind(hash, sqlTime(now)).first();
  if (!c || c.tree_id === treeId) return fail('invalid_code');
  const claim = await db.prepare('UPDATE link_codes SET used = 1 WHERE code_hash = ?1 AND used = 0').bind(hash).run();
  if (!claim.meta.changes) return fail('invalid_code');
  const id = newId();
  await db.batch([
    db.prepare(`INSERT INTO tree_links (id, viewer_tree, viewer_person, source_tree, source_person, requested_by) VALUES (?1,?2,?3,?4,?5,?6)
      ON CONFLICT (viewer_tree, viewer_person, source_tree) DO UPDATE SET source_person = ?5, status = 'pending', requested_by = ?6`)
      .bind(id, treeId, personId, c.tree_id, c.person_id, actorId),
    log(db, c.tree_id, actorId, 'link.request', id),
  ]);
  return { ok: true };
}

// Owner sumber: approve. Owner salah satu pohon: revoke (semua izin 24 jam ikut dihapus).
export async function decideLink(db, { linkId, actorId, action }) {
  const l = await getLink(db, linkId);
  if (!l) return fail('not_found');
  const src = await isOwner(db, l.source_tree, actorId);
  if (action === 'approve' ? !src : !(src || (await isOwner(db, l.viewer_tree, actorId)))) return fail('forbidden');
  if (!['approve', 'revoke'].includes(action)) return fail('invalid_action');
  const q = [db.prepare('UPDATE tree_links SET status = ?2 WHERE id = ?1').bind(linkId, action === 'approve' ? 'active' : 'revoked')];
  if (action === 'revoke') q.push(db.prepare('DELETE FROM link_access WHERE link_id = ?1').bind(linkId));
  await db.batch([...q, log(db, l.source_tree, actorId, `link.${action}`, linkId)]);
  return { ok: true };
}

async function usable(db, linkId, accountId) {
  const l = await getLink(db, linkId);
  return l && l.status === 'active' && (await getMembership(db, l.viewer_tree, accountId)) ? l : null;
}

export async function requestAccess(db, { linkId, actorId }) {
  const l = await usable(db, linkId, actorId);
  if (!l) return fail('forbidden');
  await db.batch([
    db.prepare(`INSERT INTO link_access (id, link_id, account_id, status) VALUES (?1,?2,?3,'pending')
      ON CONFLICT (link_id, account_id) DO UPDATE SET status = 'pending', expires_at = NULL`).bind(newId(), linkId, actorId),
    log(db, l.source_tree, actorId, 'link.access_request', linkId),
  ]);
  return { ok: true };
}

export async function decideAccess(db, { linkId, actorId, accountId, action, now = new Date() }) {
  const l = await getLink(db, linkId);
  if (!l || !(await isOwner(db, l.source_tree, actorId))) return fail('forbidden');
  if (!['approve', 'reject'].includes(action)) return fail('invalid_action');
  const until = action === 'approve' ? sqlTime(new Date(now.getTime() + DAY)) : null;
  const r = await db.prepare('UPDATE link_access SET status = ?3, expires_at = ?4 WHERE link_id = ?1 AND account_id = ?2')
    .bind(linkId, accountId, action === 'approve' ? 'approved' : 'rejected', until).run();
  if (!r.meta.changes) return fail('not_found');
  await log(db, l.source_tree, actorId, `link.access_${action}`, linkId).run();
  return { ok: true, expiresAt: until };
}

export async function readLinked(db, { linkId, accountId, now = new Date() }) {
  const l = await usable(db, linkId, accountId);
  if (!l) return fail('forbidden');
  const t = forTree(db, l.source_tree);
  const people = await t.all('SELECT * FROM people WHERE tree_id = ?1 AND archived_at IS NULL');
  let edges = await t.all('SELECT * FROM parent_child_edges WHERE tree_id = ?1');
  let pairs = await t.all('SELECT * FROM partnerships WHERE tree_id = ?1');
  const grant = await db.prepare("SELECT expires_at FROM link_access WHERE link_id = ?1 AND account_id = ?2 AND status = 'approved' AND expires_at > ?3")
    .bind(linkId, accountId, sqlTime(now)).first();
  let keep = new Set(people.map((p) => p.id));
  if (!grant) {
    const live = edges.filter((e) => !e.archived_at);
    const parents = new Set(live.filter((e) => e.child_id === l.source_person).map((e) => e.parent_id));
    const sibs = live.filter((e) => parents.has(e.parent_id)).map((e) => e.child_id);
    const kids = new Set([l.source_person, ...sibs]);
    keep = new Set([...parents, ...kids].filter((id) => keep.has(id)));
    edges = edges.filter((e) => parents.has(e.parent_id) && kids.has(e.child_id));
    pairs = pairs.filter((p) => parents.has(p.person_a) && parents.has(p.person_b));
  }
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
  return {
    ok: true, full: !!grant, expiresAt: grant?.expires_at ?? null,
    people: people.filter((p) => keep.has(p.id)).map((p) => ({
      ...pick(p, ['id', 'display_name', 'gender', 'is_deceased']),
      // Pohon keluarga lain: tahun saja, juga selama akses 24 jam.
      birth_year: p.birth_date?.slice(0, 4) ?? null,
      death_year: p.death_date?.slice(0, 4) ?? null,
    })),
    edges: edges.filter((e) => !e.archived_at && keep.has(e.parent_id) && keep.has(e.child_id)),
    partnerships: pairs.filter((p) => !p.archived_at && keep.has(p.person_a) && keep.has(p.person_b)),
  };
}

// Tautan milik pohon ini + hal yang menunggu keputusan Owner pohon ini.
export async function listLinks(db, { treeId, actorId, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m) return fail('forbidden');
  const all = async (sql, ...v) => (await db.prepare(sql).bind(...v).all()).results;
  const links = await all(`SELECT l.id, l.viewer_person AS viewerPerson, l.source_person AS sourcePerson, t.name AS sourceName,
    CASE WHEN a.status = 'approved' AND a.expires_at <= ?3 THEN NULL ELSE a.status END AS access
    FROM tree_links l JOIN family_trees t ON t.id = l.source_tree
    LEFT JOIN link_access a ON a.link_id = l.id AND a.account_id = ?2
    WHERE l.viewer_tree = ?1 AND l.status = 'active'`, treeId, actorId, sqlTime(now));
  const inbox = m.role !== 'owner' ? [] : await all(`SELECT l.id AS linkId, NULL AS accountId, t.name AS who FROM tree_links l
      JOIN family_trees t ON t.id = l.viewer_tree WHERE l.source_tree = ?1 AND l.status = 'pending'
    UNION ALL SELECT l.id, a.account_id, c.email FROM link_access a JOIN tree_links l ON l.id = a.link_id
      LEFT JOIN accounts c ON c.id = a.account_id WHERE l.source_tree = ?1 AND l.status = 'active' AND a.status = 'pending'`, treeId);
  return { ok: true, links, inbox };
}
