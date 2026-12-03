import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from '../../src/server.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import { startApp, tmpDataDir } from '../helpers/index.js';

const PUBLIC = 'gunpla.example.org';
const serverConfig = loadAuthConfig({
  GOOGLE_CLIENT_ID: 'gid',
  GOOGLE_CLIENT_SECRET: 'gsecret',
  DISCORD_CLIENT_ID: 'did',
  DISCORD_CLIENT_SECRET: 'dsecret',
  PUBLIC_URL: `https://${PUBLIC}`,
  ADMIN_IDS: 'google:boss',
});

function addUser(db, { provider = 'google', providerId, displayName, isAdmin = 0 }) {
  return Number(
    db
      .prepare(
        `INSERT INTO users (provider, provider_id, display_name, created_at, is_admin)
         VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', ?)`,
      )
      .run(provider, providerId, displayName ?? providerId, isAdmin).lastInsertRowid,
  );
}

const cookieOf = (db, userId) => createSession(db, userId).cookie.split(';')[0];

function headerOf(html) {
  const m = html.match(/<header class="tb">([\s\S]*?)<\/header>/);
  assert.ok(m, 'header .tb present');
  return m[1];
}

async function withServerApp(fn) {
  const tmp = tmpDataDir();
  const app = createServer({ dataDir: tmp.dir, authConfig: serverConfig });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const get = (cookie, path) =>
    new Promise((resolve, reject) => {
      const headers = { host: PUBLIC, ...(cookie ? { cookie } : {}) };
      const req = request({ host: '127.0.0.1', port: app.server.address().port, method: 'GET', path, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end();
    });
  try {
    await fn({ ...app, get });
  } finally {
    await app.close();
    tmp.cleanup();
  }
}

test('serverMode anonyme : .tb contient Log in (/login), pas Administration, et account.js ne touche pas .tb', async () => {
  await withServerApp(async ({ get }) => {
    for (const path of ['/', '/collection']) {
      const res = await get(null, path);
      assert.equal(res.status, 200, path);
      assert.match(res.text, /<html lang="fr" data-mode="server" data-who="anon">/);
      const tb = headerOf(res.text);
      assert.match(tb, /<div class="auth-nav" role="group" aria-label="Compte">/);
      assert.match(tb, /<a class="btn-auth login" href="\/login"[^>]*>Log in<\/a>/);
      assert.ok(!tb.includes('id="logout"'), `${path}: no logout for anon`);
      assert.ok(!tb.includes('href="/admin"'), `${path}: no /admin link for anon`);
      assert.ok(!tb.includes('data-nav="admin"'), `${path}: no data-nav=admin for anon`);
    }
    const col = await get(null, '/collection');
    assert.match(col.text, /Ma collection est personnelle/);
  });

  const accountJs = readFileSync(new URL('../../public/account.js', import.meta.url), 'utf8');
  assert.ok(!accountJs.includes('.tb'), 'account.js must not mutate .tb');
  assert.ok(!accountJs.includes('acct'), 'account.js must not inject .acct');
  assert.ok(!accountJs.includes('/api/me'), 'account.js must not fetch /api/me');
  assert.ok(!accountJs.includes('/auth/providers'), 'account.js must not fetch /auth/providers');
  assert.match(accountJs, /\/auth\/logout/);
});

test('serverMode utilisateur standard : .tb affiche displayName échappé + Log out, sans Administration', async () => {
  await withServerApp(async ({ db, get }) => {
    const uid = addUser(db, { providerId: 'alice', displayName: 'Alice <img src=x>' });
    const cookie = cookieOf(db, uid);

    for (const path of ['/', '/collection']) {
      const res = await get(cookie, path);
      assert.equal(res.status, 200, path);
      assert.match(res.text, /<html lang="fr" data-mode="server" data-who="user">/);
      const tb = headerOf(res.text);
      assert.match(tb, /<span class="acct-name">Alice &#60;img src=x&#62;<\/span>/);
      assert.ok(!tb.includes('<img src=x>'), 'displayName must be escaped');
      assert.match(tb, /<button type="button" class="btn-auth logout" id="logout">Log out<\/button>/);
      assert.ok(!tb.includes('href="/login"'), `${path}: no login link when logged in`);
      assert.ok(!tb.includes('href="/admin"'), `${path}: no /admin link for regular user`);
      assert.ok(!tb.includes('data-nav="admin"'), `${path}: no data-nav=admin for regular user`);
    }
  });
});

test('serverMode admin : .tb affiche Administration et Log out', async () => {
  await withServerApp(async ({ db, get }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const dbAdminId = addUser(db, { providerId: 'dbadm', displayName: 'DB Admin', isAdmin: 1 });

    for (const [label, cookie, expectedName] of [
      ['env admin', cookieOf(db, bossId), 'Boss'],
      ['db admin', cookieOf(db, dbAdminId), 'DB Admin'],
    ]) {
      for (const path of ['/', '/collection', '/admin']) {
        const res = await get(cookie, path);
        assert.equal(res.status, 200, `${label} ${path}`);
        assert.match(res.text, /<html lang="fr" data-mode="server" data-who="admin">/);
        const tb = headerOf(res.text);
        assert.ok(tb.includes('href="/admin" data-nav="admin"'), `${label} ${path}: admin link present`);
        assert.ok(tb.includes(`<span class="acct-name">${expectedName}</span>`), `${label} ${path}: displayName present`);
        assert.match(tb, /<button type="button" class="btn-auth logout" id="logout">Log out<\/button>/);
      }
    }
  });
});

test('serverMode GET /login : 200 avec liens OAuth en anonyme, 302 vers / si connecté', async () => {
  await withServerApp(async ({ db, get }) => {
    const anon = await get(null, '/login');
    assert.equal(anon.status, 200);
    assert.match(anon.headers['content-type'], /^text\/html/);
    assert.equal(anon.headers['cache-control'], 'no-store');
    assert.match(anon.text, /<body data-view="login">/);
    assert.match(anon.text, /<section class="titlecard login-card" aria-labelledby="login-h">/);
    assert.match(anon.text, /<h1 id="login-h">Connexion<\/h1>/);
    assert.match(anon.text, /href="\/auth\/google\/start">Se connecter avec Google<\/a>/);
    assert.match(anon.text, /href="\/auth\/discord\/start">Se connecter avec Discord<\/a>/);

    const uid = addUser(db, { providerId: 'bob', displayName: 'Bob' });
    const logged = await get(cookieOf(db, uid), '/login');
    assert.equal(logged.status, 302);
    assert.equal(logged.headers.location, '/');
    assert.equal(logged.headers['cache-control'], 'no-store');
  });
});

test('mode local : GET /login renvoie 404 et .tb n’a ni Log in, ni Log out, ni Administration', async () => {
  const tmp = tmpDataDir();
  const app = await startApp(tmp.dir);
  try {
    const loginRes = await fetch(app.base + '/login', { redirect: 'manual' });
    assert.equal(loginRes.status, 404);

    for (const path of ['/', '/collection']) {
      const res = await fetch(app.base + path);
      assert.equal(res.status, 200, path);
      const html = await res.text();
      assert.match(html, /<html lang="fr">/);
      const tb = headerOf(html);
      assert.ok(!tb.includes('auth-nav'), `${path}: no .auth-nav in local mode`);
      assert.ok(!tb.includes('Log in'), `${path}: no Log in in local mode`);
      assert.ok(!tb.includes('Log out'), `${path}: no Log out in local mode`);
      assert.ok(!tb.includes('href="/admin"'), `${path}: no Administration in local mode`);
    }
  } finally {
    await app.close();
    tmp.cleanup();
  }
});
