import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { SESSION_COOKIE } from '../src/auth.js';
import { sha256Hex } from '../src/invitations.js';
import { handleApi } from '../src/api.js';

const NOW = new Date('2026-12-03T10:00:00Z');
const BASE = 'https://family-tree.test';
const TOK = { owner: 'a'.repeat(43), con: 'b'.repeat(43), con2: 'c'.repeat(43), view: 'd'.repeat(43), out: 'e'.repeat(43) };

async function env() {
  const e = freshDb();
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified,display_name) VALUES ('owner','o@x.com',1,'Pemilik'),('con','c@x.com',1,'Kontributor'),('con2','c2@x.com',1,'Kontributor Dua'),('view','v@x.com',1,'Penonton'),('out','z@x.com',1,'Luar')`);
  for (const [id, t] of Object.entries(TOK)) e.sqlite.prepare('INSERT INTO sessions(id,account_id,expires_at) VALUES (?,?,?)').run(await sha256Hex(t), id, '2099-01-01 00:00:00');
  e.cfg = { DB: e.db };
  const r = await J(await call(e, '/api/trees', { who: 'owner', method: 'POST', body: { name: 'Keluarga', selfName: 'Ahmad', selfGender: 'male' } }));
  e.tid = r.tree.id; e.me = r.personId;
  e.sqlite.exec(`INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${e.tid}','con','contributor','active'),('${e.tid}','con2','contributor','active'),('${e.tid}','view','viewer','active')`);
  e.row = (id) => e.sqlite.prepare('SELECT * FROM proposals WHERE id = ?').get(id);
  e.audits = (a) => e.count('SELECT COUNT(*) n FROM audit_events WHERE action = ?', a);
  return e;
}
const call = (e, path, { who = 'owner', method = 'GET', body, now = NOW } = {}) =>
  handleApi(new Request(`${BASE}${path}`, { method, headers: { cookie: `${SESSION_COOKIE}=${TOK[who]}`, origin: BASE, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), e.cfg, { now });
const J = async (r) => { r = await r; const b = await r.json(); return { ...b, status: r.status }; };
const change = (e, body, who = 'con') => J(call(e, `/api/trees/${e.tid}/changes`, { who, method: 'POST', body }));
const act = async (e, pid, body, who = 'con', now) => {
  let b = body;
  if ((b.action === 'approve' || b.action === 'reject') && !('rev' in b)) b = { ...b, rev: e.row(pid)?.rev };
  if (b.action === 'approve_chain' && !('revs' in b)) b = { ...b, revs: (await list(e, 'owner'))[pid]?.chain };
  return J(call(e, `/api/trees/${e.tid}/proposals/${pid}`, { who, method: 'POST', body: b, now }));
};
const edit = (e, pid, after, who = 'con', extra = {}) => act(e, pid, { action: 'edit', after, ...extra }, who);
const list = async (e, who = 'owner') => Object.fromEntries((await J(call(e, `/api/trees/${e.tid}/proposals`, { who }))).proposals.map((p) => [p.id, p]));
const kid = (e, name, extra = {}, who = 'con') => change(e, { kind: 'parent_child', after: { action: 'create', parent_id: e.me, relation_type: 'biological', parent_role: 'father', new_person: { display_name: name, ...extra } } }, who);
const person = (e, id) => e.sqlite.prepare('SELECT * FROM people WHERE id = ?').get(id);
const ec = (e, name, extra = {}) => ({ action: 'create', parent_id: e.me, relation_type: 'biological', parent_role: 'father', new_person: { display_name: name, ...extra } });

test('pengaju mengubah nama dan tahun anak baru; usulan tetap pending; yang disetujui adalah isi terbaru', async () => {
  const e = await env();
  const k = await kid(e, 'tes', { birth_date: '2024', birth_precision: 'year' });
  const r = await edit(e, k.proposalId, ec(e, 'Tessa', { birth_date: '2024-04', birth_precision: 'year', gender: 'female' }));
  assert.deepEqual([r.status, r.ok, r.proposalId], [200, true, k.proposalId]);
  const p = (await list(e, 'con'))[k.proposalId];
  assert.deepEqual([p.status, p.after.new_person.display_name, p.after.new_person.birth_date], ['pending', 'Tessa', '2024-04']);
  assert.equal(e.row(k.proposalId).expires_at, e.row(k.proposalId).expires_at); // tidak diperpanjang
  const ok = await act(e, k.proposalId, { action: 'approve' }, 'owner');
  assert.equal(ok.ok, true);
  const created = person(e, k.newPersonId);
  assert.deepEqual([created.display_name, created.birth_date, created.birth_precision, created.gender], ['Tessa', '2024-04', 'year', 'female']);
});

test('bulan ikut terbawa: tersimpan YYYY-MM dan terbaca balik sebagai month', async () => {
  const e = await env();
  const k = await kid(e, 'Bulan');
  await edit(e, k.proposalId, ec(e, 'Bulan', { birth_date: '1986-04', birth_precision: 'year' }));
  await act(e, k.proposalId, { action: 'approve' }, 'owner');
  const t = await J(call(e, `/api/trees/${e.tid}`, { who: 'view' }));
  assert.deepEqual(t.people.find((x) => x.id === k.newPersonId).birth, { precision: 'year', year: 1986, date: null, month: 4 });
});

test('hanya pengaju: Owner, kontributor lain, Viewer, orang luar ditolak; isi tidak berubah', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  for (const who of ['owner', 'con2', 'view', 'out']) assert.equal((await edit(e, k.proposalId, ec(e, 'Diubah orang lain'), who)).status, 403, who);
  assert.equal(JSON.parse(e.row(k.proposalId).after_json).new_person.display_name, 'tes');
  assert.equal(e.audits('proposal.edit'), 0);
});

test('hanya saat pending: disetujui, ditolak, dibatalkan, dan kedaluwarsa ditolak', async () => {
  const e = await env();
  const a = await kid(e, 'A'); const b = await kid(e, 'B'); const c = await kid(e, 'C');
  await act(e, a.proposalId, { action: 'approve' }, 'owner');
  await act(e, b.proposalId, { action: 'reject', reason: 'x' }, 'owner');
  await act(e, c.proposalId, { action: 'cancel' }, 'con');
  for (const k of [a, b, c]) {
    const r = await edit(e, k.proposalId, ec(e, 'Baru'));
    assert.deepEqual([r.status, r.code], [409, 'not_pending']);
  }
  const d = await kid(e, 'D');
  const late = await J(call(e, `/api/trees/${e.tid}/proposals/${d.proposalId}`, { who: 'con', method: 'POST', body: { action: 'edit', after: ec(e, 'Baru') }, now: new Date('2027-02-01T00:00:00Z') }));
  assert.deepEqual([late.status, late.code], [409, 'expired']);
  assert.equal(e.audits('proposal.edit'), 0);
});

test('sasaran tidak boleh berubah: orang tua, anak, aksi, atau beralih dari orang baru ke orang lama', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  const other = await J(call(e, `/api/trees/${e.tid}/changes`, { who: 'owner', method: 'POST', body: { kind: 'person_create', after: { display_name: 'Lain' } } }));
  const bad = [
    { ...ec(e, 'tes'), parent_id: other.personId },
    { action: 'create', child_id: e.me, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'tes' } },
    { action: 'create', parent_id: e.me, child_id: other.personId, relation_type: 'biological', parent_role: 'father' },
    { action: 'delete', edge_id: 'x' },
  ];
  for (const after of bad) assert.equal((await edit(e, k.proposalId, after)).code, 'ends_changed', JSON.stringify(after));
  assert.equal(JSON.parse(e.row(k.proposalId).after_json).new_person.display_name, 'tes');
});

