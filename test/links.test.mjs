import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fakeD1, MIGRATIONS } from './helpers/d1.mjs';
import { requestLink, decideLink, requestAccess, decideAccess, readLinked, listLinks, createLinkCode, requestCopy, decideCopy } from '../src/links.js';

test('sambungan: n+1 dari kartu fokus, 24 jam penuh', async () => {
  const s = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) s.exec(readFileSync(new URL(`../migrations/${m}.sql`, import.meta.url), 'utf8'));
  s.exec('PRAGMA foreign_keys = OFF');
  const db = fakeD1(s);
  for (const t of ['I', 'S']) s.prepare('INSERT INTO family_trees (id, name, created_by) VALUES (?,?,?)').run(t, t, t);
  const member = (t, a, r) => s.prepare("INSERT INTO memberships (tree_id, account_id, role, status) VALUES (?,?,?,'active')").run(t, a, r);
  member('I', 'io', 'owner'); member('S', 'so', 'owner'); member('I', 'x', 'viewer');
  s.exec("INSERT INTO accounts (id, email) VALUES ('io','io@x'),('x','x@x'),('so','so@x')");
  const person = (t, id) => s.prepare('INSERT INTO people (id, tree_id, display_name) VALUES (?,?,?)').run(id, t, id);
  person('I', 'herI');
  for (const p of ['saleh', 'zaw', 'her', 'yun', 'cucu']) person('S', p);
  const edge = (a, b) => s.prepare("INSERT INTO parent_child_edges (id, tree_id, parent_id, child_id, relation_type) VALUES (?,'S',?,?,'biological')").run(a + b, a, b);
  person('S', 'suami'); person('S', 'suami0');
  s.exec("INSERT INTO partnerships (id, tree_id, person_a, person_b, status, created_at) VALUES ('p0','S','her','suami0','divorced','2020-01-01'),('p1','S','her','suami','married','2024-01-01')");
  edge('saleh', 'her'); edge('zaw', 'her'); edge('saleh', 'yun'); edge('yun', 'cucu');
  const { code } = await createLinkCode(db, { treeId: 'S', actorId: 'so', personId: 'her' });
  const ask = { treeId: 'I', actorId: 'io', personId: 'herI', code };
  assert.equal((await requestLink(db, ask)).ok, true);
  assert.equal((await requestLink(db, ask)).code, 'invalid_code');
  const linkId = s.prepare('SELECT id FROM tree_links').get().id;
  s.exec("UPDATE people SET birth_date = '1960-06-19' WHERE id = 'yun'");
  const names = async (now) => (await readLinked(db, { linkId, accountId: 'x', now })).people?.map((p) => p.id).sort();
  assert.equal(await names(), undefined);
  await decideLink(db, { linkId, actorId: 'so', action: 'approve' });
  assert.equal(await names(), undefined); // belum diizinkan X
  await requestAccess(db, { linkId, actorId: 'x' });
  assert.equal((await decideAccess(db, { linkId, actorId: 'so', accountId: 'x', action: 'base' })).ok, false);
  await decideAccess(db, { linkId, actorId: 'io', accountId: 'x', action: 'base' });
  assert.deepEqual(await names(), ['cucu', 'her', 'saleh', 'suami', 'yun', 'zaw']); // pasangan terakhir ikut, yang lama tidak
  s.exec("INSERT INTO people (id, tree_id, display_name) VALUES ('buyut','S','buyut')");
  s.exec("INSERT INTO parent_child_edges (id, tree_id, parent_id, child_id, relation_type) VALUES ('bs','S','buyut','saleh','biological')");
  const yun = async (now) => (await readLinked(db, { linkId, accountId: 'x', now })).people.find((p) => p.id === 'yun');
  assert.equal((await yun()).birth_year, '1960');
  assert.ok(!JSON.stringify(await yun()).includes('06-19'));
  assert.equal((await requestCopy(db, { linkId, actorId: 'io', personIds: ['buyut'] })).ok, false);
  await requestCopy(db, { linkId, actorId: 'io', personIds: ['saleh', 'zaw', 'yun'] });
  const box = (await listLinks(db, { treeId: 'S', actorId: 'so' })).inbox.find((x) => x.copyId);
  assert.equal((await decideCopy(db, { copyId: box.copyId, actorId: 'io', action: 'approve' })).ok, false);
  assert.equal((await decideCopy(db, { copyId: box.copyId, actorId: 'so', action: 'approve' })).copied, 3);
  const got = s.prepare("SELECT display_name, birth_date FROM people WHERE tree_id = 'I' ORDER BY display_name").all();
  assert.deepEqual(got.map((p) => p.display_name), ['herI', 'saleh', 'yun', 'zaw']);
  assert.equal(got.find((p) => p.display_name === 'yun').birth_date, '1960-06-19');
  assert.equal(s.prepare("SELECT count(*) n FROM parent_child_edges WHERE tree_id = 'I'").get().n, 3);
  await requestAccess(db, { linkId, actorId: 'x' });
  assert.equal((await listLinks(db, { treeId: 'I', actorId: 'io' })).inbox.length, 1);
  const t0 = new Date('2026-12-08T00:00:00Z');
  await decideAccess(db, { linkId, actorId: 'io', accountId: 'x', action: 'full', now: t0 });
  assert.equal((await names(new Date('2026-12-08T23:59:00Z'))).length, 8);
  assert.equal((await names(new Date('2026-12-09T00:01:00Z'))).length, 6);
  assert.ok((await listLinks(db, { treeId: 'S', actorId: 'so' })).history.length >= 2);
  s.exec("UPDATE memberships SET status = 'removed' WHERE tree_id = 'I' AND account_id = 'io'"); // X keluar
  assert.equal(await names(), undefined);
});

