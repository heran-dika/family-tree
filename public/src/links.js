// Sambungan antar pohon, berlaku dua arah. viewer_* = pohon yang memasukkan kode, source_* = pohon pembuat kode.
// Pemegang izin tiap sisi: sisi viewer = requested_by (X), sisi source = Owner pohon pembuat kode.
// approved tanpa expires_at = tampilan dasar permanen; expires_at di masa depan = semua terbuka; '0' = sedang minta 24 jam.
import { getMembership, forTree } from './db.js';
import { sha256Hex } from './invitations.js';
import { auditStmt, newId, sqlTime } from './audit.js';

const fail = (code) => ({ ok: false, code });
const DAY = 24 * 60 * 60 * 1000;
const isOwner = async (db, tree, acc) => (await getMembership(db, tree, acc))?.role === 'owner';
const getLink = (db, id) => db.prepare('SELECT * FROM tree_links WHERE id = ?1').bind(id).first();
const hasPerson = (db, t, p) => db.prepare('SELECT 1 FROM people WHERE tree_id = ?1 AND id = ?2 AND archived_at IS NULL').bind(t, p ?? '').first();
const log = (db, tree, actorId, action, targetId) => auditStmt(forTree(db, tree), { actorId, action, targetType: 'tree_link', targetId });
const owners = async (db, tree) => (await db.prepare("SELECT account_id FROM memberships WHERE tree_id = ?1 AND role = 'owner' AND status = 'active'").bind(tree).all()).results.map((r) => r.account_id);

// Sisi akun ini pada tautan: v = pohon pemasuk kode, s = pohon pembuat kode. Tautan mati kalau salah satu pemegang izin sudah tidak aktif.
const dateAs = (d, pr) => (!d || pr === 'unknown' ? null : pr === 'approx' ? d.slice(0, 4) : d);
async function sideOf(db, l, acc, tree) {
  const v = await getMembership(db, l.viewer_tree, acc), s = await getMembership(db, l.source_tree, acc);
  const side = tree === l.source_tree && s ? 's' : v ? 'v' : s ? 's' : null;
  if (!side || l.status !== 'active') return null;
  if (!(await getMembership(db, l.viewer_tree, l.requested_by)) || !(await owners(db, l.source_tree)).length) return null;
  return side;
}
const mineOf = (l, side) => (side === 'v' ? { tree: l.viewer_tree, person: l.viewer_person, otherTree: l.source_tree, otherPerson: l.source_person } : { tree: l.source_tree, person: l.source_person, otherTree: l.viewer_tree, otherPerson: l.viewer_person });
const isGrantor = async (db, l, side, acc) => (await owners(db, side === 'v' ? l.viewer_tree : l.source_tree)).includes(acc);

export async function createLinkCode(db, { treeId, actorId, personId, now = new Date() }) {
  if (!(await isOwner(db, treeId, actorId))) return fail('forbidden');
  if (!(await hasPerson(db, treeId, personId))) return fail('person_not_found');
  const code = crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
  await db.prepare('INSERT INTO link_codes (code_hash, tree_id, person_id, expires_at) VALUES (?1,?2,?3,?4)')
    .bind(await sha256Hex(code), treeId, personId, sqlTime(new Date(now.getTime() + 7 * DAY))).run();
  await db.batch([log(db, treeId, actorId, 'link.code_create', await sha256Hex(code))]);
  return { ok: true, code };
}

export async function peekLinkCode(db, { code, now = new Date() }) {
  const c = await db.prepare('SELECT p.display_name AS name FROM link_codes k JOIN people p ON p.id = k.person_id WHERE k.code_hash = ?1 AND k.used = 0 AND k.expires_at > ?2')
    .bind(await sha256Hex(String(code ?? '').trim().toUpperCase()), sqlTime(now)).first();
  return c ? { ok: true, name: c.name } : fail('invalid_code');
}

