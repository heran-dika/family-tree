import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { applyDirect, approveAndApply } from '../src/apply.js';
import { createProposal } from '../src/proposals.js';
import { statusOf } from '../src/api.js';

const T0 = new Date('2026-12-02T10:00:00Z');
function env() {
  const e = freshDb();
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified) VALUES ('o','o@x',1),('adm','a@x',1),('con','c@x',1);
    INSERT INTO family_trees(id,name,created_by) VALUES ('t','T','o'),('u','U','o');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t','o','owner','active'),('u','o','owner','active');
    INSERT INTO people(id,tree_id,display_name) VALUES ('kid','t','Anak'),('p1','t','P1'),('p2','t','P2'),('p3','t','P3'),('p4','t','P4'),('k2','u','Anak U'),('q1','u','Q1'),('q2','u','Q2'),('q3','u','Q3')`);
  return e;
}
const mk = (parent_id, child_id, relation_type, parent_role = 'father', extra = {}) => ({ action: 'create', parent_id, child_id, relation_type, parent_role, ...extra });
const go = (e, after, tree = 't') => applyDirect(e.db, { treeId: tree, actorId: 'o', kind: 'parent_child', after, now: T0 });
const edgeId = (e, p, c) => e.sqlite.prepare('SELECT id FROM parent_child_edges WHERE parent_id=? AND child_id=?').get(p, c).id;

test('biologis ketiga ditolak, dua pertama lolos', async () => {
  const e = env();
  assert.equal((await go(e, mk('p1', 'kid', 'biological'))).ok, true);
  assert.equal((await go(e, mk('p2', 'kid', 'biological', 'mother'))).ok, true);
  assert.equal((await go(e, mk('p3', 'kid', 'biological'))).code, 'too_many_biological_parents');
  assert.equal(e.count("SELECT COUNT(*) n FROM parent_child_edges WHERE child_id='kid'"), 2);
});

test('angkat ketiga ditolak', async () => {
  const e = env();
  await go(e, mk('p1', 'kid', 'adoptive'));
  await go(e, mk('p2', 'kid', 'adoptive', 'mother'));
  assert.equal((await go(e, mk('p3', 'kid', 'adoptive'))).code, 'too_many_adoptive_parents');
});

test('tanpa aturan silang: anak adopsi tetap boleh punya orang tua kandung, dan sebaliknya', async () => {
  const e = env();
  assert.equal((await go(e, mk('p1', 'kid', 'adoptive'))).ok, true);
  assert.equal((await go(e, mk('p2', 'kid', 'biological'))).ok, true);
  assert.equal((await go(e, mk('p3', 'kid', 'biological', 'mother'))).ok, true);
  assert.equal((await go(e, mk('p4', 'kid', 'adoptive', 'mother'))).ok, true);
});

test('tiri, wali, custom tidak dibatasi', async () => {
  const e = env();
  for (const [p, t] of [['p1', 'step'], ['p2', 'step'], ['p3', 'step'], ['p4', 'guardian']]) assert.equal((await go(e, mk(p, 'kid', t))).ok, true, p);
  assert.equal((await go(e, mk('p1', 'k2', 'custom', 'father', { custom_label: 'X' }))).code, 'person_not_found');
});

test('ubah tiri jadi biologis saat sudah 2 biologis ditolak; biologis jadi tiri berhasil', async () => {
  const e = env();
  await go(e, mk('p1', 'kid', 'biological'));
  await go(e, mk('p2', 'kid', 'biological', 'mother'));
  await go(e, mk('p3', 'kid', 'step'));
  const up = (id, relation_type) => go(e, { action: 'update', edge_id: id, relation_type });
  assert.equal((await up(edgeId(e, 'p3', 'kid'), 'biological')).code, 'too_many_biological_parents');
  assert.equal(e.sqlite.prepare("SELECT relation_type t FROM parent_child_edges WHERE parent_id='p3'").get().t, 'step');
  assert.equal((await up(edgeId(e, 'p1', 'kid'), 'step')).ok, true);
  assert.equal((await up(edgeId(e, 'p3', 'kid'), 'biological')).ok, true); // sekarang baru 1 biologis
});

test('ubah ke adopsi saat ada orang tua kandung berhasil; ke angkat ketiga ditolak', async () => {
  const e = env();
  await go(e, mk('p1', 'kid', 'biological'));
  await go(e, mk('p2', 'kid', 'step'));
  await go(e, mk('p3', 'kid', 'adoptive'));
  await go(e, mk('p4', 'kid', 'adoptive', 'mother'));
  const up = (id, relation_type) => go(e, { action: 'update', edge_id: id, relation_type });
  assert.equal((await up(edgeId(e, 'p2', 'kid'), 'adoptive')).code, 'too_many_adoptive_parents');
  assert.equal((await up(edgeId(e, 'p3', 'kid'), 'adoptive')).ok, true); // sama jenis: bukan perubahan jenis
});

test('update tanpa mengubah jenis (hanya peran) tidak kena guard walau sudah 2 biologis', async () => {
  const e = env();
  await go(e, mk('p1', 'kid', 'biological'));
  await go(e, mk('p2', 'kid', 'biological', 'mother'));
  const r = await go(e, { action: 'update', edge_id: edgeId(e, 'p1', 'kid'), parent_role: 'mother' });
  assert.equal(r.ok, true);
  const same = await go(e, { action: 'update', edge_id: edgeId(e, 'p1', 'kid'), relation_type: 'biological' });
  assert.equal(same.ok, true);
});

test('update menghasilkan audit parent_child.update dengan before dan after', async () => {
  const e = env();
  await go(e, mk('p1', 'kid', 'step'));
  await go(e, { action: 'update', edge_id: edgeId(e, 'p1', 'kid'), relation_type: 'biological' });
  const a = e.sqlite.prepare("SELECT before_json b, after_json a FROM audit_events WHERE action='parent_child.update'").get();
  assert.deepEqual([JSON.parse(a.b), JSON.parse(a.a)], [{ relation_type: 'step' }, { relation_type: 'biological' }]);
});

test('guard hanya menghitung anak yang sama dan pohon yang sama', async () => {
  const e = env();
  await go(e, mk('p1', 'kid', 'biological'));
  await go(e, mk('p2', 'kid', 'biological', 'mother'));
  assert.equal((await go(e, mk('p3', 'p4', 'biological'))).ok, true); // anak lain
  assert.equal((await go(e, mk('q1', 'k2', 'biological'), 'u')).ok, true); // pohon lain
});

test('orang tua baru (placeholder) untuk anak yang sudah punya 2 biologis ditolak; anak baru tidak kena batas', async () => {
  const e = env();
  await go(e, mk('p1', 'kid', 'biological'));
  await go(e, mk('p2', 'kid', 'biological', 'mother'));
  const ph = await go(e, { action: 'create', child_id: 'kid', relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Ayah dari Anak', is_placeholder: true } });
  assert.equal(ph.code, 'too_many_biological_parents');
  assert.equal(e.count("SELECT COUNT(*) n FROM people WHERE display_name='Ayah dari Anak'"), 0);
  const child = await go(e, { action: 'create', parent_id: 'p1', relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Bayi' } });
  assert.equal(child.ok, true);
});

test('lewat usulan: guard berlaku saat disetujui; usulan tetap pending', async () => {
  const e = env();
  e.sqlite.exec("INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t','adm','admin','active'),('t','con','contributor','active')");
  await applyDirect(e.db, { treeId: 't', actorId: 'adm', kind: 'person_edit', targetPersonId: 'p1', after: { source_note: 'x' }, now: T0 });
  e.sqlite.exec("INSERT INTO parent_child_edges(id,tree_id,parent_id,child_id,relation_type,parent_role) VALUES ('e1','t','p1','kid','biological','father'),('e2','t','p2','kid','biological','mother')");
  const { id } = await createProposal(e.db, { treeId: 't', proposerId: 'con', kind: 'parent_child', after: mk('p3', 'kid', 'biological'), now: T0 });
  const r = await approveAndApply(e.db, { treeId: 't', proposalId: id, deciderId: 'adm', now: T0 });
  assert.equal(r.code, 'too_many_biological_parents');
  assert.equal(e.sqlite.prepare('SELECT status s FROM proposals WHERE id=?').get(id).s, 'pending');
});

test('kode galat dipetakan ke 409', () => {
  assert.deepEqual(['too_many_biological_parents', 'too_many_adoptive_parents'].map(statusOf), [409, 409]);
});
