import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { join } from 'node:path';
import { openDb } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';
import { createRouter } from '../../src/routes/index.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession, readSession } from '../../src/auth/session.js';
import registerAuth from '../../src/auth/routes.js';
import { applyScope, importMaquettes } from '../../src/catalogue/import.js';
import pricesRoutes from '../../src/catalogue/prices-routes.js';
import { photosDir, savePhoto, saveUserPhoto } from '../../src/photos/store.js';
import { PNG, addKit, startApp, tmpDataDir } from '../helpers/index.js';
import { fakeSite } from '../catalogue/fake-site.js';

const PUBLIC = 'gunpla.example.org';
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);
const serverConfig = loadAuthConfig({
  GOOGLE_CLIENT_ID: 'gid',
  GOOGLE_CLIENT_SECRET: 'gsecret',
  PUBLIC_URL: `https://${PUBLIC}`,
  ADMIN_IDS: 'google:boss',
});

function addUser(db, { provider = 'google', providerId, displayName, isAdmin = 0, bannedAt = null }) {
  return Number(
    db
      .prepare(
        `INSERT INTO users (provider, provider_id, display_name, created_at, is_admin, banned_at)
         VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', ?, ?)`,
      )
      .run(provider, providerId, displayName ?? providerId, isAdmin, bannedAt).lastInsertRowid,
  );
}

const cookieOf = (db, userId) => createSession(db, userId).cookie.split(';')[0];

async function withServerApp(fn) {
  const tmp = tmpDataDir();
  const app = createServer({ dataDir: tmp.dir, authConfig: serverConfig });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const call = (cookie, method, path, body, extraHeaders = {}) =>
    new Promise((resolve, reject) => {
      const isRaw = Buffer.isBuffer(body);
      const isJson = body !== undefined && !isRaw;
      const headers = {
        host: PUBLIC,
        ...(cookie ? { cookie } : {}),
        ...(isJson ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      };
      const req = request({ host: '127.0.0.1', port: app.server.address().port, method, path, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const ct = String(res.headers['content-type'] ?? '');
          const parsed = ct.includes('application/json') && raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw, text: raw.toString('utf8') });
        });
      });
      req.on('error', reject);
      req.end(isRaw ? body : isJson ? JSON.stringify(body) : undefined);
    });
  try {
    await fn({ ...app, dir: tmp.dir, call });
  } finally {
    await app.close();
    tmp.cleanup();
  }
}

test('mode local : /api/admin/* renvoie 404 (routes non enregistrées)', async () => {
  const tmp = tmpDataDir();
  const app = await startApp(tmp.dir);
  try {
    for (const [m, p] of [
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/kits'],
      ['POST', '/api/admin/kits'],
      ['GET', '/api/admin/copies'],
      ['GET', '/api/admin/user-photos'],
    ]) {
      const r = await app.api(m, p, m === 'POST' ? { title: 'Test' } : undefined);
      assert.equal(r.status, 404, `${m} ${p}`);
    }
  } finally {
    await app.close();
    tmp.cleanup();
  }
});

