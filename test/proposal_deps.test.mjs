import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { approveAndApply } from '../src/apply.js';
import { MAX_PENDING_PER_PROPOSER, cancelProposal, countDescendants, createProposal, decideProposal, expireDue } from '../src/proposals.js';

const T0 = new Date('2026-11-27T10:00:00Z');
const day = (n) => new Date(T0.getTime() + n * 86400000);

function env() {
  const e = freshDb();
  e.sqlite.exec(`
    INSERT INTO accounts(id,email,email_verified) VALUES ('owner','o@x',1),('contrib','c@x',1),('contrib2','c2@x',1),('viewer','v@x',1);
    INSERT INTO family_trees(id,name,created_by) VALUES ('t1','Satu','owner'),('t2','Dua','owner');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t1','owner','owner','active'),('t1','contrib','contributor','active'),('t1','contrib2','contributor','active'),('t1','viewer','viewer','active'),('t2','owner','owner','active');
    INSERT INTO people(id,tree_id,display_name) VALUES ('p1','t1','Anak Lama'),('p2','t1','Orang Lama');
  `);
  e.row = (id) => e.sqlite.prepare('SELECT * FROM proposals WHERE id = ?').get(id);
  e.status = (id) => e.row(id).status;
  e.person = (id) => e.sqlite.prepare('SELECT * FROM people WHERE id = ?').get(id);
  e.audits = (a) => e.count('SELECT COUNT(*) n FROM audit_events WHERE action = ?', a);
  return e;
}
const mk = (e, kind, after, over = {}) => createProposal(e.db, { treeId: 't1', proposerId: 'contrib', kind, after, now: T0, ...over });
const person = (e, name, over) => mk(e, 'person_create', { display_name: name }, over);
// anak baru (new_person) dari orang tua `parentId`
const kid = (e, parentId, name, over) => mk(e, 'parent_child', { action: 'create', parent_id: parentId, relation_type: 'biological', parent_role: 'father', new_person: { display_name: name } }, over);
const link = (e, parentId, childId, over) => mk(e, 'parent_child', { action: 'create', parent_id: parentId, child_id: childId, relation_type: 'biological', parent_role: 'father' }, over);
const approve = (e, id, now = T0) => approveAndApply(e.db, { treeId: 't1', proposalId: id, deciderId: 'owner', now });
const reject = (e, id, reason = 'Salah orang', now = T0) => decideProposal(e.db, { treeId: 't1', proposalId: id, deciderId: 'owner', action: 'reject', reason, now });
const cancel = (e, id, who = 'contrib', now = T0) => cancelProposal(e.db, { treeId: 't1', proposalId: id, actorId: who, now });
// rantai: A (Budi, person_create) <- B (anak Budi) <- C (cucu)
async function chain(e) {
  const A = await person(e, 'Budi');
  const B = await kid(e, A.newPersonId, 'Anak Budi');
  const C = await kid(e, B.newPersonId, 'Cucu Budi');
  return { A, B, C };
}

test('usulan pembuat orang mendapat id orang saat diajukan, dan id itu yang dipakai saat disetujui', async () => {
  const e = env();
  const a = await person(e, 'Budi');
  assert.match(a.newPersonId, /^[0-9a-f-]{36}$/);
  assert.equal(e.row(a.id).new_person_id, a.newPersonId);
  assert.equal(e.person(a.newPersonId), undefined); // belum ada di people
  const r = await approve(e, a.id);
  assert.equal(r.ok, true);
  assert.equal(r.personId, a.newPersonId);
  assert.equal(e.person(a.newPersonId).display_name, 'Budi');
  assert.equal(e.count("SELECT COUNT(*) n FROM audit_events WHERE action='person.create' AND target_id = ?", a.newPersonId), 1);
  const k = await kid(e, 'p2', 'Baru'); // relasi + orang baru
  assert.equal((await approve(e, k.id)).personId, k.newPersonId);
  assert.equal(e.person(k.newPersonId).display_name, 'Baru');
});

test('usulan tanpa orang baru tidak punya new_person_id dan tidak punya induk', async () => {
  const e = env();
  const a = await link(e, 'p2', 'p1');
  assert.deepEqual([a.newPersonId, a.dependsOn], [null, []]);
  assert.equal(e.count('SELECT COUNT(*) n FROM proposal_deps'), 0);
});

