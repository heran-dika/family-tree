// Endpoint pohon dan jalur bergabung. Semua butuh sesi. Metode yang mengubah data wajib: Origin sama dengan situs (CSRF; cookie
// SameSite=Lax saja tidak cukup untuk ini). Respons selalu no-store.
//   GET  /api/trees                                  daftar pohon akun ini
//   POST /api/trees                                  { name, selfName, selfGender? } buat pohon + profil pertama
//   GET  /api/trees/:id                              isi pohon (lewat filter privasi)
//   PATCH /api/trees/:id                             { name } ganti nama pohon (Owner), tercatat di audit
//   POST /api/trees/:id/changes                      { kind, targetPersonId?, after } Admin/Owner: langsung 200 (relasi hanya di Mode Penyusunan Awal). Contributor, atau relasi setelah ada Admin kedua: diajukan, 202 { status:'pending', proposalId, newPersonId, dependsOn }
//   GET  /api/trees/:id/proposals                    usulan (Contributor: miliknya; Owner/Admin: semua), tanggal lewat filter privasi
//   POST /api/trees/:id/proposals/:pid               { action: approve|approve_chain|reject|cancel|edit, reason?, after?, rev?, revs? } (approve/reject WAJIB `rev` = versi yang dilihat, approve_chain WAJIB `revs` {id: rev} untuk seluruh rantai; salah = 409 proposal_changed, kosong = 400 rev_required; reject: alasan wajib; cancel: hanya pengaju, turunannya ikut; edit: hanya pengaju, selagi pending, isi baru di `after`, sasaran tidak boleh berubah = ends_changed, sama persis = no_change)
//   GET  /api/trees/:id/duplicates?name=&birth_year=
//   GET  /api/trees/:id/export                       berkas JSON (Owner/Admin), tercatat di audit
//   GET  /api/trees/:id/access-code                  { active, createdAt } (Owner)
//   POST /api/trees/:id/access-code                  buat kode baru, kode lama mati; kode mentah hanya dikembalikan sekali (Owner)
//   POST /api/trees/:id/access-code/revoke           cabut kode (Owner)
//   GET  /api/trees/:id/join-requests                permintaan bergabung menunggu (Owner/Admin)
//   POST /api/trees/:id/join-requests/:rid           { action: approve|reject, role?: viewer|contributor } (Owner/Admin)
//   POST /api/join/lookup                            { code } nama pohon + nama pengelola
//   POST /api/join                                   { code, message? } ajukan bergabung
//   GET  /api/trees/:id/members                      anggota aktif, semua anggota boleh; email/guest/sessionExpiresAt hanya Owner/Admin; lastSeenAt untuk semua
//   POST /api/trees/:id/members/:accountId          { action: role|remove, role? } (Owner/Admin)
//   GET  /api/join/mine                              permintaan menunggu milik akun ini

import { getSession } from './auth.js';
import { applyDirect } from './apply.js';
import { decideChange, listProposals, submitChange } from './approvals.js';
import { accessCodeStatus, createAccessCode, decideJoinRequest, listJoinRequests, lookupAccessCode, myJoinRequests, myRejectedRequests, requestJoin, revokeAccessCode } from './access.js';
import { forTree } from './db.js';
import { requestCopy, decideCopy, peekLinkCode, createLinkCode, listLinks, decideAccess, decideLink, readLinked, requestAccess, requestLink } from './links.js';
import { createGuest, guestLogin, reissueGuest } from './guest.js';
import { listMembers, removeMember, setMemberRole, touchSeen } from './members.js';
import { findDuplicates } from './duplicates.js';
import { exportTree } from './export.js';
import { createTree, listTrees, readTree, renameTree } from './trees.js';

export const MAX_BODY = 64 * 1024;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });

const NOT_FOUND = ['invalid_link', 'not_found', 'target_not_found', 'person_not_found', 'partnership_not_found', 'edge_not_found', 'invalid_code'];
const CONFLICT = [
  'tree_limit', 'needs_proposal', 'duplicate_partnership', 'duplicate_edge', 'would_create_cycle', 'blocked_bootstrap',
  'too_many_guests', 'has_children', 'would_disconnect', 'person_is_account', 'cannot_archive', 'already_member', 'already_pending', 'too_many_pending', 'request_limit', 'join_failed', 'not_pending', 'blocked_by_parent', 'parent_not_pending', 'expired', 'proposal_changed', 'too_many_biological_parents', 'too_many_adoptive_parents',
];
export const statusOf = (code) =>
  code === 'forbidden' || code === 'self_approval' ? 403 : NOT_FOUND.includes(code) ? 404 : CONFLICT.includes(code) ? 409 : 400;
