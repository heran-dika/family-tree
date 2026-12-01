import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { SESSION_COOKIE } from '../src/auth.js';
import { sha256Hex } from '../src/invitations.js';
import { handleApi } from '../src/api.js';
import { taskCounts } from '../src/tasks.js';

const NOW = new Date('2026-11-29T10:00:00Z');
const BASE = 'https://family-tree.test';

function env() {
  const e = freshDb();
  e.sqlite.exec(`
    INSERT INTO accounts(id,email,email_verified) VALUES ('o','o@x',1),('a','a@x',1),('c','c@x',1),('c2','c2@x',1),('v','v@x',1),('gone','g@x',1),('out','z@x',1);
    INSERT INTO family_trees(id,name,created_by) VALUES ('t1','Satu','o'),('t2','Dua','o');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t1','o','owner','active'),('t1','a','admin','active'),('t1','c','contributor','active'),('t1','c2','contributor','active'),('t1','v','viewer','active'),('t1','gone','admin','removed'),('t2','o','owner','active'),('t2','c','viewer','active');
  `);
  e.prop = (id, tree, who, status = 'pending', exp = '2026-12-20 00:00:00') => e.sqlite.prepare("INSERT INTO proposals(id,tree_id,kind,after_json,proposer_id,status,expires_at) VALUES (?,?,'person_create','{}',?,?,?)").run(id, tree, who, status, exp);
  e.join = (id, tree, who, status = 'pending') => e.sqlite.prepare('INSERT INTO join_requests(id,tree_id,account_id,status) VALUES (?,?,?,?)').run(id, tree, who, status);
  return e;
}
const get = async (e, who) => Object.fromEntries(await taskCounts(e.db, who, NOW));

test('Owner/Admin: usulan menunggu milik orang lain + permintaan bergabung; usulan sendiri tidak dihitung', async () => {
  const e = env();
  e.prop('p1', 't1', 'c'); e.prop('p2', 't1', 'c2'); e.prop('p3', 't1', 'a'); e.prop('p4', 't1', 'o');
  e.join('j1', 't1', 'out');
  assert.deepEqual(await get(e, 'o'), { t1: 4, t2: 0 }); // p1 p2 p3 + j1; p4 milik sendiri
  assert.deepEqual(await get(e, 'a'), { t1: 4 }); // p1 p2 p4 + j1; p3 milik sendiri
});

test('Contributor: hanya usulannya sendiri; Viewer 0; pohon lain tidak tercampur', async () => {
  const e = env();
  e.prop('p1', 't1', 'c'); e.prop('p2', 't1', 'c'); e.prop('p3', 't1', 'c2'); e.prop('p4', 't2', 'c');
  e.join('j1', 't1', 'out');
  assert.deepEqual(await get(e, 'c'), { t1: 2, t2: 0 }); // c Contributor di t1, Viewer di t2
  assert.deepEqual(await get(e, 'c2'), { t1: 1 });
  assert.deepEqual(await get(e, 'v'), { t1: 0 });
});

test('yang tidak dihitung: bukan pending, sudah lewat batas waktu, permintaan sudah diputuskan, anggota dikeluarkan', async () => {
  const e = env();
  e.prop('p1', 't1', 'c', 'approved'); e.prop('p2', 't1', 'c', 'rejected'); e.prop('p3', 't1', 'c', 'cancelled'); e.prop('p4', 't1', 'c', 'stale');
  e.prop('p5', 't1', 'c', 'pending', '2026-11-29 09:59:59'); // lewat batas, belum ditandai expired
  e.prop('p6', 't1', 'c', 'pending', '2026-11-29 10:00:00'); // tepat batas: tidak dihitung
  e.prop('p7', 't1', 'c', 'pending', '2026-11-29 10:00:01');
  e.join('j1', 't1', 'out', 'approved'); e.join('j2', 't1', 'out', 'rejected');
  assert.deepEqual(await get(e, 'o'), { t1: 1, t2: 0 });
  assert.deepEqual(await get(e, 'gone'), {});
  assert.deepEqual(await get(e, 'out'), {});
  assert.deepEqual(await get(e, undefined), {});
});

test('hanya satu query SELECT untuk semua pohon', async () => {
  const e = env();
  const log = []; const real = e.db.prepare;
  e.db.prepare = (sql) => { log.push(sql); return real(sql); };
  await taskCounts(e.db, 'o', NOW);
  assert.equal(log.length, 1);
  assert.match(log[0], /^\s*SELECT/i);
});

test('lewat GET /api/trees: tiap pohon membawa tasks; hanya angka, tanpa isi usulan', async () => {
  const e = env();
  const tok = 'a'.repeat(43);
  e.sqlite.prepare('INSERT INTO sessions(id,account_id,expires_at) VALUES (?,?,?)').run(await sha256Hex(tok), 'o', '2099-01-01 00:00:00');
  e.sqlite.prepare("INSERT INTO proposals(id,tree_id,kind,after_json,proposer_id,expires_at) VALUES ('px','t1','person_create','{\"display_name\":\"RAHASIA\"}','c','2026-12-20 00:00:00')").run();
  const r = await handleApi(new Request(`${BASE}/api/trees`, { headers: { cookie: `${SESSION_COOKIE}=${tok}` } }), { DB: e.db }, { now: NOW });
  const b = await r.json();
  assert.deepEqual(b.trees.map((t) => [t.id, t.role, t.tasks]), [['t1', 'owner', 1], ['t2', 'owner', 0]]);
  assert.equal(JSON.stringify(b).includes('RAHASIA'), false);
});
