// Filter baca: fungsi murni yang menentukan apa yang boleh dilihat seorang penonton (viewer).
// Semua jalur baca (pohon, pencarian, usulan, audit, ekspor) WAJIB melewati modul ini (V2).
//
// Konteks penonton: viewer = { role, ... }. Bukan anggota (peran tidak dikenal) = tidak ada akses sama sekali.
//
// Tanggal lahir TIDAK punya pengaturan privasi (PRD v1.6, V1, keputusan 2026-11-28): semua anggota yang boleh membaca
// pohon melihatnya APA ADANYA sesuai isian, yaitu tanggal lengkap (YYYY-MM-DD), bulan dan tahun (YYYY-MM), atau tahun saja.
// Tanggal tanpa bulan tidak bisa disimpan (tahun + tanggal): bentuk itu hanya mungkin lewat UI, yang harus memperingatkan
// bahwa tanggalnya tidak akan tampil. Tanggal meninggal diperlakukan sama.
// Kolom birth_visibility dan visibility_by_self di database tidak dipakai lagi (dibiarkan, tidak dibuang).
//
// Yang tetap disaring per peran lewat modul lain: email anggota (members.js), profil arsip, dan data lain yang dibatasi peran.

import { can } from './permissions.js';

const FULL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const YEAR = /^(\d{4})/;
const UNKNOWN = { precision: 'unknown', year: null, date: null };

const yearOf = (d) => {
  const m = typeof d === 'string' ? YEAR.exec(d) : null;
  return m ? Number(m[1]) : null;
};

// Bentuk tampilan sesuai isian: 'full' -> tanggal lengkap; 'year' -> tahun, plus bulan bila tersimpan sebagai YYYY-MM;
// 'approx' -> tahun saja (diperkirakan); 'unknown' -> tidak diketahui.
function shape(date, precision) {
  if (precision === 'unknown') return UNKNOWN;
  const year = yearOf(date);
  if (year === null) return UNKNOWN;
  if (precision === 'full' && FULL_DATE.test(date)) return { precision: 'full', year, date };
  const month = precision === 'year' && /^\d{4}-\d{2}$/.test(date) ? Number(date.slice(5)) : null;
  return { precision: precision === 'approx' ? 'approx' : 'year', year, date: null, ...(month ? { month } : {}) };
}

// Profil untuk ditampilkan. Mengembalikan null bila penonton bukan anggota. Parameter `now` dipertahankan
// supaya pemanggil lama tidak berubah; tidak dipakai lagi.
export function redactPerson(person, viewer, _now = new Date()) {
  if (!viewer || !can(viewer.role, 'tree.read')) return null;
  return {
    id: person.id,
    name: person.display_name,
    gender: person.gender ?? null,
    confirmation: person.confirmation ?? 'unverified',
    sourceNote: person.source_note ?? null,
    isPlaceholder: Boolean(person.is_placeholder),
    archived: person.archived_at != null,
    deceased: Boolean(person.is_deceased),
    birth: shape(person.birth_date, person.birth_precision),
    death: shape(person.death_date, person.death_precision),
  };
}

// Untuk nilai sebelum/sesudah di usulan dan audit log (peta field, bisa sebagian). Tanggal tidak lagi disamarkan;
// yang tersisa hanya pagar izin: bukan anggota = null. `masked` selalu kosong (dipertahankan untuk pemanggil lama).
export function redactSnapshot(snapshot, _person, viewer, _now = new Date()) {
  if (!viewer || !can(viewer.role, 'tree.read') || snapshot == null) return null;
  return { values: { ...snapshot }, masked: [] };
}