test('kode tidak hangus kalau ditolak; pengajuan ulang oleh X mengganti yang menunggu', async () => {
  const s = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) s.exec(readFileSync(new URL(`../migrations/${m}.sql`, import.meta.url), 'utf8'));
  s.exec('PRAGMA foreign_keys = OFF');
  const db = fakeD1(s);
  const mem = (t, a, r) => s.prepare("INSERT INTO memberships (tree_id, account_id, role, status) VALUES (?,?,?,'active')").run(t, a, r);
  mem('I', 'io', 'owner'); mem('I', 'other', 'contributor'); mem('S', 'so', 'owner');
  for (const [t, id] of [['I', 'h1'], ['S', 'h2']]) s.prepare('INSERT INTO people (id, tree_id, display_name) VALUES (?,?,?)').run(id, t, id);
  const mk = async () => (await createLinkCode(db, { treeId: 'S', actorId: 'so', personId: 'h2' })).code;
  const first = await mk();
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'h1', code: first })).ok, true);
  const again = await mk();
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'h1', code: again })).code, 'already_pending'); // tidak jadi pending kedua
  assert.equal(s.prepare('SELECT count(*) n FROM tree_links').get().n, 1);
  await decideLink(db, { linkId: s.prepare('SELECT id FROM tree_links').get().id, actorId: 'so', action: 'approve' });
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'other', personId: 'h1', code: again })).code, 'already_active');
  assert.equal(s.prepare('SELECT used FROM link_codes WHERE tree_id = \'S\' ORDER BY rowid DESC').get().used, 0); // kode tidak hangus
});

test('daftar tetap jalan walau tabel link_copies belum ada', async () => {
  const s = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS.filter((x) => x !== '0018_link_copies')) s.exec(readFileSync(new URL(`../migrations/${m}.sql`, import.meta.url), 'utf8'));
  s.exec('PRAGMA foreign_keys = OFF');
  const db = fakeD1(s);
  s.prepare("INSERT INTO memberships (tree_id, account_id, role, status) VALUES ('S','so','owner','active')").run();
  s.prepare("INSERT INTO family_trees (id, name, created_by) VALUES ('I','I','x'),('S','S','x')").run();
  s.prepare("INSERT INTO tree_links (id, viewer_tree, viewer_person, source_tree, source_person, requested_by) VALUES ('L','I','a','S','b','io')").run();
  const r = await listLinks(db, { treeId: 'S', actorId: 'so' });
  assert.equal(r.ok, true);
  assert.equal(r.inbox.filter((x) => x.linkId === 'L').length, 1);
});

test('pengaju membatalkan yang menunggu, lalu bisa mengajukan lagi', async () => {
  const s = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) s.exec(readFileSync(new URL(`../migrations/${m}.sql`, import.meta.url), 'utf8'));
  s.exec('PRAGMA foreign_keys = OFF');
  const db = fakeD1(s);
  const mem = (t, a, r) => s.prepare("INSERT INTO memberships (tree_id, account_id, role, status) VALUES (?,?,?,'active')").run(t, a, r);
  mem('I', 'io', 'owner'); mem('S', 'so', 'owner');
  s.prepare("INSERT INTO family_trees (id, name, created_by) VALUES ('I','I','x'),('S','S','x')").run();
  for (const [t, id] of [['I', 'h1'], ['S', 'h2']]) s.prepare('INSERT INTO people (id, tree_id, display_name) VALUES (?,?,?)').run(id, t, id);
  const mk = async () => (await createLinkCode(db, { treeId: 'S', actorId: 'so', personId: 'h2' })).code;
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'h1', code: await mk() })).ok, true);
  const w = (await listLinks(db, { treeId: 'I', actorId: 'io' })).waiting;
  assert.equal(w.length, 1);
  assert.equal((await decideLink(db, { linkId: w[0].id, actorId: 'io', action: 'revoke' })).ok, true);
  assert.equal((await listLinks(db, { treeId: 'I', actorId: 'io' })).waiting.length, 0);
  assert.equal((await requestLink(db, { treeId: 'I', actorId: 'io', personId: 'h1', code: await mk() })).ok, true);
});
