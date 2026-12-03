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

test('/collections et /collections/:id : aucune fuite d’utilisateur privé, banni ou de champs privés', async () => {
  const pubId = addUser('pub-member');
  const banId = addUser('banned-member');
  app.db.prepare("UPDATE users SET is_public = 1, bio = 'Bio publique' WHERE id = ?").run(pubId);
  app.db.prepare("UPDATE users SET is_public = 1, bio = 'Bio bannie', banned_at = '2026-02-01' WHERE id = ?").run(banId);
  app.db
    .prepare(
      "INSERT INTO copies (kit_id, status, notes, price_cents, purchased_on, purchased_at, created_at, user_id) VALUES (?, 'possede', 'secret-note-pub', 44444, '2026-03-15', 'secret-lieu-pub', '2026-01-01', ?)",
    )
    .run(kit, pubId);
  app.db
    .prepare(
      "INSERT INTO copies (kit_id, status, notes, price_cents, purchased_on, purchased_at, created_at, user_id) VALUES (?, 'souhaite', 'secret-note-ban', 55555, '2026-03-16', 'secret-lieu-ban', '2026-01-01', ?)",
    )
    .run(kit, banId);

  const dir = await get(null, '/collections');
  assert.equal(dir.status, 200);
  assert.ok(dir.text.includes('pub-member'));
  assert.ok(!dir.text.includes('banned-member'));
  assert.ok(!dir.text.includes('Bio bannie'));
  assert.ok(!dir.text.includes('>a<') && !dir.text.includes('"displayName":"a"'));
  assert.ok(!dir.text.includes('"displayName":"b"'));
  assert.deepEqual(leaks(dir.text, ['A', 'B', 'N']), []);
  for (const secret of ['secret-note-pub', 'secret-lieu-pub', '44444', '2026-03-15', 'secret-note-ban', '55555']) {
    assert.ok(!dir.text.includes(secret), `/collections ne doit pas contenir ${secret}`);
  }

  // Utilisateur privé (a) et utilisateur banni : 404
  const aRow = app.db.prepare("SELECT id FROM users WHERE provider_id = 'a'").get();
  assert.equal((await get(null, `/collections/${aRow.id}`)).status, 404);
  assert.equal((await get(B, `/collections/${aRow.id}`)).status, 404);
  assert.equal((await get(null, `/collections/${banId}`)).status, 404);

  // Utilisateur public : 200 mais aucune donnée privée dans le HTML ni dans #boot
  const pub = await get(null, `/collections/${pubId}`);
  assert.equal(pub.status, 200);
  assert.deepEqual(leaks(pub.text, ['A', 'B', 'N']), []);
  for (const secret of ['secret-note-pub', 'secret-lieu-pub', '44444', '2026-03-15', '"purchased_on"', '"purchased_at"', '"price_cents"', '"notes"']) {
    assert.ok(!pub.text.includes(secret), `/collections/${pubId} ne doit pas contenir ${secret}`);
  }
});
