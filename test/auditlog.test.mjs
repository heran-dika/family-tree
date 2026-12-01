import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { SESSION_COOKIE } from '../src/auth.js';
import { sha256Hex } from '../src/invitations.js';
import { handleApi } from '../src/api.js';
import { DEFAULT_LIMIT, MAX_LIMIT, listAudit } from '../src/auditlog.js';

const BASE = 'https://family-tree.test';
const NOW = new Date('2026-11-29T10:00:00Z');
const TOK = { owner: 'a'.repeat(43), admin: 'b'.repeat(43), con: 'c'.repeat(43), view: 'd'.repeat(43) };

async function env() {
  const e = freshDb();
  e.sqlite.exec(`
    INSERT INTO accounts(id,email,email_verified,display_name) VALUES ('owner','rahasia-o@x.com',1,'Pemilik'),('admin','rahasia-a@x.com',1,'Admin'),('con','c@x.com',1,'Kontributor'),('view','v@x.com',1,'Penonton'),('gone','g@x.com',1,'Keluar'),('out','z@x.com',1,NULL);
    INSERT INTO family_trees(id,name,created_by) VALUES ('t1','Satu','owner'),('t2','Dua','owner');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t1','owner','owner','active'),('t1','admin','admin','active'),('t1','con','contributor','active'),('t1','view','viewer','active'),('t1','gone','admin','removed'),('t2','owner','owner','active');
  `);
  for (const [id, t] of Object.entries(TOK)) e.sqlite.prepare('INSERT INTO sessions(id,account_id,expires_at) VALUES (?,?,?)').run(await sha256Hex(t), id, '2099-01-01 00:00:00');
  e.cfg = { DB: e.db };
  e.ev = (id, at, over = {}) => {
    const r = { tree: 't1', actor: 'owner', action: 'person.update', tt: 'person', tid: 'p', before: null, after: null, note: null, ...over };
    e.sqlite.prepare('INSERT INTO audit_events(id,tree_id,actor_id,action,target_type,target_id,before_json,after_json,approval_note,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, r.tree, r.actor, r.action, r.tt, r.tid, r.before, r.after, r.note, at);
  };
  return e;
}
const ls = (e, who = 'owner', f = {}, tree = 't1') => listAudit(e.db, { treeId: tree, actorId: who, ...f });
const ids = (r) => r.items.map((x) => x.id);

test('hanya Owner dan Admin; Contributor, Viewer, orang luar, anggota dikeluarkan ditolak', async () => {
  const e = await env();
  e.ev('x1', '2026-11-01 10:00:00');
  for (const who of ['con', 'view', 'out', 'gone', 'nope']) assert.deepEqual(await ls(e, who), { ok: false, code: 'forbidden' }, who);
  for (const who of ['owner', 'admin']) assert.deepEqual(ids(await ls(e, who)), ['x1'], who);
});

test('terbaru dulu, hanya pohon ini, bentuk item, pelaku sistem, email tidak bocor', async () => {
  const e = await env();
  e.ev('a1', '2026-11-01 10:00:00', { actor: 'admin', before: '{"display_name":"Lama","birth_date":"1990-05-17"}', after: '{"display_name":"Baru"}', note: 'proposal:abc' });
  e.ev('a2', '2026-11-02 10:00:00', { actor: null, action: 'proposal.expire', tt: 'proposal', tid: 'q', note: 'alasan bebas' });
  e.ev('a3', '2026-11-03 10:00:00', { actor: 'out', action: 'member.join_request' });
  e.ev('z1', '2026-11-04 10:00:00', { tree: 't2' });
  const r = await ls(e);
  assert.deepEqual(ids(r), ['a3', 'a2', 'a1']);
  assert.deepEqual(r.items.map((x) => x.actorName), ['Anggota', 'Sistem', 'Admin']); // tanpa nama tampilan: "Anggota"
  const a1 = r.items[2];
  assert.deepEqual([a1.at, a1.approval, a1.proposalId, a1.note], ['2026-11-01T10:00:00Z', 'proposal', 'abc', null]);
  assert.deepEqual([a1.before, a1.after], [{ display_name: 'Lama', birth_date: '1990-05-17' }, { display_name: 'Baru' }]); // V1: tanggal lahir apa adanya
  const a2 = r.items[1];
  assert.deepEqual([a2.approval, a2.proposalId, a2.note], [null, null, 'alasan bebas']);
  assert.deepEqual(r.items[0].approval, 'direct');
  assert.equal(JSON.stringify(r).includes('@x.com'), false);
  assert.equal(JSON.stringify(r).includes('z1'), false);
  assert.deepEqual(ids(await ls(e, 'owner', {}, 't2')), ['z1']);
  assert.deepEqual(await ls(e, 'admin', {}, 't2'), { ok: false, code: 'forbidden' });
});

test('JSON sebelum/sesudah rusak atau bukan objek menjadi null, tidak melempar galat', async () => {
  const e = await env();
  e.ev('b1', '2026-11-01 10:00:00', { before: '{rusak', after: '5' });
  const [x] = (await ls(e)).items;
  assert.deepEqual([x.before, x.after], [null, null]);
});

test('filter: pelaku, tindakan persis, rentang tanggal inklusif, jenis persetujuan', async () => {
  const e = await env();
  e.ev('f1', '2026-11-01 00:00:00', { actor: 'owner', action: 'person.create', note: null });
  e.ev('f2', '2026-11-01 23:59:59', { actor: 'admin', action: 'person.update', note: 'proposal:p1' });
  e.ev('f3', '2026-11-02 00:00:00', { actor: 'admin', action: 'parent_child.create', note: 'bootstrap' });
  e.ev('f4', '2026-11-03 12:00:00', { actor: 'owner', action: 'proposal.reject', note: 'bootstrap' }); // alasan tolak yang kebetulan sama: bukan penanda
  e.ev('f5', '2026-11-03 13:00:00', { actor: 'owner', action: 'proposal.approve', note: 'proposal:zzz' });
  assert.deepEqual(ids(await ls(e, 'owner', { actor: 'admin' })), ['f3', 'f2']);
  assert.deepEqual(ids(await ls(e, 'owner', { action: 'person.update' })), ['f2']);
  assert.deepEqual(ids(await ls(e, 'owner', { action: 'person' })), []); // persis, bukan awalan
  assert.deepEqual(ids(await ls(e, 'owner', { from: '2026-11-01', to: '2026-11-01' })), ['f2', 'f1']);
  assert.deepEqual(ids(await ls(e, 'owner', { from: '2026-11-02' })), ['f5', 'f4', 'f3']);
  assert.deepEqual(ids(await ls(e, 'owner', { to: '2026-11-01' })), ['f2', 'f1']);
  assert.deepEqual(ids(await ls(e, 'owner', { approval: 'proposal' })), ['f2']);
  assert.deepEqual(ids(await ls(e, 'owner', { approval: 'bootstrap' })), ['f3']);
  assert.deepEqual(ids(await ls(e, 'owner', { approval: 'direct' })), ['f1']);
  assert.deepEqual(ids(await ls(e, 'owner', { actor: 'admin', approval: 'bootstrap', from: '2026-11-02', to: '2026-11-02' })), ['f3']);
});

test('filter tidak valid ditolak sebelum menyentuh data', async () => {
  const e = await env();
  e.ev('x1', '2026-11-01 10:00:00');
  for (const f of [{ actor: '' }, { actor: 5 }, { actor: 'x'.repeat(65) }, { action: 'Person.Update' }, { action: "a'b" }, { action: 'x'.repeat(65) }, { from: '2026-13-01' }, { from: '2026-02-30' }, { to: 'kemarin' }, { from: '2026-11-05', to: '2026-11-01' }, { approval: 'semua' }, { cursor: 'ngawur' }, { cursor: 5 }]) {
    assert.deepEqual(await ls(e, 'owner', f), { ok: false, code: 'invalid_filter' }, JSON.stringify(f));
  }
});

test('halaman berkursor: tidak ada yang terlewat atau ganda walau created_at sama; next null di akhir', async () => {
  const e = await env();
  for (let i = 0; i < 7; i++) e.ev(`p${i}`, i < 4 ? '2026-11-01 10:00:00' : `2026-11-0${i} 10:00:00`);
  const seen = [];
  let cursor;
  let pages = 0;
  do {
    const r = await ls(e, 'owner', { limit: 3, cursor });
    seen.push(...ids(r));
    cursor = r.next ?? undefined;
    pages++;
  } while (cursor && pages < 10);
  assert.equal(pages, 3);
  assert.equal(new Set(seen).size, 7);
  assert.deepEqual(seen, (await ls(e, 'owner', { limit: 100 })).items.map((x) => x.id));
  assert.equal((await ls(e, 'owner', { limit: 7 })).next, null);
  assert.notEqual((await ls(e, 'owner', { limit: 6 })).next, null);
});

test('batas jumlah: bawaan, jepit ke 1..100, nilai aneh memakai bawaan', async () => {
  const e = await env();
  e.sqlite.exec('BEGIN');
  for (let i = 0; i < 120; i++) e.ev(`n${String(i).padStart(3, '0')}`, '2026-11-01 10:00:00');
  e.sqlite.exec('COMMIT');
  assert.deepEqual([DEFAULT_LIMIT, MAX_LIMIT], [50, 100]);
  assert.equal((await ls(e)).items.length, 50);
  assert.equal((await ls(e, 'owner', { limit: 100000 })).items.length, 100);
  assert.equal((await ls(e, 'owner', { limit: 0 })).items.length, 1);
  for (const bad of ['x', 2.5, NaN, null]) assert.equal((await ls(e, 'owner', { limit: bad })).items.length, 50, String(bad));
});

test('hanya membaca: semua SQL SELECT, tidak menambah audit', async () => {
  const e = await env();
  e.ev('x1', '2026-11-01 10:00:00');
  const log = []; const real = e.db.prepare;
  e.db.prepare = (sql) => { log.push(sql); return real(sql); };
  const n = e.count('SELECT COUNT(*) n FROM audit_events');
  await ls(e);
  assert.ok(log.length > 0 && log.every((s) => /^\s*SELECT/i.test(s)));
  assert.equal(e.count('SELECT COUNT(*) n FROM audit_events'), n);
});

const call = (e, path, who = 'owner') => handleApi(new Request(`${BASE}${path}`, { headers: { ...(who ? { cookie: `${SESSION_COOKIE}=${TOK[who]}` } : {}) } }), e.cfg, { now: NOW });
const J = async (r) => ({ status: r.status, ...(await r.json()) });

test('lewat API: Owner/Admin 200, Contributor/Viewer 403, tanpa sesi 401, filter salah 400, id bukan UUID 404', async () => {
  const e = await env();
  const tid = '11111111-1111-4111-8111-111111111111';
  e.sqlite.exec(`INSERT INTO family_trees(id,name,created_by) VALUES ('${tid}','U','owner'); INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${tid}','owner','owner','active'),('${tid}','admin','admin','active'),('${tid}','con','contributor','active'),('${tid}','view','viewer','active')`);
  for (const [i, at] of ['2026-11-01 10:00:00', '2026-11-02 10:00:00', '2026-11-03 10:00:00'].entries()) e.ev(`e${i}`, at, { tree: tid });
  const r = await J(await call(e, `/api/trees/${tid}/audit?limit=2`));
  assert.deepEqual([r.status, r.ok, r.items.map((x) => x.id), typeof r.next], [200, true, ['e2', 'e1'], 'string']);
  const r2 = await J(await call(e, `/api/trees/${tid}/audit?limit=2&cursor=${encodeURIComponent(r.next)}`, 'admin'));
  assert.deepEqual([r2.items.map((x) => x.id), r2.next], [['e0'], null]);
  assert.equal((await J(await call(e, `/api/trees/${tid}/audit?action=person.update&from=2026-11-02&to=2026-11-02`))).items.map((x) => x.id)[0], 'e1');
  for (const who of ['con', 'view']) assert.equal((await J(await call(e, `/api/trees/${tid}/audit`, who))).status, 403, who);
  assert.equal((await J(await call(e, `/api/trees/${tid}/audit`, null))).status, 401);
  assert.deepEqual((await J(await call(e, `/api/trees/${tid}/audit?from=bukan`))).code, 'invalid_filter');
  assert.equal((await J(await call(e, `/api/trees/${tid}/audit?from=bukan`))).status, 400);
  assert.equal((await J(await call(e, '/api/trees/bukan-uuid/audit'))).status, 404);
  assert.equal((await call(e, `/api/trees/${tid}/audit`, 'owner')).headers.get('cache-control'), 'no-store');
  assert.equal((await handleApi(new Request(`${BASE}/api/trees/${tid}/audit`, { method: 'POST', headers: { cookie: `${SESSION_COOKIE}=${TOK.owner}`, origin: BASE, 'content-type': 'application/json' }, body: '{}' }), e.cfg, { now: NOW })).status, 405);
});
