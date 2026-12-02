import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request, createServer } from 'node:http';
import { openDb } from '../../src/db/index.js';
import { createRouter } from '../../src/routes/index.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { SESSION_MS, createSession, destroySession, readSession } from '../../src/auth/session.js';
import { requireAdmin, requireUser } from '../../src/auth/guard.js';
import { addKit, tmpDataDir } from '../helpers/index.js';

const PUBLIC = 'gunpla.example.org';
const serverConfig = loadAuthConfig({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', PUBLIC_URL: `https://${PUBLIC}`, ADMIN_IDS: 'google:boss' });

function addUser(db, provider, providerId, name = 'Nom') {
  return Number(db.prepare("INSERT INTO users (provider, provider_id, display_name, created_at) VALUES (?, ?, ?, '2026-01-01')").run(provider, providerId, name).lastInsertRowid);
}
const cookieValue = (setCookie) => setCookie.split(';')[0];

// Petit serveur autour du routeur : /whoami renvoie req.user, /need-user et /need-admin passent par les gardes.
async function startRouter(db, config) {
  const router = createRouter(config ? { auth: { config, db } } : {});
  router.add('GET', '/whoami', (req) => ({ user: req.user ?? null }));
  router.add('GET', '/need-user', (req) => (requireUser(req), { ok: true }));
  router.add('GET', '/need-admin', (req) => (requireAdmin(req), { ok: true }));
  const server = createServer((req, res) => router.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : undefined }));
      });
      req.on('error', reject);
      req.end();
    });
  return { call, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}

async function withDb(fn) {
  const tmp = tmpDataDir();
  const db = openDb(tmp.dir);
  try {
    await fn(db, tmp);
  } finally {
    db.close();
    tmp.cleanup();
  }
}

test('session : cookie HttpOnly/Secure/SameSite=Lax, 30 jours, seul le hash du jeton est en base', () =>
  withDb((db) => {
    const uid = addUser(db, 'google', 'g1');
    const now = Date.UTC(2026, 10, 26);
    const { cookie, expiresAt } = createSession(db, uid, now);
    for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=2592000']) assert.ok(cookie.includes(attr), attr);
    assert.equal(expiresAt, now + 30 * 24 * 3600 * 1000);
    assert.equal(SESSION_MS, 30 * 24 * 3600 * 1000);
    const token = cookieValue(cookie).split('=')[1];
    assert.ok(token.length >= 43);
    const rows = db.prepare('SELECT * FROM sessions').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, uid);
    assert.notEqual(rows[0].id_hash, token);
    assert.ok(!JSON.stringify(rows).includes(token));
  }));

test('session : valide, puis ignorée une fois expirée ; les expirées sont nettoyées à la création suivante', () =>
  withDb((db) => {
    const uid = addUser(db, 'google', 'g1', 'Alice');
    const t0 = Date.UTC(2026, 10, 26);
    const { cookie } = createSession(db, uid, t0);
    const req = { headers: { cookie: cookieValue(cookie) } };
    assert.equal(readSession(db, req, t0 + 1000).displayName, 'Alice');
    assert.equal(readSession(db, req, t0 + SESSION_MS - 1).id, uid);
    assert.equal(readSession(db, req, t0 + SESSION_MS), null);
    assert.equal(readSession(db, { headers: { cookie: 'gunpla_session=inconnu' } }, t0), null);
    assert.equal(readSession(db, { headers: {} }, t0), null);
    createSession(db, uid, t0 + SESSION_MS + 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 1);
  }));

test('mode local : utilisateur implicite administrateur, jamais de 401, aucun cookie posé', () =>
  withDb(async (db) => {
    for (const config of [undefined, loadAuthConfig({})]) {
      const app = await startRouter(db, config);
      try {
        const who = await app.call('GET', '/whoami');
        assert.deepEqual(who.body.user, { id: 0, admin: true, local: true });
        assert.equal((await app.call('GET', '/need-user')).status, 200);
        assert.equal((await app.call('GET', '/need-admin')).status, 200);
        assert.equal(who.headers['set-cookie'], undefined);
        assert.equal((await app.call('GET', '/whoami', { host: PUBLIC })).status, 403); // LOCAL_HOSTS + port d'écoute inchangés
        const out = await app.call('POST', '/auth/logout');
        assert.equal(out.status, 204);
      } finally {
        await app.close();
      }
    }
  }));

