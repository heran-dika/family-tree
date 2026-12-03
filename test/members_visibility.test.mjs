import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { SESSION_COOKIE } from '../src/auth.js';
import { sha256Hex } from '../src/invitations.js';
import { handleApi } from '../src/api.js';
import { SEEN_INTERVAL, listMembers, touchSeen } from '../src/members.js';

const BASE = 'https://family-tree.test';
const NOW = new Date('2026-12-03T10:00:00Z');
const TID = '11111111-1111-4111-8111-111111111111';
const V2 = '33333333-3333-4333-8333-333333333333';
const OTHER = '22222222-2222-4222-8222-222222222222';
const TOK = { owner: 'a'.repeat(43), adm: 'b'.repeat(43), con: 'c'.repeat(43), view: 'd'.repeat(43), [V2]: 'f'.repeat(43), out: 'e'.repeat(43) };
async function env() {
  const e = freshDb();
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified,display_name,login_link) VALUES ('owner','owner@x.com',1,'Pemilik',0),('adm','adm@x.com',1,'Admin',0),('con','con@x.com',1,'Kontributor',0),('view','view@x.com',1,'Penonton',0),('${V2}','guest-1@guest.invalid',0,'Nenek',1),('out','out@x.com',1,'Luar',0),('gone','gone@x.com',1,'Keluar',0);
    INSERT INTO family_trees(id,name,created_by) VALUES ('${TID}','T','owner'),('${OTHER}','U','owner');
    INSERT INTO memberships(tree_id,account_id,role,status,last_seen_at) VALUES ('${TID}','owner','owner','active','2026-12-03 09:30:00'),('${TID}','adm','admin','active',NULL),('${TID}','con','contributor','active','2026-11-30 08:00:00'),('${TID}','view','viewer','active',NULL),('${TID}','${V2}','viewer','active',NULL),('${TID}','gone','viewer','removed','2026-11-01 00:00:00'),('${OTHER}','view','viewer','active',NULL);
    INSERT INTO people(id,tree_id,display_name) VALUES ('p','${TID}','P');
    INSERT INTO sessions(id,account_id,expires_at) VALUES ('s1','${V2}','2026-12-05 10:00:00')`);
  for (const [id, t] of Object.entries(TOK)) e.sqlite.prepare('INSERT INTO sessions(id,account_id,expires_at) VALUES (?,?,?)').run(await sha256Hex(t), id, '2099-01-01 00:00:00');
  e.seen = (acc, tree = TID) => e.sqlite.prepare('SELECT last_seen_at s FROM memberships WHERE tree_id=? AND account_id=?').get(tree, acc).s;
  return e;
}
const list = (e, actorId) => listMembers(e.db, { treeId: TID, actorId, now: NOW });
const api = (e, path, { who = 'owner', method = 'GET', body, now = NOW } = {}) =>
  handleApi(new Request(`${BASE}${path}`, { method, headers: { cookie: `${SESSION_COOKIE}=${TOK[who]}`, origin: BASE, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }), { DB: e.db }, { now });

test('semua anggota aktif boleh melihat daftar; orang luar dan anggota dikeluarkan tidak', async () => {
  const e = await env();
  for (const who of ['owner', 'adm', 'con', 'view', V2]) assert.equal((await list(e, who)).ok, true, who);
  for (const who of ['out', 'gone', 'hantu']) assert.equal((await list(e, who)).code, 'forbidden', who);
});

test('anggota biasa melihat SEMUA anggota aktif (termasuk sesama Viewer), berurutan peran, tanpa yang dikeluarkan', async () => {
  const e = await env();
  for (const who of ['view', 'con']) {
    const r = await list(e, who);
    assert.deepEqual(r.members.map((m) => [m.name, m.role]), [['Pemilik', 'owner'], ['Admin', 'admin'], ['Kontributor', 'contributor'], ['Nenek', 'viewer'], ['Penonton', 'viewer']], who);
  }
});

test('anggota biasa TIDAK menerima email, penanda tanpa-email, atau sisa sesi (disaring di server)', async () => {
  const e = await env();
  for (const who of ['view', V2, 'con']) {
    const r = await list(e, who);
    for (const m of r.members) assert.deepEqual(Object.keys(m).sort(), ['accountId', 'lastSeenAt', 'name', 'role', 'self', 'since'], `${who}:${m.name}`);
    const raw = JSON.stringify(r);
    for (const leak of ['@x.com', 'guest.invalid', 'sessionExpiresAt', 'email', 'guest']) assert.ok(!raw.includes(leak), `${who} bocor ${leak}`);
  }
});

test('Owner/Admin tetap menerima email, penanda tamu, dan sisa sesi', async () => {
  const e = await env();
  for (const who of ['owner', 'adm']) {
    const by = Object.fromEntries((await list(e, who)).members.map((m) => [m.name, m]));
    assert.deepEqual([by.Admin.email, by.Admin.guest, by.Nenek.email, by.Nenek.guest, by.Nenek.sessionExpiresAt, by.Pemilik.sessionExpiresAt], ['adm@x.com', false, null, true, '2099-01-01T00:00:00Z', '2099-01-01T00:00:00Z'], who);
  }
});

test('lastSeenAt: ISO UTC untuk yang pernah berkunjung, null untuk yang belum; terlihat oleh semua peran; self ditandai', async () => {
  const e = await env();
  for (const who of ['view', 'con', 'adm', 'owner']) {
    const by = Object.fromEntries((await list(e, who)).members.map((m) => [m.name, m]));
    assert.deepEqual([by.Pemilik.lastSeenAt, by.Kontributor.lastSeenAt, by.Admin.lastSeenAt, by.Penonton.lastSeenAt], ['2026-12-03T09:30:00Z', '2026-11-30T08:00:00Z', null, null], who);
  }
  const v = (await list(e, 'view')).members;
  assert.deepEqual(v.filter((m) => m.self).map((m) => m.name), ['Penonton']);
});

test('daftar tidak memuat anggota pohon lain', async () => {
  const e = await env();
  assert.equal((await listMembers(e.db, { treeId: OTHER, actorId: 'view', now: NOW })).members.length, 1);
  assert.equal((await listMembers(e.db, { treeId: OTHER, actorId: 'con', now: NOW })).code, 'forbidden');
});

test('touchSeen: mengisi bila kosong; tidak menulis dalam 1 jam; menulis setelahnya', async () => {
  const e = await env();
  await touchSeen(e.db, { treeId: TID, accountId: 'adm', now: NOW });
  assert.equal(e.seen('adm'), '2026-12-03 10:00:00');
  await touchSeen(e.db, { treeId: TID, accountId: 'adm', now: new Date(NOW.getTime() + SEEN_INTERVAL - 1000) });
  assert.equal(e.seen('adm'), '2026-12-03 10:00:00');
  const later = new Date(NOW.getTime() + SEEN_INTERVAL);
  await touchSeen(e.db, { treeId: TID, accountId: 'adm', now: later });
  assert.equal(e.seen('adm'), '2026-12-03 11:00:00');
});

test('touchSeen: tidak menyentuh anggota lain, pohon lain, anggota dikeluarkan, atau orang luar', async () => {
  const e = await env();
  await touchSeen(e.db, { treeId: TID, accountId: 'view', now: NOW });
  assert.equal(e.seen(V2), null);
  assert.equal(e.seen('view', OTHER), null);
  await touchSeen(e.db, { treeId: TID, accountId: 'gone', now: NOW });
  assert.equal(e.seen('gone'), '2026-11-01 00:00:00');
  await touchSeen(e.db, { treeId: TID, accountId: 'out', now: NOW });
  assert.equal(e.sqlite.prepare("SELECT COUNT(*) n FROM memberships WHERE account_id='out'").get().n, 0);
});

test('API: membuka pohon mencatat kunjungan; Viewer membaca /members tanpa email; kunjungan terlihat', async () => {
  const e = await env();
  assert.equal(e.seen('view'), null);
  assert.equal((await api(e, `/api/trees/${TID}`, { who: 'view' })).status, 200);
  assert.equal(e.seen('view'), '2026-12-03 10:00:00');
  const r = await api(e, `/api/trees/${TID}/members`, { who: 'con' });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.members.find((m) => m.name === 'Penonton').lastSeenAt, '2026-12-03T10:00:00Z');
  assert.ok(!JSON.stringify(body).includes('@x.com'));
  assert.equal((await api(e, `/api/trees/${TID}/members`, { who: 'out' })).status, 403);
});

test('API: membaca /members sendiri tidak dihitung kunjungan; orang luar membuka pohon tidak mencatat apa pun', async () => {
  const e = await env();
  await api(e, `/api/trees/${TID}/members`, { who: 'adm' });
  assert.equal(e.seen('adm'), null);
  assert.equal((await api(e, `/api/trees/${TID}`, { who: 'out' })).status, 403);
  assert.equal(e.sqlite.prepare("SELECT COUNT(*) n FROM memberships WHERE account_id='out'").get().n, 0);
});

test('API: mengelola anggota tetap hanya Owner/Admin (Viewer dan Contributor ditolak)', async () => {
  const e = await env();
  for (const who of ['view', 'con']) {
    assert.equal((await api(e, `/api/trees/${TID}/members/33333333-3333-4333-8333-333333333333`, { who, method: 'POST', body: { action: 'remove' } })).status, 403, who);
    assert.equal((await api(e, `/api/trees/${TID}/members/33333333-3333-4333-8333-333333333333`, { who, method: 'POST', body: { action: 'role', role: 'contributor' } })).status, 403, who);
  }
  assert.equal(e.sqlite.prepare(`SELECT status s FROM memberships WHERE account_id='${V2}' AND tree_id=?`).get(TID).s, 'active');
});