test('merujuk kartu yang menunggu menjadi dependensi; rantai tiga tingkat tercatat', async () => {
  const e = env();
  const { A, B, C } = await chain(e);
  assert.deepEqual([A.dependsOn, B.dependsOn, C.dependsOn], [[], [A.id], [B.id]]);
  assert.equal(await countDescendants(e.db, 't1', A.id), 2);
  assert.equal(await countDescendants(e.db, 't1', B.id), 1);
  assert.equal(await countDescendants(e.db, 't1', C.id), 0);
  assert.equal(await countDescendants(e.db, 't2', A.id), 0);
});

test('relasi antara dua kartu menunggu punya dua induk; membatalkan salah satunya ikut membatalkan relasinya', async () => {
  const e = env();
  const x = await person(e, 'X');
  const y = await person(e, 'Y');
  const r = await link(e, x.newPersonId, y.newPersonId);
  assert.deepEqual(r.dependsOn.sort(), [x.id, y.id].sort());
  assert.deepEqual(await cancel(e, y.id), { ok: true, status: 'cancelled', cascaded: 1 });
  assert.equal(e.status(r.id), 'cancelled');
  assert.equal(e.status(x.id), 'pending');
});

test('pasangan juga bisa merujuk kartu menunggu', async () => {
  const e = env();
  const x = await person(e, 'X');
  const r = await mk(e, 'partnership', { action: 'create', person_a: x.newPersonId, person_b: 'p2', status: 'married' });
  assert.deepEqual(r.dependsOn, [x.id]);
  assert.equal((await approve(e, r.id)).code, 'blocked_by_parent');
  assert.equal((await approve(e, x.id)).ok, true);
  assert.equal((await approve(e, r.id)).ok, true);
  assert.equal(e.count('SELECT COUNT(*) n FROM partnerships'), 1);
});

test('dependensi hanya ke usulan milik pengaju yang sama; milik orang lain dianggap tidak dikenal', async () => {
  const e = env();
  const a = await person(e, 'Budi'); // milik contrib
  const k = await kid(e, a.newPersonId, 'Anak', { proposerId: 'contrib2' });
  assert.deepEqual(k.dependsOn, []);
  await approve(e, a.id);
  const r = await approve(e, k.id); // Budi sudah ada, jadi bisa diterapkan biasa
  assert.equal(r.ok, true);
  const k2 = await kid(e, 'id-ngawur', 'Anak', { proposerId: 'contrib2' });
  assert.deepEqual(k2.dependsOn, []);
  assert.equal((await approve(e, k2.id)).code, 'person_not_found');
});

test('induk harus disetujui lebih dulu: anak ditolak dengan blocked_by_parent dan tetap pending', async () => {
  const e = env();
  const { A, B, C } = await chain(e);
  assert.equal((await approve(e, B.id)).code, 'blocked_by_parent');
  assert.equal((await approve(e, C.id)).code, 'blocked_by_parent');
  assert.equal(e.status(B.id), 'pending');
  assert.equal(e.audits('proposal.approve'), 0);
  assert.equal((await approve(e, A.id)).ok, true);
  assert.equal((await approve(e, C.id)).code, 'blocked_by_parent'); // B belum
  const rb = await approve(e, B.id);
  assert.equal(rb.ok, true);
  const rc = await approve(e, C.id);
  assert.equal(rc.ok, true);
  assert.equal(e.count('SELECT COUNT(*) n FROM parent_child_edges'), 2);
  assert.equal(e.person(A.newPersonId).display_name, 'Budi');
  assert.equal(e.person(C.newPersonId).display_name, 'Cucu Budi');
  const edge = e.sqlite.prepare('SELECT parent_id, child_id FROM parent_child_edges WHERE child_id = ?').get(C.newPersonId);
  assert.deepEqual({ ...edge }, { parent_id: B.newPersonId, child_id: C.newPersonId });
});

test('menolak induk menolak semua turunannya: alasan otomatis, satu audit per usulan, dalam satu batch', async () => {
  const e = env();
  const { A, B, C } = await chain(e);
  const r = await reject(e, A.id, 'Bukan keluarga');
  assert.deepEqual(r, { ok: true, status: 'rejected', cascaded: 2 });
  assert.equal(e.row(A.id).rejection_reason, 'Bukan keluarga');
  for (const x of [B, C]) {
    const row = e.row(x.id);
    assert.deepEqual([row.status, row.rejection_reason, row.decided_by], ['rejected', 'Usulan induk ditolak', 'owner']);
  }
  assert.equal(e.audits('proposal.reject'), 3);
  assert.equal((await approve(e, B.id)).code, 'not_pending');
  assert.equal(e.count('SELECT COUNT(*) n FROM people WHERE tree_id = ?', 't1'), 2);
});