export async function requestLink(db, { treeId, actorId, personId, code, now = new Date() }) {
  if (!['owner', 'admin', 'contributor'].includes((await getMembership(db, treeId, actorId))?.role)) return fail('forbidden');
  if (!(await hasPerson(db, treeId, personId))) return fail('person_not_found');
  const hash = await sha256Hex(String(code ?? '').trim().toUpperCase());
  const c = await db.prepare('SELECT * FROM link_codes WHERE code_hash = ?1 AND used = 0 AND expires_at > ?2').bind(hash, sqlTime(now)).first();
  if (!c || c.tree_id === treeId) return fail('invalid_code');
  // sudah tersambung atau menunggu: beri tahu, jangan buat baris baru dan jangan hanguskan kode (berlaku dari dua arah)
  const dup = await db.prepare(`SELECT status FROM tree_links WHERE status IN ('active','pending') AND
    ((viewer_tree = ?1 AND source_tree = ?2 AND (viewer_person = ?3 OR source_person = ?4)) OR (viewer_tree = ?2 AND source_tree = ?1 AND (source_person = ?3 OR viewer_person = ?4))) ORDER BY status LIMIT 1`)
    .bind(treeId, c.tree_id, personId, c.person_id).first();
  if (dup) return fail(dup.status === 'active' ? 'already_active' : 'already_pending');
  const claim = await db.prepare('UPDATE link_codes SET used = 1 WHERE code_hash = ?1 AND used = 0').bind(hash).run();
  if (!claim.meta.changes) return fail('invalid_code');
  const id = newId();
  await db.batch([
    db.prepare(`INSERT INTO tree_links (id, viewer_tree, viewer_person, source_tree, source_person, requested_by) VALUES (?1,?2,?3,?4,?5,?6)
      ON CONFLICT (viewer_tree, viewer_person, source_tree) DO UPDATE SET source_person = ?5, status = 'pending', requested_by = ?6 WHERE tree_links.status = 'revoked'`)
      .bind(id, treeId, personId, c.tree_id, c.person_id, actorId),
    log(db, c.tree_id, actorId, 'link.request', id),
    log(db, c.tree_id, actorId, 'link.code_use', hash),
  ]);
  return { ok: true };
}

// Approve: Owner pohon pembuat kode. Putus: Owner salah satu pohon atau pemegang izin salah satu sisi.
export async function decideLink(db, { linkId, actorId, action }) {
  const l = await getLink(db, linkId);
  if (!l) return fail('not_found');
  if (!['approve', 'revoke'].includes(action)) return fail('invalid_action');
  const src = await isOwner(db, l.source_tree, actorId);
  const allowed = action === 'approve' ? src && l.status === 'pending'
    : src || (await isOwner(db, l.viewer_tree, actorId)) || l.requested_by === actorId;
  if (!allowed) return fail('forbidden');
  const q = [db.prepare('UPDATE tree_links SET status = ?2 WHERE id = ?1').bind(linkId, action === 'approve' ? 'active' : 'revoked')];
  if (action === 'revoke') q.push(db.prepare('DELETE FROM link_access WHERE link_id = ?1').bind(linkId));
  await db.batch([...q, log(db, l.source_tree, actorId, action === 'revoke' && l.status === 'pending' ? 'link.reject' : `link.${action}`, linkId)]);
  return { ok: true };
}

// Anggota (bukan pemegang izin) meminta; pemegang izin sisinya yang memutuskan.
export async function requestAccess(db, { tree, linkId, actorId }) {
  const l = await getLink(db, linkId);
  const side = l && (await sideOf(db, l, actorId, tree));
  if (!side || (await isGrantor(db, l, side, actorId))) return fail('forbidden');
  await db.batch([
    db.prepare(`INSERT INTO link_access (id, link_id, account_id, status) VALUES (?1,?2,?3,'pending')
      ON CONFLICT (link_id, account_id) DO UPDATE SET status = CASE status WHEN 'approved' THEN 'approved' ELSE 'pending' END,
      expires_at = CASE status WHEN 'approved' THEN '0' ELSE NULL END`).bind(newId(), linkId, actorId),
    log(db, mineOf(l, side).otherTree, actorId, 'link.access_request', linkId),
  ]);
  return { ok: true };
}

