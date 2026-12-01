import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as privacy from '../src/privacy.js';
import { redactPerson, redactSnapshot } from '../src/privacy.js';

const ROLES = ['viewer', 'contributor', 'admin', 'owner'];
const base = {
  id: 'p1', display_name: 'Budi', gender: 'male', confirmation: 'confirmed',
  source_note: 'akta', is_placeholder: 0, archived_at: null,
  birth_date: '1990-05-17', birth_precision: 'full', birth_visibility: 'year', visibility_by_self: 0,
  death_date: null, death_precision: 'unknown',
};
const person = (over = {}) => ({ ...base, ...over });
const as = (role, extra = {}) => ({ role, ...extra });

test('bukan anggota atau peran tak dikenal: tidak ada akses sama sekali', () => {
  assert.equal(redactPerson(person(), null), null);
  assert.equal(redactPerson(person(), {}), null);
  assert.equal(redactPerson(person(), { role: 'hacker' }), null);
  assert.equal(redactSnapshot({ birth_date: '1990-05-17' }, person(), { role: 'x' }), null);
  assert.equal(redactSnapshot(null, person(), as('owner')), null);
});

test('V1: semua peran melihat tanggal lahir lengkap sebagaimana tersimpan', () => {
  for (const role of ROLES) {
    assert.deepEqual(redactPerson(person(), as(role)).birth, { precision: 'full', year: 1990, date: '1990-05-17' }, role);
  }
});

test('V1: pengaturan privasi lama di database (full/year/hidden, dipilih sendiri atau tidak) tidak berpengaruh', () => {
  for (const birth_visibility of ['full', 'year', 'hidden', 'ngawur', null]) {
    for (const visibility_by_self of [0, 1]) {
      for (const role of ROLES) {
        const r = redactPerson(person({ birth_visibility, visibility_by_self }), as(role));
        assert.deepEqual(r.birth, { precision: 'full', year: 1990, date: '1990-05-17' }, JSON.stringify({ birth_visibility, visibility_by_self, role }));
      }
    }
  }
});

test('V1: anak di bawah 18 tidak diperlakukan khusus; wali dan akun tertaut tidak mengubah apa pun', () => {
  const kid = person({ birth_date: '2020-03-02' });
  for (const role of ROLES) assert.equal(redactPerson(kid, as(role)).birth.date, '2020-03-02', role);
  const same = redactPerson(kid, as('viewer'));
  assert.deepEqual(redactPerson(kid, as('viewer', { selfPersonId: 'p1', guardianOfIds: new Set(['p1']) })), same);
});

test('presisi dihormati: tahun + bulan, tahun saja, perkiraan, tidak diketahui', () => {
  const b = (birth_date, birth_precision) => redactPerson(person({ birth_date, birth_precision }), as('viewer')).birth;
  assert.deepEqual(b('1990-05', 'year'), { precision: 'year', year: 1990, date: null, month: 5 });
  assert.deepEqual(b('1950', 'year'), { precision: 'year', year: 1950, date: null });
  assert.deepEqual(b('1950', 'approx'), { precision: 'approx', year: 1950, date: null });
  assert.deepEqual(b(null, 'unknown'), { precision: 'unknown', year: null, date: null });
  assert.deepEqual(b('1990-05-17', 'unknown'), { precision: 'unknown', year: null, date: null });
  assert.deepEqual(b('rusak', 'year'), { precision: 'unknown', year: null, date: null });
  assert.deepEqual(b('1990', 'full'), { precision: 'year', year: 1990, date: null }); // 'full' tanpa tanggal lengkap: jatuh ke tahun
});

test('tanggal meninggal sama: tampil sesuai isian', () => {
  const r = redactPerson(person({ death_date: '2020-02-03', death_precision: 'full' }), as('viewer'));
  assert.deepEqual(r.death, { precision: 'full', year: 2020, date: '2020-02-03' });
  assert.deepEqual(redactPerson(person({ death_date: '2020-02', death_precision: 'year' }), as('viewer')).death, { precision: 'year', year: 2020, date: null, month: 2 });
});

test('bentuk profil: nama, jenis kelamin, placeholder, arsip, sumber, konfirmasi', () => {
  const r = redactPerson(person({ is_placeholder: 1, archived_at: '2026-01-01' }), as('viewer'));
  assert.deepEqual([r.id, r.name, r.gender, r.confirmation, r.sourceNote, r.isPlaceholder, r.archived], ['p1', 'Budi', 'male', 'confirmed', 'akta', true, true]);
  const d = redactPerson(person({ gender: undefined, confirmation: undefined, source_note: undefined }), as('viewer'));
  assert.deepEqual([d.gender, d.confirmation, d.sourceNote], [null, 'unverified', null]);
});

test('tidak ada kode privasi tanggal lahir yang tersisa di modul', () => {
  for (const k of ['isMinor', 'effectiveLevel', 'ADULT_AGE']) assert.equal(k in privacy, false, k);
});

test('snapshot usulan: nilai apa adanya, tanpa penanda masked, input tidak diubah, orang null tidak masalah', () => {
  const snap = { birth_date: '1990-05-17', birth_precision: 'full', display_name: 'Budi' };
  for (const role of ROLES) assert.deepEqual(redactSnapshot(snap, person(), as(role)), { values: snap, masked: [] }, role);
  const out = redactSnapshot(snap, null, as('viewer'));
  assert.notEqual(out.values, snap); // salinan
  out.values.birth_date = 'x';
  assert.equal(snap.birth_date, '1990-05-17');
  assert.deepEqual(redactSnapshot({ source_note: 'x' }, person(), as('viewer')), { values: { source_note: 'x' }, masked: [] });
});

test('migrasi 0003: kolom visibility_by_self masih ada dan hanya menerima 0 atau 1 (tidak dipakai lagi)', () => {
  const db = new DatabaseSync(':memory:');
  for (const f of ['0001_init', '0002_people_gender', '0003_people_visibility_by_self']) {
    db.exec(readFileSync(new URL(`../migrations/${f}.sql`, import.meta.url), 'utf8'));
  }
  db.exec("INSERT INTO accounts(id,email) VALUES('u','u@x'); INSERT INTO family_trees(id,name,created_by) VALUES('t','T','u'); INSERT INTO people(id,tree_id,display_name) VALUES('p','t','A')");
  assert.equal(db.prepare("SELECT visibility_by_self v FROM people WHERE id='p'").get().v, 0);
  assert.throws(() => db.exec("UPDATE people SET visibility_by_self = 2 WHERE id='p'"));
});
