import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fakeD1, MIGRATIONS } from './helpers/d1.mjs';
import { createLinkCode, requestLink, decideLink, requestAccess, decideAccess, readLinked, listLinks, requestCopy, decideCopy } from '../src/links.js';

function world() {
  const s = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) s.exec(readFileSync(new URL(`../migrations/${m}.sql`, import.meta.url), 'utf8'));
  s.exec('PRAGMA foreign_keys = OFF');
  const db = fakeD1(s);
  s.exec("INSERT INTO accounts (id, email) VALUES ('io','io@x'),('so','so@x'),('ix','ix@x'),('sx','sx@x')");
  s.exec("INSERT INTO family_trees (id, name, created_by) VALUES ('I','Iman','io'),('S','Saleh','so')");
  const mem = (t, a, r) => s.prepare("INSERT INTO memberships (tree_id, account_id, role, status) VALUES (?,?,?,'active')").run(t, a, r);
  mem('I', 'io', 'owner'); mem('I', 'ix', 'viewer'); mem('S', 'so', 'owner'); mem('S', 'sx', 'viewer');
  const P = (t, id, g) => s.prepare('INSERT INTO people (id, tree_id, display_name, gender, birth_date) VALUES (?,?,?,?,?)').run(id, t, id, g ?? null, id === 'yun' ? '1960-06-19' : null);
  const E = (t, a, b) => s.prepare("INSERT INTO parent_child_edges (id, tree_id, parent_id, child_id, relation_type) VALUES (?,?,?,?,'biological')").run(t + a + b, t, a, b);
  for (const p of ['herS', 'saleh', 'zaw', 'yun', 'cucu', 'buyut']) P('S', p);
  E('S', 'saleh', 'herS'); E('S', 'zaw', 'herS'); E('S', 'saleh', 'yun'); E('S', 'yun', 'cucu'); E('S', 'buyut', 'saleh');
  for (const p of ['herI', 'iman', 'rina']) P('I', p);
  E('I', 'herI', 'rina'); E('I', 'iman', 'rina');
  s.exec("INSERT INTO partnerships (id, tree_id, person_a, person_b, status) VALUES ('pI','I','herI','iman','married')");
  return { s, db };
}
const ids = (r) => r.people?.map((p) => p.id).sort();

test('dua arah: Owner Saleh buat kode, Owner Iman pakai, setelah disetujui keduanya saling melihat', async () => {
  const { s, db } = world();
  const { code } = await createLinkCode(db, { treeId: 'S', actorId: 'so', personId: 'herS' });
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'herI', code })).ok, true);
  const linkId = s.prepare('SELECT id FROM tree_links').get().id;
  assert.equal((await listLinks(db, { treeId: 'S', actorId: 'so' })).inbox.some((x) => x.linkId === linkId && x.byWho.includes('io@x')), true);
  assert.equal((await readLinked(db, { linkId, accountId: 'io' })).ok, false); // belum disetujui
  assert.equal((await decideLink(db, { linkId, actorId: 'io', action: 'approve' })).ok, false);
  await decideLink(db, { linkId, actorId: 'so', action: 'approve' });
  assert.deepEqual(ids(await readLinked(db, { linkId, accountId: 'io' })), ['cucu', 'herS', 'saleh', 'yun', 'zaw']); // Iman melihat Saleh (tanpa buyut)
  assert.deepEqual(ids(await readLinked(db, { linkId, accountId: 'so' })), ['herI', 'iman', 'rina']); // Saleh melihat Iman
  assert.equal((await readLinked(db, { linkId, accountId: 'ix' })).ok, false); // anggota lain belum diizinkan
  assert.equal((await readLinked(db, { linkId, accountId: 'sx' })).ok, false);
  assert.equal((await readLinked(db, { linkId, accountId: 'io' })).people.find((p) => p.id === 'yun').birth_year, '1960');
});

test('izin dipegang tiap sisi, 24 jam membuka semua, log ke Owner pohon lawan, keluar = mati', async () => {
  const { s, db } = world();
  const { code } = await createLinkCode(db, { treeId: 'S', actorId: 'so', personId: 'herS' });
  await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'herI', code });
  const linkId = s.prepare('SELECT id FROM tree_links').get().id;
  await decideLink(db, { linkId, actorId: 'so', action: 'approve' });
  await requestAccess(db, { linkId, actorId: 'ix' }); await requestAccess(db, { linkId, actorId: 'sx' });
  assert.equal((await decideAccess(db, { linkId, actorId: 'so', accountId: 'ix', action: 'base' })).ok, false); // Owner Saleh tidak mengatur anggota Iman
  assert.equal((await decideAccess(db, { linkId, actorId: 'io', accountId: 'sx', action: 'base' })).ok, false);
  assert.equal((await listLinks(db, { treeId: 'I', actorId: 'io' })).inbox.length, 1);
  assert.equal((await listLinks(db, { treeId: 'S', actorId: 'so' })).inbox.filter((x) => x.accountId).length, 1);
  await decideAccess(db, { linkId, actorId: 'io', accountId: 'ix', action: 'base' });
  await decideAccess(db, { linkId, actorId: 'so', accountId: 'sx', action: 'base' });
  assert.equal((await readLinked(db, { linkId, accountId: 'ix' })).people.length, 5);
  assert.equal((await readLinked(db, { linkId, accountId: 'sx' })).people.length, 3);
  const t0 = new Date('2026-12-08T00:00:00Z');
  await decideAccess(db, { linkId, actorId: 'io', accountId: '__self', action: 'full', now: t0 });
  assert.equal((await readLinked(db, { linkId, accountId: 'io', now: new Date('2026-12-08T23:00:00Z') })).people.length, 6);
  assert.equal((await readLinked(db, { linkId, accountId: 'io', now: new Date('2026-12-09T01:00:00Z') })).people.length, 5);
  const hist = (await listLinks(db, { treeId: 'S', actorId: 'so' })).history;
  assert.ok(hist.some((h) => h.action === 'link.grant_full' && h.byWho === 'io@x')); // Owner Saleh melihat izin dari sisi Iman
  assert.ok((await listLinks(db, { treeId: 'I', actorId: 'io' })).history.some((h) => h.byWho === 'so@x'));
  s.exec("UPDATE memberships SET status = 'removed' WHERE tree_id = 'I' AND account_id = 'io'"); // X keluar
  assert.equal((await readLinked(db, { linkId, accountId: 'so' })).ok, false);
  assert.equal((await readLinked(db, { linkId, accountId: 'ix' })).ok, false);
});