const fail = (r) => json({ ok: false, code: r.code }, statusOf(r.code));

async function body(request) {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json\b/i.test(type)) return { bad: 'unsupported_media_type', status: 415 };
  const len = Number(request.headers.get('content-length'));
  if (Number.isFinite(len) && len > MAX_BODY) return { bad: 'payload_too_large', status: 413 };
  let text;
  try { text = await request.text(); } catch { return { bad: 'invalid_json', status: 400 }; }
  if (new TextEncoder().encode(text).length > MAX_BODY) return { bad: 'payload_too_large', status: 413 };
  try {
    const v = JSON.parse(text);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return { bad: 'invalid_json', status: 400 };
    return { v };
  } catch { return { bad: 'invalid_json', status: 400 }; }
}

// Tabel rute: [pola, metode yang diizinkan, nama]. Pola berisi segmen setelah /api.
const ROUTES = [
  [/^links\/([^/]+)\/copy$/, ['POST'], 'linkcopy'],
  [/^copies\/([^/]+)$/, ['POST'], 'linkcopyd'],
  [/^trees\/([^/]+)\/link-peek$/, ['POST'], 'linkpeek'],
  [/^trees\/([^/]+)\/link-codes$/, ['POST'], 'linkcode'],
  [/^trees\/([^/]+)\/links$/, ['GET', 'POST'], 'linknew'],
  [/^links\/([^/]+)$/, ['GET', 'POST'], 'link'],
  [/^links\/([^/]+)\/access$/, ['POST'], 'linkaccess'],
  [/^trees$/, ['GET', 'POST'], 'trees'],
  [/^trees\/([^/]+)$/, ['GET', 'PATCH'], 'tree'],
  [/^trees\/([^/]+)\/changes$/, ['POST'], 'changes'],
  [/^trees\/([^/]+)\/proposals$/, ['GET'], 'proposals'],
  [/^trees\/([^/]+)\/proposals\/([^/]+)$/, ['POST'], 'proposal'],
  [/^trees\/([^/]+)\/duplicates$/, ['GET'], 'duplicates'],
  [/^trees\/([^/]+)\/export$/, ['GET'], 'export'],
  [/^trees\/([^/]+)\/access-code$/, ['GET', 'POST'], 'code'],
  [/^trees\/([^/]+)\/access-code\/revoke$/, ['POST'], 'revoke'],
  [/^trees\/([^/]+)\/join-requests$/, ['GET'], 'requests'],
  [/^trees\/([^/]+)\/join-requests\/([^/]+)$/, ['POST'], 'decide'],
  [/^trees\/([^/]+)\/members$/, ['GET'], 'members'],
  [/^trees\/([^/]+)\/members\/([^/]+)$/, ['POST'], 'member'],
  [/^auth\/guest$/, ['POST'], 'glogin'],
  [/^trees\/([^/]+)\/guests$/, ['POST'], 'guests'],
  [/^trees\/([^/]+)\/guests\/([^/]+)$/, ['POST'], 'guest'],
  [/^join\/lookup$/, ['POST'], 'lookup'],
  [/^join\/mine$/, ['GET'], 'mine'],
  [/^join$/, ['POST'], 'join'],
];

