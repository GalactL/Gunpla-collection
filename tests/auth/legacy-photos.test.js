import { test, before, after } from 'node:test';
import { request } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import { photosDir } from '../../src/photos/store.js';
import { PNG, addKit, tmpDataDir } from '../helpers/index.js';

const config = loadAuthConfig({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', PUBLIC_URL: 'https://gunpla.example.org' });
let tmp, srv, loc, legacy, auto, cookie;

const open = async (authConfig) => {
  const app = createServer({ dataDir: tmp.dir, ...(authConfig && { authConfig }) });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  return app;
};
const get = (app, path, cookie) =>
  new Promise((resolve, reject) => {
    const port = app.server.address().port;
    const headers = { host: app === srv ? 'gunpla.example.org' : `127.0.0.1:${port}`, ...(cookie && { cookie }) };
    request({ host: '127.0.0.1', port, method: 'GET', path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    }).on('error', reject).end();
  });

before(async () => {
  tmp = tmpDataDir();
  srv = await open(config);
  mkdirSync(photosDir(tmp.dir), { recursive: true });
  legacy = addKit(srv.db, 1);
  auto = addKit(srv.db, 2);
  for (const [id, kind] of [[legacy, 'user'], [auto, 'auto']]) {
    writeFileSync(join(photosDir(tmp.dir), `${id}.png`), PNG);
    srv.db.prepare("INSERT INTO photos (kit_id, kind, file, updated_at) VALUES (?, ?, ?, '2026-01-01')").run(id, kind, `${id}.png`);
  }
  const uid = Number(srv.db.prepare("INSERT INTO users (provider, provider_id, display_name, created_at) VALUES ('google', 'a', 'a', '2026-01-01')").run().lastInsertRowid);
  srv.db.prepare("INSERT INTO copies (kit_id, status, created_at, user_id) VALUES (?, 'possede', '2026-01-01', ?)").run(legacy, uid);
  cookie = createSession(srv.db, uid).cookie.split(';')[0];
  loc = await open();
});
after(async () => {
  await loc.close();
  await srv.close();
  tmp.cleanup();
});

test('mode serveur : ancienne photo user non servie', async () => {
  assert.equal((await get(srv, `/photos/${legacy}`)).status, 404);
  assert.equal((await get(srv, `/photos/${legacy}`, cookie)).status, 404);
  const k = JSON.parse((await get(srv, '/api/kits')).text).kits.find((x) => x.id === legacy);
  assert.equal(k.photo_file, null);
  assert.equal(k.photo_kind, null);
  const copies = JSON.parse((await get(srv, '/api/copies', cookie)).text);
  assert.equal(copies[0].photo_file, null);
  assert.equal(copies[0].photo_kind, null);
});

test('mode local : photo user toujours servie', async () => {
  assert.equal((await get(loc, `/photos/${legacy}`)).status, 200);
  const k = JSON.parse((await get(loc, '/api/kits')).text).kits.find((x) => x.id === legacy);
  assert.equal(k.photo_kind, 'user');
});

test('mode serveur : photo auto servie', async () => {
  assert.equal((await get(srv, `/photos/${auto}`)).status, 200);
  const k = JSON.parse((await get(srv, '/api/kits')).text).kits.find((x) => x.id === auto);
  assert.equal(k.photo_kind, 'auto');
});

test('en-têtes de cache de l API : privés en mode serveur seulement', async () => {
  for (const p of ['/api/kits', '/api/copies', '/api/me']) {
    const s = (await get(srv, p, cookie)).headers;
    assert.equal(s['cache-control'], 'private, no-store', p);
    assert.equal(s.vary, 'cookie', p);
    const l = (await get(loc, p)).headers;
    assert.equal(l['cache-control'], undefined, p);
    assert.equal(l.vary, undefined, p);
  }
});