test('migration idempotente : colonnes is_admin, banned_at et manual_override ajoutées sur une ancienne base', () => {
  const tmp = tmpDataDir();
  try {
    let db = openDb(tmp.dir);
    db.exec(`
      ALTER TABLE users DROP COLUMN is_admin;
      ALTER TABLE users DROP COLUMN banned_at;
      ALTER TABLE kits DROP COLUMN manual_override;
    `);
    db.close();

    for (let i = 0; i < 2; i++) {
      db = openDb(tmp.dir);
      const userCols = db.prepare("SELECT name FROM pragma_table_info('users')").all().map((r) => r.name);
      const kitCols = db.prepare("SELECT name FROM pragma_table_info('kits')").all().map((r) => r.name);
      assert.ok(userCols.includes('is_admin'));
      assert.ok(userCols.includes('banned_at'));
      assert.ok(kitCols.includes('manual_override'));
      db.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('contrôle d’accès : 401 anonyme, 403 non-admin, 200 admin env et admin DB ; adminSource exact', async () => {
  const tmp = tmpDataDir();
  const db = openDb(tmp.dir);
  const router = createRouter({ auth: { config: serverConfig, db } });
  router.add('GET', '/debug-user', (req) => ({
    admin: req.user?.admin ?? null,
    adminSource: req.user?.adminSource ?? null,
  }));
  const srv = createHttpServer((req, res) => router.handle(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const ask = (cookie) =>
    new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: srv.address().port, path: '/debug-user', headers: { host: PUBLIC, ...(cookie ? { cookie } : {}) } },
        (res) => {
          let t = '';
          res.on('data', (c) => (t += c));
          res.on('end', () => resolve(JSON.parse(t)));
        },
      );
      req.on('error', reject);
      req.end();
    });
  try {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const dbAdminId = addUser(db, { providerId: 'mod', displayName: 'Mod', isAdmin: 1 });
    const regularId = addUser(db, { providerId: 'u1', displayName: 'Alice' });
    assert.deepEqual(await ask(cookieOf(db, bossId)), { admin: true, adminSource: 'env' });
    assert.deepEqual(await ask(cookieOf(db, dbAdminId)), { admin: true, adminSource: 'db' });
    assert.deepEqual(await ask(cookieOf(db, regularId)), { admin: false, adminSource: null });
  } finally {
    await new Promise((r) => (srv.closeAllConnections(), srv.close(r)));
    db.close();
    tmp.cleanup();
  }

  await withServerApp(async ({ db: appDb, call }) => {
    const boss = cookieOf(appDb, addUser(appDb, { providerId: 'boss', displayName: 'Boss' }));
    const dbAdmin = cookieOf(appDb, addUser(appDb, { providerId: 'mod', displayName: 'Mod', isAdmin: 1 }));
    const alice = cookieOf(appDb, addUser(appDb, { providerId: 'alice', displayName: 'Alice' }));

    for (const [m, p, b] of [
      ['GET', '/api/admin/users'],
      ['POST', '/api/admin/users/1/revoke-sessions'],
      ['PATCH', '/api/admin/users/1', { banned: true }],
      ['DELETE', '/api/admin/users/1'],
      ['GET', '/api/admin/kits'],
      ['POST', '/api/admin/kits', { title: 'Test' }],
      ['PATCH', '/api/admin/kits/1', { title: 'X' }],
      ['DELETE', '/api/admin/kits/1'],
      ['PUT', '/api/admin/kits/1/photo', PNG],
      ['DELETE', '/api/admin/kits/1/photo'],
      ['GET', '/api/admin/copies'],
      ['DELETE', '/api/admin/copies/1'],
      ['GET', '/api/admin/user-photos'],
      ['GET', '/api/admin/user-photos/1/1'],
      ['DELETE', '/api/admin/user-photos/1/1'],
    ]) {
      assert.equal((await call(null, m, p, b)).status, 401, `anon ${m} ${p}`);
      assert.equal((await call(alice, m, p, b)).status, 403, `user ${m} ${p}`);
    }
    assert.equal((await call(boss, 'GET', '/api/admin/users')).status, 200);
    assert.equal((await call(dbAdmin, 'GET', '/api/admin/users')).status, 200);
  });
});

test('utilisateurs : liste, compteurs, révocation sessions, promotion/rétrogradation, auto-protection et ADMIN_IDS', () =>
  withServerApp(async ({ db, dir, call }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Chef' });
    const aliceId = addUser(db, { provider: 'discord', providerId: 'secret-discord-99', displayName: 'Alice' });
    const bobId = addUser(db, { providerId: 'bob-secret', displayName: 'Bob' });
    const kitId = addKit(db, 1, 'RX-78-2');

    const bossCookie = cookieOf(db, bossId);
    const aliceCookie1 = cookieOf(db, aliceId);
    const aliceCookie2 = cookieOf(db, aliceId);
    // Session expirée ne doit pas compter dans sessionsCount
    createSession(db, aliceId, Date.now() - 40 * 24 * 3600 * 1000);
    db.prepare("INSERT INTO copies (kit_id, status, created_at, user_id) VALUES (?, 'possede', '2026-01-01', ?)").run(kitId, aliceId);
    saveUserPhoto({ db, dataDir: dir, userId: aliceId, kitId, bytes: PNG });

    const list = await call(bossCookie, 'GET', '/api/admin/users');
    assert.equal(list.status, 200);
    assert.ok(!list.text.includes('secret-discord-99') && !list.text.includes('bob-secret'));
    const aliceRow = list.body.users.find((u) => u.id === aliceId);
    assert.deepEqual(
      {
        provider: aliceRow.provider,
        displayName: aliceRow.displayName,
        admin: aliceRow.admin,
        adminSource: aliceRow.adminSource,
        bannedAt: aliceRow.bannedAt,
        copiesCount: aliceRow.copiesCount,
        photosCount: aliceRow.photosCount,
        sessionsCount: aliceRow.sessionsCount,
      },
      {
        provider: 'discord',
        displayName: 'Alice',
        admin: false,
        adminSource: null,
        bannedAt: null,
        copiesCount: 1,
        photosCount: 1,
        sessionsCount: 2,
      },
    );
    const bossRow = list.body.users.find((u) => u.id === bossId);
    assert.equal(bossRow.admin, true);
    assert.equal(bossRow.adminSource, 'env');

    // Révocation de sessions (supprime actives + expirées)
    const rev = await call(bossCookie, 'POST', `/api/admin/users/${aliceId}/revoke-sessions`);
    assert.equal(rev.status, 200);
    assert.equal(rev.body.revoked, 3);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').get(aliceId).n, 0);
    assert.equal(readSession(db, { headers: { cookie: aliceCookie1 } }), null);
    assert.equal(readSession(db, { headers: { cookie: aliceCookie2 } }), null);
    assert.equal((await call(bossCookie, 'POST', '/api/admin/users/99999/revoke-sessions')).status, 404);

    // Promotion admin DB -> accès admin immédiat
    const bobCookie = cookieOf(db, bobId);
    const promo = await call(bossCookie, 'PATCH', `/api/admin/users/${bobId}`, { admin: true });
    assert.equal(promo.status, 200);
    assert.equal(promo.body.admin, true);
    assert.equal(promo.body.adminSource, 'db');
    assert.equal((await call(bobCookie, 'GET', '/api/admin/users')).status, 200);

    // Auto-protection (409)
    assert.equal((await call(bobCookie, 'PATCH', `/api/admin/users/${bobId}`, { banned: true })).status, 409);
    assert.equal((await call(bobCookie, 'PATCH', `/api/admin/users/${bobId}`, { admin: false })).status, 409);
    assert.equal((await call(bobCookie, 'DELETE', `/api/admin/users/${bobId}`)).status, 409);
    assert.equal((await call(bossCookie, 'PATCH', `/api/admin/users/${bossId}`, { banned: true })).status, 409);
    assert.equal((await call(bossCookie, 'DELETE', `/api/admin/users/${bossId}`)).status, 409);

    // Protection ADMIN_IDS (403) : aucune mutation admin ou banned autorisée
    assert.equal((await call(bobCookie, 'PATCH', `/api/admin/users/${bossId}`, { banned: true })).status, 403);
    assert.equal((await call(bobCookie, 'PATCH', `/api/admin/users/${bossId}`, { banned: false })).status, 403);
    assert.equal((await call(bobCookie, 'PATCH', `/api/admin/users/${bossId}`, { admin: false })).status, 403);
    assert.equal((await call(bobCookie, 'PATCH', `/api/admin/users/${bossId}`, { admin: true })).status, 403);
    assert.equal(db.prepare('SELECT is_admin FROM users WHERE id = ?').get(bossId).is_admin, 0);
    assert.equal((await call(bossCookie, 'PATCH', `/api/admin/users/${bossId}`, { admin: true })).status, 403);
    assert.equal(db.prepare('SELECT is_admin FROM users WHERE id = ?').get(bossId).is_admin, 0);
    assert.equal((await call(bobCookie, 'DELETE', `/api/admin/users/${bossId}`)).status, 403);

    // Rétrogradation admin DB -> perd l'accès admin
    const demote = await call(bossCookie, 'PATCH', `/api/admin/users/${bobId}`, { admin: false });
    assert.equal(demote.status, 200);
    assert.equal(demote.body.admin, false);
    assert.equal(demote.body.adminSource, null);
    assert.equal((await call(bobCookie, 'GET', '/api/admin/users')).status, 403);

    // Validations 404 / 400
    assert.equal((await call(bossCookie, 'PATCH', '/api/admin/users/99999', { banned: true })).status, 404);
    assert.equal((await call(bossCookie, 'PATCH', `/api/admin/users/${bobId}`, {})).status, 400);
    assert.equal((await call(bossCookie, 'PATCH', `/api/admin/users/${bobId}`, { banned: 'yes' })).status, 400);
  }));

test('bannissement : invalide sessions, readSession supprime une session résiduelle, callback OAuth renvoie 403', async () => {
  const tmp = tmpDataDir();
  const db = openDb(tmp.dir);
  const jwt = (payload) =>
    `h.${Buffer.from(JSON.stringify({ aud: 'gid', iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 3600, ...payload })).toString('base64url')}.s`;
  const fakeFetch = async () => new Response(JSON.stringify({ id_token: jwt({ sub: 'alice-sub', name: 'Alice' }) }), { status: 200, headers: { 'content-type': 'application/json' } });

  const router = createRouter({ auth: { config: serverConfig, db } });
  registerAuth(router, { db, authConfig: serverConfig, fetch: fakeFetch });
  const { default: adminRoutes } = await import('../../src/admin/routes.js');
  adminRoutes(router, { db, dataDir: tmp.dir, authConfig: serverConfig });
  const srv = createHttpServer((req, res) => router.handle(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));

  const call = (method, path, { cookie, body } = {}) =>
    new Promise((resolve, reject) => {
      const headers = { host: PUBLIC, ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
      const req = request({ host: '127.0.0.1', port: srv.address().port, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end(body !== undefined ? JSON.stringify(body) : undefined);
    });

  const oauthLogin = async () => {
    const start = await call('GET', '/auth/google/start');
    const state = new URL(start.headers.location).searchParams.get('state');
    const oauthCookie = [start.headers['set-cookie']].flat()[0].split(';')[0];
    return call('GET', `/auth/google/callback?code=c1&state=${encodeURIComponent(state)}`, { cookie: oauthCookie });
  };

  try {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const bossCookie = cookieOf(db, bossId);

    // 1. Alice se connecte normalement
    const okLogin = await oauthLogin();
    assert.equal(okLogin.status, 302);
    const aliceId = db.prepare("SELECT id FROM users WHERE provider_id = 'alice-sub'").get().id;
    const aliceCookie = okLogin.headers['set-cookie'].find((c) => c.startsWith('gunpla_session=')).split(';')[0];
    assert.ok(readSession(db, { headers: { cookie: aliceCookie } }));

    // 2. L'admin bannit Alice -> sessions supprimées
    const ban = await call('PATCH', `/api/admin/users/${aliceId}`, { cookie: bossCookie, body: { banned: true } });
    assert.equal(ban.status, 200);
    const bannedUser = JSON.parse(ban.text);
    assert.ok(bannedUser.bannedAt);
    assert.equal(bannedUser.sessionsCount, 0);
    assert.equal(readSession(db, { headers: { cookie: aliceCookie } }), null);

    // 3. Même si une session résiduelle existe en base, readSession la supprime et renvoie null
    const staleCookie = cookieOf(db, aliceId);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').get(aliceId).n, 1);
    assert.equal(readSession(db, { headers: { cookie: staleCookie } }), null);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').get(aliceId).n, 0);

    // 4. OAuth callback refuse la connexion (403 HTML clair, aucune session créée)
    const blocked = await oauthLogin();
    assert.equal(blocked.status, 403);
    assert.match(blocked.headers['content-type'], /text\/html/);
    assert.match(blocked.text, /Compte suspendu par un administrateur\./);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').get(aliceId).n, 0);

    // 5. Débannissement -> connexion de nouveau autorisée
    const unban = await call('PATCH', `/api/admin/users/${aliceId}`, { cookie: bossCookie, body: { banned: false } });
    assert.equal(unban.status, 200);
    assert.equal(JSON.parse(unban.text).bannedAt, null);
    const resumed = await oauthLogin();
    assert.equal(resumed.status, 302);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').get(aliceId).n, 1);
  } finally {
    await new Promise((r) => (srv.closeAllConnections(), srv.close(r)));
    db.close();
    tmp.cleanup();
  }
});

test('DELETE /api/admin/users/:id : supprime copies, sessions, kit_reads, user_photos et fichiers disque', () =>
  withServerApp(async ({ db, dir, call }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const aliceId = addUser(db, { providerId: 'alice', displayName: 'Alice' });
    const bobId = addUser(db, { providerId: 'bob', displayName: 'Bob' });
    const kit1 = addKit(db, 1);
    const kit2 = addKit(db, 2);

    const bossCookie = cookieOf(db, bossId);
    createSession(db, aliceId);
    db.prepare("INSERT INTO copies (kit_id, status, created_at, user_id) VALUES (?, 'possede', '2026-01-01', ?)").run(kit1, aliceId);
    db.prepare("INSERT INTO copies (kit_id, status, created_at, user_id) VALUES (?, 'souhaite', '2026-01-01', ?)").run(kit1, bobId);
    db.prepare("INSERT INTO kit_reads (user_id, kit_id, read_at) VALUES (?, ?, '2026-01-01')").run(aliceId, kit1);
    const p1 = saveUserPhoto({ db, dataDir: dir, userId: aliceId, kitId: kit1, bytes: PNG });
    const p2 = saveUserPhoto({ db, dataDir: dir, userId: aliceId, kitId: kit2, bytes: JPG });
    const pBob = saveUserPhoto({ db, dataDir: dir, userId: bobId, kitId: kit1, bytes: PNG });

    assert.ok(existsSync(join(photosDir(dir), p1.file)));
    assert.ok(existsSync(join(photosDir(dir), p2.file)));
    assert.ok(existsSync(join(photosDir(dir), pBob.file)));

    const del = await call(bossCookie, 'DELETE', `/api/admin/users/${aliceId}`);
    assert.equal(del.status, 204);
    assert.equal(db.prepare('SELECT 1 FROM users WHERE id = ?').get(aliceId), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').get(aliceId).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM copies WHERE user_id = ?').get(aliceId).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_reads WHERE user_id = ?').get(aliceId).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM user_photos WHERE user_id = ?').get(aliceId).n, 0);
    assert.ok(!existsSync(join(photosDir(dir), p1.file)));
    assert.ok(!existsSync(join(photosDir(dir), p2.file)));
    // Bob intact
    assert.equal(db.prepare('SELECT COUNT(*) n FROM copies WHERE user_id = ?').get(bobId).n, 1);
    assert.ok(existsSync(join(photosDir(dir), pBob.file)));
    assert.equal((await call(bossCookie, 'DELETE', `/api/admin/users/${aliceId}`)).status, 404);
  }));

test('catalogue admin : liste filtrée/paginée, CRUD manuel, protection 409 copies, photos officielles', () =>
  withServerApp(async ({ db, dir, call }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const aliceId = addUser(db, { providerId: 'alice', displayName: 'Alice' });
    const bossCookie = cookieOf(db, bossId);

    const k1 = addKit(db, 1, 'Gundam Aerial');
    const k2 = addKit(db, 2, 'Zaku II Masqué');
    db.prepare('UPDATE kits SET hidden = 1, removed = 1 WHERE id = ?').run(k2);
    db.prepare("INSERT INTO copies (kit_id, status, created_at, user_id) VALUES (?, 'possede', '2026-01-01', ?)").run(k1, aliceId);

    // Liste + filtres + pagination
    const all = await call(bossCookie, 'GET', '/api/admin/kits?limit=1&page=1');
    assert.equal(all.status, 200);
    assert.equal(all.body.total, 2);
    assert.equal(all.body.page, 1);
    assert.equal(all.body.limit, 1);
    assert.equal(all.body.kits.length, 1);

    const onlyHidden = await call(bossCookie, 'GET', '/api/admin/kits?hidden=1&removed=1');
    assert.equal(onlyHidden.body.total, 1);
    assert.equal(onlyHidden.body.kits[0].id, k2);

    const search = await call(bossCookie, 'GET', '/api/admin/kits?q=Aerial');
    assert.equal(search.body.total, 1);
    assert.equal(search.body.kits[0].copiesCount, 1);

    // Création manuelle
    assert.equal((await call(bossCookie, 'POST', '/api/admin/kits', { title: '   ' })).status, 400);
    assert.equal((await call(bossCookie, 'POST', '/api/admin/kits', { title: 'Bad', release_date: '2026-99-99' })).status, 400);
    assert.equal((await call(bossCookie, 'POST', '/api/admin/kits', { title: 'Bad', price_cents: -5 })).status, 400);

    const created = await call(bossCookie, 'POST', '/api/admin/kits', {
      title: 'Nu Gundam Ver.Ka',
      grade: 'MG',
      scale: '1/100',
      series: 'Char’s Counterattack',
      franchise: 'Gundam',
      shelf: 'Gunpla 1/100',
      release_date: '2026-06-15',
      price_cents: 6990,
      hidden: false,
    });
    assert.equal(created.status, 201);
    assert.match(created.body.source_id, /^manual:[0-9a-f-]{36}$/);
    assert.equal(created.body.raw_title, 'Nu Gundam Ver.Ka');
    assert.equal(created.body.manualOverride, true);
    assert.equal(created.body.price_cents, 6990);
    assert.equal(created.body.price_state, 'priced');
    assert.equal(created.body.imported_at, null);
    assert.equal(created.body.hidden, 0);
    const manualId = created.body.id;

    // Edition PATCH -> met manual_override = 1
    const patched = await call(bossCookie, 'PATCH', `/api/admin/kits/${k1}`, {
      title: 'Gundam Aerial Rebuild',
      price_cents: 2490,
      hidden: true,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.title, 'Gundam Aerial Rebuild');
    assert.equal(patched.body.price_cents, 2490);
    assert.equal(patched.body.hidden, 1);
    assert.equal(patched.body.manualOverride, true);
    assert.equal((await call(bossCookie, 'PATCH', '/api/admin/kits/99999', { title: 'X' })).status, 404);

    // Photo officielle : upload PNG, remplace legacy kind=user, remplace par JPG (nettoie .png), DELETE
    savePhoto({ db, dataDir: dir, kitId: manualId, bytes: PNG, kind: 'user' });
    const upPng = await call(bossCookie, 'PUT', `/api/admin/kits/${manualId}/photo`, PNG);
    assert.equal(upPng.status, 200);
    assert.equal(upPng.body.kind, 'auto');
    assert.equal(upPng.body.uncertain, 0);
    assert.ok(existsSync(join(photosDir(dir), `${manualId}.png`)));
    assert.equal((await call(null, 'GET', `/photos/${manualId}`)).status, 200);

    const upJpg = await call(bossCookie, 'PUT', `/api/admin/kits/${manualId}/photo`, JPG);
    assert.equal(upJpg.status, 200);
    assert.equal(upJpg.body.file, `${manualId}.jpg`);
    assert.ok(existsSync(join(photosDir(dir), `${manualId}.jpg`)));
    assert.ok(!existsSync(join(photosDir(dir), `${manualId}.png`)));
    assert.equal((await call(bossCookie, 'PUT', `/api/admin/kits/${manualId}/photo`, Buffer.from('not-an-image'))).status, 400);

    const delPhoto = await call(bossCookie, 'DELETE', `/api/admin/kits/${manualId}/photo`);
    assert.equal(delPhoto.status, 204);
    assert.ok(!existsSync(join(photosDir(dir), `${manualId}.jpg`)));
    assert.equal(db.prepare('SELECT 1 FROM photos WHERE kit_id = ?').get(manualId), undefined);

    // Suppression kit : 409 si exemplaire présent, 204 sinon (nettoie photos/links/refusals/reads)
    const blockedDel = await call(bossCookie, 'DELETE', `/api/admin/kits/${k1}`);
    assert.equal(blockedDel.status, 409);
    assert.match(blockedDel.body.error, /masquez-le/i);
    assert.ok(db.prepare('SELECT 1 FROM kits WHERE id = ?').get(k1));

    await call(bossCookie, 'PUT', `/api/admin/kits/${manualId}/photo`, PNG);
    const upUser = saveUserPhoto({ db, dataDir: dir, userId: aliceId, kitId: manualId, bytes: JPG });
    db.prepare("INSERT INTO photo_refusals (kit_id, provider, reason, rules_version, title_key, refused_at) VALUES (?, 'hlj', 'no', 1, 'k', '2026-01-01')").run(manualId);
    db.prepare("INSERT INTO kit_reads (user_id, kit_id, read_at) VALUES (?, ?, '2026-01-01')").run(aliceId, manualId);

    const okDel = await call(bossCookie, 'DELETE', `/api/admin/kits/${manualId}`);
    assert.equal(okDel.status, 204);
    assert.equal(db.prepare('SELECT 1 FROM kits WHERE id = ?').get(manualId), undefined);
    assert.equal(db.prepare('SELECT 1 FROM photos WHERE kit_id = ?').get(manualId), undefined);
    assert.equal(db.prepare('SELECT 1 FROM photo_refusals WHERE kit_id = ?').get(manualId), undefined);
    assert.equal(db.prepare('SELECT 1 FROM kit_reads WHERE kit_id = ?').get(manualId), undefined);
    assert.ok(!existsSync(join(photosDir(dir), `${manualId}.png`)));
    assert.ok(!existsSync(join(photosDir(dir), upUser.file)));
    assert.equal((await call(bossCookie, 'DELETE', `/api/admin/kits/${manualId}`)).status, 404);
  }));

test('import Canal BD : manual_override = 1 protège kits manuels et kits édités/masqués', () =>
  withServerApp(async ({ db, call }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const bossCookie = cookieOf(db, bossId);

    // 1. Premier import Canal BD
    await importMaquettes({ db, fetch: fakeSite().fetch, delayMs: 0 });
    const fazz = db.prepare("SELECT * FROM kits WHERE source_id = '1327128'").get();
    assert.ok(fazz);

    // 2. L'admin modifie et masque FAZZ + crée un kit manuel hors rayon Canal BD
    await call(bossCookie, 'PATCH', `/api/admin/kits/${fazz.id}`, {
      title: 'FAZZ Edition Custom',
      grade: 'MGEX',
      hidden: true,
    });
    const manual = (
      await call(bossCookie, 'POST', '/api/admin/kits', {
        title: 'PG Unleashed Custom',
        grade: 'PG',
        franchise: 'Gundam',
        shelf: 'Hors Canal BD',
        hidden: false,
      })
    ).body;
    // Simuler une ancienne date d'import sur le kit manuel
    db.prepare("UPDATE kits SET imported_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(manual.id);

    // 3. Relance de l'import Canal BD + applyScope
    await importMaquettes({ db, fetch: fakeSite().fetch, delayMs: 0 });
    applyScope(db, new Date().toISOString());

    const fazzAfter = db.prepare('SELECT * FROM kits WHERE id = ?').get(fazz.id);
    assert.equal(fazzAfter.title, 'FAZZ Edition Custom');
    assert.equal(fazzAfter.grade, 'MGEX');
    assert.equal(fazzAfter.hidden, 1);
    assert.equal(fazzAfter.manual_override, 1);

    const manualAfter = db.prepare('SELECT * FROM kits WHERE id = ?').get(manual.id);
    assert.equal(manualAfter.title, 'PG Unleashed Custom');
    assert.equal(manualAfter.hidden, 0);
    assert.equal(manualAfter.removed, 0);
  }));

test('modération collections : lecture filtrée et suppression exemplaires & photos perso (+ fichier disque)', () =>
  withServerApp(async ({ db, dir, call }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const aliceId = addUser(db, { providerId: 'alice', displayName: 'Alice' });
    const bobId = addUser(db, { providerId: 'bob', displayName: 'Bob' });
    const bossCookie = cookieOf(db, bossId);

    const k1 = addKit(db, 1, 'Gundam Exia');
    const k2 = addKit(db, 2, 'Sazabi Ver.Ka');
    const c1 = Number(
      db.prepare("INSERT INTO copies (kit_id, status, notes, price_cents, created_at, user_id) VALUES (?, 'possede', 'Peinture OK', 3500, '2026-01-01', ?)").run(k1, aliceId).lastInsertRowid,
    );
    const c2 = Number(
      db.prepare("INSERT INTO copies (kit_id, status, notes, created_at, user_id) VALUES (?, 'souhaite', 'Pour Noël', '2026-01-02', ?)").run(k2, bobId).lastInsertRowid,
    );
    const pAlice = saveUserPhoto({ db, dataDir: dir, userId: aliceId, kitId: k1, bytes: PNG });
    const pBob = saveUserPhoto({ db, dataDir: dir, userId: bobId, kitId: k2, bytes: JPG });

    // GET /api/admin/copies avec filtres
    const allCopies = await call(bossCookie, 'GET', '/api/admin/copies');
    assert.equal(allCopies.status, 200);
    assert.equal(allCopies.body.total, 2);

    const byUser = await call(bossCookie, 'GET', `/api/admin/copies?userId=${aliceId}&status=possede&q=Peinture`);
    assert.equal(byUser.status, 200);
    assert.equal(byUser.body.total, 1);
    assert.equal(byUser.body.copies[0].id, c1);
    assert.equal(byUser.body.copies[0].userDisplayName, 'Alice');
    assert.equal(byUser.body.copies[0].kitTitle, 'Gundam Exia');
    assert.equal((await call(bossCookie, 'GET', '/api/admin/copies?status=invalide')).status, 400);

    // DELETE /api/admin/copies/:id
    assert.equal((await call(bossCookie, 'DELETE', `/api/admin/copies/${c2}`)).status, 204);
    assert.equal((await call(bossCookie, 'DELETE', `/api/admin/copies/${c2}`)).status, 404);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM copies').get().n, 1);

    // GET /api/admin/user-photos + streaming + DELETE
    const photos = await call(bossCookie, 'GET', '/api/admin/user-photos');
    assert.equal(photos.status, 200);
    assert.equal(photos.body.photos.length, 2);
    const alicePhotos = await call(bossCookie, 'GET', `/api/admin/user-photos?userId=${aliceId}`);
    assert.equal(alicePhotos.body.photos.length, 1);
    assert.equal(alicePhotos.body.photos[0].url, `/api/admin/user-photos/${aliceId}/${k1}`);

    const img = await call(bossCookie, 'GET', `/api/admin/user-photos/${aliceId}/${k1}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers['content-type'], 'image/png');
    assert.equal(img.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(img.raw, PNG);

    assert.equal((await call(bossCookie, 'DELETE', `/api/admin/user-photos/${aliceId}/${k1}`)).status, 204);
    assert.ok(!existsSync(join(photosDir(dir), pAlice.file)));
    assert.ok(existsSync(join(photosDir(dir), pBob.file)));
    assert.equal((await call(bossCookie, 'GET', `/api/admin/user-photos/${aliceId}/${k1}`)).status, 404);
    assert.equal((await call(bossCookie, 'DELETE', `/api/admin/user-photos/${aliceId}/${k1}`)).status, 404);
  }));

test('migration au redémarrage : un kit manuel (franchise null, series Custom) est préservé par openDb()', () => {
  const tmp = tmpDataDir();
  try {
    let db = openDb(tmp.dir);
    const kitId = Number(
      db
        .prepare(
          `INSERT INTO kits (source_id, raw_title, title, series, franchise, manual_override)
           VALUES ('manual:test-1', 'Gundam RX-78-2 Custom', 'Gundam RX-78-2 Custom', 'Custom', NULL, 1)`,
        )
        .run().lastInsertRowid,
    );
    db.close();

    db = openDb(tmp.dir);
    const row = db.prepare('SELECT franchise, series, manual_override FROM kits WHERE id = ?').get(kitId);
    assert.equal(row.franchise, null);
    assert.equal(row.series, 'Custom');
    assert.equal(row.manual_override, 1);
    db.close();
  } finally {
    tmp.cleanup();
  }
});

test('relevé de prix : manual_override = 1 exclut le kit du rafraîchissement des prix', async () => {
  const tmp = tmpDataDir();
  const db = openDb(tmp.dir);
  try {
    const kAuto = Number(
      db
        .prepare(
          `INSERT INTO kits (source_id, raw_title, title, release_date, source_url, hidden, manual_override)
           VALUES ('1327128', 'Kit Auto', 'Kit Auto', '2026-01-01', 'https://www.canalbd.net/articles/1327128', 0, 0)`,
        )
        .run().lastInsertRowid,
    );
    const kManual = Number(
      db
        .prepare(
          `INSERT INTO kits (source_id, raw_title, title, release_date, source_url, hidden, price_cents, price_source, price_state, manual_override)
           VALUES ('1327129', 'Kit Manuel', 'Kit Manuel', '2026-01-01', 'https://www.canalbd.net/articles/1327129', 0, 5500, 'manual', 'priced', 1)`,
        )
        .run().lastInsertRowid,
    );

    const requestedUrls = [];
    const fakeFetch = async (url) => {
      requestedUrls.push(String(url));
      return new Response('<div class="product-offers"><div class="product-offer-price"><span class="product-offer-price-value">29,90 €</span></div></div>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    const jobs = {};
    pricesRoutes(createRouter(), { db, fetch: fakeFetch, delayMs: 0, jobs });
    await jobs.prices();

    assert.equal(requestedUrls.length, 1);
    assert.ok(requestedUrls[0].includes('1327128'));
    assert.ok(!requestedUrls.some((u) => u.includes('1327129')));

    const manualAfter = db.prepare('SELECT price_cents, price_source, price_state FROM kits WHERE id = ?').get(kManual);
    assert.deepEqual({ ...manualAfter }, { price_cents: 5500, price_source: 'manual', price_state: 'priced' });
    const autoAfter = db.prepare('SELECT price_cents, price_source, price_state, price_checked_at FROM kits WHERE id = ?').get(kAuto);
    assert.equal(autoAfter.price_cents, 2990);
    assert.equal(autoAfter.price_source, 'canalbd');
    assert.equal(autoAfter.price_state, 'priced');
    assert.ok(autoAfter.price_checked_at);
  } finally {
    db.close();
    tmp.cleanup();
  }
});