export async function handleApi(request, env, { now = new Date() } = {}) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return null;
  const rest = url.pathname.slice(5);
  const hit = ROUTES.map(([re, methods, name]) => ({ m: re.exec(rest), methods, name })).find((x) => x.m);
  if (!hit) return null;
  const method = request.method;
  if (!hit.methods.includes(method)) return json({ error: 'method_not_allowed' }, 405, { allow: hit.methods.join(', ') });

  if (hit.name === 'glogin') {
    if (request.headers.get('origin') !== url.origin) return json({ ok: false, code: 'forbidden' }, 403);
    const b0 = await body(request);
    if (b0.bad) return json({ ok: false, code: b0.bad }, b0.status);
    const r = await guestLogin(env.DB, { token: b0.v.token, now });
    return r.ok ? json({ ok: true }, 200, { 'set-cookie': r.cookie }) : fail(r);
  }
  const me = await getSession(env.DB, request, now);
  if (!me) return json({ error: 'unauthorized' }, 401);
  if (method !== 'GET' && request.headers.get('origin') !== url.origin) return json({ ok: false, code: 'forbidden' }, 403);

  const [, id, rid] = hit.m;
  const db = env.DB;
  const reply = (r, ok = (x) => x, status = 200) => (r.ok ? json(ok(r), status) : fail(r));
  // butuh isi JSON: bacakan dulu supaya galat 415/413/400 seragam
  const needBody = async () => body(request);

  if (hit.name === 'trees') {
    if (method === 'GET') return json({ trees: await listTrees(db, me.id), pending: await myJoinRequests(db, me.id), rejected: await myRejectedRequests(db, me.id, now) });
    const b = await needBody();
    if (b.bad) return json({ ok: false, code: b.bad }, b.status);
    const r = await createTree(db, { accountId: me.id, name: b.v.name, selfName: b.v.selfName, selfGender: b.v.selfGender ?? null });
    return reply(r, (x) => ({ ok: true, tree: { id: x.treeId, name: x.name }, personId: x.personId }), 201);
  }
  if (hit.name === 'lookup' || hit.name === 'join') {
    const b = await needBody();
    if (b.bad) return json({ ok: false, code: b.bad }, b.status);
    if (hit.name === 'lookup') return reply(await lookupAccessCode(db, { code: b.v.code }), (x) => ({ ok: true, treeName: x.treeName, managers: x.managers }));
    return reply(await requestJoin(db, { code: b.v.code, accountId: me.id, message: b.v.message ?? null, now }), (x) => ({ ok: true, treeName: x.treeName }), 201);
  }
  if (hit.name === 'mine') return json({ requests: await myJoinRequests(db, me.id) });

  // id yang bukan UUID tidak pernah menyentuh database
  if (!ID.test(id)) return json({ ok: false, code: 'not_found' }, 404);

  if (hit.name.startsWith('link')) {
    const tree = request.headers.get('x-tree');
    if (hit.name === 'linknew' && method === 'GET') return reply(await listLinks(db, { treeId: id, actorId: me.id, now }));
    if (hit.name === 'link' && method === 'GET') return reply(await readLinked(db, { linkId: id, accountId: me.id, tree, now }));
    const b = await needBody();
    if (b.bad) return json({ ok: false, code: b.bad }, b.status);
    if (hit.name === 'linkpeek') return reply(await peekLinkCode(db, { code: b.v.code, now }));
    if (hit.name === 'linkcopy') return reply(await requestCopy(db, { linkId: id, actorId: me.id, tree, personIds: b.v.personIds }));
    if (hit.name === 'linkcopyd') return reply(await decideCopy(db, { copyId: id, actorId: me.id, action: b.v.action }));
    const base = { linkId: id, actorId: me.id, tree, action: b.v.action };
    if (hit.name === 'linknew') return reply(await requestLink(db, { treeId: id, actorId: me.id, personId: b.v.personId, code: b.v.code, now }));
    if (hit.name === 'linkcode') return reply(await createLinkCode(db, { treeId: id, actorId: me.id, personId: b.v.personId, now }));
    if (hit.name === 'link') return reply(await decideLink(db, base));
    // tanpa accountId = saya meminta akses; dengan accountId = Owner sumber memutuskan
    return reply(await (b.v.accountId ? decideAccess(db, { ...base, accountId: b.v.accountId, now }) : requestAccess(db, base)));
  }

  switch (hit.name) {
    case 'tree': {
      if (method === 'PATCH') {
        const b = await needBody();
        if (b.bad) return json({ ok: false, code: b.bad }, b.status);
        return reply(await renameTree(db, { treeId: id, actorId: me.id }, b.v.name), (x) => ({ ok: true, name: x.name }));
      }
      const r = await readTree(db, { treeId: id, accountId: me.id, now });
      if (!r.ok) return fail(r);
      await touchSeen(db, { treeId: id, accountId: me.id, now });
      // catatan sumber (tidak ada di readTree): tidak disamarkan privasi, hanya untuk anggota yang sudah lolos readTree
      const notes = new Map((await forTree(db, id).all('SELECT id, source_note FROM people WHERE tree_id = ?1 AND archived_at IS NULL AND source_note IS NOT NULL')).map((n) => [n.id, n.source_note]));
      return json({ ...r, people: r.people.map((p) => (notes.has(p.id) ? { ...p, sourceNote: notes.get(p.id) } : p)) });
    }
    case 'changes': {
      const b = await needBody();
      if (b.bad) return json({ ok: false, code: b.bad }, b.status);
      const { kind, targetPersonId = null, after } = b.v;
      if (typeof kind !== 'string' || (targetPersonId !== null && typeof targetPersonId !== 'string')) return json({ ok: false, code: 'invalid_payload' }, 400);
      const r = await applyDirect(db, { treeId: id, actorId: me.id, kind, targetPersonId, after, now });
      // butuh persetujuan (Contributor, atau relasi setelah ada Admin kedua): ajukan sebagai usulan
      if (!r.ok && r.code === 'needs_proposal') return reply(await submitChange(db, { treeId: id, actorId: me.id, kind, targetPersonId, after, sourceNote: typeof b.v.sourceNote === 'string' ? b.v.sourceNote : null, now }), (x) => x, 202);
      return reply(r, (x) => x);
    }
    case 'proposals': return reply(await listProposals(db, { treeId: id, actorId: me.id, now }), (x) => ({ ok: true, proposals: x.proposals }));
    case 'proposal': {
      if (!ID.test(rid)) return json({ ok: false, code: 'not_found' }, 404);
      const b = await needBody();
      if (b.bad) return json({ ok: false, code: b.bad }, b.status);
      const r = await decideChange(db, { treeId: id, proposalId: rid, actorId: me.id, action: b.v.action, reason: b.v.reason ?? null, after: b.v.after, sourceNote: b.v.sourceNote, rev: b.v.rev, revs: b.v.revs, now });
      if (!r.ok && r.failedAt) return json({ ok: false, code: r.code, approved: r.approved, failedAt: r.failedAt }, statusOf(r.code));
      return reply(r, (x) => x);
    }
    case 'duplicates': {
      const by = url.searchParams.get('birth_year');
      return reply(await findDuplicates(db, { treeId: id, actorId: me.id, name: url.searchParams.get('name') ?? '', birthYear: by ? Number(by) : null, now }), (x) => x);
    }
    case 'export': {
      const r = await exportTree(db, { treeId: id, actorId: me.id, now });
      if (!r.ok) return fail(r);
      return new Response(JSON.stringify(r.doc), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-disposition': `attachment; filename="family-tree-${id.slice(0, 8)}.json"`,
        },
      });
    }
    case 'code':
      if (method === 'GET') return reply(await accessCodeStatus(db, { treeId: id, actorId: me.id }), (x) => ({ ok: true, active: x.active, createdAt: x.createdAt }));
      return reply(await createAccessCode(db, { treeId: id, actorId: me.id, now }), (x) => ({ ok: true, code: x.code }), 201);
    case 'revoke': return reply(await revokeAccessCode(db, { treeId: id, actorId: me.id, now }), () => ({ ok: true }));
    case 'requests': return reply(await listJoinRequests(db, { treeId: id, actorId: me.id }), (x) => ({ ok: true, requests: x.requests }));
    case 'decide': {
      if (!ID.test(rid)) return json({ ok: false, code: 'not_found' }, 404);
      const b = await needBody();
      if (b.bad) return json({ ok: false, code: b.bad }, b.status);
      return reply(await decideJoinRequest(db, { treeId: id, requestId: rid, deciderId: me.id, action: b.v.action, role: b.v.role ?? null, reason: b.v.reason ?? null, now }), (x) => ({ ok: true, status: x.status }));
    }
    case 'guests': {
      const b = await needBody();
      if (b.bad) return json({ ok: false, code: b.bad }, b.status);
      return reply(await createGuest(db, { treeId: id, actorId: me.id, name: b.v.name, role: b.v.role, now }), (x) => ({ ok: true, token: x.token, accountId: x.accountId }), 201);
    }
    case 'guest':
      if (!ID.test(rid)) return json({ ok: false, code: 'not_found' }, 404);
      return reply(await reissueGuest(db, { treeId: id, actorId: me.id, accountId: rid, now }), (x) => ({ ok: true, token: x.token }));
    case 'members': return reply(await listMembers(db, { treeId: id, actorId: me.id, now }), (x) => ({ ok: true, members: x.members }));
    case 'member': {
      if (!ID.test(rid)) return json({ ok: false, code: 'not_found' }, 404);
      const b = await needBody();
      if (b.bad) return json({ ok: false, code: b.bad }, b.status);
      if (b.v.action === 'remove') return reply(await removeMember(db, { treeId: id, actorId: me.id, accountId: rid }), () => ({ ok: true }));
      if (b.v.action === 'role') return reply(await setMemberRole(db, { treeId: id, actorId: me.id, accountId: rid, role: b.v.role }), (x) => ({ ok: true, role: x.role }));
      return json({ ok: false, code: 'bad_action' }, 400);
    }
    default: return null;
  }
}