// base | full (24 jam) | reject | revoke. Pemegang izin boleh memberi dirinya 24 jam (accountId = '__self').
export async function decideAccess(db, { tree, linkId, actorId, accountId, action, now = new Date() }) {
  const l = await getLink(db, linkId);
  const side = l && (await sideOf(db, l, actorId, tree));
  const selfStop = action === 'revoke' && (accountId === '__self' || accountId === actorId);
  const selfOpen = !!side && action === 'full' && (accountId === '__self' || accountId === actorId) && !!(await getMembership(db, mineOf(l, side).otherTree, actorId));
  if (!side || (!selfStop && !selfOpen && !(await isGrantor(db, l, side, actorId)))) return fail('forbidden');
  if (!['base', 'full', 'reject', 'revoke'].includes(action)) return fail('invalid_action');
  const target = accountId === '__self' || !accountId ? actorId : accountId;
  const m = mineOf(l, side);
  if (!(await getMembership(db, m.tree, target))) return fail('not_found');
  const until = action === 'full' ? sqlTime(new Date(now.getTime() + DAY)) : null;
  const status = action === 'base' || action === 'full' ? 'approved' : 'rejected';
  await db.batch([
    db.prepare(`INSERT INTO link_access (id, link_id, account_id, status, expires_at) VALUES (?1,?2,?3,?4,?5)
      ON CONFLICT (link_id, account_id) DO UPDATE SET status = ?4, expires_at = ?5`).bind(newId(), linkId, target, status, until),
    log(db, m.otherTree, actorId, `link.grant_${action}`, `${linkId}:${target}`),
  ]);
  return { ok: true, expiresAt: until };
}

// pasangan terakhir (paling baru dicatat) dari orang penghubung
function lastSpouse(pairs, id) {
  const mine = pairs.filter((p) => !p.archived_at && (p.person_a === id || p.person_b === id)).sort((a, b) => (a.status !== 'married') - (b.status !== 'married') || (b.start_year || 0) - (a.start_year || 0) || String(b.created_at).localeCompare(String(a.created_at)));
  return mine.length ? (mine[0].person_a === id ? mine[0].person_b : mine[0].person_a) : null;
}

// tampilan dasar pohon `tree` dari kartu `person`: penghubung, ortu, kakak-adik, anak mereka, dan pasangan terakhir penghubung
async function baseView(db, tree, person) {
  const t = forTree(db, tree);
  const edges = (await t.all('SELECT * FROM parent_child_edges WHERE tree_id = ?1')).filter((e) => !e.archived_at);
  const allPairs = (await t.all('SELECT * FROM partnerships WHERE tree_id = ?1')).filter((s) => !s.archived_at);
  const parents = new Set(edges.filter((e) => e.child_id === person).map((e) => e.parent_id));
  const kids = new Set([person, ...edges.filter((e) => parents.has(e.parent_id)).map((e) => e.child_id)]);
  const down = new Set(edges.filter((e) => kids.has(e.parent_id)).map((e) => e.child_id));
  // pasangan terakhir setiap kartu yang tampil, supaya anak tetap punya kedua orang tuanya
  const shown = new Set([...kids, ...down]);
  const keep = new Set([...parents, ...shown, ...[...parents, ...shown].map((id) => lastSpouse(allPairs, id)).filter(Boolean)]);
  const people = await t.all('SELECT * FROM people WHERE tree_id = ?1 AND archived_at IS NULL');
  const up = new Set(), dn = new Set(), hid = new Set(edges.filter((e) => shown.has(e.child_id) && !keep.has(e.parent_id)).map((e) => e.child_id));
  // gembok pasangan: kartu tampil yang punya pasangan tersembunyi; orang yang sudah diarsipkan tidak dihitung
  const alive = new Set(people.map((p) => p.id)), pt = new Set();
  for (const s of allPairs) for (const [a, b] of [[s.person_a, s.person_b], [s.person_b, s.person_a]]) if (keep.has(a) && alive.has(b) && !keep.has(b)) pt.add(a);
  for (const e of edges.filter((x) => alive.has(x.parent_id) && alive.has(x.child_id))) {
    if (keep.has(e.child_id) && !keep.has(e.parent_id)) up.add(e.child_id);
    if (keep.has(e.parent_id) && !keep.has(e.child_id)) dn.add(e.parent_id);
  }
  return {
    people: people.filter((p) => keep.has(p.id)).map((p) => ({ ...p, up: up.has(p.id), dn: dn.has(p.id), pt: pt.has(p.id), hid: hid.has(p.id) })),
    edges: edges.filter((e) => shown.has(e.child_id) && keep.has(e.parent_id)),
    pairs: allPairs.filter((s) => keep.has(s.person_a) && keep.has(s.person_b)),
  };
}