test('mode serveur : anonyme = req.user null, gardes 401 puis 403 puis admin OK', () =>
  withDb(async (db) => {
    const alice = addUser(db, 'discord', 'd1', 'Alice');
    const boss = addUser(db, 'google', 'boss', 'Boss');
    const app = await startRouter(db, serverConfig);
    try {
      const h = { host: PUBLIC };
      assert.equal((await app.call('GET', '/whoami', h)).body.user, null);
      assert.equal((await app.call('GET', '/need-user', h)).status, 401);
      assert.equal((await app.call('GET', '/need-admin', h)).status, 401);
      assert.equal((await app.call('GET', '/whoami', { ...h, cookie: 'gunpla_session=faux' })).body.user, null);

      const a = cookieValue(createSession(db, alice).cookie);
      const who = await app.call('GET', '/whoami', { ...h, cookie: a });
      assert.deepEqual(who.body.user, { id: alice, displayName: 'Alice', admin: false });
      assert.equal((await app.call('GET', '/need-user', { ...h, cookie: a })).status, 200);
      assert.equal((await app.call('GET', '/need-admin', { ...h, cookie: a })).status, 403);

      const b = cookieValue(createSession(db, boss).cookie);
      assert.equal((await app.call('GET', '/need-admin', { ...h, cookie: b })).status, 200);
      assert.equal((await app.call('GET', '/whoami', { ...h, cookie: b })).body.user.admin, true);
    } finally {
      await app.close();
    }
  }));

test('mode serveur : hôte public exigé (port d\'écoute ignoré), Origin complète et Sec-Fetch-Site vérifiées', () =>
  withDb(async (db) => {
    const app = await startRouter(db, serverConfig);
    try {
      assert.equal((await app.call('GET', '/whoami', { host: PUBLIC })).status, 200);
      assert.equal((await app.call('GET', '/whoami', { host: PUBLIC, 'sec-fetch-site': 'cross-site' })).status, 200);
      assert.equal((await app.call('GET', '/whoami', { host: 'evil.example' })).status, 403);
      assert.equal((await app.call('GET', '/whoami', { host: `localhost:${0}` })).status, 403);
      assert.equal((await app.call('POST', '/auth/logout', { host: PUBLIC, origin: 'https://evil.example' })).status, 403);
      assert.equal((await app.call('POST', '/auth/logout', { host: PUBLIC, origin: `http://${PUBLIC}` })).status, 403);
      assert.equal((await app.call('POST', '/auth/logout', { host: PUBLIC, 'sec-fetch-site': 'cross-site' })).status, 403);
      assert.equal((await app.call('POST', '/auth/logout', { host: PUBLIC, 'sec-fetch-site': 'same-origin' })).status, 204);
      assert.equal((await app.call('POST', '/auth/logout', { host: PUBLIC, origin: `https://${PUBLIC}` })).status, 204);
    } finally {
      await app.close();
    }
  }));

test('déconnexion : POST /auth/logout invalide la session et expire le cookie', () =>
  withDb(async (db) => {
    const uid = addUser(db, 'google', 'g1');
    const app = await startRouter(db, serverConfig);
    try {
      const cookie = cookieValue(createSession(db, uid).cookie);
      const h = { host: PUBLIC, cookie };
      assert.ok((await app.call('GET', '/whoami', h)).body.user);
      const out = await app.call('POST', '/auth/logout', h);
      assert.equal(out.status, 204);
      assert.match(out.headers['set-cookie'][0], /Max-Age=0/);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0);
      assert.equal((await app.call('GET', '/whoami', h)).body.user, null); // l'ancien cookie ne rouvre rien
      assert.equal((await app.call('GET', '/need-user', h)).status, 401);
    } finally {
      await app.close();
    }
  }));

test('destroySession : sans cookie, ne casse rien', () =>
  withDb((db) => {
    const headers = {};
    destroySession(db, { headers: {} }, { setHeader: (k, v) => (headers[k] = v) });
    assert.match(headers['set-cookie'], /Max-Age=0/);
  }));

test('base locale existante : migrée sans perte, copies conservées avec user_id NULL, rouverte sans rien changer', () => {
  const tmp = tmpDataDir();
  try {
    // Base "d'avant les comptes" : on retire ce que #54 ajoute.
    let db = openDb(tmp.dir);
    const kitId = addKit(db);
    db.prepare("INSERT INTO copies (kit_id, status, notes, created_at) VALUES (?, 'possede', 'ancienne', '2026-01-01')").run(kitId);
    db.exec('ALTER TABLE copies DROP COLUMN user_id; DROP TABLE sessions; DROP TABLE kit_reads; DROP TABLE user_photos; DROP TABLE users');
    db.close();

    for (let i = 0; i < 2; i++) {
      db = openDb(tmp.dir);
      const copies = db.prepare('SELECT kit_id, notes, user_id FROM copies').all();
      assert.deepEqual(copies.map((c) => ({ ...c })), [{ kit_id: kitId, notes: 'ancienne', user_id: null }]);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM kits').get().n, 1);
      for (const t of ['users', 'sessions', 'kit_reads', 'user_photos']) assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0);
      db.close();
    }
  } finally {
    tmp.cleanup();
  }
});

