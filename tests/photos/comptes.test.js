import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addKit, tmpDataDir } from '../helpers/index.js';
import { openDb } from '../../src/db/index.js';
import { createRouter } from '../../src/routes/index.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import photoRoutes from '../../src/photos/routes.js';
import catalogueRoutes from '../../src/catalogue/routes.js';
import collectionRoutes from '../../src/collection/routes.js';
import webRoutes from '../../src/web/routes.js';

const PUBLIC = 'gunpla.example.org';
const config = loadAuthConfig({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', PUBLIC_URL: `https://${PUBLIC}`, ADMIN_IDS: 'google:boss' });
const PNG = (fill) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, fill)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);

const addUser = (db, pid) => Number(db.prepare("INSERT INTO users (provider, provider_id, display_name, created_at) VALUES ('google', ?, ?, '2026-01-01')").run(pid, pid).lastInsertRowid);

// Serveur en mode comptes : photos + catalogue ; chaque utilisateur a son cookie.
async function app() {
  const tmp = tmpDataDir();
  const db = openDb(tmp.dir);
  const router = createRouter({ auth: { config, db } });
  photoRoutes(router, { db, dataDir: tmp.dir, providers: [] });
  catalogueRoutes(router, { db });
  collectionRoutes(router, { db });
  webRoutes(router, { db });
  const server = createServer((req, res) => router.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const users = {};
  for (const n of ['a', 'b', 'boss']) {
    const id = addUser(db, n);
    users[n] = { id, cookie: createSession(db, id).cookie.split(';')[0] };
  }
  const call = (who, method, path, body) =>
    new Promise((resolve, reject) => {
      const isJson = body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string';
      const headers = { host: PUBLIC, ...(who ? { cookie: users[who].cookie } : {}), ...(isJson ? { 'content-type': 'application/json' } : {}) };
      const r = request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      r.end(isJson ? JSON.stringify(body) : body);
    });
  return { db, dir: tmp.dir, users, call, close: () => (server.closeAllConnections(), server.close(), db.close(), tmp.cleanup()) };
}
const withApp = (fn) => async () => {
  const a = await app();
  try {
    await fn(a);
  } finally {
    a.close();
  }
};
const listKit = async (a, who, id) => JSON.parse((await a.call(who, 'GET', `/api/kits?id=${id}`)).raw).kits[0];

test('envoi : 401 anonyme, fichier u<user>-<kit>, table user_photos, jamais photos', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  assert.equal((await a.call(null, 'PUT', `/api/kits/${kit}/photo`, PNG(1))).status, 401);
  const r = await a.call('a', 'PUT', `/api/kits/${kit}/photo`, PNG(1));
  assert.equal(r.status, 200);
  const file = `u${a.users.a.id}-${kit}.png`;
  assert.ok(existsSync(join(a.dir, 'photos', file)));
  assert.equal(a.db.prepare('SELECT file FROM user_photos WHERE user_id = ? AND kit_id = ?').get(a.users.a.id, kit).file, file);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM photos').get().n, 0);
}));