// Hasil dinormalkan untuk si pemanggil: sourcePerson = kartu penghubung di pohon lawan.
export async function readLinked(db, { tree, linkId, accountId, now = new Date() }) {
  const l = await getLink(db, linkId);
  const side = l && (await sideOf(db, l, accountId, tree));
  if (!side) return fail('forbidden');
  const m = mineOf(l, side);
  const row = await db.prepare("SELECT expires_at FROM link_access WHERE link_id = ?1 AND account_id = ?2 AND status = 'approved'").bind(linkId, accountId).first();
  const holder = await isGrantor(db, l, side, accountId);
  const grant = row?.expires_at > sqlTime(now) ? row : null;
  const t = forTree(db, m.otherTree);
  const member = !!(await getMembership(db, m.otherTree, accountId));
  let people, edges, pairs;
  if (grant) {
    people = await t.all('SELECT * FROM people WHERE tree_id = ?1 AND archived_at IS NULL');
    edges = (await t.all('SELECT * FROM parent_child_edges WHERE tree_id = ?1')).filter((e) => !e.archived_at);
    pairs = (await t.all('SELECT * FROM partnerships WHERE tree_id = ?1')).filter((p) => !p.archived_at);
  } else ({ people, edges, pairs } = await baseView(db, m.otherTree, m.otherPerson));
  const keep = new Set(people.map((p) => p.id));
  const done = await db.prepare(`SELECT person_ids FROM link_copies k WHERE k.link_id = ?1 AND k.status = 'approved' AND EXISTS
    (SELECT 1 FROM memberships x WHERE x.account_id = k.account_id AND x.tree_id = ?2 AND x.status = 'active')`).bind(linkId, m.tree).all();
  // jumlah relasi total di pohon sebelah (tanpa nama): klien membandingkannya dengan data lokal untuk memutuskan gembok kartu kembar
  const alive = new Set((await t.all('SELECT id FROM people WHERE tree_id = ?1 AND archived_at IS NULL')).map((r) => r.id));
  const fe = (grant ? edges : (await t.all('SELECT * FROM parent_child_edges WHERE tree_id = ?1')).filter((e) => !e.archived_at)).filter((e) => alive.has(e.parent_id) && alive.has(e.child_id));
  const fp = (grant ? pairs : (await t.all('SELECT * FROM partnerships WHERE tree_id = ?1')).filter((x) => !x.archived_at)).filter((x) => alive.has(x.person_a) && alive.has(x.person_b));
  const cnt = {};
  const inc = (id, k) => { (cnt[id] ??= { pc: 0, cc: 0, sc: 0 })[k]++; };
  for (const e of fe) { inc(e.child_id, 'pc'); inc(e.parent_id, 'cc'); }
  for (const x of fp) { inc(x.person_a, 'sc'); inc(x.person_b, 'sc'); }
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
  return {
    ok: true, full: !!grant, expiresAt: grant?.expires_at ?? null, copied: done.results.flatMap((r) => JSON.parse(r.person_ids)), sourcePerson: m.otherPerson,
    people: people.map((p) => ({ ...pick(p, ['id', 'display_name', 'gender', 'is_deceased', 'up', 'dn', 'pt', 'hid']), pc: cnt[p.id]?.pc ?? 0, cc: cnt[p.id]?.cc ?? 0, sc: cnt[p.id]?.sc ?? 0, birth_year: p.birth_date?.slice(0, 4) ?? null, death_year: p.death_date?.slice(0, 4) ?? null, ...(member ? { birth_date: dateAs(p.birth_date, p.birth_precision), death_date: dateAs(p.death_date, p.death_precision) } : {}) })),
    edges: edges.filter((e) => keep.has(e.parent_id) && keep.has(e.child_id)),
    partnerships: pairs.filter((p) => keep.has(p.person_a) && keep.has(p.person_b)),
  };
}

