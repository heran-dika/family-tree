import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { createGuest, reissueGuest, guestLogin, MAX_GUESTS } from '../src/guest.js';
import { sha256Hex } from '../src/invitations.js';

const T0 = new Date('2026-12-07T10:00:00Z');
function env() {
  const e = freshDb();
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified) VALUES ('owner','o@x',1),('admin','a@x',1),('contrib','c@x',1),('viewer','v@x',1),('out','z@x',1),('gone','g@x',1);
    INSERT INTO family_trees(id,name,created_by) VALUES ('t1','Satu','owner'),('t2','Dua','owner');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t1','owner','owner','active'),('t1','admin','admin','active'),('t1','contrib','contributor','active'),('t1','viewer','viewer','active'),('t1','gone','admin','removed'),('t2','owner','owner','active')`);
  e.mk = (who, over = {}) => createGuest(e.db, { treeId: 't1', actorId: who, name: 'Nenek', role: 'viewer', now: T0, ...over });
  e.audits = (a) => e.count('SELECT COUNT(*) n FROM audit_events WHERE action = ?', a);
  return e;
}

test('Owner dan Admin boleh membuat link tanpa email; peran lain, orang luar, anggota dikeluarkan ditolak', async () => {
  const e = env();
  for (const who of ['owner', 'admin']) {
    const r = await e.mk(who);
    assert.equal(r.ok, true, who);
    assert.ok(r.token.length >= 20);
  }
  for (const who of ['contrib', 'viewer', 'out', 'gone', 'nope']) assert.equal((await e.mk(who)).code, 'forbidden', who);
  assert.equal(e.count('SELECT COUNT(*) n FROM accounts WHERE login_link = 1'), 2);
  assert.equal(e.audits('member.guest_create'), 2);
});

test('akun tamu: tanpa email asli, kuota pohon 0, jadi anggota aktif dengan peran dipilih, hanya hash token tersimpan', async () => {
  const e = env();
  const r = await e.mk('admin', { role: 'contributor' });
  const a = e.sqlite.prepare('SELECT * FROM accounts WHERE id = ?').get(r.accountId);
  assert.deepEqual([a.login_link, a.tree_quota, a.email_verified, a.display_name], [1, 0, 0, 'Nenek']);
  assert.match(a.email, /@guest\.invalid$/);
  const m = e.sqlite.prepare("SELECT role, status FROM memberships WHERE tree_id='t1' AND account_id = ?").get(r.accountId);
  assert.deepEqual([m.role, m.status], ['contributor', 'active']);
  const g = e.sqlite.prepare('SELECT * FROM guest_tokens WHERE account_id = ?').get(r.accountId);
  assert.equal(g.token_hash, await sha256Hex(r.token));
  assert.equal(JSON.stringify(g).includes(r.token), false);
  assert.equal(g.created_by, 'admin');
  assert.equal(g.expires_at, '2026-12-14 10:00:00');
});

test('validasi: peran hanya viewer/contributor, nama wajib dan maks 100 karakter, batas 10 anggota tanpa email', async () => {
  const e = env();
  for (const role of ['admin', 'owner', 'x', undefined]) assert.equal((await e.mk('admin', { role })).code, 'invalid_role', String(role));
  for (const name of ['', '   ', undefined, 5]) assert.equal((await e.mk('admin', { name })).code, 'name_required', String(name));
  assert.equal((await e.mk('admin', { name: 'x'.repeat(101) })).code, 'name_too_long');
  assert.equal((await e.mk('admin', { name: '😀'.repeat(100) })).ok, true);
  for (let i = 1; i < MAX_GUESTS; i++) assert.equal((await e.mk('owner')).ok, true);
  assert.equal((await e.mk('admin')).code, 'too_many_guests');
  assert.equal((await createGuest(e.db, { treeId: 't2', actorId: 'owner', name: 'Lain', role: 'viewer', now: T0 })).ok, true); // batas per pohon
});