test('isolation : la photo perso de A est vue par A seul, ni B ni anonyme (GET /photos et liste)', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  a.db.prepare("INSERT INTO photos (kit_id, kind, file, updated_at) VALUES (?, 'auto', ?, '2026-01-01')").run(kit, `${kit}.jpg`);
  mkdirSync(join(a.dir, 'photos'), { recursive: true });
  writeFileSync(join(a.dir, 'photos', `${kit}.jpg`), JPG);
  await a.call('a', 'PUT', `/api/kits/${kit}/photo`, PNG(7));
  const mine = await a.call('a', 'GET', `/photos/${kit}`);
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.raw, PNG(7));
  assert.match(mine.headers['cache-control'], /private/);
  for (const who of ['b', null]) {
    const r = await a.call(who, 'GET', `/photos/${kit}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.raw, JPG, `photo du serveur pour ${who}`);
    assert.equal((await listKit(a, who, kit)).photo_kind, 'auto');
  }
  assert.equal((await listKit(a, 'a', kit)).photo_kind, 'user');
  // le fichier du serveur n'est pas écrasé
  assert.ok(existsSync(join(a.dir, 'photos', `${kit}.jpg`)));
}));

test('sans photo du serveur : A voit la sienne, B et anonyme 404', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  await a.call('a', 'PUT', `/api/kits/${kit}/photo`, PNG(7));
  assert.equal((await a.call('a', 'GET', `/photos/${kit}`)).status, 200);
  assert.equal((await a.call('b', 'GET', `/photos/${kit}`)).status, 404);
  assert.equal((await a.call(null, 'GET', `/photos/${kit}`)).status, 404);
  assert.equal((await listKit(a, 'b', kit)).photo_file, null);
}));

test('quota : plus de 2 Mo refusé, 51e photo refusée, remplacement accepté', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  const big = Buffer.concat([PNG(1), Buffer.alloc(2 * 1024 * 1024)]);
  assert.equal((await a.call('a', 'PUT', `/api/kits/${kit}/photo`, big)).status, 413);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM user_photos').get().n, 0);
  const ids = [kit];
  for (let i = 2; i <= 51; i++) ids.push(addKit(a.db, i));
  for (const id of ids.slice(0, 50)) assert.equal((await a.call('a', 'PUT', `/api/kits/${id}/photo`, PNG(1))).status, 200);
  const r = await a.call('a', 'PUT', `/api/kits/${ids[50]}/photo`, PNG(1));
  assert.equal(r.status, 400);
  assert.match(JSON.parse(r.raw).error, /50/);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM user_photos WHERE user_id = ?').get(a.users.a.id).n, 50);
  assert.equal((await a.call('a', 'PUT', `/api/kits/${ids[0]}/photo`, JPG)).status, 200); // remplacement
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM user_photos WHERE user_id = ?').get(a.users.a.id).n, 50);
  assert.equal((await a.call('b', 'PUT', `/api/kits/${ids[50]}/photo`, PNG(1))).status, 200); // quota par utilisateur
  // le remplacement png -> jpg ne laisse pas l'ancien fichier
  assert.ok(!existsSync(join(a.dir, 'photos', `u${a.users.a.id}-${ids[0]}.png`)));
}));

test('suppression : DELETE n’agit que sur la photo perso de l’appelant', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  await a.call('a', 'PUT', `/api/kits/${kit}/photo`, PNG(1));
  await a.call('b', 'PUT', `/api/kits/${kit}/photo`, PNG(2));
  assert.equal((await a.call(null, 'DELETE', `/api/kits/${kit}/photo`)).status, 401);
  assert.equal((await a.call('a', 'DELETE', `/api/kits/${kit}/photo`)).status, 204);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM user_photos WHERE user_id = ?').get(a.users.a.id).n, 0);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM user_photos WHERE user_id = ?').get(a.users.b.id).n, 1);
  assert.deepEqual(readdirSync(join(a.dir, 'photos')), [`u${a.users.b.id}-${kit}.png`]);
}));

test('refresh et photo/verified : 401 anonyme, 403 non-admin, admin accepté', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  a.db.prepare("INSERT INTO photos (kit_id, kind, file, updated_at, uncertain) VALUES (?, 'auto', 'x.jpg', '2026-01-01', 1)").run(kit);
  for (const [m, p] of [['POST', '/api/photos/refresh'], ['POST', `/api/kits/${kit}/photo/verified`]]) {
    assert.equal((await a.call(null, m, p)).status, 401, p);
    assert.equal((await a.call('a', m, p)).status, 403, p);
  }
  assert.equal(a.db.prepare('SELECT uncertain FROM photos').get().uncertain, 1);
  assert.equal((await a.call('boss', 'POST', `/api/kits/${kit}/photo/verified`)).status, 200);
  assert.equal(a.db.prepare('SELECT uncertain FROM photos').get().uncertain, 0);
  assert.equal((await a.call('boss', 'POST', '/api/photos/refresh')).status, 202);
}));

test('lu et photo perso combinés : chacun ne voit que les siens dans GET /api/kits', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  await a.call('a', 'PUT', `/api/kits/${kit}/photo`, PNG(5));
  assert.equal((await a.call('a', 'POST', `/api/kits/${kit}/read`)).status, 200);
  const ka = await listKit(a, 'a', kit);
  assert.equal(ka.photo_kind, 'user');
  assert.ok(ka.read_at);
  assert.equal(ka.is_new, 0);
  const kb = await listKit(a, 'b', kit);
  assert.notEqual(kb.photo_kind, 'user');
  assert.equal(kb.read_at, null);
}));

test('B1 : user_photos appliquée dans /api/copies et /collection, isolée par utilisateur ; NB4 ETag et nosniff', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  a.db.prepare("INSERT INTO photos (kit_id, kind, file, updated_at, uncertain) VALUES (?, 'auto', ?, '2026-01-01', 1)").run(kit, `${kit}.jpg`);
  mkdirSync(join(a.dir, 'photos'), { recursive: true });
  writeFileSync(join(a.dir, 'photos', `${kit}.jpg`), JPG);

  assert.equal((await a.call('a', 'POST', '/api/copies', { kitId: kit, status: 'possede' })).status, 201);
  assert.equal((await a.call('b', 'POST', '/api/copies', { kitId: kit, status: 'possede' })).status, 201);
  assert.equal((await a.call('a', 'PUT', `/api/kits/${kit}/photo`, PNG(9))).status, 200);

  const fileA = `u${a.users.a.id}-${kit}.png`;
  const copiesA = JSON.parse((await a.call('a', 'GET', '/api/copies')).raw);
  assert.equal(copiesA.length, 1);
  assert.equal(copiesA[0].photo_file, fileA);
  assert.equal(copiesA[0].photo_kind, 'user');
  assert.equal(copiesA[0].photo_uncertain, 0);
  assert.equal(copiesA[0].photo_link, null);
  assert.equal(copiesA[0].photo_thumb, null);
  assert.equal(copiesA[0].user_file, undefined);

  const createdA = JSON.parse((await a.call('a', 'POST', '/api/copies', { kitId: kit, status: 'souhaite' })).raw);
  assert.equal(createdA.photo_file, fileA);
  assert.equal(createdA.photo_kind, 'user');

  const copiesB = JSON.parse((await a.call('b', 'GET', '/api/copies')).raw);
  assert.equal(copiesB.length, 1);
  assert.equal(copiesB[0].photo_file, `${kit}.jpg`);
  assert.equal(copiesB[0].photo_kind, 'auto');
  assert.equal(copiesB[0].photo_uncertain, 1);

  const pageA = (await a.call('a', 'GET', '/collection')).raw.toString('utf8');
  assert.ok(pageA.includes(fileA));
  assert.ok(pageA.includes('"photo_kind":"user"'));
  const pageB = (await a.call('b', 'GET', '/collection')).raw.toString('utf8');
  assert.ok(!pageB.includes(fileA));
  assert.ok(pageB.includes(`${kit}.jpg`));

  const imgA = await a.call('a', 'GET', `/photos/${kit}`);
  assert.equal(imgA.status, 200);
  assert.equal(imgA.headers['x-content-type-options'], 'nosniff');
  assert.ok(imgA.headers.etag.includes(fileA));
}));

test('B2 : en mode serveur, un kit masqué hors périmètre est refusé (404) et kits.hidden n’est jamais modifié', withApp(async (a) => {
  const hiddenOut = addKit(a.db, 1, 'Hors périmètre');
  a.db.prepare('UPDATE kits SET hidden = 1, removed = 0 WHERE id = ?').run(hiddenOut);
  assert.equal((await a.call('a', 'POST', '/api/copies', { kitId: hiddenOut, status: 'souhaite' })).status, 404);
  assert.equal((await a.call('boss', 'POST', '/api/copies', { kitId: hiddenOut, status: 'souhaite' })).status, 404);
  assert.equal(a.db.prepare('SELECT hidden FROM kits WHERE id = ?').get(hiddenOut).hidden, 1);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM copies').get().n, 0);

  const retired = addKit(a.db, 2, 'Supprimé');
  a.db.prepare('UPDATE kits SET hidden = 1, removed = 1 WHERE id = ?').run(retired);
  assert.equal((await a.call('a', 'POST', '/api/copies', { kitId: retired, status: 'possede' })).status, 201);
  assert.equal(a.db.prepare('SELECT hidden FROM kits WHERE id = ?').get(retired).hidden, 1);
}));

test('NB1 : photo/verified ignore une ancienne photo locale kind=user en mode serveur', withApp(async (a) => {
  const k1 = addKit(a.db, 1);
  a.db.prepare("INSERT INTO photos (kit_id, kind, file, updated_at, uncertain) VALUES (?, 'user', '1.jpg', '2026-01-01', 0)").run(k1);
  assert.equal((await a.call('boss', 'POST', `/api/kits/${k1}/photo/verified`)).status, 404);

  const k2 = addKit(a.db, 2);
  a.db.prepare("INSERT INTO photos (kit_id, kind, file, updated_at, uncertain) VALUES (?, 'user', '2.jpg', '2026-01-01', 0)").run(k2);
  a.db.prepare("INSERT INTO image_links (kit_id, url, uncertain, searched_at) VALUES (?, 'https://img.example/2.jpg', 1, '2026-01-01')").run(k2);
  const res = await a.call('boss', 'POST', `/api/kits/${k2}/photo/verified`);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.raw), { link: true, uncertain: 0 });
  assert.equal(a.db.prepare('SELECT uncertain FROM image_links WHERE kit_id = ?').get(k2).uncertain, 0);
}));

test('NB2 : GET /api/kits?uncertain=1 exclut les kits ayant une photo perso pour cet utilisateur', withApp(async (a) => {
  const kit = addKit(a.db, 1);
  a.db.prepare("INSERT INTO photos (kit_id, kind, file, updated_at, uncertain) VALUES (?, 'auto', '1.jpg', '2026-01-01', 1)").run(kit);
  assert.equal((await a.call('a', 'PUT', `/api/kits/${kit}/photo`, PNG(3))).status, 200);

  const forA = JSON.parse((await a.call('a', 'GET', '/api/kits?uncertain=1')).raw);
  assert.equal(forA.total, 0);
  assert.equal(forA.kits.length, 0);

  for (const who of ['b', null]) {
    const res = JSON.parse((await a.call(who, 'GET', '/api/kits?uncertain=1')).raw);
    assert.equal(res.total, 1);
    assert.equal(res.kits[0].id, kit);
  }
}));