test('alasan tolak tetap wajib dan tidak ada yang berubah bila alasan kosong', async () => {
  const e = env();
  const { A, B } = await chain(e);
  assert.equal((await reject(e, A.id, '  ')).code, 'reason_required');
  assert.equal(e.status(A.id), 'pending');
  assert.equal(e.status(B.id), 'pending');
});

test('membatalkan anak di tengah rantai membatalkan keturunannya saja; induk tidak tersentuh', async () => {
  const e = env();
  const { A, B, C } = await chain(e);
  assert.deepEqual(await cancel(e, B.id), { ok: true, status: 'cancelled', cascaded: 1 });
  assert.deepEqual([e.status(A.id), e.status(B.id), e.status(C.id)], ['pending', 'cancelled', 'cancelled']);
  assert.equal(e.audits('proposal.cancel'), 2);
  assert.equal(e.row(C.id).decided_by, 'contrib');
  assert.equal(e.row(C.id).rejection_reason, null);
});

test('membatalkan induk membatalkan semuanya; tanpa turunan hasilnya persis seperti dulu', async () => {
  const e = env();
  const { A, B, C } = await chain(e);
  assert.equal((await cancel(e, A.id)).cascaded, 2);
  assert.deepEqual([e.status(B.id), e.status(C.id)], ['cancelled', 'cancelled']);
  const solo = await person(e, 'Sendiri');
  assert.deepEqual(await cancel(e, solo.id), { ok: true, status: 'cancelled' });
});

test('hanya pengaju yang membatalkan; Owner tidak membatalkan usulan orang lain', async () => {
  const e = env();
  const { A, B } = await chain(e);
  for (const who of ['owner', 'contrib2', 'viewer']) assert.equal((await cancel(e, A.id, who)).code, 'forbidden', who);
  assert.equal(e.status(B.id), 'pending');
});

test('cascade tidak menyentuh usulan yang sudah disetujui atau milik pengaju lain', async () => {
  const e = env();
  const { A, B, C } = await chain(e);
  const other = await person(e, 'Lain', { proposerId: 'contrib2' });
  await approve(e, A.id);
  await approve(e, B.id);
  assert.equal((await cancel(e, C.id)).ok, true);
  assert.deepEqual([e.status(A.id), e.status(B.id), e.status(other.id)], ['approved', 'approved', 'pending']);
  const D = await kid(e, B.newPersonId, 'Baru'); // B sudah ada di people: bukan dependensi
  assert.deepEqual(D.dependsOn, []);
});

test('kedaluwarsa induk membuat turunannya kedaluwarsa juga, walau batas waktunya sendiri belum tiba', async () => {
  const e = env();
  const A = await person(e, 'Budi'); // kedaluwarsa hari ke-30
  const B = await kid(e, A.newPersonId, 'Anak', { now: day(10) }); // kedaluwarsa hari ke-40
  const solo = await person(e, 'Sendiri', { now: day(10) });
  assert.equal(await expireDue(e.db, 't1', day(31)), 2);
  assert.deepEqual([e.status(A.id), e.status(B.id), e.status(solo.id)], ['expired', 'expired', 'pending']);
  assert.equal(e.audits('proposal.expire'), 2);
  assert.equal(await expireDue(e.db, 't1', day(31)), 0);
  assert.equal(e.audits('proposal.expire'), 2);
});

test('kedaluwarsa tidak menyentuh pohon lain', async () => {
  const e = env();
  const A = await person(e, 'Budi');
  assert.equal(await expireDue(e.db, 't2', day(60)), 0);
  assert.equal(e.status(A.id), 'pending');
});

test('balapan: induk disetujui tepat sebelum pembatalan; pembatalan gagal dan turunan tidak disentuh', async () => {
  const e = env();
  const { A, B } = await chain(e);
  const real = e.db.batch.bind(e.db);
  let call = 0;
  e.db.batch = async (s) => {
    call += 1; // #1 expireDue, #2 batch pembatalan
    if (call === 2) e.sqlite.prepare("UPDATE proposals SET status='approved', decided_by='owner', decided_at='2026-11-27 10:00:00' WHERE id = ?").run(A.id);
    return real(s);
  };
  assert.equal((await cancel(e, A.id)).code, 'not_pending');
  assert.equal(e.status(B.id), 'pending');
  assert.equal(e.audits('proposal.cancel'), 0);
});

