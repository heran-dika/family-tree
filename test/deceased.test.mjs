import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb } from './helpers/d1.mjs';
import { applyDirect, cleanFields } from '../src/apply.js';
import { redactPerson } from '../src/privacy.js';
import { readTree } from '../src/trees.js';
import { exportTree } from '../src/export.js';
import { validateImport } from '../src/import.js';

const T0 = new Date('2026-12-02T10:00:00Z');
function env() {
  const e = freshDb();
  // migrasi 0014 (dilewati bila d1.mjs proyek sudah memuatnya)
  if (!e.sqlite.prepare("SELECT 1 FROM pragma_table_info('people') WHERE name='is_deceased'").get()) {
    e.sqlite.exec(readFileSync(new URL('../migrations/0014_people_is_deceased.sql', import.meta.url), 'utf8'));
  }
  e.sqlite.exec(`INSERT INTO accounts(id,email,email_verified) VALUES ('o','o@x',1);
    INSERT INTO family_trees(id,name,created_by) VALUES ('t','T','o');
    INSERT INTO memberships(tree_id,account_id,role,status) VALUES ('t','o','owner','active');
    INSERT INTO people(id,tree_id,display_name,birth_date,birth_precision) VALUES ('p1','t','Budi','1950','year');
    INSERT INTO people(id,tree_id,display_name,death_date,death_precision,is_deceased) VALUES ('p2','t','Siti','1990','year',1)`);
  e.p = (id) => e.sqlite.prepare('SELECT * FROM people WHERE id=?').get(id);
  return e;
}
const edit = (e, id, after) => applyDirect(e.db, { treeId: 't', actorId: 'o', kind: 'person_edit', targetPersonId: id, after, now: T0 });

test('migrasi 0014: orang yang sudah punya data wafat ditandai meninggal, lainnya tidak (data lama)', () => {
  const s = freshDb().sqlite;
  s.exec("INSERT INTO accounts(id,email) VALUES ('o','o@x'); INSERT INTO family_trees(id,name,created_by) VALUES ('t','T','o')");
  s.exec("INSERT INTO people(id,tree_id,display_name,death_date,death_precision) VALUES ('a','t','A','1990','year'),('b','t','B',NULL,'unknown'),('c','t','C',NULL,'approx')");
  if (s.prepare("SELECT 1 FROM pragma_table_info('people') WHERE name='is_deceased'").get()) return; // sudah dimigrasikan oleh helper
  s.exec(readFileSync(new URL('../migrations/0014_people_is_deceased.sql', import.meta.url), 'utf8'));
  const r = Object.fromEntries(s.prepare('SELECT id, is_deceased d FROM people').all().map((x) => [x.id, x.d]));
  assert.deepEqual(r, { a: 1, b: 0, c: 1 });
  assert.throws(() => s.exec("UPDATE people SET is_deceased = 2 WHERE id='a'"));
});

test('cleanFields: is_deceased harus boolean; true tanpa tanggal tersimpan; ditolak bila bukan boolean', () => {
  assert.deepEqual(cleanFields({ is_deceased: true }).values, { is_deceased: 1 });
  for (const bad of [1, 'true', null, 0]) assert.equal(cleanFields({ is_deceased: bad }).code, 'invalid_is_deceased', String(bad));
});

test('cleanFields: tanggal wafat otomatis berarti meninggal; hidup + tanggal wafat ditolak', () => {
  assert.deepEqual(cleanFields({ death_date: '1990', death_precision: 'year' }).values, { death_date: '1990', death_precision: 'year', is_deceased: 1 });
  assert.equal(cleanFields({ death_date: '1990', death_precision: 'year', is_deceased: false }).code, 'invalid_is_deceased');
  assert.equal(cleanFields({ death_date: '1990', death_precision: 'year', is_deceased: true }).ok, true);
  // wafat tidak diketahui + meninggal: sah
  assert.equal(cleanFields({ death_date: null, death_precision: 'unknown', is_deceased: true }).ok, true);
});

test('cleanFields: dibatalkan jadi hidup membersihkan data wafat', () => {
  assert.deepEqual(cleanFields({ is_deceased: false }).values, { is_deceased: 0, death_date: null, death_precision: 'unknown' });
  assert.deepEqual(cleanFields({ is_deceased: false, death_date: null, death_precision: 'unknown' }).values, { is_deceased: 0, death_date: null, death_precision: 'unknown' });
});

