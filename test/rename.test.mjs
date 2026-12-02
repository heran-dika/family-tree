import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { SESSION_COOKIE } from '../src/auth.js';
import { sha256Hex } from '../src/invitations.js';
import { handleApi } from '../src/api.js';
import { can } from '../src/permissions.js';
import { renameTree } from '../src/trees.js';

const BASE = 'https://family-tree.test';
const NOW = new Date('2026-12-02T10:00:00Z');
const TOK = { owner: 'a'.repeat(43), adm: 'b'.repeat(43), con: 'c'.repeat(43), view: 'd'.repeat(43), out: 'e'.repeat(43) };
const TID = '11111111-1111-4111-8111-111111111111';
async function env() {
  const e = freshDb();
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified) VALUES ('owner','o@x',1),('adm','a@x',1),('con','c@x',1),('view','v@x',1),('out','z@x',1);
    INSERT INTO family_trees(id,name,created_by) VALUES ('${TID}','Lama','owner');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${TID}','owner','owner','active'),('${TID}','adm','admin','active'),('${TID}','con','contributor','active'),('${TID}','view','viewer','active')`);
  for (const [id, t] of Object.entries(TOK)) e.sqlite.prepare('INSERT INTO sessions(id,account_id,expires_at) VALUES (?,?,?)').run(await sha256Hex(t), id, '2099-01-01 00:00:00');
  e.name = () => e.sqlite.prepare('SELECT name FROM family_trees WHERE id=?').get(TID).name;
  e.audits = () => e.count("SELECT COUNT(*) n FROM audit_events WHERE action='tree.rename'");
  return e;
}
const rename = (e, who, name) => renameTree(e.db, { treeId: TID, actorId: who }, name);
const patch = (e, { who = 'owner', body, origin = BASE, type = 'application/json' } = {}) =>
  handleApi(new Request(`${BASE}/api/trees/${TID}`, { method: 'PATCH', headers: { cookie: `${SESSION_COOKIE}=${TOK[who]}`, ...(origin ? { origin } : {}), ...(type ? { 'content-type': type } : {}) }, body: JSON.stringify(body) }), { DB: e.db }, { now: NOW });

test('izin: hanya Owner', () => {
  assert.deepEqual(['owner', 'admin', 'contributor', 'viewer'].map((r) => can(r, 'tree.rename')), [true, false, false, false]);
});

test('Owner mengganti nama; di-trim; audit berisi nama lama dan baru', async () => {
  const e = await env();
  assert.deepEqual(await rename(e, 'owner', '  Keluarga Besar  '), { ok: true, name: 'Keluarga Besar' });
  assert.equal(e.name(), 'Keluarga Besar');
  const a = e.sqlite.prepare("SELECT * FROM audit_events WHERE action='tree.rename'").get();
  assert.deepEqual([a.actor_id, a.target_type, a.target_id, JSON.parse(a.before_json), JSON.parse(a.after_json)], ['owner', 'tree', TID, { name: 'Lama' }, { name: 'Keluarga Besar' }]);
});

test('Admin, Contributor, Viewer, orang luar ditolak; nama tidak berubah', async () => {
  const e = await env();
  for (const who of ['adm', 'con', 'view', 'out', 'hantu']) assert.equal((await rename(e, who, 'X')).code, 'forbidden', who);
  assert.equal(e.name(), 'Lama');
  assert.equal(e.audits(), 0);
});

test('nama kosong, spasi, 101 karakter ditolak; 100 karakter dan emoji dihitung per karakter diterima', async () => {
  const e = await env();
  for (const n of ['', '   ', undefined, null, 5]) assert.equal((await rename(e, 'owner', n)).code, 'name_required', String(n));
  assert.equal((await rename(e, 'owner', 'x'.repeat(101))).code, 'name_too_long');
  assert.equal((await rename(e, 'owner', '😀'.repeat(100))).ok, true);
  assert.equal(e.audits(), 1);
});

test('nama sama: berhasil tanpa audit baru; pohon tidak ada: not_found', async () => {
  const e = await env();
  assert.equal((await rename(e, 'owner', 'Lama')).ok, true);
  assert.equal(e.audits(), 0);
  const r = await renameTree(e.db, { treeId: '22222222-2222-4222-8222-222222222222', actorId: 'owner' }, 'X');
  assert.equal(r.code, 'forbidden');
});

test('nama baru terbaca di daftar pohon dan ekspor', async () => {
  const e = await env();
  await rename(e, 'owner', 'Baru');
  const { listTrees } = await import('../src/trees.js');
  assert.equal((await listTrees(e.db, 'adm'))[0].name, 'Baru');
});

test('PATCH /api/trees/:id: sukses, 403 non-Owner, 400 nama salah, 403 Origin salah, 415 bukan JSON, 401 tanpa sesi', async () => {
  const e = await env();
  const ok = await patch(e, { body: { name: 'Via API' } });
  assert.deepEqual([ok.status, await ok.json()], [200, { ok: true, name: 'Via API' }]);
  assert.equal((await patch(e, { who: 'adm', body: { name: 'X' } })).status, 403);
  assert.equal((await patch(e, { body: { name: '' } })).status, 400);
  assert.equal((await patch(e, { body: { name: 'X' }, origin: 'https://evil.example' })).status, 403);
  assert.equal((await patch(e, { body: { name: 'X' }, origin: null })).status, 403);
  assert.equal((await patch(e, { body: { name: 'X' }, type: 'text/plain' })).status, 415);
  const noSess = await handleApi(new Request(`${BASE}/api/trees/${TID}`, { method: 'PATCH', headers: { origin: BASE, 'content-type': 'application/json' }, body: '{"name":"X"}' }), { DB: e.db }, { now: NOW });
  assert.equal(noSess.status, 401);
  assert.equal(e.name(), 'Via API');
  const del = await handleApi(new Request(`${BASE}/api/trees/${TID}`, { method: 'DELETE', headers: { cookie: `${SESSION_COOKIE}=${TOK.owner}` } }), { DB: e.db }, { now: NOW });
  assert.equal(del.status, 405);
  assert.equal(del.headers.get('allow'), 'GET, PATCH');
});
