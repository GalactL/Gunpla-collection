import { test, before, after } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import { listCopies } from '../../src/collection/service.js';
import { addKit, tmpDataDir } from '../helpers/index.js';

const config = loadAuthConfig({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', PUBLIC_URL: 'https://gunpla.example.org', ADMIN_IDS: 'google:boss' });
const PRICE = { A: 11111, B: 22222, N: 33333 };
let tmp, app, kit, A, B;

const addUser = (pid) =>
  Number(app.db.prepare("INSERT INTO users (provider, provider_id, display_name, created_at) VALUES ('google', ?, ?, '2026-01-01')").run(pid, pid).lastInsertRowid);
const get = (who, path) =>
  new Promise((resolve, reject) => {
    const headers = { host: 'gunpla.example.org', ...(who && { cookie: who }) };
    request({ host: '127.0.0.1', port: app.server.address().port, method: 'GET', path, headers }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    }).on('error', reject).end();
  });
const copy = (uid, tag) =>
  app.db.prepare("INSERT INTO copies (kit_id, status, notes, price_cents, purchased_at, created_at, user_id) VALUES (?, 'possede', ?, ?, ?, '2026-01-01', ?)").run(kit, `note-${tag}`, PRICE[tag], `lieu-${tag}`, uid);

before(async () => {
  tmp = tmpDataDir();
  app = createServer({ dataDir: tmp.dir, authConfig: config });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  kit = addKit(app.db, 1);
  const a = addUser('a'), b = addUser('b');
  A = createSession(app.db, a).cookie.split(';')[0];
  B = createSession(app.db, b).cookie.split(';')[0];
  copy(a, 'A');
  copy(b, 'B');
  copy(null, 'N');
});
after(async () => {
  await app.close();
  tmp.cleanup();
});

const pages = ['/collection', '/', `/kit/1`];
const leaks = (text, tags) => tags.filter((t) => text.includes(`note-${t}`) || text.includes(`lieu-${t}`) || text.includes(String(PRICE[t])));

test('anonyme : aucune copie de personne dans le HTML ni dans boot', async () => {
  for (const p of pages) {
    const r = await get(null, p);
    assert.equal(r.status, 200, p);
    assert.deepEqual(leaks(r.text, ['A', 'B', 'N']), [], p);
  }
});

test('B ne reçoit rien de A ni de la ligne sans propriétaire ; A reçoit les siennes', async () => {
  for (const p of pages) {
    assert.deepEqual(leaks((await get(B, p)).text, ['A', 'N']), [], p);
    assert.deepEqual(leaks((await get(A, p)).text, ['B', 'N']), [], p);
  }
  assert.ok((await get(A, '/collection')).text.includes('note-A'));
  assert.ok((await get(B, '/collection')).text.includes('lieu-B'));
});

test('listCopies sans propriétaire lève (fail-closed)', () => {
  assert.throws(() => listCopies(app.db), TypeError);
});
