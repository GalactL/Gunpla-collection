import { test, before, after } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import { addKit, tmpDataDir } from '../helpers/index.js';

const config = loadAuthConfig({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', PUBLIC_URL: 'https://gunpla.example.org', ADMIN_IDS: 'google:boss' });
let tmp, app, kit1, kit2, A, B;

const addUser = (pid) =>
  Number(app.db.prepare("INSERT INTO users (provider, provider_id, display_name, created_at) VALUES ('google', ?, ?, '2026-01-01')").run(pid, pid).lastInsertRowid);
const cookieOf = (uid) => createSession(app.db, uid).cookie.split(';')[0];
// Hôte public exigé en mode serveur : fetch interdit de forcer Host, donc node:http.
const call = (who, method, path, body) =>
  new Promise((resolve, reject) => {
    const headers = { host: 'gunpla.example.org', ...(who && { cookie: who }), ...(body !== undefined && { 'content-type': 'application/json' }) };
    const req = request({ host: '127.0.0.1', port: app.server.address().port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });

before(async () => {
  tmp = tmpDataDir();
  app = createServer({ dataDir: tmp.dir, authConfig: config });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  kit1 = addKit(app.db, 1);
  kit2 = addKit(app.db, 2);
  app.db.prepare("UPDATE kits SET release_date = date('now', 'localtime', '-2 day')").run();
  A = cookieOf(addUser('a'));
  B = cookieOf(addUser('b'));
});
after(async () => {
  await app.close();
  tmp.cleanup();
});

test('copies : anonyme 401 sur les quatre routes', async () => {
  assert.equal((await call(null, 'GET', '/api/copies')).status, 401);
  assert.equal((await call(null, 'POST', '/api/copies', { kitId: kit1, status: 'possede' })).status, 401);
  assert.equal((await call(null, 'PATCH', '/api/copies/1', { notes: 'x' })).status, 401);
  assert.equal((await call(null, 'DELETE', '/api/copies/1')).status, 401);
});

test('copies : A ne voit, ne modifie, ne supprime rien de B (404) ; les lignes user_id NULL sont invisibles', async () => {
  app.db.prepare("INSERT INTO copies (kit_id, status, created_at) VALUES (?, 'possede', '2026-01-01')").run(kit2); // d'avant, sans propriétaire
  const legacy = app.db.prepare('SELECT id FROM copies WHERE user_id IS NULL').get().id;
  const mine = await call(A, 'POST', '/api/copies', { kitId: kit1, status: 'souhaite' });
  assert.equal(mine.status, 201);
  const theirs = await call(B, 'POST', '/api/copies', { kitId: kit1, status: 'monte' });
  assert.ok(app.db.prepare('SELECT user_id FROM copies WHERE id = ?').get(theirs.body.id).user_id > 0);
  assert.deepEqual((await call(A, 'GET', '/api/copies')).body.map((c) => c.id), [mine.body.id]);
  assert.deepEqual((await call(B, 'GET', '/api/copies')).body.map((c) => c.id), [theirs.body.id]);
  for (const id of [theirs.body.id, legacy]) {
    assert.equal((await call(A, 'PATCH', `/api/copies/${id}`, { notes: 'pirate' })).status, 404);
    assert.equal((await call(A, 'DELETE', `/api/copies/${id}`)).status, 404);
  }
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM copies').get().n, 3);
  assert.equal(app.db.prepare('SELECT notes FROM copies WHERE id = ?').get(theirs.body.id).notes, '');
  assert.equal((await call(A, 'PATCH', `/api/copies/${mine.body.id}`, { notes: 'ok' })).status, 200);
  assert.equal((await call(A, 'DELETE', `/api/copies/${mine.body.id}`)).status, 204);
});

test('catalogue : lecture publique pour l’anonyme, tout non lu ; écritures « lu » 401', async () => {
  const r = await call(null, 'GET', '/api/kits');
  assert.equal(r.status, 200);
  assert.equal(r.body.kits.length, 2);
  assert.ok(r.body.kits.every((k) => k.is_new === 1 && k.read_at === null));
  assert.equal((await call(null, 'GET', '/api/kits/facets')).body.news, 2);
  assert.equal((await call(null, 'POST', '/api/kits/read')).status, 401);
  assert.equal((await call(null, 'POST', `/api/kits/${kit1}/read`)).status, 401);
});

test('« lu » propre à chaque utilisateur (kit_reads), kits.read_at intact', async () => {
  const one = await call(A, 'POST', `/api/kits/${kit1}/read`);
  assert.equal(one.status, 200);
  assert.ok(one.body.read_at);
  const seen = async (who) => Object.fromEntries((await call(who, 'GET', '/api/kits')).body.kits.map((k) => [k.id, k.is_new]));
  assert.deepEqual(await seen(A), { [kit1]: 0, [kit2]: 1 });
  assert.deepEqual(await seen(B), { [kit1]: 1, [kit2]: 1 });
  assert.deepEqual(await seen(null), { [kit1]: 1, [kit2]: 1 });
  assert.equal((await call(A, 'GET', '/api/kits/facets')).body.news, 1);
  assert.equal((await call(A, 'GET', '/api/kits?new=1')).body.total, 1);
  assert.equal((await call(B, 'POST', '/api/kits/read')).body.marked, 2);
  assert.equal((await call(A, 'POST', '/api/kits/read')).body.marked, 1);
  assert.equal((await call(A, 'POST', '/api/kits/999999/read')).status, 404);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM kits WHERE read_at IS NOT NULL').get().n, 0);
});

// Pas de test « admin accepté » ici : il lancerait un vrai import / relevé réseau ; le mode local (admin implicite) le couvre.
test('import et relevé de prix : 401 anonyme, 403 non-admin', async () => {
  for (const path of ['/api/import', '/api/prices/refresh']) {
    assert.equal((await call(null, 'POST', path)).status, 401, path);
    assert.equal((await call(A, 'POST', path)).status, 403, path);
  }
});