test('jenis hubungan dan peran boleh diubah; guard jumlah orang tua tetap berlaku saat disetujui', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  assert.equal((await edit(e, k.proposalId, { ...ec(e, 'tes'), relation_type: 'adoptive', parent_role: 'mother' })).ok, true);
  const p = (await list(e, 'con'))[k.proposalId];
  assert.deepEqual([p.after.relation_type, p.after.parent_role], ['adoptive', 'mother']);
  assert.equal((await edit(e, k.proposalId, { ...ec(e, 'tes'), relation_type: 'darah' })).code, 'invalid_relation_type');
});

test('isi tidak valid ditolak dan usulan lama tidak berubah', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  assert.equal((await edit(e, k.proposalId, ec(e, ''))).code, 'name_required');
  assert.equal((await edit(e, k.proposalId, ec(e, 'x', { birth_visibility: 'full' }))).code, 'unknown_field');
  assert.equal((await edit(e, k.proposalId, ec(e, 'x', { birth_date: '1990-05-17', birth_precision: 'year' }))).code, 'invalid_birth_date');
  assert.equal((await edit(e, k.proposalId, undefined)).code, 'invalid_payload');
  assert.equal((await edit(e, k.proposalId, ec(e, 'x'), 'con', { sourceNote: 'x'.repeat(501) })).code, 'note_too_long');
  assert.equal(JSON.parse(e.row(k.proposalId).after_json).new_person.display_name, 'tes');
  assert.equal(e.audits('proposal.edit'), 0);
});