test('tukar token: sekali pakai, sesi 180 hari, hanya hash sesi tersimpan', async () => {
  const e = env();
  const { token, accountId } = await e.mk('admin');
  const r = await guestLogin(e.db, { token, now: T0 });
  assert.equal(r.ok, true);
  assert.match(r.cookie, /^__Host-ft_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=15552000$/);
  const raw = r.cookie.split(';')[0].split('=')[1];
  const s = e.sqlite.prepare('SELECT * FROM sessions WHERE account_id = ?').get(accountId);
  assert.equal(s.id, await sha256Hex(raw));
  assert.equal(s.expires_at, '2027-06-05 10:00:00');
  assert.equal((await guestLogin(e.db, { token, now: T0 })).code, 'invalid_link');
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions'), 1);
});

test('tukar token ditolak: kedaluwarsa, bentuk salah, token ngawur; tidak ada sesi', async () => {
  const e = env();
  const { token } = await e.mk('owner');
  assert.equal((await guestLogin(e.db, { token, now: new Date('2026-12-14T10:00:00Z') })).code, 'invalid_link'); // tepat 7 hari
  for (const t of [undefined, '', 'pendek', 'x'.repeat(201), 'a'.repeat(43), 5]) assert.equal((await guestLogin(e.db, { token: t, now: T0 })).code, 'invalid_link', String(t));
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions'), 0);
  assert.equal((await guestLogin(e.db, { token, now: new Date('2026-12-14T09:59:59Z') })).ok, true);
});

test('buat ulang link: Owner dan Admin boleh; token lama mati, sesi lama dihapus, token baru bisa dipakai', async () => {
  const e = env();
  const { token, accountId } = await e.mk('owner');
  await guestLogin(e.db, { token, now: T0 });
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions'), 1);
  const re = (who, id = accountId) => reissueGuest(e.db, { treeId: 't1', actorId: who, accountId: id, now: T0 });
  for (const who of ['contrib', 'viewer', 'out', 'gone']) assert.equal((await re(who)).code, 'forbidden', who);
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions'), 1);
  const r = await re('admin');
  assert.equal(r.ok, true);
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions'), 0);
  assert.equal(e.audits('member.guest_reissue'), 1);
  assert.equal((await guestLogin(e.db, { token, now: T0 })).code, 'invalid_link');
  assert.equal((await guestLogin(e.db, { token: r.token, now: T0 })).ok, true);
  const r2 = await re('owner'); // buat ulang lagi sebelum link sebelumnya dipakai
  assert.equal((await guestLogin(e.db, { token: r2.token, now: T0 })).ok, true);
});

test('buat ulang hanya untuk akun tamu di pohon itu: anggota biasa, orang tidak ada, pohon lain ditolak', async () => {
  const e = env();
  const g1 = await e.mk('owner');
  assert.equal((await reissueGuest(e.db, { treeId: 't1', actorId: 'admin', accountId: 'contrib', now: T0 })).code, 'not_found');
  assert.equal((await reissueGuest(e.db, { treeId: 't1', actorId: 'admin', accountId: 'hantu', now: T0 })).code, 'not_found');
  assert.equal((await reissueGuest(e.db, { treeId: 't2', actorId: 'owner', accountId: g1.accountId, now: T0 })).code, 'not_found');
  assert.equal((await reissueGuest(e.db, { treeId: 't1', actorId: 'admin', accountId: g1.accountId, now: T0 })).ok, true);
});

test('anggota tamu yang dikeluarkan tidak bisa dibuatkan link ulang', async () => {
  const e = env();
  const g = await e.mk('admin');
  e.sqlite.exec(`UPDATE memberships SET status='removed' WHERE account_id='${g.accountId}'`);
  assert.equal((await reissueGuest(e.db, { treeId: 't1', actorId: 'owner', accountId: g.accountId, now: T0 })).code, 'not_found');
});
