// Filter data untuk ditampilkan. Fungsi murni; semua jalur baca (pohon, pencarian, usulan, audit, ekspor) WAJIB melewatinya.
//
// Tanggal lahir TIDAK punya pengaturan privasi (PRD V1, keputusan 28 November 2026): semua anggota aktif yang boleh membaca
// pohon (Viewer, Contributor, Admin, Owner) melihat tanggal lahir sebagaimana tersimpan: tanggal lengkap, tahun + bulan,
// atau tahun, sesuai isian. Tidak ada aturan khusus usia, wali, atau "dipilih sendiri". Tanggal meninggal sama.
// Kolom birth_visibility dan visibility_by_self masih ada di database tetapi tidak dipakai lagi.
//
// Satu-satunya penyaring yang tersisa: bukan anggota (atau peran tidak dikenal) tidak melihat apa pun.
// Konteks penonton: viewer = { role } (field lain, mis. selfPersonId, diabaikan).

import { can } from './permissions.js';

const FULL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const YEAR = /^(\d{4})/;
const yearOf = (d) => {
  const m = typeof d === 'string' ? YEAR.exec(d) : null;
  return m ? Number(m[1]) : null;
};

const UNKNOWN = { precision: 'unknown', year: null, date: null };

// Bentuk tanggal untuk keluaran. Presisi 'full' memuat tanggal lengkap; 'year' bisa memuat bulan (date 'YYYY-MM'); 'approx' hanya tahun.
function shape(date, precision) {
  if (precision === 'unknown') return UNKNOWN;
  const year = yearOf(date);
  if (year === null) return UNKNOWN;
  if (precision === 'full' && FULL_DATE.test(date)) return { precision: 'full', year, date };
  const month = precision === 'year' && /^\d{4}-\d{2}$/.test(date) ? Number(date.slice(5)) : null;
  return { precision: precision === 'approx' ? 'approx' : 'year', year, date: null, ...(month ? { month } : {}) };
}

// Profil untuk ditampilkan. Mengembalikan null bila penonton bukan anggota.
export function redactPerson(person, viewer) {
  if (!viewer || !can(viewer.role, 'tree.read')) return null;
  return {
    id: person.id,
    name: person.display_name,
    gender: person.gender ?? null,
    confirmation: person.confirmation ?? 'unverified',
    sourceNote: person.source_note ?? null,
    isPlaceholder: Boolean(person.is_placeholder),
    archived: person.archived_at != null,
    birth: shape(person.birth_date, person.birth_precision),
    death: shape(person.death_date, person.death_precision),
  };
}

// Nilai sebelum/sesudah di usulan dan audit log (peta field, bisa sebagian). Tidak ada lagi penyamaran tanggal lahir;
// tetap null untuk non-anggota supaya bentuk pemanggilan lama tidak berubah. `person` dipertahankan di tanda tangan.
export function redactSnapshot(snapshot, _person, viewer) {
  if (!viewer || !can(viewer.role, 'tree.read') || snapshot == null) return null;
  return { values: { ...snapshot }, masked: [] };
}