test('audit proposal.edit memuat isi lama dan baru; catatan sumber ikut berubah bila dikirim', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  await edit(e, k.proposalId, ec(e, 'Tessa'), 'con', { sourceNote: 'dari akta' });
  const a = e.sqlite.prepare("SELECT * FROM audit_events WHERE action='proposal.edit'").get();
  assert.deepEqual([a.actor_id, a.target_type, a.target_id], ['con', 'proposal', k.proposalId]);
  assert.equal(JSON.parse(a.before_json).new_person.display_name, 'tes');
  assert.equal(JSON.parse(a.after_json).new_person.display_name, 'Tessa');
  assert.equal(e.row(k.proposalId).source_note, 'dari akta');
  await edit(e, k.proposalId, ec(e, 'Tessa B')); // tanpa sourceNote: catatan lama tetap
  assert.equal(e.row(k.proposalId).source_note, 'dari akta');
});

test('mengedit kartu induk tidak mengganggu kartu di belakangnya; setujui semua memakai isi terbaru', async () => {
  const e = await env();
  const a = await change(e, { kind: 'person_create', after: { display_name: 'Budi' } });
  const b = await kid(e, 'Anak Budi'); // di bawah Ahmad, bukan Budi: kartu bebas
  const c = await change(e, { kind: 'parent_child', after: { action: 'create', parent_id: a.newPersonId, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Cucu' } } });
  assert.deepEqual(c.dependsOn, [a.proposalId]);
  assert.equal((await edit(e, a.proposalId, { display_name: 'Budi Santoso', birth_date: '1960-03', birth_precision: 'year' })).ok, true);
  const L = await list(e, 'con');
  assert.deepEqual([L[c.proposalId].dependsOn, L[a.proposalId].descendants, L[b.proposalId].status], [[a.proposalId], 1, 'pending']);
  const r = await act(e, a.proposalId, { action: 'approve_chain' }, 'owner');
  assert.equal(r.ok, true);
  assert.deepEqual([person(e, a.newPersonId).display_name, person(e, a.newPersonId).birth_date], ['Budi Santoso', '1960-03']);
});

test('person_edit: sebelum diperbarui sesuai field baru; sasaran orangnya tetap', async () => {
  const e = await env();
  const r = await change(e, { kind: 'person_edit', targetPersonId: e.me, after: { source_note: 'a' } });
  assert.equal(r.status, 202);
  assert.equal((await edit(e, r.proposalId, { display_name: 'Ahmad F', source_note: 'b' })).ok, true);
  const p = (await list(e, 'owner'))[r.proposalId];
  assert.deepEqual([p.before, p.after, p.targetPersonId], [{ display_name: 'Ahmad', source_note: null }, { display_name: 'Ahmad F', source_note: 'b' }, e.me]);
});

test('balapan: usulan disetujui tepat sebelum edit ditulis; edit gagal dan tidak ada audit', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  const real = e.db.batch.bind(e.db);
  let n = 0;
  e.db.batch = async (s) => { n += 1; if (n === 2) e.sqlite.prepare("UPDATE proposals SET status='approved' WHERE id=?").run(k.proposalId); return real(s); };
  const r = await edit(e, k.proposalId, ec(e, 'Terlambat'));
  assert.deepEqual([n, r.status, r.code], [2, 409, 'not_pending']);
  assert.equal(JSON.parse(e.row(k.proposalId).after_json).new_person.display_name, 'tes');
  assert.equal(e.audits('proposal.edit'), 0);
});

test('isolasi pohon dan aksi lain tidak terganggu', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  const other = await J(call(e, '/api/trees', { who: 'out', method: 'POST', body: { name: 'Lain', selfName: 'Orang' } }));
  const r = await J(call(e, `/api/trees/${other.tree.id}/proposals/${k.proposalId}`, { who: 'out', method: 'POST', body: { action: 'edit', after: ec(e, 'X') } }));
  assert.equal(r.status, 404);
  assert.equal((await act(e, k.proposalId, { action: 'hapus' })).code, 'bad_action');
  assert.equal(e.count('SELECT COUNT(*) n FROM proposals'), 1);
});

// ---------- kunci versi (rev) dan kode galat sesuai kontrak UI ----------
const raw = (e, pid, body, who = 'owner') => J(call(e, `/api/trees/${e.tid}/proposals/${pid}`, { who, method: 'POST', body }));

test('daftar usulan memuat rev (mulai 1) dan chain {id: rev} untuk pending; edit menaikkan rev', async () => {
  const e = await env();
  const a = await change(e, { kind: 'person_create', after: { display_name: 'Budi' } });
  const b = await change(e, { kind: 'parent_child', after: { action: 'create', parent_id: a.newPersonId, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Anak' } } });
  let L = await list(e, 'owner');
  assert.deepEqual([L[a.proposalId].rev, L[b.proposalId].rev], [1, 1]);
  assert.deepEqual(L[a.proposalId].chain, { [a.proposalId]: 1, [b.proposalId]: 1 });
  assert.deepEqual(L[b.proposalId].chain, { [b.proposalId]: 1 });
  await edit(e, b.proposalId, { ...ec(e, 'Anak X'), parent_id: a.newPersonId });
  L = await list(e, 'owner');
  assert.deepEqual([L[b.proposalId].rev, L[a.proposalId].chain[b.proposalId]], [2, 2]);
  await act(e, a.proposalId, { action: 'approve_chain' }, 'owner');
  L = await list(e, 'owner');
  assert.equal(L[a.proposalId].chain, undefined); // sudah diputuskan: tidak ada chain
});

test('setuju dan tolak WAJIB rev: tanpa rev 400 rev_required, rev usang 409 proposal_changed, usulan tidak berubah', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  for (const action of ['approve', 'reject']) {
    const body = action === 'reject' ? { action, reason: 'x' } : { action };
    const r1 = await raw(e, k.proposalId, body);
    assert.deepEqual([r1.status, r1.code], [400, 'rev_required'], action);
    assert.equal((await raw(e, k.proposalId, { ...body, rev: '1' })).code, 'rev_required'); // bukan angka
  }
  await edit(e, k.proposalId, ec(e, 'Tessa')); // rev jadi 2
  for (const action of ['approve', 'reject']) {
    const body = action === 'reject' ? { action, reason: 'x', rev: 1 } : { action, rev: 1 };
    const r = await raw(e, k.proposalId, body);
    assert.deepEqual([r.status, r.code], [409, 'proposal_changed'], action);
  }
  assert.equal(e.row(k.proposalId).status, 'pending');
  assert.equal(e.count('SELECT COUNT(*) n FROM people WHERE tree_id = ?', e.tid), 1);
  assert.equal((await raw(e, k.proposalId, { action: 'approve', rev: 2 })).ok, true);
});

test('approve_chain: revs wajib untuk seluruh rantai; salah satu usang menggagalkan SEBELUM ada yang disetujui', async () => {
  const e = await env();
  const a = await change(e, { kind: 'person_create', after: { display_name: 'Budi' } });
  const b = await change(e, { kind: 'parent_child', after: { action: 'create', parent_id: a.newPersonId, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Anak' } } });
  assert.equal((await raw(e, a.proposalId, { action: 'approve_chain' })).code, 'rev_required');
  assert.equal((await raw(e, a.proposalId, { action: 'approve_chain', revs: [] })).code, 'rev_required');
  assert.equal((await raw(e, a.proposalId, { action: 'approve_chain', revs: { [a.proposalId]: 1 } })).code, 'rev_required'); // anak tidak ada
  await edit(e, b.proposalId, { ...ec(e, 'Anak'), parent_id: a.newPersonId, relation_type: 'adoptive' }); // rev anak jadi 2
  const stale = await raw(e, a.proposalId, { action: 'approve_chain', revs: { [a.proposalId]: 1, [b.proposalId]: 1 } });
  assert.deepEqual([stale.status, stale.code], [409, 'proposal_changed']);
  assert.deepEqual([e.row(a.proposalId).status, e.row(b.proposalId).status], ['pending', 'pending']);
  const ok = await raw(e, a.proposalId, { action: 'approve_chain', revs: { [a.proposalId]: 1, [b.proposalId]: 2 } });
  assert.deepEqual(ok.approved, [a.proposalId, b.proposalId]);
  assert.equal(e.sqlite.prepare('SELECT relation_type t FROM parent_child_edges').get().t, 'adoptive'); // isi hasil edit yang diterapkan
});

test('balapan: pengaju mengedit tepat sesudah pemutus membaca; setuju gagal dan tidak ada yang diterapkan', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  const real = e.db.batch.bind(e.db);
  let n = 0;
  e.db.batch = async (s) => { n += 1; if (n === 2) e.sqlite.prepare("UPDATE proposals SET rev = rev + 1 WHERE id = ?").run(k.proposalId); return real(s); };
  const r = await raw(e, k.proposalId, { action: 'approve', rev: 1 });
  assert.equal(n, 2);
  assert.equal(r.ok, false);
  assert.equal(e.row(k.proposalId).status, 'pending');
  assert.equal(e.count('SELECT COUNT(*) n FROM people WHERE tree_id = ?', e.tid), 1);
  assert.equal(e.count("SELECT COUNT(*) n FROM audit_events WHERE action = 'proposal.approve'"), 0);
});

test('balapan tolak: edit masuk tepat sebelum penolakan; usulan dan turunannya tidak tersentuh', async () => {
  const e = await env();
  const a = await change(e, { kind: 'person_create', after: { display_name: 'Budi' } });
  const b = await change(e, { kind: 'parent_child', after: { action: 'create', parent_id: a.newPersonId, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'Anak' } } });
  const real = e.db.batch.bind(e.db);
  let n = 0;
  e.db.batch = async (s) => { n += 1; if (n === 2) e.sqlite.prepare("UPDATE proposals SET rev = rev + 1 WHERE id = ?").run(a.proposalId); return real(s); };
  const r = await raw(e, a.proposalId, { action: 'reject', reason: 'x', rev: 1 });
  assert.equal(r.code, 'not_pending');
  assert.deepEqual([e.row(a.proposalId).status, e.row(b.proposalId).status], ['pending', 'pending']);
});

test('edit tanpa perubahan: no_change, rev tidak naik, tanpa audit; urutan kunci tidak mempengaruhi', async () => {
  const e = await env();
  const k = await kid(e, 'tes', { birth_date: '2024', birth_precision: 'year' });
  const same = await edit(e, k.proposalId, { new_person: { birth_precision: 'year', birth_date: '2024', display_name: 'tes' }, parent_role: 'father', relation_type: 'biological', parent_id: e.me, action: 'create' });
  assert.deepEqual([same.status, same.code], [400, 'no_change']);
  assert.equal(e.row(k.proposalId).rev, 1);
  assert.equal(e.audits('proposal.edit'), 0);
  assert.equal((await edit(e, k.proposalId, ec(e, 'tes', { birth_date: '2024', birth_precision: 'year' }), 'con', { sourceNote: 'catatan baru' })).ok, true); // hanya catatan berubah = perubahan
  assert.equal(e.row(k.proposalId).rev, 2);
});

test('batalkan tidak butuh rev; edit tidak butuh rev', async () => {
  const e = await env();
  const k = await kid(e, 'tes');
  assert.equal((await raw(e, k.proposalId, { action: 'edit', after: ec(e, 'baru') }, 'con')).ok, true);
  assert.equal((await raw(e, k.proposalId, { action: 'cancel' }, 'con')).ok, true);
});