// Ringkasan kartu poros untuk dicek Owner sebelum menyetujui sambungan.
async function porosCard(db, tree, id) {
  const p = await db.prepare('SELECT display_name, gender, birth_date FROM people WHERE tree_id = ?1 AND id = ?2').bind(tree, id).first();
  const par = (await db.prepare(`SELECT q.display_name AS name FROM parent_child_edges e JOIN people q ON q.id = e.parent_id AND q.tree_id = e.tree_id
    WHERE e.tree_id = ?1 AND e.child_id = ?2 AND q.archived_at IS NULL`).bind(tree, id).all()).results;
  return { name: p?.display_name ?? '', year: p?.birth_date?.slice(0, 4) ?? null, gender: p?.gender ?? null, parents: par.map((r) => r.name) };
}

// Daftar untuk satu pohon, dari sisi pohon itu.
export async function listLinks(db, { treeId, actorId, now = new Date() }) {
  const m = await getMembership(db, treeId, actorId);
  if (!m) return fail('forbidden');
  const all = async (sql, ...v) => (await db.prepare(sql).bind(...v).all()).results;
  const t = sqlTime(now), ownerMe = m.role === 'owner' ? 1 : 0;
  const rows = await all(`SELECT l.*, vt.name AS vname, st.name AS sname FROM tree_links l JOIN family_trees vt ON vt.id = l.viewer_tree JOIN family_trees st ON st.id = l.source_tree
    WHERE (l.viewer_tree = ?1 OR l.source_tree = ?1) AND l.status = 'active'`, treeId);
  const links = [];
  for (const l of rows) {
    const side = await sideOf(db, l, actorId, treeId);
    if (!side) continue;
    const mine = mineOf(l, side), holder = await isGrantor(db, l, side, actorId);
    const a = await db.prepare('SELECT status, expires_at FROM link_access WHERE link_id = ?1 AND account_id = ?2').bind(l.id, actorId).first();
    const member = await getMembership(db, mine.otherTree, actorId);
    const access = a?.status === 'approved' ? (a.expires_at > t ? 'full' : 'base') : a?.status === 'pending' || a?.expires_at === '0' ? 'pending' : 'base';
    links.push({ id: l.id, viewerPerson: mine.person, sourcePerson: mine.otherPerson, sourceName: side === 'v' ? l.sname : l.vname, mine: holder ? 1 : 0, access, until: access === 'full' ? a.expires_at : null, member: member ? 1 : 0, other: mine.otherTree });
  }
  const waiting = await all(`SELECT l.id, t.name AS sourceName FROM tree_links l JOIN family_trees t ON t.id = l.source_tree WHERE l.viewer_tree = ?1 AND l.requested_by = ?2 AND l.status = 'pending'`, treeId, actorId);
  const mem = (tree) => `EXISTS (SELECT 1 FROM memberships x WHERE x.tree_id = ${tree} AND x.account_id = a.account_id AND x.status = 'active')`;
  const mineRows = await all(`SELECT l.id AS linkId, a.account_id AS accountId, c.email AS who, c.display_name AS dname, a.status, a.expires_at AS until FROM link_access a JOIN tree_links l ON l.id = a.link_id JOIN accounts c ON c.id = a.account_id
    WHERE l.status = 'active' AND (l.viewer_tree = ?1 OR l.source_tree = ?1) AND ?3 = 1 AND ${mem('?1')} AND a.account_id <> ?2`, treeId, actorId, ownerMe);
  const inbox = mineRows.filter((r) => r.status === 'pending' || r.until === '0');
  const granted = mineRows.filter((r) => r.status === 'approved');
  let history = [], codes = [];
  if (ownerMe) {
    inbox.push(...(await all(`SELECT l.id AS linkId, t.name AS who, p.display_name AS person, COALESCE(c.display_name || ' · ', '') || c.email AS byWho, c.display_name AS rname, c.email AS remail FROM tree_links l JOIN family_trees t ON t.id = l.viewer_tree
      LEFT JOIN people p ON p.id = l.source_person LEFT JOIN accounts c ON c.id = l.requested_by WHERE l.source_tree = ?1 AND l.status = 'pending'`, treeId)));
    for (const x of inbox.filter((r) => r.linkId && !r.accountId)) {
      const l = await getLink(db, x.linkId);
      x.cmp = { mine: await porosCard(db, treeId, l.source_person), theirs: await porosCard(db, l.viewer_tree, l.viewer_person) };
    }
    try {
      inbox.push(...(await all(`SELECT k.id AS copyId, t.name AS who, (SELECT group_concat(p.display_name, ', ') FROM people p WHERE p.id IN (SELECT value FROM json_each(k.person_ids))) AS names,
          (SELECT display_name FROM accounts WHERE id = k.account_id) AS rname, (SELECT email FROM accounts WHERE id = k.account_id) AS remail
        FROM link_copies k JOIN tree_links l ON l.id = k.link_id JOIN family_trees t ON t.id = CASE WHEN EXISTS (SELECT 1 FROM memberships x WHERE x.tree_id = l.viewer_tree AND x.account_id = k.account_id) THEN l.viewer_tree ELSE l.source_tree END
        WHERE k.status = 'pending' AND l.status = 'active' AND (CASE WHEN EXISTS (SELECT 1 FROM memberships x WHERE x.tree_id = l.viewer_tree AND x.account_id = k.account_id) THEN l.source_tree ELSE l.viewer_tree END) = ?1`, treeId)));
    } catch { /* tabel link_copies belum ada: jangan matikan seluruh daftar */ }
    history = await all(`SELECT c.email AS who, b.email AS byWho, e.action, e.created_at AS at FROM audit_events e JOIN accounts c ON c.id = substr(e.target_id, instr(e.target_id, ':') + 1) LEFT JOIN accounts b ON b.id = e.actor_id
      WHERE e.tree_id = ?1 AND e.action LIKE 'link.grant%' ORDER BY e.created_at DESC LIMIT 30`, treeId);
    codes = await all(`SELECT p.display_name AS person, k.used, k.expires_at AS until,
      (SELECT created_at FROM audit_events WHERE tree_id = ?1 AND action = 'link.code_create' AND target_id = k.code_hash) AS at,
      (SELECT COALESCE(c.display_name, c.email) FROM audit_events e JOIN accounts c ON c.id = e.actor_id WHERE e.tree_id = ?1 AND e.action = 'link.code_use' AND e.target_id = k.code_hash) AS byWho
      FROM link_codes k JOIN people p ON p.id = k.person_id WHERE k.tree_id = ?1 ORDER BY k.expires_at DESC LIMIT 20`, treeId);
  }
  const logs = [], past = [];
  if (ownerMe) {
    const rowsAll = await all(`SELECT l.id, l.status, vt.name AS vname, st.name AS sname, l.viewer_tree, l.source_tree, l.requested_by FROM tree_links l JOIN family_trees vt ON vt.id = l.viewer_tree JOIN family_trees st ON st.id = l.source_tree
      WHERE l.viewer_tree = ?1 OR l.source_tree = ?1`, treeId);
    for (const l of rowsAll) {
      if (l.status === 'revoked') past.push({ id: l.id, other: l.viewer_tree === treeId ? l.source_tree : l.viewer_tree, sourceName: l.viewer_tree === treeId ? l.sname : l.vname });
      const ev = await all(`SELECT COALESCE(c.email, c.display_name) AS who, c.display_name AS dname, e.action, e.created_at AS at, substr(e.target_id, instr(e.target_id, ':') + 1) AS target,
        EXISTS (SELECT 1 FROM memberships x WHERE x.tree_id = ?4 AND x.account_id = e.actor_id AND x.role = 'owner') AS mine,
        (SELECT group_concat(p.display_name, ', ') FROM link_copies k, json_each(k.person_ids) j JOIN people p ON p.id = j.value WHERE k.id = substr(e.target_id, instr(e.target_id, ':') + 1)) AS names
        FROM audit_events e LEFT JOIN accounts c ON c.id = e.actor_id WHERE e.tree_id IN (?1, ?2) AND (e.target_id = ?3 OR e.target_id LIKE ?3 || ':%') ORDER BY e.created_at DESC LIMIT 50`, l.viewer_tree, l.source_tree, l.id, treeId);
      // peminta: akun salinan, akun yang meminta lihat, atau yang memasukkan kode
      for (const e of ev) {
        const rid = e.action.startsWith('link.copy_') ? (await db.prepare('SELECT account_id FROM link_copies WHERE id = ?1').bind(e.target).first())?.account_id
          : e.action.startsWith('link.grant_') ? e.target : l.requested_by;
        const r = rid && (await db.prepare('SELECT display_name, email FROM accounts WHERE id = ?1').bind(rid).first());
        if (r) { e.rname = r.display_name; e.remail = r.email; }
      }
      logs.push(...ev.map((e) => ({ names: e.names, rname: e.rname, remail: e.remail, linkId: l.id, other: l.viewer_tree === treeId ? l.source_tree : l.viewer_tree, dname: e.dname, name: l.viewer_tree === treeId ? l.sname : l.vname, self: e.action.startsWith('link.grant') && e.mine && e.target === actorId ? 1 : 0, who: e.who, action: e.action, at: e.at, mine: e.mine })));
    }
  }
  return { ok: true, logs, past, codes, links, waiting, inbox, granted, incoming: [], history };
}

