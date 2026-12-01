import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb } from './helpers/d1.mjs';
import { APP_PATH, OAUTH_COOKIE, SESSION_COOKIE, handleAuth } from '../src/auth.js';

const BASE = 'https://family-tree.test';
const NOW = new Date('2026-11-30T10:00:00Z');
const CID = 'client-id.apps.googleusercontent.com';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const idToken = (nonce, over = {}) => `${b64({ alg: 'none' })}.${b64({ iss: 'https://accounts.google.com', aud: CID, exp: NOW.getTime() / 1000 + 600, nonce, sub: 'sub-1', email: 'Ani@Example.com', email_verified: true, name: 'Ani', ...over })}.sig`;

function setup() {
  const e = freshDb();
  e.env = { DB: e.db, GOOGLE_CLIENT_ID: CID, GOOGLE_CLIENT_SECRET: 'rahasia' };
  return e;
}
// jalankan /api/auth/google, ambil cookie OAuth dan state, lalu panggil callback
async function callback(e, { query = {}, token = (n) => idToken(n), fetchFn, tamper } = {}) {
  const start = await handleAuth(new Request(`${BASE}/api/auth/google`), e.env, { now: NOW });
  const cookie = start.headers.get('set-cookie').split(';')[0];
  const [state, nonce] = cookie.slice(OAUTH_COOKIE.length + 1).split('.');
  const q = new URLSearchParams({ state: tamper === 'state' ? 'salah' : state, code: 'kode', ...query });
  for (const [k, v] of Object.entries(query)) if (v === null) q.delete(k);
  const ff = fetchFn ?? (async () => new Response(JSON.stringify({ id_token: token(nonce) })));
  return handleAuth(new Request(`${BASE}/api/auth/callback?${q}`, { headers: { cookie } }), e.env, { now: NOW, fetchFn: ff });
}
const loc = (r) => [r.status, r.headers.get('location')];

test('APP_PATH adalah /', () => assert.equal(APP_PATH, '/'));

test('login sukses: 302 ke / (bukan /app), cookie sesi terpasang, cookie OAuth dihapus', async () => {
  const e = setup();
  const r = await callback(e);
  assert.deepEqual(loc(r), [302, '/']);
  const cookies = r.headers.getSetCookie();
  assert.ok(cookies.some((c) => c.startsWith(`${SESSION_COOKIE}=`) && /HttpOnly/.test(c) && /Max-Age=2592000/.test(c)));
  assert.ok(cookies.some((c) => c.startsWith(`${OAUTH_COOKIE}=;`) && /Max-Age=0/.test(c)));
  assert.equal(e.count('SELECT COUNT(*) n FROM sessions'), 1);
  assert.equal(e.sqlite.prepare('SELECT email FROM accounts').get().email, 'ani@example.com');
});

test('semua galat: 302 ke /?auth_error=<kode>, tanpa cookie sesi, cookie OAuth dihapus', async () => {
  const cases = [
    ['state_invalid', { tamper: 'state' }],
    ['access_denied', { query: { error: 'access_denied' } }],
    ['google_error', { query: { error: 'server_error' } }],
    ['missing_code', { query: { code: null } }],
    ['token_exchange_failed', { fetchFn: async () => new Response('x', { status: 400 }) }],
    ['token_exchange_failed', { fetchFn: async () => { throw new Error('putus'); } }],
    ['invalid_id_token', { token: () => 'bukan.jwt' }],
    ['invalid_id_token', { token: () => idToken('nonce-salah') }],
    ['invalid_id_token', { token: (n) => idToken(n, { aud: 'lain' }) }],
    ['email_not_verified', { token: (n) => idToken(n, { email_verified: false }) }],
  ];
  for (const [reason, opt] of cases) {
    const e = setup();
    const r = await callback(e, opt);
    assert.deepEqual(loc(r), [302, `/?auth_error=${reason}`], reason);
    const cookies = r.headers.getSetCookie();
    assert.equal(cookies.some((c) => c.startsWith(`${SESSION_COOKIE}=`)), false, reason);
    assert.ok(cookies.some((c) => c.startsWith(`${OAUTH_COOKIE}=;`)), reason);
    assert.equal(e.count('SELECT COUNT(*) n FROM sessions'), 0, reason);
  }
});

test('galat akun: akun belum terverifikasi dan akun terhubung ke Google lain juga ke /?auth_error=', async () => {
  const e = setup();
  e.sqlite.exec("INSERT INTO accounts(id,email,email_verified) VALUES ('x','ani@example.com',0)");
  assert.deepEqual(loc(await callback(e)), [302, '/?auth_error=account_unverified']);
  const f = setup();
  f.sqlite.exec("INSERT INTO accounts(id,email,email_verified,google_sub) VALUES ('x','ani@example.com',1,'sub-lain')");
  assert.deepEqual(loc(await callback(f)), [302, '/?auth_error=account_conflict']);
});

test('tidak ada lagi rujukan ke /app di sumber auth.js', () => {
  const s = readFileSync(new URL('../src/auth.js', import.meta.url), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|export const APP_PATH)/.test(l)).join('\n');
  assert.equal(/['"`]\/app\b/.test(s), false);
});

test('public/_redirects: /app, /app/, /app.html dialihkan 301 ke /', () => {
  const rules = readFileSync(new URL('../public/_redirects', import.meta.url), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/));
  assert.deepEqual(rules, [['/app', '/', '301'], ['/app/', '/', '301'], ['/app.html', '/', '301']]);
});
