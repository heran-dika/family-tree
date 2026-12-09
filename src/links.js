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
  if (!['owner', 'admin', 'contributor'].includes((await getMembership(db, treeId, actorId))?.role)) return fail('forbidden');
  if (!(await hasPerson(db, treeId, personId))) return fail('person_not_found');
  const hash = await sha256Hex(String(code ?? '').trim().toUpperCase());
  const c = await db.prepare('SELECT * FROM link_codes WHERE code_hash = ?1 AND used = 0 AND expires_at > ?2').bind(hash, sqlTime(now)).first();
  if (!c || c.tree_id === treeId) return fail('invalid_code');
  // sudah tersambung atau sedang menunggu: beri tahu, jangan buat baris baru dan jangan hanguskan kode
  const dup = await db.prepare("SELECT status FROM tree_links WHERE viewer_tree = ?1 AND source_tree = ?2 AND status IN ('active','pending') AND (viewer_person = ?3 OR source_person = ?4) ORDER BY status LIMIT 1").bind(treeId, c.tree_id, personId, c.person_id).first();
  if (dup) return fail(dup.status === 'active' ? 'already_active' : 'already_pending');
  const claim = await db.prepare('UPDATE link_codes SET used = 1 WHERE code_hash = ?1 AND used = 0').bind(hash).run();
  if (!claim.meta.changes) return fail('invalid_code');
  const id = newId();
  await db.batch([
    db.prepare(`INSERT INTO tree_links (id, viewer_tree, viewer_person, source_tree, source_person, requested_by) VALUES (?1,?2,?3,?4,?5,?6)
      ON CONFLICT (viewer_tree, viewer_person, source_tree) DO UPDATE SET source_person = ?5, status = 'pending', requested_by = ?6 WHERE tree_links.status = 'revoked'`)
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
  const mine = l.requested_by === actorId && !!(await getMembership(db, l.viewer_tree, actorId));
  if (action === 'approve' ? !src : !(src || mine || (await isOwner(db, l.viewer_tree, actorId)))) return fail('forbidden');
  if (!['approve', 'revoke'].includes(action)) return fail('invalid_action');
  const q = [db.prepare('UPDATE tree_links SET status = ?2 WHERE id = ?1').bind(linkId, action === 'approve' ? 'active' : 'revoked')];
  if (action === 'revoke') q.push(db.prepare('DELETE FROM link_access WHERE link_id = ?1').bind(linkId));
  await db.batch([...q, log(db, l.source_tree, actorId, `link.${action}`, linkId)]);
  return { ok: true };
}

async function usable(db, linkId, accountId) {
  const l = await getLink(db, linkId);
  return l && l.status === 'active' && (await getMembership(db, l.viewer_tree, accountId)) && (await getMembership(db, l.viewer_tree, l.requested_by)) ? l : null;
}

// status approved = tampilan dasar permanen; expires_at di masa depan = semua terbuka; '0' = sedang minta 24 jam.
export async function requestAccess(db, { linkId, actorId }) {
  const l = await usable(db, linkId, actorId);
  if (!l) return fail('forbidden');
  await db.batch([
    db.prepare(`INSERT INTO link_access (id, link_id, account_id, status) VALUES (?1,?2,?3,'pending')
      ON CONFLICT (link_id, account_id) DO UPDATE SET status = CASE status WHEN 'approved' THEN 'approved' ELSE 'pending' END,
      expires_at = CASE status WHEN 'approved' THEN '0' ELSE NULL END`).bind(newId(), linkId, actorId),
    log(db, l.source_tree, actorId, 'link.access_request', linkId),
  ]);
  return { ok: true };
}

// Hanya X (pembuat link) yang memberi atau mencabut izin. Owner sumber cukup membaca log.
export async function decideAccess(db, { linkId, actorId, accountId, action, now = new Date() }) {
  const l = await usable(db, linkId, actorId);
  if (!l || l.requested_by !== actorId) return fail('forbidden');
  if (!['base', 'full', 'reject', 'revoke'].includes(action)) return fail('invalid_action');
  const until = action === 'full' ? sqlTime(new Date(now.getTime() + DAY)) : null;
  const status = action === 'base' || action === 'full' ? 'approved' : 'rejected';
  const r = await db.prepare('UPDATE link_access SET status = ?3, expires_at = ?4 WHERE link_id = ?1 AND account_id = ?2').bind(linkId, accountId, status, until).run();
  if (!r.meta.changes) return fail('not_found');
  await log(db, l.source_tree, actorId, `link.grant_${action}`, accountId).run();
  return { ok: true, expiresAt: until };
}

export async function readLinked(db, { linkId, accountId, now = new Date() }) {
  const l = await usable(db, linkId, accountId);
  if (!l) return fail('forbidden');
  const row = await db.prepare("SELECT expires_at FROM link_access WHERE link_id = ?1 AND account_id = ?2 AND status = 'approved'").bind(linkId, accountId).first();
  if (l.requested_by !== accountId && !row) return fail('forbidden');
  const t = forTree(db, l.source_tree);
  const people = await t.all('SELECT * FROM people WHERE tree_id = ?1 AND archived_at IS NULL');
  let edges = await t.all('SELECT * FROM parent_child_edges WHERE tree_id = ?1');
  let pairs = await t.all('SELECT * FROM partnerships WHERE tree_id = ?1');
  const grant = row?.expires_at > sqlTime(now) ? row : null;
  let keep = new Set(people.map((p) => p.id));
  if (!grant) {
    const live = edges.filter((e) => !e.archived_at);
    const parents = new Set(live.filter((e) => e.child_id === l.source_person).map((e) => e.parent_id));
    const sibs = live.filter((e) => parents.has(e.parent_id)).map((e) => e.child_id);
    const kids = new Set([l.source_person, ...sibs]);
    const grand = live.filter((e) => kids.has(e.parent_id)).map((e) => e.child_id);
    const sp = lastSpouse(pairs, l.source_person);
    keep = new Set([...parents, ...kids, ...grand, ...(sp ? [sp] : [])].filter((id) => keep.has(id)));
    edges = edges.filter((e) => (parents.has(e.parent_id) && kids.has(e.child_id)) || kids.has(e.parent_id));
    pairs = pairs.filter((p) => (parents.has(p.person_a) && parents.has(p.person_b)) || (sp && (p.person_a === l.source_person || p.person_b === l.source_person) && (p.person_a === sp || p.person_b === sp)));
  }
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
  const done = await db.prepare("SELECT person_ids FROM link_copies WHERE link_id = ?1 AND status = 'approved'").bind(linkId).all();
  return {
    copied: done.results.flatMap((r) => JSON.parse(r.person_ids)),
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

// Untuk satu pohon: sambungan yang dilihat, permintaan yang menunggu saya, izin yang saya beri, sambungan masuk dan log.
export async function listLinks(db, { treeId, actorId, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m) return fail('forbidden');
  const all = async (sql, ...v) => (await db.prepare(sql).bind(...v).all()).results;
  const t = sqlTime(now);
  const links = await all(`SELECT l.id, l.viewer_person AS viewerPerson, l.source_person AS sourcePerson, t.name AS sourceName, l.requested_by = ?2 AS mine,
    CASE WHEN l.requested_by = ?2 THEN CASE WHEN a.expires_at > ?3 THEN 'full' ELSE 'base' END WHEN a.status = 'approved' AND a.expires_at > ?3 THEN 'full'
    WHEN a.expires_at = '0' OR a.status = 'pending' THEN 'pending' WHEN a.status = 'approved' THEN 'base' END AS access
    FROM tree_links l JOIN family_trees t ON t.id = l.source_tree JOIN memberships x ON x.tree_id = l.viewer_tree AND x.account_id = l.requested_by AND x.status = 'active'
    LEFT JOIN link_access a ON a.link_id = l.id AND a.account_id = ?2 WHERE l.viewer_tree = ?1 AND l.status = 'active'`, treeId, actorId, t);
  const waiting = await all(`SELECT l.id, t.name AS sourceName FROM tree_links l JOIN family_trees t ON t.id = l.source_tree WHERE l.viewer_tree = ?1 AND l.requested_by = ?2 AND l.status = 'pending'`, treeId, actorId);
  const mineRows = await all(`SELECT l.id AS linkId, a.account_id AS accountId, c.email AS who, a.status, a.expires_at AS until FROM link_access a
    JOIN tree_links l ON l.id = a.link_id JOIN accounts c ON c.id = a.account_id WHERE l.viewer_tree = ?1 AND l.requested_by = ?2 AND l.status = 'active'`, treeId, actorId);
  const inbox = mineRows.filter((r) => r.status === 'pending' || r.until === '0');
  const granted = mineRows.filter((r) => r.status === 'approved');
  let incoming = [], history = [];
  if (m.role === 'owner') {
    inbox.push(...(await all(`SELECT l.id AS linkId, t.name AS who, p.display_name AS person, c.email AS byWho FROM tree_links l JOIN family_trees t ON t.id = l.viewer_tree LEFT JOIN people p ON p.id = l.source_person LEFT JOIN accounts c ON c.id = l.requested_by WHERE l.source_tree = ?1 AND l.status = 'pending'`, treeId)));
    try {
      inbox.push(...(await all(`SELECT k.id AS copyId, t.name AS who, (SELECT group_concat(p.display_name, ', ') FROM people p WHERE p.id IN (SELECT value FROM json_each(k.person_ids))) AS names
      FROM link_copies k JOIN tree_links l ON l.id = k.link_id JOIN family_trees t ON t.id = l.viewer_tree WHERE l.source_tree = ?1 AND l.status = 'active' AND k.status = 'pending'`, treeId)));
    } catch { /* tabel link_copies belum ada: jangan matikan seluruh daftar */ }
    incoming = await all(`SELECT l.id, t.name AS viewerName FROM tree_links l JOIN family_trees t ON t.id = l.viewer_tree WHERE l.source_tree = ?1 AND l.status = 'active'`, treeId);
    history = await all(`SELECT c.email AS who, b.email AS byWho, e.action, e.created_at AS at FROM audit_events e JOIN accounts c ON c.id = e.target_id LEFT JOIN accounts b ON b.id = e.actor_id
      WHERE e.tree_id = ?1 AND e.action LIKE 'link.grant%' ORDER BY e.created_at DESC LIMIT 30`, treeId);
  }
  return { ok: true, links, waiting, inbox, granted, incoming, history };
}

export async function peekLinkCode(db, { code, now = new Date() }) {
  const c = await db.prepare('SELECT p.display_name AS name FROM link_codes k JOIN people p ON p.id = k.person_id WHERE k.code_hash = ?1 AND k.used = 0 AND k.expires_at > ?2')
    .bind(await sha256Hex(String(code ?? '').trim().toUpperCase()), sqlTime(now)).first();
  return c ? { ok: true, name: c.name } : fail('invalid_code');
}

// Salin kartu: permanen. Hanya orang di tampilan dasar (ortu + saudara), datanya lengkap setelah disetujui Owner sumber.
// pasangan terakhir (yang paling baru dicatat) dari orang penghubung
function lastSpouse(pairs, id) {
  const mine = pairs.filter((p) => !p.archived_at && (p.person_a === id || p.person_b === id)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return mine.length ? (mine[0].person_a === id ? mine[0].person_b : mine[0].person_a) : null;
}

async function baseView(db, l) {
  const t = forTree(db, l.source_tree);
  const edges = await t.all('SELECT * FROM parent_child_edges WHERE tree_id = ?1');
  const parents = new Set(edges.filter((e) => e.child_id === l.source_person).map((e) => e.parent_id));
  const kids = new Set([l.source_person, ...edges.filter((e) => parents.has(e.parent_id)).map((e) => e.child_id)]);
  const down = new Set(edges.filter((e) => kids.has(e.parent_id)).map((e) => e.child_id));
  const all = (await t.all('SELECT * FROM partnerships WHERE tree_id = ?1')).filter((s) => !s.archived_at);
  const sp = lastSpouse(all, l.source_person);
  const people = (await t.all('SELECT * FROM people WHERE tree_id = ?1 AND archived_at IS NULL')).filter((p) => parents.has(p.id) || kids.has(p.id) || down.has(p.id) || p.id === sp);
  const pairs = all.filter((s) => (parents.has(s.person_a) && parents.has(s.person_b)) || (sp && [s.person_a, s.person_b].includes(sp) && [s.person_a, s.person_b].includes(l.source_person)));
  return { people, edges: edges.filter((e) => (parents.has(e.parent_id) && kids.has(e.child_id)) || kids.has(e.parent_id)), pairs };
}

export async function requestCopy(db, { linkId, actorId, personIds }) {
  const l = await getLink(db, linkId);
  if (!l || l.status !== 'active' || !(await isOwner(db, l.viewer_tree, actorId))) return fail('forbidden');
  const allowed = new Set((await baseView(db, l)).people.map((p) => p.id).filter((i) => i !== l.source_person));
  const ids = [...new Set(Array.isArray(personIds) ? personIds : [])].filter((i) => allowed.has(i));
  if (!ids.length) return fail('person_not_found');
  await db.batch([
    db.prepare("DELETE FROM link_copies WHERE link_id = ?1 AND status = 'pending'").bind(linkId),
    db.prepare('INSERT INTO link_copies (id, link_id, account_id, person_ids) VALUES (?1,?2,?3,?4)').bind(newId(), linkId, actorId, JSON.stringify(ids)),
    log(db, l.source_tree, actorId, 'link.copy_request', linkId),
  ]);
  return { ok: true };
}

export async function decideCopy(db, { copyId, actorId, action }) {
  const k = await db.prepare("SELECT * FROM link_copies WHERE id = ?1 AND status = 'pending'").bind(copyId).first();
  const l = k && (await getLink(db, k.link_id));
  if (!l || l.status !== 'active' || !(await isOwner(db, l.source_tree, actorId))) return fail('forbidden');
  if (!['approve', 'reject'].includes(action)) return fail('invalid_action');
  const q = [db.prepare('UPDATE link_copies SET status = ?2 WHERE id = ?1').bind(copyId, action === 'approve' ? 'approved' : 'rejected')];
  let copied = 0;
  if (action === 'approve') {
    const v = await baseView(db, l);
    const want = new Set(JSON.parse(k.person_ids));
    const mine = await forTree(db, l.viewer_tree).all('SELECT * FROM people WHERE tree_id = ?1 AND archived_at IS NULL');
    const year = (d) => d?.slice(0, 4) ?? null;
    const clash = (a, b) => a && b && a !== b;
    const map = new Map([[l.source_person, l.viewer_person]]);
    for (const p of v.people.filter((p) => want.has(p.id))) {
      // nama sama persis dan tidak bertentangan: pakai kartu yang sudah ada, jangan dobel
      const hit = mine.find((m) => m.id !== l.viewer_person && m.display_name.trim() === p.display_name.trim() && !clash(m.gender, p.gender) && !clash(year(m.birth_date), year(p.birth_date)));
      if (hit) { map.set(p.id, hit.id); continue; }
      const id = newId();
      map.set(p.id, id);
      copied += 1;
      q.push(db.prepare('INSERT INTO people (id, tree_id, created_by, display_name, gender, birth_date, birth_precision, death_date, death_precision, is_deceased, birth_visibility, source_note) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)')
        .bind(id, l.viewer_tree, k.account_id, p.display_name, p.gender, p.birth_date, p.birth_precision, p.death_date, p.death_precision, p.is_deceased, p.birth_visibility, p.source_note));
    }
    for (const e of v.edges) {
      const a = map.get(e.parent_id), b = map.get(e.child_id);
      if (a && b) q.push(db.prepare('INSERT OR IGNORE INTO parent_child_edges (id, tree_id, parent_id, child_id, relation_type, custom_label, parent_role) VALUES (?1,?2,?3,?4,?5,?6,?7)')
        .bind(newId(), l.viewer_tree, a, b, e.relation_type, e.custom_label, e.parent_role));
    }
    for (const s of v.pairs) {
      const a = map.get(s.person_a), b = map.get(s.person_b);
      if (a && b) q.push(db.prepare('INSERT INTO partnerships (id, tree_id, person_a, person_b, status) SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS (SELECT 1 FROM partnerships WHERE tree_id = ?2 AND ((person_a = ?3 AND person_b = ?4) OR (person_a = ?4 AND person_b = ?3)))')
        .bind(newId(), l.viewer_tree, a, b, s.status));
    }
  }
  await db.batch([...q, log(db, l.source_tree, actorId, `link.copy_${action}`, l.id)]);
  return { ok: true, copied };
}