// Salin kartu: permanen, data lengkap, hanya orang di tampilan dasar pohon lawan. Diajukan Owner pohon tujuan, disetujui Owner pohon asal data.
export async function requestCopy(db, { tree, linkId, actorId, personIds }) {
  const l = await getLink(db, linkId);
  const side = l && (await sideOf(db, l, actorId, tree));
  if (!side || !(await isOwner(db, mineOf(l, side).tree, actorId))) return fail('forbidden');
  const m = mineOf(l, side);
  const allowed = new Set((await baseView(db, m.otherTree, m.otherPerson)).people.map((p) => p.id).filter((i) => i !== m.otherPerson));
  const ids = [...new Set(Array.isArray(personIds) ? personIds : [])].filter((i) => allowed.has(i));
  if (!ids.length) return fail('person_not_found');
  const copyId = newId();
  await db.batch([
    db.prepare("DELETE FROM link_copies WHERE link_id = ?1 AND account_id = ?2 AND status = 'pending'").bind(linkId, actorId),
    db.prepare('INSERT INTO link_copies (id, link_id, account_id, person_ids) VALUES (?1,?2,?3,?4)').bind(copyId, linkId, actorId, JSON.stringify(ids)),
    log(db, m.otherTree, actorId, 'link.copy_request', `${linkId}:${copyId}`),
  ]);
  return { ok: true };
}

