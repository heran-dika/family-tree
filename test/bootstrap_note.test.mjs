import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { applyDirect, approveAndApply } from '../src/apply.js';
import { createProposal } from '../src/proposals.js';

const T0 = new Date('2026-11-29T10:00:00Z');
function env() {
  const e = freshDb();
  e.sqlite.exec(`
    INSERT INTO accounts(id,email,email_verified) VALUES ('o','o@x',1),('a','a@x',1),('c','c@x',1);
    INSERT INTO family_trees(id,name,created_by) VALUES ('t','T','o');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t','o','owner','active'),('t','c','contributor','active');
    INSERT INTO people(id,tree_id,display_name) VALUES ('p1','t','Satu'),('p2','t','Dua');
  `);
  e.notes = (action) => e.sqlite.prepare('SELECT approval_note n FROM audit_events WHERE action = ? ORDER BY rowid').all(action).map((r) => r.n);
  return e;
}
const rel = (over = {}) => ({ action: 'create', parent_id: 'p1', child_id: 'p2', relation_type: 'biological', parent_role: 'father', ...over });
const direct = (e, kind, after, who = 'o', targetPersonId = null) => applyDirect(e.db, { treeId: 't', actorId: who, kind, targetPersonId, after, now: T0 });

test('Mode Penyusunan Awal: tambah, ubah, hapus relasi oleh Owner tunggal ditandai "bootstrap"', async () => {
  const e = env();
  const r = await direct(e, 'parent_child', rel());
  assert.equal(r.ok, true);
  assert.deepEqual(e.notes('parent_child.create'), ['bootstrap']);
  assert.equal((await direct(e, 'parent_child', { action: 'update', edge_id: r.edgeId, relation_type: 'adoptive' })).ok, true);
  assert.deepEqual(e.notes('parent_child.update'), ['bootstrap']);
  assert.equal((await direct(e, 'parent_child', { action: 'delete', edge_id: r.edgeId })).ok, true);
  assert.deepEqual(e.notes('parent_child.delete'), ['bootstrap']);
});

test('orang baru di dalam relasi ikut tertandai; perubahan biasa (orang, pasangan) tidak', async () => {
  const e = env();
  await direct(e, 'parent_child', rel({ parent_id: undefined, child_id: 'p2', new_person: { display_name: 'Ayah dari Dua', is_placeholder: true } }));
  assert.deepEqual(e.notes('person.create'), ['bootstrap']);
  await direct(e, 'person_edit', { source_note: 'x' }, 'o', 'p1');
  await direct(e, 'person_create', { display_name: 'Baru' });
  await direct(e, 'partnership', { action: 'create', person_a: 'p1', person_b: 'p2', status: 'married' });
  assert.deepEqual(e.notes('person.update'), [null]);
  assert.deepEqual(e.notes('person.create'), ['bootstrap', null]);
  assert.deepEqual(e.notes('partnership.create'), [null]);
});

test('setelah ada Admin kedua: relasi lewat usulan dan ditandai proposal:<id>, bukan bootstrap', async () => {
  const e = env();
  e.sqlite.exec("INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t','a','admin','active')");
  assert.equal((await direct(e, 'parent_child', rel())).code, 'needs_proposal');
  const { id } = await createProposal(e.db, { treeId: 't', proposerId: 'c', kind: 'parent_child', after: rel(), now: T0 });
  assert.equal((await approveAndApply(e.db, { treeId: 't', proposalId: id, deciderId: 'o', now: T0 })).ok, true);
  assert.deepEqual(e.notes('parent_child.create'), [`proposal:${id}`]);
});

test('relasi yang ditolak sistem tidak meninggalkan catatan audit', async () => {
  const e = env();
  assert.equal((await direct(e, 'parent_child', rel())).ok, true);
  assert.equal((await direct(e, 'parent_child', rel({ parent_id: 'p2', child_id: 'p1' }))).code, 'would_create_cycle');
  assert.deepEqual(e.notes('parent_child.create'), ['bootstrap']);
});
