import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { SESSION_COOKIE } from '../src/auth.js';
import { sha256Hex } from '../src/invitations.js';
import { handleApi } from '../src/api.js';
import { createGuest, guestLogin, reissueGuest, MAX_GUESTS } from '../src/guest.js';
import { listMembers, removeMember, setMemberRole } from '../src/members.js';
import { listTrees } from '../src/trees.js';

const NOW = new Date('2026-12-01T10:00:00Z');
const BASE = 'https://family-tree.test';
const T = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const TOK = { own: 'a'.repeat(43), adm: 'b'.repeat(43), con: 'c'.repeat(43), vw: 'd'.repeat(43), out: 'e'.repeat(43) };

async function env() {
  const e = freshDb();
  e.sqlite.exec(`
    INSERT INTO accounts(id,email,email_verified,display_name) VALUES ('own','own@x.com',1,'Pemilik'),('adm','adm@x.com',1,'Admin'),('adm2','adm2@x.com',1,'Admin Dua'),('con','con@x.com',1,'Kontributor'),('vw','vw@x.com',1,'Penonton'),('out','out@x.com',1,'Luar');
    INSERT INTO family_trees(id,name,created_by) VALUES ('${T}','Satu','own'),('${U}','Dua','out');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${T}','own','owner','active'),('${T}','adm','admin','active'),('${T}','adm2','admin','active'),('${T}','con','contributor','active'),('${T}','vw','viewer','active'),('${U}','out','owner','active');`);
  for (const [id, t] of Object.entries(TOK)) e.sqlite.prepare('INSERT INTO sessions(id,account_id,expires_at) VALUES (?,?,?)').run(await sha256Hex(t), id, '2099-01-01 00:00:00');
  e.cfg = { DB: e.db };
  e.mem = (tree, acc) => e.sqlite.prepare('SELECT * FROM memberships WHERE tree_id=? AND account_id=?').get(tree, acc);
  e.audit = (a) => e.count('SELECT COUNT(*) n FROM audit_events WHERE action = ?', a);
  return e;
}
const call = (e, path, { who = 'own', method = 'GET', body, origin = BASE } = {}) =>
  handleApi(new Request(`${BASE}${path}`, { method, headers: { ...(who ? { cookie: `${SESSION_COOKIE}=${TOK[who]}` } : {}), origin, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), e.cfg, { now: NOW });
const J = async (r) => { r = await r; return { status: r.status, ...(await r.json()) }; };
const guest = (e, who, over = {}) => createGuest(e.db, { treeId: T, actorId: who, name: 'Nenek', role: 'viewer', now: NOW, ...over });

// ---------- guest.js ----------
test('buat link tamu: Owner dan Admin boleh; Contributor, Viewer, orang luar ditolak; tidak ada yang dibuat', async () => {
  const e = await env();
  for (const who of ['con', 'vw', 'out']) assert.equal((await guest(e, who)).code, 'forbidden', who);
  assert.equal(e.count('SELECT COUNT(*) n FROM accounts WHERE login_link = 1'), 0);
  for (const who of ['own', 'adm']) { const r = await guest(e, who, { name: `Nenek ${who}` }); assert.equal(r.ok, true, who); assert.ok(r.token.length >= 40); }
  assert.equal(e.count('SELECT COUNT(*) n FROM accounts WHERE login_link = 1'), 2);
});

test('akun tamu: tanpa email asli, tidak bisa membuat pohon, anggota aktif dengan peran pilihan, audit tercatat, token hanya hash', async () => {
  const e = await env();
  const r = await guest(e, 'adm', { role: 'contributor' });
  const a = e.sqlite.prepare('SELECT * FROM accounts WHERE id = ?').get(r.accountId);
  assert.deepEqual([a.login_link, a.email_verified, a.tree_quota, a.display_name], [1, 0, 0, 'Nenek']);
  assert.match(a.email, /@guest\.invalid$/);
  assert.deepEqual([e.mem(T, r.accountId).role, e.mem(T, r.accountId).status], ['contributor', 'active']);
  assert.equal(e.audit('member.guest_create'), 1);
  const g = e.sqlite.prepare('SELECT * FROM guest_tokens').get();
  assert.equal(g.token_hash, await sha256Hex(r.token));
  assert.equal(g.created_by, 'adm');
  assert.equal(g.expires_at, '2026-12-08 10:00:00'); // 7 hari
  assert.ok(!JSON.stringify([...e.sqlite.prepare('SELECT * FROM guest_tokens').all()]).includes(r.token));
});

test('buat link tamu: validasi peran dan nama, peran Admin/Owner tidak bisa, batas jumlah', async () => {
  const e = await env();
  for (const role of ['admin', 'owner', 'x', undefined]) assert.equal((await guest(e, 'own', { role })).code, 'invalid_role', String(role));
  for (const name of ['', '   ', undefined, 5]) assert.equal((await guest(e, 'own', { name })).code, 'name_required', String(name));
  assert.equal((await guest(e, 'own', { name: 'x'.repeat(101) })).code, 'name_too_long');
  assert.equal((await guest(e, 'own', { name: '😀'.repeat(100) })).ok, true);
  for (let i = 1; i < MAX_GUESTS; i++) assert.equal((await guest(e, 'own', { name: `G${i}` })).ok, true);
  assert.equal((await guest(e, 'own', { name: 'Lebih' })).code, 'too_many_guests');
  assert.equal(e.count('SELECT COUNT(*) n FROM accounts WHERE login_link = 1'), MAX_GUESTS);
});

test('tukar token: sesi dibuat sekali; pemakaian kedua, token ngawur, kedaluwarsa, dan dicabut ditolak', async () => {
  const e = await env();
  const r = await guest(e, 'own');
  const x = await guestLogin(e.db, { token: r.token, now: NOW });
  assert.equal(x.ok, true);
  assert.match(x.cookie, /^__Host-ft_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=15552000$/);
  const sess = x.cookie.split(';')[0].split('=')[1];
  const row = e.sqlite.prepare('SELECT * FROM sessions WHERE account_id = ?').get(r.accountId);
  assert.equal(row.id, await sha256Hex(sess)); // hanya hash
  assert.equal(row.expires_at, '2027-05-30 10:00:00'); // 180 hari
  assert.equal((await guestLogin(e.db, { token: r.token, now: NOW })).code, 'invalid_link');
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions WHERE account_id = ?', r.accountId), 1);
  for (const bad of ['', 'pendek', 5, null, 'x'.repeat(201), 'z'.repeat(43)]) assert.equal((await guestLogin(e.db, { token: bad, now: NOW })).code, 'invalid_link', String(bad));
  const old = await guest(e, 'own', { name: 'Lama' });
  assert.equal((await guestLogin(e.db, { token: old.token, now: new Date('2026-12-08T10:00:00Z') })).code, 'invalid_link'); // tepat 7 hari
  const ok = await guest(e, 'own', { name: 'Baru' });
  assert.equal((await guestLogin(e.db, { token: ok.token, now: new Date('2026-12-08T09:59:59Z') })).ok, true);
});

test('balapan: dua penukaran token yang sama, hanya satu sesi', async () => {
  const e = await env();
  const r = await guest(e, 'own');
  const real = e.db.batch.bind(e.db);
  let first = true;
  e.db.batch = async (s) => { if (first) { first = false; await guestLogin(e.db, { token: r.token, now: NOW }); } return real(s); };
  const second = await guestLogin(e.db, { token: r.token, now: NOW });
  assert.equal(second.code, 'invalid_link');
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions WHERE account_id = ?', r.accountId), 1);
});

test('buat ulang link: token lama mati, semua sesi akun itu dihapus, token baru bisa dipakai; hanya Owner/Admin, hanya akun tamu', async () => {
  const e = await env();
  const r = await guest(e, 'own');
  const first = await guestLogin(e.db, { token: r.token, now: NOW });
  assert.equal(first.ok, true);
  const nu = await reissueGuest(e.db, { treeId: T, actorId: 'adm', accountId: r.accountId, now: NOW });
  assert.equal(nu.ok, true);
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions WHERE account_id = ?', r.accountId), 0);
  assert.equal((await guestLogin(e.db, { token: r.token, now: NOW })).code, 'invalid_link');
  assert.equal((await guestLogin(e.db, { token: nu.token, now: NOW })).ok, true);
  assert.equal(e.audit('member.guest_reissue'), 1);
  for (const who of ['con', 'vw', 'out']) assert.equal((await reissueGuest(e.db, { treeId: T, actorId: who, accountId: r.accountId, now: NOW })).code, 'forbidden', who);
  assert.equal((await reissueGuest(e.db, { treeId: T, actorId: 'own', accountId: 'con', now: NOW })).code, 'not_found'); // bukan tamu
  assert.equal((await reissueGuest(e.db, { treeId: U, actorId: 'out', accountId: r.accountId, now: NOW })).code, 'not_found'); // pohon lain
});

test('buat ulang link untuk tamu yang sudah dikeluarkan ditolak; token yang belum dipakai dicabut saat dibuat ulang', async () => {
  const e = await env();
  const r = await guest(e, 'own');
  const nu = await reissueGuest(e.db, { treeId: T, actorId: 'own', accountId: r.accountId, now: NOW });
  assert.equal((await guestLogin(e.db, { token: r.token, now: NOW })).code, 'invalid_link');
  assert.ok(e.sqlite.prepare('SELECT revoked_at FROM guest_tokens WHERE token_hash = ?').get(await sha256Hex(r.token)).revoked_at);
  await removeMember(e.db, { treeId: T, actorId: 'own', accountId: r.accountId });
  assert.equal((await reissueGuest(e.db, { treeId: T, actorId: 'own', accountId: r.accountId, now: NOW })).code, 'not_found');
  assert.ok(nu.token);
});

// ---------- members.js ----------
test('daftar anggota Owner/Admin: lengkap dengan email, tamu tanpa email, sesi, id akun', async () => {
  const e = await env();
  const g = await guest(e, 'own');
  await guestLogin(e.db, { token: g.token, now: NOW });
  for (const who of ['own', 'adm']) {
    const l = await listMembers(e.db, { treeId: T, actorId: who, now: NOW });
    assert.equal(l.manager, true);
    const by = Object.fromEntries(l.members.map((m) => [m.accountId, m]));
    assert.equal(by.con.email, 'con@x.com');
    assert.deepEqual([by[g.accountId].email, by[g.accountId].guest, by[g.accountId].sessionExpiresAt], [null, true, '2027-05-30T10:00:00Z']);
    assert.equal(by[who].self, true);
    assert.deepEqual(l.members.map((m) => m.role).slice(0, 3), ['owner', 'admin', 'admin']);
  }
});

test('daftar anggota Contributor/Viewer: semua anggota aktif, hanya nama/peran/lastSeenAt/self; tanpa email, id akun, sesi, status tamu', async () => {
  const e = await env();
  const g = await guest(e, 'own');
  await guestLogin(e.db, { token: g.token, now: NOW });
  e.sqlite.exec(`UPDATE memberships SET last_seen_at = '2026-12-01 08:30:00' WHERE account_id = 'con'`);
  for (const who of ['con', 'vw']) {
    const l = await listMembers(e.db, { treeId: T, actorId: who, now: NOW });
    assert.equal(l.manager, false);
    assert.deepEqual(l.members.map((m) => [m.name, m.role]), [['Pemilik', 'owner'], ['Admin', 'admin'], ['Admin Dua', 'admin'], ['Kontributor', 'contributor'], ['Nenek', 'viewer'], ['Penonton', 'viewer']]);
    for (const m of l.members) assert.deepEqual(Object.keys(m).sort(), ['lastSeenAt', 'name', 'role', 'self']);
    assert.equal(l.members.find((m) => m.name === 'Kontributor').lastSeenAt, '2026-12-01T08:30:00Z');
    assert.equal(l.members.filter((m) => m.self).length, 1);
    const raw = JSON.stringify(l);
    for (const leak of ['@', 'guest.invalid', 'accountId', 'sessionExpiresAt', 'guest"', '2027']) assert.ok(!raw.includes(leak), `${who} bocor ${leak}`);
  }
  assert.equal((await listMembers(e.db, { treeId: T, actorId: 'out', now: NOW })).code, 'forbidden');
  assert.equal((await listMembers(e.db, { treeId: T, actorId: 'zzz', now: NOW })).code, 'forbidden');
  e.sqlite.exec(`UPDATE memberships SET status = 'removed' WHERE account_id = 'vw'`);
  assert.equal((await listMembers(e.db, { treeId: T, actorId: 'vw', now: NOW })).code, 'forbidden');
  assert.ok(!(await listMembers(e.db, { treeId: T, actorId: 'con', now: NOW })).members.some((m) => m.name === 'Penonton')); // yang dikeluarkan hilang dari daftar
  e.sqlite.exec(`UPDATE memberships SET status = 'pending' WHERE account_id = 'con'`);
  assert.equal((await listMembers(e.db, { treeId: T, actorId: 'con', now: NOW })).code, 'forbidden');
});

test('lastSeenAt juga dikirim ke Owner/Admin bersama email dan sesi', async () => {
  const e = await env();
  e.sqlite.exec(`UPDATE memberships SET last_seen_at = '2026-11-30 01:02:03' WHERE account_id = 'con'`);
  const l = await listMembers(e.db, { treeId: T, actorId: 'adm', now: NOW });
  const c = l.members.find((m) => m.accountId === 'con');
  assert.deepEqual([c.lastSeenAt, c.email], ['2026-11-30T01:02:03Z', 'con@x.com']);
  assert.equal(l.members.find((m) => m.accountId === 'vw').lastSeenAt, null);
});

test('daftar anggota tidak pernah memuat anggota pohon lain', async () => {
  const e = await env();
  const l = await listMembers(e.db, { treeId: T, actorId: 'own', now: NOW });
  assert.ok(!JSON.stringify(l).includes('out@x.com'));
  assert.equal((await listMembers(e.db, { treeId: U, actorId: 'own', now: NOW })).code, 'forbidden');
});

test('ganti peran: hanya Viewer<->Contributor; Admin/Owner tidak bisa diubah atau dibuat; diri sendiri tidak; Contributor/Viewer tidak boleh', async () => {
  const e = await env();
  const set = (who, acc, role) => setMemberRole(e.db, { treeId: T, actorId: who, accountId: acc, role });
  assert.deepEqual(await set('adm', 'vw', 'contributor'), { ok: true, role: 'contributor' });
  assert.equal(e.mem(T, 'vw').role, 'contributor');
  const a = e.sqlite.prepare("SELECT * FROM audit_events WHERE action='member.set_role'").get();
  assert.deepEqual([JSON.parse(a.before_json).role, JSON.parse(a.after_json).role, a.actor_id, a.target_id], ['viewer', 'contributor', 'adm', 'vw']);
  assert.equal((await set('own', 'vw', 'viewer')).ok, true);
  assert.equal((await set('own', 'vw', 'viewer')).ok, true); // sama: tanpa audit baru
  assert.equal(e.audit('member.set_role'), 2);
  for (const role of ['admin', 'owner', 'x', undefined]) assert.equal((await set('own', 'con', role)).code, 'invalid_role', String(role));
  assert.equal((await set('own', 'adm', 'viewer')).code, 'forbidden'); // tidak menurunkan Admin
  assert.equal((await set('adm', 'own', 'viewer')).code, 'forbidden');
  assert.equal((await set('own', 'own', 'viewer')).code, 'forbidden');
  for (const who of ['con', 'vw', 'out']) assert.equal((await set(who, 'con', 'viewer')).code, 'forbidden', who);
  assert.equal((await set('own', 'out', 'viewer')).code, 'not_found'); // anggota pohon lain tidak ditemukan di pohon ini
  assert.equal(e.mem(T, 'adm').role, 'admin');
  assert.equal(e.mem(U, 'out').role, 'owner');
});

test('keluarkan anggota: Admin hanya Viewer/Contributor; Owner juga Admin; Owner tidak; diri sendiri tidak; profil dan relasi tetap', async () => {
  const e = await env();
  e.sqlite.exec(`INSERT INTO people(id,tree_id,display_name) VALUES ('p1','${T}','Budi'); INSERT INTO account_person_links(tree_id,account_id,person_id,status) VALUES ('${T}','con','p1','active')`);
  const rm = (who, acc) => removeMember(e.db, { treeId: T, actorId: who, accountId: acc });
  assert.equal((await rm('adm', 'adm2')).code, 'forbidden');
  assert.equal((await rm('adm', 'own')).code, 'forbidden');
  assert.equal((await rm('own', 'own')).code, 'forbidden');
  for (const who of ['con', 'vw', 'out']) assert.equal((await rm(who, 'vw')).code, 'forbidden', who);
  assert.equal((await rm('own', 'out')).code, 'not_found');
  assert.equal(e.mem(T, 'adm2').status, 'active');
  assert.equal((await rm('adm', 'con')).ok, true);
  assert.equal(e.mem(T, 'con').status, 'removed');
  assert.equal(e.count('SELECT COUNT(*) n FROM people WHERE id = ?', 'p1'), 1);
  assert.equal((await rm('adm', 'con')).code, 'not_found'); // sudah keluar
  assert.equal((await rm('own', 'adm2')).ok, true);
  assert.equal(e.audit('member.remove'), 2);
  assert.equal((await listMembers(e.db, { treeId: T, actorId: 'con', now: NOW })).code, 'forbidden'); // akses langsung hilang
});

// ---------- rute ----------
test('rute /guests: 201 dengan token, Admin boleh, Contributor 403, id bukan UUID 404, Origin salah 403, tanpa sesi 401', async () => {
  const e = await env();
  const ok = await J(await call(e, `/api/trees/${T}/guests`, { who: 'adm', method: 'POST', body: { name: 'Nenek', role: 'viewer' } }));
  assert.deepEqual([ok.status, ok.ok, typeof ok.token, typeof ok.accountId], [201, true, 'string', 'string']);
  assert.equal((await J(await call(e, `/api/trees/${T}/guests`, { who: 'con', method: 'POST', body: { name: 'N', role: 'viewer' } }))).status, 403);
  assert.equal((await J(await call(e, `/api/trees/${T}/guests`, { method: 'POST', body: { name: 'N', role: 'admin' } }))).code, 'invalid_role');
  assert.equal((await call(e, `/api/trees/bukan-uuid/guests`, { method: 'POST', body: {} })).status, 404);
  assert.equal((await call(e, `/api/trees/${T}/guests`, { method: 'POST', body: { name: 'N', role: 'viewer' }, origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(e, `/api/trees/${T}/guests`, { who: null, method: 'POST', body: {} })).status, 401);
  assert.equal((await call(e, `/api/trees/${T}/guests`, { method: 'GET' })).status, 405);
  const re = await J(await call(e, `/api/trees/${T}/guests/${ok.accountId}`, { method: 'POST', body: {} }));
  assert.deepEqual([re.status, re.ok, re.token === ok.token], [200, true, false]);
  assert.equal((await call(e, `/api/trees/${T}/guests/bukan-uuid`, { method: 'POST', body: {} })).status, 404);
  assert.equal((await J(await call(e, `/api/trees/${T}/guests/${ok.accountId}`, { who: 'vw', method: 'POST', body: {} }))).status, 403);
});

test('rute /api/auth/guest: tanpa sesi, Set-Cookie, token pakai-sekali; Origin wajib; setelah itu /api/trees terbuka', async () => {
  const e = await env();
  const g = await guest(e, 'own', { role: 'contributor' });
  const bad = (o) => handleApi(new Request(`${BASE}/api/auth/guest`, { method: 'POST', headers: { ...o, 'content-type': 'application/json' }, body: JSON.stringify({ token: g.token }) }), e.cfg, { now: NOW });
  assert.equal((await bad({})).status, 403);
  assert.equal((await bad({ origin: 'https://evil.example' })).status, 403);
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions WHERE account_id = ?', g.accountId), 0);
  const ok = await bad({ origin: BASE });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
  assert.equal((await bad({ origin: BASE })).status, 404);
  const list = await handleApi(new Request(`${BASE}/api/trees`, { headers: { cookie: cookie.split(';')[0] } }), e.cfg, { now: NOW });
  const body = await list.json();
  assert.deepEqual(body.trees, [{ id: T, name: 'Satu', role: 'contributor' }]); // tamu bukan manager: tanpa memberCount
  const mk = await handleApi(new Request(`${BASE}/api/trees`, { method: 'POST', headers: { cookie: cookie.split(';')[0], origin: BASE, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'X', selfName: 'Y' }) }), e.cfg, { now: NOW });
  assert.equal(mk.status, 409); // tree_quota 0
  assert.equal((await mk.json()).code, 'tree_limit');
});

test('rute /members: Owner/Admin lengkap; Contributor/Viewer semua anggota tanpa email; /members/:id hanya Owner/Admin', async () => {
  const e = await env();
  const m = (who) => J(call(e, `/api/trees/${T}/members`, { who }));
  const o = await m('own');
  assert.deepEqual([o.status, o.manager, o.members.length], [200, true, 5]);
  assert.ok(o.members.some((x) => x.email === 'con@x.com'));
  for (const who of ['con', 'vw']) { const r = await m(who); assert.deepEqual([r.status, r.manager, r.members.length], [200, false, 5]); assert.ok(!JSON.stringify(r).includes('@')); }
  assert.equal((await m('out')).status, 403);
  const act = (who, acc, body) => J(call(e, `/api/trees/${T}/members/${acc}`, { who, method: 'POST', body }));
  const conId = '33333333-3333-4333-8333-333333333333';
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified) VALUES ('${conId}','m@x.com',1); INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${T}','${conId}','viewer','active')`);
  assert.equal((await act('vw', conId, { action: 'remove' })).status, 403);
  assert.equal((await act('con', conId, { action: 'role', role: 'contributor' })).status, 403);
  assert.deepEqual((await act('adm', conId, { action: 'role', role: 'contributor' })).role, 'contributor');
  assert.equal((await act('adm', conId, { action: 'hapus' })).code, 'bad_action');
  assert.equal((await act('adm', 'bukan-uuid', { action: 'remove' })).status, 404);
  assert.equal((await act('adm', conId, { action: 'remove' })).ok, true);
  assert.equal(e.mem(T, conId).status, 'removed');
});

test('daftar pohon: memberCount hanya untuk Owner/Admin, menghitung anggota aktif saja', async () => {
  const e = await env();
  e.sqlite.exec(`UPDATE memberships SET status='removed' WHERE account_id='vw'; INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${U}','con','viewer','active')`);
  assert.deepEqual(await listTrees(e.db, 'own'), [{ id: T, name: 'Satu', role: 'owner', memberCount: 4 }]);
  assert.deepEqual(await listTrees(e.db, 'adm'), [{ id: T, name: 'Satu', role: 'admin', memberCount: 4 }]);
  assert.deepEqual((await listTrees(e.db, 'con')).map((t) => [t.name, t.role, 'memberCount' in t]), [['Satu', 'contributor', false], ['Dua', 'viewer', false]]);
  assert.deepEqual(await listTrees(e.db, 'out'), [{ id: U, name: 'Dua', role: 'owner', memberCount: 2 }]);
});