export async function decideCopy(db, { copyId, actorId, action }) {
  const k = await db.prepare("SELECT * FROM link_copies WHERE id = ?1 AND status = 'pending'").bind(copyId).first();
  const l = k && (await getLink(db, k.link_id));
  const side = l && l.status === 'active' && (await getMembership(db, l.viewer_tree, k.account_id) ? 'v' : (await getMembership(db, l.source_tree, k.account_id)) ? 's' : null);
  if (!side) return fail('forbidden');
  const m = mineOf(l, side);
  if (!(await isOwner(db, m.otherTree, actorId))) return fail('forbidden');
  if (!['approve', 'reject'].includes(action)) return fail('invalid_action');
  const q = [db.prepare('UPDATE link_copies SET status = ?2 WHERE id = ?1').bind(copyId, action === 'approve' ? 'approved' : 'rejected')];
  let copied = 0;
  if (action === 'approve') {
    const v = await baseView(db, m.otherTree, m.otherPerson);
    const want = new Set(JSON.parse(k.person_ids));
    const mine = await forTree(db, m.tree).all('SELECT * FROM people WHERE tree_id = ?1 AND archived_at IS NULL');
    const year = (d) => d?.slice(0, 4) ?? null, clash = (a, b) => a && b && a !== b;
    const map = new Map([[m.otherPerson, m.person]]);
    const same = (p) => mine.find((x) => x.id !== m.person && x.display_name.trim() === p.display_name.trim() && !clash(x.gender, p.gender) && !clash(year(x.birth_date), year(p.birth_date)));
    for (const p of v.people.filter((p) => want.has(p.id))) {
      const hit = same(p);
      if (hit) { map.set(p.id, hit.id); continue; }
      const id = newId();
      map.set(p.id, id);
      copied += 1;
      q.push(db.prepare('INSERT INTO people (id, tree_id, created_by, display_name, gender, birth_date, birth_precision, death_date, death_precision, is_deceased, birth_visibility, source_note) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)')
        .bind(id, m.tree, k.account_id, p.display_name, p.gender, p.birth_date, p.birth_precision, p.death_date, p.death_precision, p.is_deceased, p.birth_visibility, p.source_note));
    }
    // orang tua yang sudah ada di pohon sendiri ikut disambung walau tidak dicentang
    for (const e of v.edges.filter((e) => want.has(e.child_id) && !map.has(e.parent_id))) {
      const p = v.people.find((x) => x.id === e.parent_id), hit = p && same(p);
      if (hit) map.set(p.id, hit.id);
    }
    for (const e of v.edges) {
      if (!want.has(e.child_id) && !want.has(e.parent_id)) continue;
      const a = map.get(e.parent_id), b = map.get(e.child_id);
      if (a && b) q.push(db.prepare('INSERT OR IGNORE INTO parent_child_edges (id, tree_id, parent_id, child_id, relation_type, custom_label, parent_role) VALUES (?1,?2,?3,?4,?5,?6,?7)').bind(newId(), m.tree, a, b, e.relation_type, e.custom_label, e.parent_role));
    }
    for (const s of v.pairs) {
      const a = map.get(s.person_a), b = map.get(s.person_b);
      if (a && b) q.push(db.prepare('INSERT INTO partnerships (id, tree_id, person_a, person_b, status) SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS (SELECT 1 FROM partnerships WHERE tree_id = ?2 AND ((person_a = ?3 AND person_b = ?4) OR (person_a = ?4 AND person_b = ?3)))').bind(newId(), m.tree, a, b, s.status));
    }
  }
  await db.batch([...q, log(db, m.otherTree, actorId, `link.copy_${action}`, `${l.id}:${k.id}`)]);
  return { ok: true, copied };
}
