import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/d1.mjs';
import { SESSION_COOKIE } from '../src/auth.js';
import { sha256Hex } from '../src/invitations.js';
import { handleApi } from '../src/api.js';
import { editProposal, sameEnds } from '../src/approvals.js';
import { approveAndApply } from '../src/apply.js';
import { SEEN_EVERY_MS } from '../src/members.js';

const NOW = new Date('2026-12-01T10:00:00Z');
const BASE = 'https://family-tree.test';
const TOK = { own: 'a'.repeat(43), con: 'b'.repeat(43), con2: 'c'.repeat(43), vw: 'd'.repeat(43), out: 'e'.repeat(43) };

async function env() {
  const e = freshDb();
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified,display_name) VALUES ('own','o@x.com',1,'Pemilik'),('con','c@x.com',1,'Kontributor'),('con2','c2@x.com',1,'Kontributor Dua'),('vw','v@x.com',1,'Penonton'),('out','z@x.com',1,'Luar')`);
  for (const [id, t] of Object.entries(TOK)) e.sqlite.prepare('INSERT INTO sessions(id,account_id,expires_at) VALUES (?,?,?)').run(await sha256Hex(t), id, '2099-01-01 00:00:00');
  e.cfg = { DB: e.db };
  const r = await J(call(e, '/api/trees', { who: 'own', method: 'POST', body: { name: 'Keluarga', selfName: 'Ahmad', selfGender: 'male' } }));
  e.tid = r.tree.id; e.me = r.personId;
  e.sqlite.exec(`INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('${e.tid}','con','contributor','active'),('${e.tid}','con2','contributor','active'),('${e.tid}','vw','viewer','active')`);
  e.row = (id) => e.sqlite.prepare('SELECT * FROM proposals WHERE id = ?').get(id);
  e.person = (id) => e.sqlite.prepare('SELECT * FROM people WHERE id = ?').get(id);
  e.audits = (a) => e.count('SELECT COUNT(*) n FROM audit_events WHERE action = ?', a);
  return e;
}
const call = (e, path, { who = 'own', method = 'GET', body, now = NOW } = {}) =>
  handleApi(new Request(`${BASE}${path}`, { method, headers: { ...(who ? { cookie: `${SESSION_COOKIE}=${TOK[who]}` } : {}), origin: BASE, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), e.cfg, { now });
const J = async (r) => { r = await r; const b = await r.json(); return { ...b, status: r.status, ...(b.status === undefined ? {} : { bodyStatus: b.status }) }; };
const change = (e, body, who = 'con') => J(call(e, `/api/trees/${e.tid}/changes`, { who, method: 'POST', body }));
const mkPerson = (e, name, extra = {}, who = 'con') => change(e, { kind: 'person_create', after: { display_name: name, ...extra } }, who);
const kidOf = (e, parent, name, who = 'con') => change(e, { kind: 'parent_child', after: { action: 'create', parent_id: parent, relation_type: 'biological', parent_role: 'father', new_person: { display_name: name } } }, who);
const post = (e, pid, body, who = 'own') => J(call(e, `/api/trees/${e.tid}/proposals/${pid}`, { who, method: 'POST', body }));
const edit = (e, pid, after, who = 'con') => post(e, pid, { action: 'edit', after }, who);
const list = async (e, who = 'own') => Object.fromEntries((await J(call(e, `/api/trees/${e.tid}/proposals`, { who }))).proposals.map((p) => [p.id, p]));
const revOf = (e, id) => e.row(id).rev;
const names = async (e) => (await J(call(e, `/api/trees/${e.tid}`))).people.map((p) => p.name).sort();

test('edit kartu baru: isi berubah, rev naik, id orang dan masa berlaku tetap, audit sebelum/sesudah, bukan orang lain yang bisa', async () => {
  const e = await env();
  const r = await mkPerson(e, 'Budii');
  assert.equal(r.rev, 1);
  const before = e.row(r.proposalId);
  const ed = await edit(e, r.proposalId, { display_name: 'Budi', birth_date: '1990', birth_precision: 'year' });
  assert.deepEqual([ed.status, ed.ok, ed.bodyStatus, ed.rev], [200, true, 'pending', 2]);
  const row = e.row(r.proposalId);
  assert.deepEqual([row.rev, row.new_person_id, row.expires_at, row.status], [2, r.newPersonId, before.expires_at, 'pending']);
  assert.equal(JSON.parse(row.after_json).display_name, 'Budi');
  const a = e.sqlite.prepare("SELECT * FROM audit_events WHERE action='proposal.edit'").get();
  assert.deepEqual([a.actor_id, a.target_id, JSON.parse(a.before_json).display_name, JSON.parse(a.after_json).display_name], ['con', r.proposalId, 'Budii', 'Budi']);
  assert.deepEqual(await names(e), ['Ahmad']); // belum masuk pohon
  const ok = await post(e, r.proposalId, { action: 'approve', rev: 2 });
  assert.deepEqual([ok.status, ok.personId], [200, r.newPersonId]);
  const p = e.person(r.newPersonId);
  assert.deepEqual([p.display_name, p.birth_date, p.created_by], ['Budi', '1990', 'con']);
});

test('hanya pengaju yang mengedit; Owner, Contributor lain, Viewer, orang luar ditolak', async () => {
  const e = await env();
  const r = await mkPerson(e, 'Budi');
  for (const who of ['own', 'con2', 'vw', 'out']) assert.equal((await edit(e, r.proposalId, { display_name: 'X' }, who)).status, 403, who);
  assert.equal(JSON.parse(e.row(r.proposalId).after_json).display_name, 'Budi');
  assert.equal(revOf(e, r.proposalId), 1);
  assert.equal((await edit(e, '33333333-3333-4333-8333-333333333333', { display_name: 'X' })).code, 'not_found');
  assert.equal(e.audits('proposal.edit'), 0);
});

test('hanya saat pending: disetujui, ditolak, dibatalkan, dan kedaluwarsa tidak bisa diedit', async () => {
  const e = await env();
  const ap = await mkPerson(e, 'A'); const rj = await mkPerson(e, 'B'); const cn = await mkPerson(e, 'C'); const ex = await mkPerson(e, 'D');
  await post(e, ap.proposalId, { action: 'approve', rev: 1 });
  await post(e, rj.proposalId, { action: 'reject', rev: 1, reason: 'x' });
  await post(e, cn.proposalId, { action: 'cancel' }, 'con');
  for (const x of [ap, rj, cn]) { const r = await edit(e, x.proposalId, { display_name: 'Z' }); assert.deepEqual([r.status, r.code], [409, 'not_pending']); }
  const late = await editProposal(e.db, { treeId: e.tid, proposalId: ex.proposalId, actorId: 'con', after: { display_name: 'Z' }, now: new Date('2027-01-05T00:00:00Z') });
  assert.equal(late.code, 'expired');
  assert.equal(e.row(ap.proposalId).after_json.includes('"Z"'), false);
});

test('ujung relasi tidak boleh berubah; isi relasi boleh', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budi');
  const k = await kidOf(e, a.newPersonId, 'Anak');
  const base = JSON.parse(e.row(k.proposalId).after_json);
  for (const [label, after] of [
    ['ganti orang tua', { ...base, parent_id: e.me }],
    ['ganti aksi', { action: 'delete', edge_id: 'x' }],
    ['new_person dibuang', { action: 'create', parent_id: base.parent_id, child_id: e.me, relation_type: 'biological', parent_role: 'father' }],
    ['anak baru jadi orang tua baru', { action: 'create', child_id: e.me, relation_type: 'biological', parent_role: 'father', new_person: { display_name: 'X' } }],
  ]) { const r = await edit(e, k.proposalId, after); assert.deepEqual([r.status, r.code], [400, 'ends_changed'], label); }
  assert.equal(revOf(e, k.proposalId), 1);
  const ok = await edit(e, k.proposalId, { ...base, relation_type: 'adoptive', parent_role: 'mother', new_person: { display_name: 'Anak Angkat', gender: 'female' } });
  assert.deepEqual([ok.ok, ok.rev], [true, 2]);
  const sp = await change(e, { kind: 'partnership', after: { action: 'create', person_a: e.me, new_person: { display_name: 'Siti' }, status: 'married' } });
  const pb = JSON.parse(e.row(sp.proposalId).after_json);
  assert.equal((await edit(e, sp.proposalId, { ...pb, person_a: a.newPersonId })).code, 'ends_changed');
  assert.equal((await edit(e, sp.proposalId, { action: 'create', person_a: e.me, person_b: a.newPersonId, status: 'married' })).code, 'ends_changed');
  assert.equal((await edit(e, sp.proposalId, { ...pb, status: 'divorced', start_year: 1986, end_year: 2000 })).ok, true);
  assert.deepEqual(sameEnds('person_create', { display_name: 'a' }, { display_name: 'b' }), true);
});

test('validasi tetap berlaku saat edit: isi salah, tidak berubah, dan field terlarang ditolak', async () => {
  const e = await env();
  const r = await mkPerson(e, 'Budi');
  assert.equal((await edit(e, r.proposalId, { display_name: '' })).code, 'name_required');
  assert.equal((await edit(e, r.proposalId, { display_name: 'X', birth_visibility: 'full' })).code, 'unknown_field');
  assert.equal((await edit(e, r.proposalId, { display_name: 'Budi' })).code, 'no_change');
  assert.equal((await edit(e, r.proposalId, { display_name: 'X', birth_date: '1990' })).code, 'date_pair_required');
  assert.equal((await edit(e, r.proposalId, null)).code, 'invalid_payload');
  assert.equal(revOf(e, r.proposalId), 1);
  assert.equal(e.audits('proposal.edit'), 0);
});

test('edit usulan ubah-data: nilai "sebelum" dihitung ulang untuk field yang baru', async () => {
  const e = await env();
  const r = await change(e, { kind: 'person_edit', targetPersonId: e.me, after: { source_note: 'sumber' } });
  assert.equal(JSON.parse(e.row(r.proposalId).before_json).source_note, null);
  await edit(e, r.proposalId, { source_note: 'lebih baik', gender: 'female' });
  assert.deepEqual(JSON.parse(e.row(r.proposalId).before_json), { source_note: null, gender: 'male' });
  e.sqlite.prepare("UPDATE people SET archived_at = '2026-01-01' WHERE id = ?").run(e.me);
  assert.equal((await edit(e, r.proposalId, { source_note: 'x' })).code, 'target_archived');
});

test('rantai tetap utuh setelah induk diedit; Setujui semua memakai isi baru', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budii');
  const b = await kidOf(e, a.newPersonId, 'Anak');
  const c = await kidOf(e, b.newPersonId, 'Cucu');
  await edit(e, a.proposalId, { display_name: 'Budi' });
  const deps = e.sqlite.prepare('SELECT proposal_id, depends_on_id FROM proposal_deps ORDER BY proposal_id').all().map((d) => [d.proposal_id, d.depends_on_id]).sort();
  assert.deepEqual(deps, [[b.proposalId, a.proposalId], [c.proposalId, b.proposalId]].sort());
  assert.deepEqual([e.row(b.proposalId).status, e.row(c.proposalId).status], ['pending', 'pending']);
  const L = await list(e);
  assert.deepEqual(L[a.proposalId].chain, { [a.proposalId]: 2, [b.proposalId]: 1, [c.proposalId]: 1 });
  assert.equal(L[b.proposalId].rev, 1);
  const ok = await post(e, a.proposalId, { action: 'approve_chain', revs: L[a.proposalId].chain });
  assert.deepEqual([ok.status, ok.approved.length], [200, 3]);
  assert.deepEqual(await names(e), ['Ahmad', 'Anak', 'Budi', 'Cucu']);
  const x = await list(e, 'con');
  assert.equal(x[a.proposalId].rev, 2);
});

test('penyetuju dengan rev lama ditolak: approve, reject, dan approve_chain; tidak ada yang berubah', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budii');
  const b = await kidOf(e, a.newPersonId, 'Anak');
  const seen = (await list(e))[a.proposalId].chain; // Owner melihat rev 1
  await edit(e, a.proposalId, { display_name: 'Budi' });
  const ap = await post(e, a.proposalId, { action: 'approve', rev: 1 });
  assert.deepEqual([ap.status, ap.code], [409, 'proposal_changed']);
  const rj = await post(e, a.proposalId, { action: 'reject', rev: 1, reason: 'salah' });
  assert.deepEqual([rj.status, rj.code], [409, 'proposal_changed']);
  const ch = await post(e, a.proposalId, { action: 'approve_chain', revs: seen });
  assert.deepEqual([ch.status, ch.code, ch.approved, ch.failedAt], [409, 'proposal_changed', [], a.proposalId]);
  assert.deepEqual([e.row(a.proposalId).status, e.row(b.proposalId).status], ['pending', 'pending']);
  assert.deepEqual(await names(e), ['Ahmad']);
  assert.equal(e.audits('proposal.approve'), 0);
  // dengan rev terbaru berhasil
  assert.equal((await post(e, a.proposalId, { action: 'approve', rev: 2 })).ok, true);
});

test('turunan baru yang belum dilihat Owner menggagalkan Setujui semua; revs kurang atau tidak ada ditolak', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budi');
  const seen = (await list(e))[a.proposalId]?.chain; // belum ada turunan: tidak ada chain
  assert.equal(seen, undefined);
  const b = await kidOf(e, a.newPersonId, 'Anak Diam-diam');
  const r = await post(e, a.proposalId, { action: 'approve_chain', revs: { [a.proposalId]: 1 } }); // Owner hanya tahu induk
  assert.deepEqual([r.status, r.code, r.failedAt], [409, 'proposal_changed', b.proposalId]);
  assert.deepEqual(await names(e), ['Ahmad']);
  for (const revs of [undefined, null, [], 'x']) assert.equal((await post(e, a.proposalId, { action: 'approve_chain', revs })).code, 'rev_required', String(revs));
  assert.equal((await post(e, a.proposalId, { action: 'approve_chain', revs: { [a.proposalId]: 1, [b.proposalId]: 5 } })).code, 'proposal_changed');
  assert.equal((await post(e, a.proposalId, { action: 'approve_chain', revs: { [a.proposalId]: '1', [b.proposalId]: 1 } })).code, 'proposal_changed'); // tipe harus angka
});

test('approve/reject tanpa rev: 400 rev_required, tapi non-manager tetap 403 lebih dulu', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budi');
  for (const action of ['approve', 'reject']) {
    assert.deepEqual([(await post(e, a.proposalId, { action, reason: 'x' })).status, (await post(e, a.proposalId, { action, reason: 'x' })).code], [400, 'rev_required']);
    for (const bad of ['1', 1.5, null, true]) assert.equal((await post(e, a.proposalId, { action, rev: bad, reason: 'x' })).code, 'rev_required', `${action} ${bad}`);
    for (const who of ['con', 'vw', 'out']) assert.equal((await post(e, a.proposalId, { action, reason: 'x' }, who)).status, 403, `${action} ${who}`);
  }
  assert.equal(e.row(a.proposalId).status, 'pending');
  assert.equal((await post(e, a.proposalId, { action: 'reject', rev: 1 })).code, 'reason_required');
});

test('balapan: pengaju mengedit tepat sebelum batch penyetujuan; seluruh penerapan dibatalkan', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budii');
  const real = e.db.batch.bind(e.db);
  let call = 0;
  e.db.batch = async (s) => { call += 1; if (call === 2) e.sqlite.prepare("UPDATE proposals SET rev = rev + 1, after_json = ? WHERE id = ?").run(JSON.stringify({ display_name: 'Budi' }), a.proposalId); return real(s); };
  const r = await approveAndApply(e.db, { treeId: e.tid, proposalId: a.proposalId, deciderId: 'own', rev: 1, now: NOW });
  assert.equal(call, 2); // #1 expireDue, #2 batch penerapan
  assert.equal(r.code, 'proposal_changed');
  assert.equal(e.row(a.proposalId).status, 'pending');
  assert.equal(e.person(a.newPersonId), undefined);
  assert.equal(e.audits('proposal.approve'), 0);
  assert.equal(e.audits('person.create'), 0);
});

test('balapan: usulan disetujui tepat sebelum edit; edit gagal dan isi tidak berubah', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budii');
  const real = e.db.batch.bind(e.db);
  let call = 0;
  e.db.batch = async (s) => { call += 1; if (call === 2) e.sqlite.prepare("UPDATE proposals SET status = 'approved', decided_by = 'own' WHERE id = ?").run(a.proposalId); return real(s); };
  const r = await editProposal(e.db, { treeId: e.tid, proposalId: a.proposalId, actorId: 'con', after: { display_name: 'Budi' }, now: NOW });
  assert.equal(r.code, 'not_pending');
  assert.equal(JSON.parse(e.row(a.proposalId).after_json).display_name, 'Budii');
  assert.equal(e.audits('proposal.edit'), 0);
});

test('balapan: dua edit bersamaan dari pengaju yang sama; hanya satu menang', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Awal');
  const real = e.db.batch.bind(e.db);
  let call = 0;
  e.db.batch = async (s) => { call += 1; if (call === 2) e.sqlite.prepare("UPDATE proposals SET rev = rev + 1, after_json = ? WHERE id = ?").run(JSON.stringify({ display_name: 'Tab Lain' }), a.proposalId); return real(s); };
  const r = await editProposal(e.db, { treeId: e.tid, proposalId: a.proposalId, actorId: 'con', after: { display_name: 'Tab Ini' }, now: NOW });
  assert.equal(r.code, 'not_pending');
  assert.equal(JSON.parse(e.row(a.proposalId).after_json).display_name, 'Tab Lain');
  assert.equal(e.audits('proposal.edit'), 0);
});

test('daftar usulan: rev dikirim ke pengaju dan penyetuju; tanggal tetap disamarkan setelah edit', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budi', { birth_date: '1990-05-17', birth_precision: 'full' });
  await edit(e, a.proposalId, { display_name: 'Budi', birth_date: '1991-06-18', birth_precision: 'full' });
  for (const who of ['own', 'con']) assert.equal((await list(e, who))[a.proposalId].rev, 2, who);
  assert.equal((await list(e, 'con2'))[a.proposalId], undefined);
});

// ---------- last seen ----------
test('membuka pohon mencatat last_seen_at; maksimal sekali per jam; orang luar dan non-aktif tidak dicatat', async () => {
  const e = await env();
  const seen = (acc) => e.sqlite.prepare('SELECT last_seen_at s FROM memberships WHERE tree_id = ? AND account_id = ?').get(e.tid, acc).s;
  assert.equal(seen('con'), null);
  const open = (who, now) => call(e, `/api/trees/${e.tid}`, { who, now });
  assert.equal((await open('con', NOW)).status, 200);
  assert.equal(seen('con'), '2026-12-01 10:00:00');
  await open('con', new Date(NOW.getTime() + 1800000)); // 30 menit: tidak berubah
  assert.equal(seen('con'), '2026-12-01 10:00:00');
  await open('con', new Date(NOW.getTime() + SEEN_EVERY_MS)); // tepat 1 jam: diperbarui
  assert.equal(seen('con'), '2026-12-01 11:00:00');
  assert.equal((await open('out', NOW)).status, 403);
  assert.equal(e.count('SELECT COUNT(*) n FROM memberships WHERE tree_id = ? AND last_seen_at IS NOT NULL', e.tid), 1);
  assert.equal(seen('vw'), null);
  e.sqlite.exec(`UPDATE memberships SET status = 'removed' WHERE account_id = 'vw'`);
  assert.equal((await open('vw', NOW)).status, 403);
  assert.equal(seen('vw'), null);
  // pohon lain tidak tersentuh
  assert.equal(e.count("SELECT COUNT(*) n FROM memberships WHERE tree_id <> ? AND last_seen_at IS NOT NULL", e.tid), 0);
});

test('membaca daftar pohon, usulan, atau anggota tidak mengubah last_seen_at (hanya membuka pohon)', async () => {
  const e = await env();
  for (const p of ['/api/trees', `/api/trees/${e.tid}/proposals`, `/api/trees/${e.tid}/members`]) await call(e, p, { who: 'con' });
  assert.equal(e.count('SELECT COUNT(*) n FROM memberships WHERE last_seen_at IS NOT NULL'), 0);
});

test('terakhir dilihat terbaca oleh anggota lain lewat /members; kegagalan mencatat tidak menggagalkan pembukaan pohon', async () => {
  const e = await env();
  await call(e, `/api/trees/${e.tid}`, { who: 'con' });
  const m = await J(call(e, `/api/trees/${e.tid}/members`, { who: 'vw' }));
  assert.equal(m.members.find((x) => x.name === 'Kontributor').lastSeenAt, '2026-12-01T10:00:00Z');
  assert.equal(m.members.find((x) => x.name === 'Penonton').lastSeenAt, null);
  e.sqlite.exec('ALTER TABLE memberships DROP COLUMN last_seen_at'); // simulasi migrasi belum diterapkan
  const orig = console.error; console.error = () => {};
  try { assert.equal((await call(e, `/api/trees/${e.tid}`, { who: 'con' })).status, 200); } finally { console.error = orig; }
});

test('aksi tidak boleh berganti walau id relasi/pasangan sama: ubah -> hapus ditolak', async () => {
  const e = await env();
  const up = await change(e, { kind: 'parent_child', after: { action: 'update', edge_id: 'e-1', relation_type: 'step' } });
  const dl = { action: 'delete', edge_id: 'e-1' };
  assert.deepEqual([(await edit(e, up.proposalId, dl)).code, sameEnds('parent_child', JSON.parse(e.row(up.proposalId).after_json), dl)], ['ends_changed', false]);
  const pu = await change(e, { kind: 'partnership', after: { action: 'update', partnership_id: 'p-1', status: 'divorced' } });
  assert.equal((await edit(e, pu.proposalId, { action: 'delete', partnership_id: 'p-1' })).code, 'ends_changed');
  assert.equal((await edit(e, pu.proposalId, { action: 'update', partnership_id: 'p-2', status: 'divorced' })).code, 'ends_changed');
  assert.equal((await edit(e, pu.proposalId, { action: 'update', partnership_id: 'p-1', status: 'divorced', end_year: 2001 })).ok, true);
  assert.equal(revOf(e, up.proposalId), 1);
});

test('Setujui semua: kartu di belakang diedit tepat sebelum diterapkan; yang sudah disetujui tetap, sisanya menunggu, tidak ada isi usang yang masuk', async () => {
  const e = await env();
  const a = await mkPerson(e, 'Budi');
  const b = await kidOf(e, a.newPersonId, 'Anak Lama');
  const revs = (await list(e))[a.proposalId].chain;
  const real = e.db.batch.bind(e.db);
  let call = 0;
  // #1 expireDue (chain), #2 expireDue(A), #3 apply A, #4 expireDue(B), #5 apply B
  e.db.batch = async (s) => { call += 1; if (call === 5) e.sqlite.prepare("UPDATE proposals SET rev = rev + 1, after_json = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(e.row(b.proposalId).after_json), new_person: { display_name: 'Anak Baru' } }), b.proposalId); return real(s); };
  const r = await post(e, a.proposalId, { action: 'approve_chain', revs });
  assert.equal(call, 5);
  assert.deepEqual([r.status, r.code, r.approved, r.failedAt], [409, 'proposal_changed', [a.proposalId], b.proposalId]);
  assert.deepEqual([e.row(a.proposalId).status, e.row(b.proposalId).status], ['approved', 'pending']);
  assert.equal(e.person(b.newPersonId), undefined);
});

test('touchSeen langsung: anggota non-aktif atau pohon lain tidak tersentuh', async () => {
  const { touchSeen } = await import('../src/members.js');
  const e = await env();
  e.sqlite.exec(`UPDATE memberships SET status = 'removed' WHERE account_id = 'vw'`);
  await touchSeen(e.db, { treeId: e.tid, accountId: 'vw', now: NOW });
  await touchSeen(e.db, { treeId: '99999999-9999-4999-8999-999999999999', accountId: 'con', now: NOW });
  assert.equal(e.count('SELECT COUNT(*) n FROM memberships WHERE last_seen_at IS NOT NULL'), 0);
  await touchSeen(e.db, { treeId: e.tid, accountId: 'con', now: NOW });
  assert.equal(e.count('SELECT COUNT(*) n FROM memberships WHERE last_seen_at IS NOT NULL'), 1);
});
