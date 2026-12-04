import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactPerson, redactSnapshot } from '../src/privacy.js';
import * as privacy from '../src/privacy.js';

const NOW = new Date('2026-12-03T12:00:00Z');
const ROLES = ['viewer', 'contributor', 'admin', 'owner'];
const base = {
  id: 'p1', display_name: 'Budi', gender: 'male', confirmation: 'confirmed',
  source_note: 'akta', is_placeholder: 0, archived_at: null, is_deceased: 0,
  birth_date: '1990-05-17', birth_precision: 'full', birth_visibility: 'hidden', visibility_by_self: 1,
  death_date: null, death_precision: 'unknown',
};
const person = (over = {}) => ({ ...base, ...over });
const as = (role) => ({ role });

test('bukan anggota atau peran tak dikenal: tidak ada akses sama sekali', () => {
  assert.equal(redactPerson(person(), null, NOW), null);
  assert.equal(redactPerson(person(), {}, NOW), null);
  assert.equal(redactPerson(person(), { role: 'hacker' }, NOW), null);
  assert.equal(redactSnapshot({ birth_date: '1990-05-17' }, person(), { role: 'x' }, NOW), null);
  assert.equal(redactSnapshot(null, person(), as('owner'), NOW), null);
});

test('V1: tanggal lengkap tampil apa adanya untuk SEMUA peran, walau kolom privasi lama berisi hidden/year/full', () => {
  for (const birth_visibility of ['hidden', 'year', 'full', 'ngawur']) {
    for (const visibility_by_self of [0, 1]) {
      for (const role of ROLES) {
        const r = redactPerson(person({ birth_visibility, visibility_by_self }), as(role), NOW);
        assert.deepEqual(r.birth, { precision: 'full', year: 1990, date: '1990-05-17' }, `${role}/${birth_visibility}/${visibility_by_self}`);
      }
    }
  }
});

test('anak di bawah 18 tidak diperlakukan khusus: tanggal lengkap terlihat Viewer pun', () => {
  const kid = person({ birth_date: '2020-03-02' });
  for (const role of ROLES) assert.deepEqual(redactPerson(kid, as(role), NOW).birth, { precision: 'full', year: 2020, date: '2020-03-02' }, role);
});

test('bulan dan tahun: tampil dengan bulan, tanpa tanggal', () => {
  const r = redactPerson(person({ birth_date: '1975-08', birth_precision: 'year' }), as('viewer'), NOW);
  assert.deepEqual(r.birth, { precision: 'year', year: 1975, date: null, month: 8 });
});

test('tahun saja: tanpa bulan dan tanggal; perkiraan tetap approx tanpa bulan', () => {
  assert.deepEqual(redactPerson(person({ birth_date: '1950', birth_precision: 'year' }), as('viewer'), NOW).birth, { precision: 'year', year: 1950, date: null });
  assert.deepEqual(redactPerson(person({ birth_date: '1950', birth_precision: 'approx' }), as('viewer'), NOW).birth, { precision: 'approx', year: 1950, date: null });
  // perkiraan tidak pernah membawa bulan walau tersimpan YYYY-MM
  assert.equal('month' in redactPerson(person({ birth_date: '1950-02', birth_precision: 'approx' }), as('viewer'), NOW).birth, false);
});

test('tanggal tidak diketahui atau rusak: unknown, tanpa galat', () => {
  assert.deepEqual(redactPerson(person({ birth_date: null, birth_precision: 'unknown' }), as('viewer'), NOW).birth, { precision: 'unknown', year: null, date: null });
  assert.deepEqual(redactPerson(person({ birth_date: 'abcd', birth_precision: 'year' }), as('viewer'), NOW).birth, { precision: 'unknown', year: null, date: null });
  assert.deepEqual(redactPerson(person({ birth_date: '1990-5-1', birth_precision: 'full' }), as('viewer'), NOW).birth, { precision: 'year', year: 1990, date: null });
});

test('tanggal meninggal diperlakukan sama; deceased tanpa tahun dibedakan dari hidup', () => {
  const d = redactPerson(person({ death_date: '2020-02-03', death_precision: 'full', is_deceased: 1 }), as('viewer'), NOW);
  assert.deepEqual(d.death, { precision: 'full', year: 2020, date: '2020-02-03' });
  assert.equal(d.deceased, true);
  const m = redactPerson(person({ death_date: '2001-03', death_precision: 'year', is_deceased: 1 }), as('viewer'), NOW);
  assert.deepEqual(m.death, { precision: 'year', year: 2001, date: null, month: 3 });
  const tanpaTahun = redactPerson(person({ is_deceased: 1 }), as('viewer'), NOW);
  assert.deepEqual([tanpaTahun.deceased, tanpaTahun.death.year], [true, null]);
  assert.equal(redactPerson(person(), as('viewer'), NOW).deceased, false);
});

test('field lain tetap: nama, placeholder, arsip, catatan sumber', () => {
  const r = redactPerson(person({ is_placeholder: 1, archived_at: '2026-01-01' }), as('viewer'), NOW);
  assert.deepEqual([r.name, r.isPlaceholder, r.archived, r.sourceNote, r.gender, r.confirmation], ['Budi', true, true, 'akta', 'male', 'confirmed']);
});

test('snapshot usulan: tanggal tidak disamarkan, masked kosong, input tidak diubah', () => {
  const snap = { display_name: 'Budi', birth_date: '1990-05-17', birth_precision: 'full' };
  for (const role of ROLES) assert.deepEqual(redactSnapshot(snap, person(), as(role), NOW), { values: snap, masked: [] }, role);
  const out = redactSnapshot(snap, person(), as('viewer'), NOW);
  out.values.birth_date = 'x';
  assert.equal(snap.birth_date, '1990-05-17');
  assert.deepEqual(redactSnapshot(snap, null, as('viewer'), NOW).values, snap); // orang baru
});

test('fungsi privasi lama sudah dicabut dari modul (tidak ada jalur diam-diam yang membatasi tanggal)', () => {
  for (const k of ['isMinor', 'effectiveLevel', 'ADULT_AGE']) assert.equal(k in privacy, false, k);
});
