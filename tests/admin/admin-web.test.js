import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createServer } from '../../src/server.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import { startApp, tmpDataDir } from '../helpers/index.js';

const PUBLIC = 'gunpla.example.org';
const serverConfig = loadAuthConfig({
  GOOGLE_CLIENT_ID: 'gid',
  GOOGLE_CLIENT_SECRET: 'gsecret',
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

test('mode local : GET /admin renvoie 404 ; / et /collection gardent .sbar sans lien /admin', async () => {
  const tmp = tmpDataDir();
  const app = await startApp(tmp.dir);
  try {
    const adminRes = await fetch(app.base + '/admin', { redirect: 'manual' });
    assert.equal(adminRes.status, 404);

    for (const path of ['/', '/collection']) {
      const res = await fetch(app.base + path);
      assert.equal(res.status, 200, path);
      const html = await res.text();
      assert.ok(html.includes('id="act-import"'), `${path} keeps .sbar in local mode`);
      assert.ok(html.includes('class="sbar"'), `${path} keeps .sbar container in local mode`);
      assert.ok(!html.includes('href="/admin"'), `${path} omits /admin nav link in local mode`);
    }
  } finally {
    await app.close();
    tmp.cleanup();
  }
});

test('mode serveur : GET /admin anonyme -> 302 /, non-admin -> 403, admin -> 200 avec admin.js, .sbar et 3 onglets', async () => {
  await withServerApp(async ({ db, get }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const dbAdminId = addUser(db, { providerId: 'dbadm', displayName: 'DB Admin', isAdmin: 1 });
    const userId = addUser(db, { providerId: 'alice', displayName: 'Alice' });

    const bossCookie = cookieOf(db, bossId);
    const dbAdminCookie = cookieOf(db, dbAdminId);
    const userCookie = cookieOf(db, userId);

    // Anonyme -> 302 vers /
    const anon = await get(null, '/admin');
    assert.equal(anon.status, 302);
    assert.equal(anon.headers.location, '/');

    // Non-admin -> 403
    const nonAdmin = await get(userCookie, '/admin');
    assert.equal(nonAdmin.status, 403);

    // Admin (env) et Admin (base) -> 200
    for (const [label, cookie] of [
      ['env admin', bossCookie],
      ['db admin', dbAdminCookie],
    ]) {
      const res = await get(cookie, '/admin');
      assert.equal(res.status, 200, label);
      assert.match(res.headers['content-type'], /^text\/html/);
      assert.ok(res.text.includes('src="/assets/admin.js"'), `${label}: loads admin.js`);
      assert.ok(!res.text.includes('src="/assets/app.js"'), `${label}: does not load app.js`);
      assert.ok(res.text.includes('data-view="admin"'), `${label}: data-view=admin`);
      assert.ok(res.text.includes('id="act-import"'), `${label}: #act-import`);
      assert.ok(res.text.includes('id="act-photos"'), `${label}: #act-photos`);
      assert.ok(res.text.includes('id="act-prices"'), `${label}: #act-prices`);
      assert.ok(res.text.includes('role="tablist"'), `${label}: tablist`);
      assert.ok(res.text.includes('Utilisateurs'), `${label}: tab Utilisateurs`);
      assert.ok(res.text.includes('Catalogue'), `${label}: tab Catalogue`);
      assert.ok(res.text.includes('Collections'), `${label}: tab Collections`);
      assert.ok(res.text.includes('href="/admin" data-nav="admin" aria-current="page"'), `${label}: active admin nav link`);
    }

    // Asset /assets/admin.js accessible
    const asset = await get(null, '/assets/admin.js');
    assert.equal(asset.status, 200);
    assert.match(asset.headers['content-type'], /^text\/javascript/);
  });
});

test('mode serveur : / et /collection omettent .sbar et n\'exposent /admin qu\'aux admins', async () => {
  await withServerApp(async ({ db, get }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const bossCookie = cookieOf(db, bossId);

    for (const path of ['/', '/collection']) {
      for (const cookie of [null, bossCookie]) {
        const res = await get(cookie, path);
        assert.equal(res.status, 200, path);
        assert.ok(!res.text.includes('id="act-import"'), `${path} omits #act-import in server mode`);
        assert.ok(!res.text.includes('class="sbar"'), `${path} omits .sbar in server mode`);
        assert.ok(res.text.includes('id="sync-status"'), `${path} keeps #sync-status`);
        if (cookie) {
          assert.ok(res.text.includes('href="/admin"'), `${path} contains /admin nav link for admin`);
          assert.ok(res.text.includes('data-nav="admin"'), `${path} marks admin nav link for admin`);
        } else {
          assert.ok(!res.text.includes('href="/admin"'), `${path} omits /admin nav link for anonymous`);
          assert.ok(!res.text.includes('data-nav="admin"'), `${path} omits admin nav marker for anonymous`);
        }
      }
    }
  });
});