test('balapan: induk dibatalkan pengaju tepat sebelum Owner menolak; penolakan gagal dan tidak menimpa status turunan', async () => {
  const e = env();
  const { A, B } = await chain(e);
  const real = e.db.batch.bind(e.db);
  let call = 0;
  e.db.batch = async (s) => {
    call += 1;
    if (call === 2) {
      e.sqlite.prepare("UPDATE proposals SET status='cancelled', decided_by='contrib' WHERE id IN (?, ?)").run(A.id, B.id);
    }
    return real(s);
  };
  assert.equal((await reject(e, A.id)).code, 'not_pending');
  assert.equal(e.status(B.id), 'cancelled');
  assert.equal(e.row(B.id).decided_by, 'contrib');
  assert.equal(e.audits('proposal.reject'), 0);
});

test('balapan: induk dibatalkan tepat sebelum usulan anak dibuat; anak tidak dibuat dan tidak ada audit', async () => {
  const e = env();
  const A = await person(e, 'Budi');
  const real = e.db.batch.bind(e.db);
  let call = 0;
  e.db.batch = async (s) => {
    call += 1;
    if (call === 1) e.sqlite.prepare("UPDATE proposals SET status='cancelled' WHERE id = ?").run(A.id);
    return real(s);
  };
  const r = await kid(e, A.newPersonId, 'Anak');
  assert.deepEqual(r, { ok: false, code: 'parent_not_pending' });
  assert.equal(e.count('SELECT COUNT(*) n FROM proposals'), 1);
  assert.equal(e.count('SELECT COUNT(*) n FROM proposal_deps'), 0);
  assert.equal(e.audits('proposal.create'), 1); // hanya milik A
});

test('induk yang sudah ditutup tidak bisa dijadikan induk baru', async () => {
  const e = env();
  const A = await person(e, 'Budi');
  await cancel(e, A.id);
  const k = await kid(e, A.newPersonId, 'Anak');
  assert.deepEqual(k.dependsOn, []); // id tidak dikenal, penerapan akan menolak
  assert.equal((await approve(e, k.id)).code, 'person_not_found');
});

test('batas usulan menunggu per pengaju; yang kedaluwarsa tidak dihitung; pengaju lain tidak terpengaruh', async () => {
  const e = env();
  for (let i = 0; i < MAX_PENDING_PER_PROPOSER; i++) assert.equal((await person(e, `P${i}`)).ok, true);
  assert.deepEqual(await person(e, 'Kelebihan'), { ok: false, code: 'too_many_pending' });
  assert.equal((await person(e, 'Lain', { proposerId: 'contrib2' })).ok, true);
  assert.equal((await person(e, 'Nanti', { now: day(31) })).ok, true); // yang lama sudah lewat 30 hari
  assert.equal(e.count("SELECT COUNT(*) n FROM proposals WHERE proposer_id='contrib'"), MAX_PENDING_PER_PROPOSER + 1);
});

test('Viewer tidak bisa mengajukan rantai; Owner/Admin juga mendapat id orang baru', async () => {
  const e = env();
  assert.equal((await person(e, 'X', { proposerId: 'viewer' })).code, 'forbidden');
  const o = await person(e, 'Oleh Owner', { proposerId: 'owner' });
  assert.ok(o.newPersonId);
});

test('isi usulan tetap divalidasi saat disetujui walau id orang baru sudah ditentukan', async () => {
  const e = env();
  const bad = await mk(e, 'person_create', { display_name: '' });
  assert.equal((await approve(e, bad.id)).code, 'name_required');
  assert.equal(e.status(bad.id), 'pending');
  assert.equal(e.person(bad.newPersonId), undefined);
});

test('siklus antar kartu menunggu terdeteksi saat disetujui; usulan tetap pending', async () => {
  const e = env();
  const x = await person(e, 'X');
  const y = await kid(e, x.newPersonId, 'Y'); // X induk Y
  const back = await link(e, y.newPersonId, x.newPersonId); // Y induk X: siklus
  await approve(e, x.id);
  await approve(e, y.id);
  assert.equal((await approve(e, back.id)).code, 'would_create_cycle');
  assert.equal(e.status(back.id), 'pending');
});