test('tidak bisa disambung dua kali dari arah mana pun; kode tidak hangus; batal lalu ajukan lagi', async () => {
  const { s, db } = world();
  const mk = async (t, a, p) => (await createLinkCode(db, { treeId: t, actorId: a, personId: p })).code;
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'herI', code: await mk('S', 'so', 'herS') })).ok, true);
  const again = await mk('S', 'so', 'herS');
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'herI', code: again })).code, 'already_pending');
  assert.equal((await requestLink(db, { treeId: 'S', actorId: 'so', personId: 'herS', code: await mk('I', 'io', 'herI') })).code, 'already_pending'); // arah sebaliknya
  const w = (await listLinks(db, { treeId: 'I', actorId: 'io' })).waiting;
  assert.equal((await decideLink(db, { linkId: w[0].id, actorId: 'io', action: 'revoke' })).ok, true);
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'herI', code: again })).ok, true); // kode tidak hangus
});

test('salin kartu dua arah, data lengkap, disetujui Owner pohon asal data', async () => {
  const { s, db } = world();
  const { code } = await createLinkCode(db, { treeId: 'S', actorId: 'so', personId: 'herS' });
  await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'herI', code });
  const linkId = s.prepare('SELECT id FROM tree_links').get().id;
  await decideLink(db, { linkId, actorId: 'so', action: 'approve' });
  assert.equal((await requestCopy(db, { linkId, actorId: 'io', personIds: ['buyut'] })).ok, false);
  assert.equal((await requestCopy(db, { linkId, actorId: 'ix', personIds: ['saleh'] })).ok, false);
  await requestCopy(db, { linkId, actorId: 'io', personIds: ['saleh', 'zaw', 'yun'] });
  const q = (await listLinks(db, { treeId: 'S', actorId: 'so' })).inbox.find((x) => x.copyId);
  assert.equal((await decideCopy(db, { copyId: q.copyId, actorId: 'io', action: 'approve' })).ok, false);
  assert.equal((await decideCopy(db, { copyId: q.copyId, actorId: 'so', action: 'approve' })).copied, 3);
  assert.equal(s.prepare("SELECT birth_date FROM people WHERE tree_id = 'I' AND display_name = 'yun'").get().birth_date, '1960-06-19');
  assert.equal(s.prepare("SELECT count(*) n FROM parent_child_edges WHERE tree_id = 'I'").get().n, 2 + 3); // 2 lama + saleh>herI, zaw>herI, saleh>yun
  // arah sebaliknya: Owner Saleh menyalin keluarga Iman
  await requestCopy(db, { linkId, actorId: 'so', personIds: ['iman', 'rina'] });
  const q2 = (await listLinks(db, { treeId: 'I', actorId: 'io' })).inbox.find((x) => x.copyId);
  assert.equal((await decideCopy(db, { copyId: q2.copyId, actorId: 'io', action: 'approve' })).copied, 2);
});

test('daftar tetap jalan walau tabel link_copies belum ada', async () => {
  const s = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS.filter((x) => x !== '0018_link_copies')) s.exec(readFileSync(new URL(`../migrations/${m}.sql`, import.meta.url), 'utf8'));
  s.exec('PRAGMA foreign_keys = OFF');
  const db = fakeD1(s);
  s.exec("INSERT INTO memberships (tree_id, account_id, role, status) VALUES ('S','so','owner','active')");
  const r = await listLinks(db, { treeId: 'S', actorId: 'so' });
  assert.equal(r.ok, true);
});

test('gembok pasangan dan ringkasan poros untuk approval', async () => {
  const { s, db } = world();
  const { code } = await createLinkCode(db, { treeId: 'S', actorId: 'so', personId: 'herS' });
  await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'rina', code });
  const x = (await listLinks(db, { treeId: 'S', actorId: 'so' })).inbox[0];
  assert.deepEqual([x.cmp.mine.name, x.cmp.mine.parents.sort(), x.cmp.theirs.name, x.cmp.theirs.parents.sort()], ['herS', ['saleh', 'zaw'], 'rina', ['herI', 'iman']]);
  s.exec("INSERT INTO people (id, tree_id, display_name) VALUES ('ex','S','ex')");
  s.exec("INSERT INTO partnerships (id, tree_id, person_a, person_b, status) VALUES ('p1','S','yun','cucu','married'),('p2','S','yun','ex','divorced')");
  await decideLink(db, { linkId: x.linkId, actorId: 'so', action: 'approve' });
  const r = await readLinked(db, { linkId: x.linkId, accountId: 'io' });
  assert.equal(r.people.find((p) => p.id === 'yun').pt, true);
  assert.equal(r.people.find((p) => p.id === 'herS').up, false);
  assert.equal(r.people.find((p) => p.id === 'yun').sc, 2);
});
