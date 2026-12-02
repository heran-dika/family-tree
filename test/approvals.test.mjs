import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { SESSION_COOKIE } from '../src/auth.js';
import { sha256Hex } from '../src/invitations.js';
import { handleApi } from '../src/api.js';
import { validateAfter, cleanPartnership } from '../src/apply.js';

const NOW = new Date('2026-11-28T10:00:00Z');
const BASE = 'https://family-tree.test';
const TOK = { owner: 'a'.repeat(43), con: 'b'.repeat(43), con2: 'c'.repeat(43), view: 'd'.repeat(43), adm: 'e'.repeat(43), out: 'f'.repeat(43) };

async function env() {
  const e = freshDb();
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified,display_name) VALUES ('owner','o@x.com',1,'Pemilik'),('con','c@x.com',1,'Kontributor'),('con2','c2@x.com',1,'Kontributor Dua'),('view','v@x.com',1,'Penonton'),('adm','a@x.com',1,'Admin'),('out','z@x.com',1,'Orang Luar')`);
  for (const [id, t] of Object.entries(TOK)) e.sqlite.prepare('INSERT INTO sessions(id,account_id,expires_at) VALUES (?,?,?)').run(await sha256Hex(t), id, '2099-01-01 00:00:00');
  e.cfg = { DB: e.db };
  const r = await J(await call(e, '/api/trees', { who: 'owner', method: 'POST', body: { name: 'Keluarga', selfName: 'Ahmad', selfGender: 'male' } }));
  e.tid = r.tree.id;
  e.me = r.personId;
  e.sqlite.exec(`INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${e.tid}','con','contributor','active'),('${e.tid}','con2','contributor','active'),('${e.tid}','view','viewer','active')`);
  e.row = (id) => e.sqlite.prepare('SELECT * FROM proposals WHERE id = ?').get(id);
  e.person = (id) => e.sqlite.prepare('SELECT * FROM people WHERE id = ?').get(id);
  return e;
}
const call = (e, path, { who = 'owner', method = 'GET', body, origin = BASE } = {}) =>
  handleApi(new Request(`${BASE}${path}`, {
    method,
    headers: { ...(who ? { cookie: `${SESSION_COOKIE}=${TOK[who]}` } : {}), origin, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), e.cfg, { now: NOW });
const J = async (r) => { r = await r; const b = await r.json(); return { ...b, status: r.status, ...(b.status === undefined ? {} : { bodyStatus: b.status }) }; };
const change = (e, body, who = 'con') => J(call(e, `/api/trees/${e.tid}/changes`, { who, method: 'POST', body }));
const list = (e, who = 'owner') => J(call(e, `/api/trees/${e.tid}/proposals`, { who }));
// rev yang "dilihat" penyetuju = rev sekarang (kontrak 1 Des: approve/reject wajib rev, approve_chain wajib revs seluruh rantai)
const seenRevs = (e) => Object.fromEntries(e.sqlite.prepare("SELECT id, rev FROM proposals WHERE status = 'pending'").all().map((r) => [r.id, r.rev]));
const act = (e, pid, action, who = 'owner', reason) => J(call(e, `/api/trees/${e.tid}/proposals/${pid}`, { who, method: 'POST', body: { action, ...(reason ? { reason } : {}), ...(action === 'approve_chain' ? { revs: seenRevs(e) } : action === 'approve' || action === 'reject' ? (e.row(pid) ? { rev: e.row(pid).rev } : {}) : {}) } }));
const tree = (e, who = 'owner') => J(call(e, `/api/trees/${e.tid}`, { who }));
const mkPerson = (e, name, who = 'con') => change(e, { kind: 'person_create', after: { display_name: name } }, who);
const kidOf = (e, parent, name, who = 'con') => change(e, { kind: 'parent_child', after: { action: 'create', parent_id: parent, relation_type: 'biological', parent_role: 'father', new_person: { display_name: name } } }, who);
const names = (t) => t.people.map((p) => p.name).sort();

test('Contributor mengubah data: diajukan (202), belum masuk pohon; hanya pengaju dan Owner yang melihat usulannya', async () => {
  const e = await env();
  const r = await mkPerson(e, 'Budi');
  assert.deepEqual([r.status, r.ok, r.status === 202 && r.proposalId.length > 0, r.dependsOn], [202, true, true, []]);
  assert.equal(r.newPersonId.length, 36);
  assert.deepEqual(names(await tree(e)), ['Ahmad']);
  const mine = await list(e, 'con');
  assert.deepEqual(mine.proposals.map((p) => [p.id, p.status, p.mine, p.kind]), [[r.proposalId, 'pending', true, 'person_create']]);
  assert.equal(mine.proposals[0].proposerName, 'Kontributor');
  assert.equal((await list(e, 'owner')).proposals.length, 1);
  assert.equal((await list(e, 'con2')).proposals.length, 0);
  assert.equal((await list(e, 'view')).status, 403);
  assert.equal((await list(e, 'out')).status, 403);
});

test('Viewer dan orang luar tidak bisa mengajukan; isi salah ditolak langsung tanpa membuat usulan', async () => {
  const e = await env();
  assert.equal((await mkPerson(e, 'X', 'view')).status, 403);
  assert.equal((await mkPerson(e, 'X', 'out')).status, 403);
  assert.deepEqual(await change(e, { kind: 'person_create', after: { display_name: '' } }), { status: 400, ok: false, code: 'name_required' });
  assert.equal((await change(e, { kind: 'person_create', after: { display_name: 'X', birth_visibility: 'full' } })).code, 'unknown_field');
  assert.equal((await change(e, { kind: 'parent_child', after: { action: 'create', parent_id: e.me, child_id: e.me, relation_type: 'biological', parent_role: 'father' } })).code, 'same_person');
  assert.equal((await change(e, { kind: 'merge', after: {} })).code, 'kind_not_supported');
  await change(e, { kind: 'parent_child', after: { action: 'create', parent_id: e.me, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Anak' } } }, 'owner');
  const kid = e.sqlite.prepare("SELECT id FROM people WHERE display_name = 'Anak'").get().id;
  e.sqlite.prepare("UPDATE people SET archived_at = '2026-01-01' WHERE id = ?").run(kid);
  assert.deepEqual([(await change(e, { kind: 'person_edit', targetPersonId: kid, after: { source_note: 'x' } })).code, (await change(e, { kind: 'archive', targetPersonId: kid, after: {} })).code], ['target_archived', 'target_archived']);
  assert.equal((await change(e, { kind: 'person_edit', targetPersonId: 'hantu', after: { source_note: 'x' } })).code, 'target_not_found');
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM proposals').get().n, 0);
});

test('hanya Owner/Admin yang menyetujui; Owner menyetujui, kartu masuk pohon dengan id yang sudah ditentukan', async () => {
  const e = await env();
  const r = await mkPerson(e, 'Budi');
  for (const who of ['con', 'con2', 'view', 'out']) assert.equal((await act(e, r.proposalId, 'approve', who)).status, 403, who);
  assert.equal(e.row(r.proposalId).status, 'pending');
  const ok = await act(e, r.proposalId, 'approve');
  assert.deepEqual([ok.status, ok.ok, ok.personId], [200, true, r.newPersonId]);
  assert.deepEqual(names(await tree(e)), ['Ahmad', 'Budi']);
  assert.equal(e.person(r.newPersonId).created_by, 'con');
  const again = await act(e, r.proposalId, 'approve');
  assert.deepEqual([again.status, again.code], [409, 'not_pending']);
});

test('tolak: alasan wajib dan terlihat oleh pengaju', async () => {
  const e = await env();
  const r = await mkPerson(e, 'Budi');
  assert.equal((await act(e, r.proposalId, 'reject')).code, 'reason_required');
  assert.equal((await act(e, r.proposalId, 'reject', 'con', 'x')).status, 403);
  assert.equal((await act(e, r.proposalId, 'reject', 'owner', 'Bukan keluarga')).ok, true);
  const p = (await list(e, 'con')).proposals[0];
  assert.deepEqual([p.status, p.rejectionReason, p.decidedByName], ['rejected', 'Bukan keluarga', 'Pemilik']);
});

test('pengaju tidak bisa menyetujui usulannya sendiri (Owner mengajukan relasi setelah ada Admin kedua)', async () => {
  const e = await env();
  e.sqlite.exec(`INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${e.tid}','adm','admin','active')`);
  const rel = { kind: 'parent_child', after: { action: 'create', parent_id: e.me, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Anak' } } };
  const r = await change(e, rel, 'owner');
  assert.deepEqual([r.status, r.ok], [202, true]);
  const self = await act(e, r.proposalId, 'approve', 'owner');
  assert.deepEqual([self.status, self.code], [403, 'self_approval']);
  assert.equal((await act(e, r.proposalId, 'approve', 'adm')).ok, true);
  assert.deepEqual(names(await tree(e)), ['Ahmad', 'Anak']);
});

test('Mode Penyusunan Awal: Owner tunggal tetap langsung (200), bukan usulan', async () => {
  const e = await env();
  const r = await change(e, { kind: 'parent_child', after: { action: 'create', parent_id: e.me, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Anak' } } }, 'owner');
  assert.deepEqual([r.status, r.ok, r.status === 200 && Boolean(r.edgeId)], [200, true, true]);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM proposals').get().n, 0);
});

test('rantai lewat API: kartu di belakang kartu menunggu, jumlah turunan, tolak induk menolak semuanya', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budi');
  const b = await kidOf(e, a.newPersonId, 'Anak Budi');
  const c = await kidOf(e, b.newPersonId, 'Cucu Budi');
  assert.deepEqual([b.dependsOn, c.dependsOn], [[a.proposalId], [b.proposalId]]);
  const L = (await list(e, 'con')).proposals;
  const by = Object.fromEntries(L.map((p) => [p.id, p]));
  assert.deepEqual([by[a.proposalId].descendants, by[b.proposalId].descendants, by[c.proposalId].descendants], [2, 1, 0]);
  assert.deepEqual(by[c.proposalId].dependsOn, [b.proposalId]);
  assert.equal((await act(e, b.proposalId, 'approve')).code, 'blocked_by_parent');
  const rej = await act(e, a.proposalId, 'reject', 'owner', 'Salah orang');
  assert.deepEqual([rej.status, rej.status_ ?? rej.cascaded], [200, 2]);
  const L2 = Object.fromEntries((await list(e, 'con')).proposals.map((p) => [p.id, p]));
  assert.deepEqual([L2[b.proposalId].status, L2[b.proposalId].rejectionReason, L2[c.proposalId].status], ['rejected', 'Usulan induk ditolak', 'rejected']);
  assert.equal(L2[a.proposalId].descendants, 0);
});

test('Setujui semua (approve_chain): induk dulu, lalu semua turunan; pohon terisi lengkap', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budi');
  const b = await kidOf(e, a.newPersonId, 'Anak Budi');
  const c = await kidOf(e, b.newPersonId, 'Cucu Budi');
  const r = await act(e, c.proposalId, 'approve_chain'); // dari cucu: hanya cucu (tidak ada turunan), induk belum disetujui
  assert.deepEqual([r.status, r.code, r.approved], [409, 'blocked_by_parent', []]);
  const ok = await act(e, a.proposalId, 'approve_chain');
  assert.deepEqual([ok.status, ok.approved], [200, [a.proposalId, b.proposalId, c.proposalId]]);
  const t = await tree(e);
  assert.deepEqual(names(t), ['Ahmad', 'Anak Budi', 'Budi', 'Cucu Budi']);
  assert.equal(t.parentChild.length, 2);
  assert.equal((await act(e, a.proposalId, 'approve_chain')).code, 'not_pending');
});

test('approve_chain berhenti di usulan yang gagal; yang sudah disetujui tetap, sisanya tetap menunggu', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budi');
  const bad = await change(e, { kind: 'partnership', after: { action: 'create', person_a: a.newPersonId, person_b: 'orang-hantu', status: 'married' } });
  assert.deepEqual(bad.dependsOn, [a.proposalId]);
  const r = await act(e, a.proposalId, 'approve_chain');
  assert.deepEqual([r.status, r.code, r.approved, r.failedAt], [404, 'person_not_found', [a.proposalId], bad.proposalId]);
  assert.equal(e.row(a.proposalId).status, 'approved');
  assert.equal(e.row(bad.proposalId).status, 'pending');
  assert.equal((await act(e, a.proposalId, 'approve_chain', 'con')).status, 403);
});

test('batal oleh pengaju: turunan ikut batal; Owner tidak bisa membatalkan usulan orang lain; kartu salah dibenerin sebelum disetujui', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Salah Ketik');
  const b = await kidOf(e, a.newPersonId, 'Anak');
  assert.equal((await act(e, a.proposalId, 'cancel', 'owner')).status, 403);
  assert.equal((await act(e, a.proposalId, 'cancel', 'con2')).status, 403);
  const c = await act(e, a.proposalId, 'cancel', 'con');
  assert.deepEqual([c.status, c.cascaded], [200, 1]);
  assert.equal(e.row(b.proposalId).status, 'cancelled');
  const fixed = await mkPerson(e, 'Benar');
  assert.equal((await act(e, fixed.proposalId, 'approve')).ok, true);
  assert.deepEqual(names(await tree(e)), ['Ahmad', 'Benar']);
  assert.equal((await act(e, a.proposalId, 'approve')).code, 'not_pending');
  assert.equal((await act(e, fixed.proposalId, 'cancel', 'con')).code, 'not_pending'); // sudah disetujui: tidak bisa dibatalkan
});

test('privasi: tanggal di usulan disamarkan menurut pembaca; tanggal tersembunyi tidak bocor lewat presisi', async () => {
  const e = await env();
  e.sqlite.exec(`INSERT INTO people(id,tree_id,display_name,birth_date,birth_precision,birth_visibility,visibility_by_self) VALUES ('h1','${e.tid}','Rahasia','1980-02-03','full','hidden',1),('d1','${e.tid}','Dewasa','1970-05-06','full','year',0)`);
  const r1 = await change(e, { kind: 'person_edit', targetPersonId: 'h1', after: { birth_date: '1981-01-01', birth_precision: 'full' } });
  const r2 = await change(e, { kind: 'person_edit', targetPersonId: 'd1', after: { birth_date: '1971-07-08', birth_precision: 'full' } });
  const n = await change(e, { kind: 'parent_child', after: { action: 'create', parent_id: 'd1', relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Bayi', birth_date: '2000-09-09', birth_precision: 'full' } } });
  const by = Object.fromEntries((await list(e, 'owner')).proposals.map((p) => [p.id, p]));
  assert.deepEqual([by[r1.proposalId].before.birth_date, by[r1.proposalId].after.birth_date, by[r1.proposalId].after.birth_precision], [null, null, 'unknown']);
  assert.deepEqual([by[r2.proposalId].after.birth_date, by[r2.proposalId].after.birth_precision], ['1971', 'full']);
  assert.equal(by[n.proposalId].after.new_person.birth_date, '2000');
  const raw = JSON.stringify((await list(e, 'owner')).proposals);
  for (const leak of ['1980-02-03', '1981-01-01', '1971-07-08', '1970-05-06', '2000-09-09']) assert.ok(!raw.includes(leak), leak);
  assert.ok(!JSON.stringify(await list(e, 'con')).includes('1981-01-01'));
});

test('pasangan dengan orang baru: diajukan Contributor lalu disetujui; Owner tunggal langsung; bentuk salah ditolak', async () => {
  const e = await env();
  const p = await change(e, { kind: 'partnership', after: { action: 'create', person_a: e.me, new_person: { display_name: 'Siti', gender: 'female' }, status: 'married', start_year: 1986 } });
  assert.deepEqual([p.status, Boolean(p.newPersonId), p.dependsOn], [202, true, []]);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM partnerships').get().n, 0);
  const ok = await act(e, p.proposalId, 'approve');
  assert.deepEqual([ok.status, ok.personId], [200, p.newPersonId]);
  const pr = e.sqlite.prepare('SELECT * FROM partnerships').get();
  assert.deepEqual([pr.person_a, pr.person_b, pr.start_year], [e.me, p.newPersonId, 1986]);
  assert.equal(e.person(p.newPersonId).gender, 'female');
  // slot terbalik: orang baru di posisi person_a
  const d = await change(e, { kind: 'partnership', after: { action: 'create', person_b: e.me, new_person: { display_name: 'Mantan' }, status: 'divorced' } }, 'owner');
  assert.deepEqual([d.status, Boolean(d.partnershipId), Boolean(d.personId)], [200, true, true]);
  assert.equal(e.sqlite.prepare('SELECT person_b b FROM partnerships WHERE id = ?').get(d.partnershipId).b, e.me);
  for (const after of [
    { action: 'create', new_person: { display_name: 'X' }, status: 'married' },
    { action: 'create', person_a: e.me, person_b: e.me, new_person: { display_name: 'X' }, status: 'married' },
    { action: 'create', person_a: e.me, new_person: null, status: 'married' },
    { action: 'create', person_a: e.me, new_person: { display_name: '' }, status: 'married' },
    { action: 'create', person_a: e.me, new_person: { display_name: 'X', birth_visibility: 'full' }, status: 'married' },
  ]) { const bad = await change(e, { kind: 'partnership', after }, 'owner'); assert.equal(bad.status, 400, JSON.stringify(after)); }
  assert.equal((await change(e, { kind: 'partnership', after: { action: 'create', new_person: { display_name: 'X' }, status: 'married' } }, 'owner')).code, 'invalid_endpoints');
  assert.equal((await change(e, { kind: 'partnership', after: { action: 'create', person_a: e.me, person_b: e.me, new_person: { display_name: 'X' }, status: 'married' } }, 'owner')).code, 'invalid_endpoints');
});

test('pasangan dengan orang baru lalu anak di belakangnya: rantai penuh dari satu Contributor', async () => {
  const e = await env();
  const sp = await change(e, { kind: 'partnership', after: { action: 'create', person_a: e.me, new_person: { display_name: 'Siti' }, status: 'married' } });
  const kid = await kidOf(e, sp.newPersonId, 'Anak Siti');
  assert.deepEqual(kid.dependsOn, [sp.proposalId]);
  assert.equal((await act(e, kid.proposalId, 'approve')).code, 'blocked_by_parent');
  assert.equal((await act(e, sp.proposalId, 'approve_chain')).approved.length, 2);
  assert.deepEqual(names(await tree(e)), ['Ahmad', 'Anak Siti', 'Siti']);
});

test('hapus oleh Contributor: usulan arsip dan usulan hapus pasangan; Owner menyetujui', async () => {
  const e = await env();
  const kid = await J(await call(e, `/api/trees/${e.tid}/changes`, { who: 'owner', method: 'POST', body: { kind: 'parent_child', after: { action: 'create', parent_id: e.me, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Anak' } } } }));
  const ar = await change(e, { kind: 'archive', targetPersonId: kid.personId, after: { reason: 'salah masuk' } });
  assert.deepEqual([ar.status, ar.ok], [202, true]);
  assert.equal((await change(e, { kind: 'archive', targetPersonId: kid.personId, after: { x: 1 } })).code, 'unknown_field');
  assert.equal((await act(e, ar.proposalId, 'approve')).archived, true);
  assert.ok(e.person(kid.personId).archived_at);
  assert.deepEqual(names(await tree(e)), ['Ahmad']);
});

test('isolasi pohon: Owner pohon lain tidak bisa melihat atau memutuskan usulan', async () => {
  const e = await env();
  const r = await mkPerson(e, 'Budi');
  const other = await J(await call(e, '/api/trees', { who: 'out', method: 'POST', body: { name: 'Lain', selfName: 'Orang' } }));
  assert.equal((await J(await call(e, `/api/trees/${other.tree.id}/proposals`, { who: 'out' }))).proposals.length, 0);
  assert.equal((await J(await call(e, `/api/trees/${other.tree.id}/proposals/${r.proposalId}`, { who: 'out', method: 'POST', body: { action: 'approve', rev: 1 } }))).code, 'not_found');
  assert.equal(e.row(r.proposalId).status, 'pending');
});

test('aksi tidak dikenal, metode salah, dan id bukan UUID', async () => {
  const e = await env();
  const r = await mkPerson(e, 'Budi');
  assert.deepEqual((await act(e, r.proposalId, 'hapus')).code, 'bad_action');
  assert.equal((await call(e, `/api/trees/${e.tid}/proposals`, { method: 'POST', body: {} })).status, 405);
  assert.equal((await J(await call(e, `/api/trees/${e.tid}/proposals/bukan-uuid`, { method: 'POST', body: { action: 'approve' } }))).status, 404);
  assert.equal((await J(await call(e, `/api/trees/${e.tid}/proposals`, { who: null }))).status, 401);
  assert.equal((await call(e, `/api/trees/${e.tid}/proposals/${r.proposalId}`, { method: 'POST', body: { action: 'approve' }, origin: 'https://evil.example' })).status, 403);
});

test('batas 30 usulan menunggu per pengaju lewat API (409)', async () => {
  const e = await env();
  for (let i = 0; i < 30; i++) assert.equal((await mkPerson(e, `P${i}`)).status, 202);
  assert.deepEqual(await mkPerson(e, 'Lebih'), { status: 409, ok: false, code: 'too_many_pending' });
  assert.equal((await mkPerson(e, 'Lain', 'con2')).status, 202);
});

test('validateAfter dan cleanPartnership: bentuk new_person', () => {
  assert.equal(validateAfter('person_create', { display_name: 'A' }).ok, true);
  assert.equal(validateAfter('person_edit', {}).code, 'empty_change');
  assert.equal(validateAfter('archive', {}).ok, true);
  assert.equal(validateAfter('archive', { reason: 'x'.repeat(301) }).code, 'invalid_reason');
  assert.equal(validateAfter('merge', {}).code, 'kind_not_supported');
  const ok = cleanPartnership({ action: 'create', person_b: 'b', new_person: { display_name: 'N' }, status: 'married' });
  assert.deepEqual([ok.ok, ok.values.person_b, ok.person.slot], [true, 'b', 'person_a']);
  assert.equal(cleanPartnership({ action: 'update', partnership_id: 'x', new_person: { display_name: 'N' }, status: 'married' }).code, 'unknown_field');
  assert.equal(cleanPartnership({ action: 'create', person_a: 'a', person_b: 'b', status: 'married' }).person, undefined);
});