test('edit: meninggal tanpa tahun, lalu isi tahun, lalu batal jadi hidup; audit sebelum/sesudah', async () => {
  const e = env();
  assert.equal((await edit(e, 'p1', { is_deceased: true })).ok, true);
  assert.deepEqual([e.p('p1').is_deceased, e.p('p1').death_date, e.p('p1').death_precision], [1, null, 'unknown']);
  assert.equal((await edit(e, 'p1', { death_date: '1999-05', death_precision: 'year' })).ok, true);
  assert.equal(e.p('p1').is_deceased, 1);
  assert.equal((await edit(e, 'p1', { is_deceased: false })).ok, true);
  assert.deepEqual([e.p('p1').is_deceased, e.p('p1').death_date, e.p('p1').death_precision], [0, null, 'unknown']);
  const a = e.sqlite.prepare("SELECT before_json b, after_json a FROM audit_events WHERE action='person.update' ORDER BY rowid LIMIT 1").get();
  assert.deepEqual([JSON.parse(a.b), JSON.parse(a.a)], [{ is_deceased: 0 }, { is_deceased: 1 }]);
  assert.equal((await edit(e, 'p1', { is_deceased: false, death_date: '1999', death_precision: 'year' })).code, 'invalid_is_deceased');
});

test('create: person_create dengan is_deceased true; peringatan usia 120 tidak muncul bila meninggal tanpa tahun', async () => {
  const e = env();
  const r = await applyDirect(e.db, { treeId: 't', actorId: 'o', kind: 'person_create', after: { display_name: 'Kakek', birth_date: '1850', birth_precision: 'year', is_deceased: true }, now: T0 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, []);
  assert.equal(e.p(r.personId).is_deceased, 1);
  const hidup = await applyDirect(e.db, { treeId: 't', actorId: 'o', kind: 'person_create', after: { display_name: 'Hidup', birth_date: '1850', birth_precision: 'year' }, now: T0 });
  assert.deepEqual(hidup.warnings, ['age_over_120']);
});

test('keluaran: redactPerson, readTree, dan ekspor memuat deceased; wafat tanpa tahun tidak sama dengan hidup', async () => {
  const e = env();
  await edit(e, 'p1', { is_deceased: true });
  assert.equal(redactPerson(e.p('p1'), { role: 'viewer' }, T0).deceased, true);
  assert.equal(redactPerson({ ...e.p('p1'), is_deceased: 0 }, { role: 'viewer' }, T0).deceased, false);
  const t = await readTree(e.db, { treeId: 't', accountId: 'o', now: T0 });
  const by = Object.fromEntries(t.people.map((p) => [p.id, p]));
  assert.deepEqual([by.p1.deceased, by.p1.death.year, by.p2.deceased, by.p2.death.year], [true, null, true, 1990]);
  const ex = (await exportTree(e.db, { treeId: 't', actorId: 'o', now: T0 })).doc;
  assert.equal(ex.people.find((p) => p.id === 'p1').deceased, true);
  // berkas ekspor tetap lolos validasi impor, dan deceased terbawa
  const v = validateImport(ex, { now: T0 });
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const imp = Object.fromEntries(v.data.people.map((p) => [p.id, p.fields.is_deceased]));
  assert.deepEqual(imp, { p1: 1, p2: 1 });
});

test('impor: deceased bukan boolean ditolak; tanpa field deceased tetap valid (berkas lama)', () => {
  const U = { precision: 'unknown', year: null, date: null };
  const doc = (p) => ({ format: 'family-tree-export', version: 1, exportedAt: '2026-12-02T00:00:00Z', tree: { name: 'T' }, people: [{ id: 'a', name: 'A', birth: U, death: U, ...p }], nameVariants: [], parentChild: [], partnerships: [] });
  assert.deepEqual(validateImport(doc({ deceased: 'ya' }), { now: T0 }).errors, [{ path: 'people[0]', code: 'invalid_deceased' }]);
  assert.equal(validateImport(doc({}), { now: T0 }).data.people[0].fields.is_deceased, 0);
  assert.equal(validateImport(doc({ deceased: true }), { now: T0 }).data.people[0].fields.is_deceased, 1);
  const withDeath = validateImport(doc({ death: { precision: 'year', year: 1990, date: null } }), { now: T0 });
  assert.equal(withDeath.data.people[0].fields.is_deceased, 1);
  assert.equal(validateImport(doc({ deceased: false, death: { precision: 'year', year: 1990, date: null } }), { now: T0 }).ok, true);
});
