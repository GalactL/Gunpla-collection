import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { openDb } from '../../src/db/index.js';
import { createServer } from '../../src/server.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import { USER_MAX_BYTES, avatarsDir, saveLink, savePhoto, saveUserPhoto } from '../../src/photos/store.js';
import { PNG, addKit, startApp, tmpDataDir } from '../helpers/index.js';

const PUBLIC = 'gunpla.example.org';
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'latin1'), Buffer.alloc(32, 3)]);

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

test('migration idempotente et valeurs par défaut sur users (is_public=0, bio="", avatar_file=null)', () => {
  const tmp = tmpDataDir();
  try {
    let db = openDb(tmp.dir);
    db.exec(`
      ALTER TABLE users DROP COLUMN is_public;
      ALTER TABLE users DROP COLUMN bio;
      ALTER TABLE users DROP COLUMN avatar_file;
    `);
    db.close();

    for (let i = 0; i < 2; i++) {
      db = openDb(tmp.dir);
      const cols = db.prepare("SELECT name FROM pragma_table_info('users')").all().map((r) => r.name);
      assert.ok(cols.includes('is_public'));
      assert.ok(cols.includes('bio'));
      assert.ok(cols.includes('avatar_file'));
      db.close();
    }

    db = openDb(tmp.dir);
    const id = addUser(db, { providerId: 'alice', displayName: 'Alice' });
    const row = db.prepare('SELECT is_public, bio, avatar_file FROM users WHERE id = ?').get(id);
    assert.equal(row.is_public, 0);
    assert.equal(row.bio, '');
    assert.equal(row.avatar_file, null);
    db.close();
  } finally {
    tmp.cleanup();
  }
});

test('GET/PATCH /api/profile : authentification, valeurs par défaut, validations 400 et mise à jour', () =>
  withServerApp(async ({ db, call }) => {
    const aliceId = addUser(db, { providerId: 'alice', displayName: 'Alice' });
    const alice = cookieOf(db, aliceId);

    // Anonyme -> 401
    assert.equal((await call(null, 'GET', '/api/profile')).status, 401);
    assert.equal((await call(null, 'PATCH', '/api/profile', { is_public: true })).status, 401);

    // Valeurs par défaut
    const initial = await call(alice, 'GET', '/api/profile');
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, {
      id: aliceId,
      displayName: 'Alice',
      isPublic: false,
      bio: '',
      hasAvatar: false,
    });

    // Validations 400
    assert.equal((await call(alice, 'PATCH', '/api/profile', {})).status, 400);
    assert.equal((await call(alice, 'PATCH', '/api/profile', [])).status, 400);
    assert.equal((await call(alice, 'PATCH', '/api/profile', { is_public: 'true' })).status, 400);
    assert.equal((await call(alice, 'PATCH', '/api/profile', { is_public: 1 })).status, 400);
    assert.equal((await call(alice, 'PATCH', '/api/profile', { bio: 42 })).status, 400);
    assert.equal((await call(alice, 'PATCH', '/api/profile', { bio: null })).status, 400);
    assert.equal((await call(alice, 'PATCH', '/api/profile', { bio: 'a'.repeat(281) })).status, 400);

    // Mise à jour valide (trim + limite exacte 280)
    const maxBio = 'x'.repeat(280);
    const updated = await call(alice, 'PATCH', '/api/profile', { is_public: true, bio: `  ${maxBio}  ` });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body, {
      id: aliceId,
      displayName: 'Alice',
      isPublic: true,
      bio: maxBio,
      hasAvatar: false,
    });

    // Effacement bio et retour privé
    const cleared = await call(alice, 'PATCH', '/api/profile', { is_public: false, bio: '   ' });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.isPublic, false);
    assert.equal(cleared.body.bio, '');
  }));

test('PUT/DELETE /api/profile/avatar et GET /avatars/:id : formats, taille 413, visibilité et bannissement', () =>
  withServerApp(async ({ db, dir, call }) => {
    const aliceId = addUser(db, { providerId: 'alice', displayName: 'Alice' });
    const bobId = addUser(db, { providerId: 'bob', displayName: 'Bob' });
    const alice = cookieOf(db, aliceId);
    const bob = cookieOf(db, bobId);

    // 401 anonyme sur PUT/DELETE
    assert.equal((await call(null, 'PUT', '/api/profile/avatar', PNG)).status, 401);
    assert.equal((await call(null, 'DELETE', '/api/profile/avatar')).status, 401);

    // Sans avatar -> 404
    assert.equal((await call(alice, 'GET', `/avatars/${aliceId}`)).status, 404);
    assert.equal((await call(null, 'GET', '/avatars/0')).status, 404);
    assert.equal((await call(null, 'GET', '/avatars/abc')).status, 404);
    assert.equal((await call(null, 'GET', '/avatars/999999')).status, 404);

    // Format invalide -> 400 ; > 2 Mo -> 413
    assert.equal((await call(alice, 'PUT', '/api/profile/avatar', Buffer.from('not-an-image'))).status, 400);
    const tooBig = Buffer.concat([PNG, Buffer.alloc(USER_MAX_BYTES + 1 - PNG.length, 0)]);
    assert.equal((await call(alice, 'PUT', '/api/profile/avatar', tooBig)).status, 413);

    // Upload PNG -> stocké dans avatars/u<id>.png
    const upPng = await call(alice, 'PUT', '/api/profile/avatar', PNG);
    assert.equal(upPng.status, 200);
    assert.deepEqual(upPng.body, { hasAvatar: true });
    assert.ok(existsSync(join(avatarsDir(dir), `u${aliceId}.png`)));

    // Utilisateur privé (is_public = 0) : 404 pour anonyme et Bob, 200 pour Alice
    assert.equal((await call(null, 'GET', `/avatars/${aliceId}`)).status, 404);
    assert.equal((await call(bob, 'GET', `/avatars/${aliceId}`)).status, 404);
    const ownAvatar = await call(alice, 'GET', `/avatars/${aliceId}`);
    assert.equal(ownAvatar.status, 200);
    assert.equal(ownAvatar.headers['content-type'], 'image/png');
    assert.equal(ownAvatar.headers['cache-control'], 'private, no-store');
    assert.equal(ownAvatar.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(ownAvatar.raw, PNG);

    // Remplacement JPEG puis WebP : ancien fichier nettoyé
    assert.equal((await call(alice, 'PUT', '/api/profile/avatar', JPG)).status, 200);
    assert.ok(existsSync(join(avatarsDir(dir), `u${aliceId}.jpg`)));
    assert.ok(!existsSync(join(avatarsDir(dir), `u${aliceId}.png`)));

    assert.equal((await call(alice, 'PUT', '/api/profile/avatar', WEBP)).status, 200);
    assert.ok(existsSync(join(avatarsDir(dir), `u${aliceId}.webp`)));
    assert.ok(!existsSync(join(avatarsDir(dir), `u${aliceId}.jpg`)));

    // Passage en public : visible par anonyme et Bob
    await call(alice, 'PATCH', '/api/profile', { is_public: true });
    const pubAvatar = await call(null, 'GET', `/avatars/${aliceId}`);
    assert.equal(pubAvatar.status, 200);
    assert.equal(pubAvatar.headers['content-type'], 'image/webp');
    assert.deepEqual(pubAvatar.raw, WEBP);
    assert.equal((await call(bob, 'GET', `/avatars/${aliceId}`)).status, 200);

    // Utilisateur banni : avatar inaccessible (404)
    db.prepare("UPDATE users SET banned_at = '2026-02-01T00:00:00.000Z' WHERE id = ?").run(aliceId);
    assert.equal((await call(null, 'GET', `/avatars/${aliceId}`)).status, 404);
    assert.equal((await call(bob, 'GET', `/avatars/${aliceId}`)).status, 404);
    db.prepare('UPDATE users SET banned_at = NULL WHERE id = ?').run(aliceId);

    // Suppression de l'avatar : 204, fichier supprimé, hasAvatar = false
    const del = await call(alice, 'DELETE', '/api/profile/avatar');
    assert.equal(del.status, 204);
    assert.ok(!existsSync(join(avatarsDir(dir), `u${aliceId}.webp`)));
    assert.equal((await call(alice, 'GET', '/api/profile')).body.hasAvatar, false);
    assert.equal((await call(alice, 'GET', `/avatars/${aliceId}`)).status, 404);
    assert.equal((await call(alice, 'DELETE', '/api/profile/avatar')).status, 204);
  }));

test('GET /api/collections et /api/collections/:id : filtrage public/banni, tri, compteurs et zéro fuite privée', () =>
  withServerApp(async ({ db, dir, call }) => {
    const zedId = addUser(db, { providerId: 'zed', displayName: 'Zed' });
    const aliceId = addUser(db, { providerId: 'alice', displayName: 'alice' });
    const privId = addUser(db, { providerId: 'priv', displayName: 'Secret' });
    const bannedId = addUser(db, { providerId: 'ban', displayName: 'Banni', bannedAt: '2026-02-01T00:00:00.000Z' });

    const zed = cookieOf(db, zedId);
    const alice = cookieOf(db, aliceId);
    const priv = cookieOf(db, privId);

    await call(zed, 'PATCH', '/api/profile', { is_public: true, bio: 'Bio Zed' });
    await call(alice, 'PATCH', '/api/profile', { is_public: true, bio: 'Fan de MG' });
    await call(alice, 'PUT', '/api/profile/avatar', PNG);
    db.prepare('UPDATE users SET is_public = 1 WHERE id = ?').run(bannedId);

    const k1 = addKit(db, 1, 'RX-78-2 Gundam');
    const k2 = addKit(db, 2, 'Zaku II');
    const k3 = addKit(db, 3, 'Sazabi Ver.Ka');
    db.prepare("UPDATE kits SET price_cents = 4990, price_source = 'canalbd', price_state = 'priced', price_checked_at = '2026-01-10', source_url = 'https://canalbd.net/k1' WHERE id = ?").run(k1);

    // Photo officielle auto sur k1, photo legacy user sur k2 (ne doit PAS fuiter), lien image sur k3, photo perso user_photos sur k1 (ne doit PAS fuiter)
    savePhoto({ db, dataDir: dir, kitId: k1, bytes: PNG, kind: 'auto' });
    savePhoto({ db, dataDir: dir, kitId: k2, bytes: JPG, kind: 'user' });
    saveLink({ db, kitId: k3, url: 'https://example.org/sazabi.jpg', thumbUrl: 'https://example.org/sazabi-t.jpg' });
    const personalPhoto = saveUserPhoto({ db, dataDir: dir, userId: aliceId, kitId: k1, bytes: JPG });

    // Copies d'Alice avec données privées sensibles
    db.prepare(
      `INSERT INTO copies (kit_id, status, notes, price_cents, purchased_on, purchased_at, created_at, user_id)
       VALUES (?, 'souhaite', 'NOTE-SECRETE-WISH', 99999, '2026-01-15', 'Boutique-Secrete-1', '2026-01-01', ?)`,
    ).run(k3, aliceId);
    db.prepare(
      `INSERT INTO copies (kit_id, status, notes, price_cents, purchased_on, purchased_at, created_at, user_id)
       VALUES (?, 'possede', 'NOTE-SECRETE-POSS', 88888, '2026-01-16', 'Boutique-Secrete-2', '2026-01-02', ?)`,
    ).run(k1, aliceId);
    db.prepare(
      `INSERT INTO copies (kit_id, status, notes, price_cents, purchased_on, purchased_at, created_at, user_id)
       VALUES (?, 'monte', 'NOTE-SECRETE-MONT', 77777, '2026-01-17', 'Boutique-Secrete-3', '2026-01-03', ?)`,
    ).run(k2, aliceId);

    // Copie privée de Secret
    db.prepare(
      `INSERT INTO copies (kit_id, status, notes, price_cents, created_at, user_id)
       VALUES (?, 'possede', 'NOTE-PRIVEE', 66666, '2026-01-04', ?)`,
    ).run(k1, privId);

    // Liste publique : uniquement alice puis Zed (COLLATE NOCASE), jamais Secret ni Banni
    const list = await call(null, 'GET', '/api/collections');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, [
      { id: aliceId, displayName: 'alice', bio: 'Fan de MG', hasAvatar: true, wishlistCount: 1, collectionCount: 2 },
      { id: zedId, displayName: 'Zed', bio: 'Bio Zed', hasAvatar: false, wishlistCount: 0, collectionCount: 0 },
    ]);

    // Privé, banni et IDs invalides -> 404
    assert.equal((await call(null, 'GET', `/api/collections/${privId}`)).status, 404);
    assert.equal((await call(priv, 'GET', `/api/collections/${privId}`)).status, 404);
    assert.equal((await call(null, 'GET', `/api/collections/${bannedId}`)).status, 404);
    assert.equal((await call(null, 'GET', '/api/collections/0')).status, 404);
    assert.equal((await call(null, 'GET', '/api/collections/abc')).status, 404);
    assert.equal((await call(null, 'GET', '/api/collections/999999')).status, 404);

    // Détail public d'Alice
    const detail = await call(null, 'GET', `/api/collections/${aliceId}`);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.user, {
      id: aliceId,
      displayName: 'alice',
      bio: 'Fan de MG',
      hasAvatar: true,
    });
    assert.equal(detail.body.wishlist.length, 1);
    assert.equal(detail.body.collection.length, 2);

    // Aucune donnée privée dans la réponse brute ni dans les clés des objets
    for (const secret of [
      'NOTE-SECRETE',
      'Boutique-Secrete',
      '99999',
      '88888',
      '77777',
      '2026-01-15',
      '2026-01-16',
      '2026-01-17',
      personalPhoto.file,
    ]) {
      assert.ok(!detail.text.includes(secret), `fuite détectée : ${secret}`);
    }
    for (const item of [...detail.body.wishlist, ...detail.body.collection]) {
      for (const forbidden of ['price_cents', 'purchased_on', 'purchased_at', 'notes', 'user_id', 'user_file']) {
        assert.equal(Object.hasOwn(item, forbidden), false, `clé privée interdite : ${forbidden}`);
      }
    }

    // Vérifier les champs catalogue publics et les photos
    const wishItem = detail.body.wishlist[0];
    assert.equal(wishItem.kit_id, k3);
    assert.equal(wishItem.status, 'souhaite');
    assert.equal(wishItem.photo_file, null);
    assert.equal(wishItem.photo_link, 'https://example.org/sazabi.jpg');
    assert.equal(wishItem.photo_thumb, 'https://example.org/sazabi-t.jpg');

    const possItem = detail.body.collection.find((c) => c.kit_id === k1);
    assert.equal(possItem.status, 'possede');
    assert.equal(possItem.catalogue_price_cents, 4990);
    assert.equal(possItem.price_source, 'canalbd');
    assert.equal(possItem.photo_file, `${k1}.png`);
    assert.equal(possItem.photo_kind, 'auto');

    // k2 n'a qu'une photo legacy kind='user', qui ne doit pas apparaître
    const monteItem = detail.body.collection.find((c) => c.kit_id === k2);
    assert.equal(monteItem.status, 'monte');
    assert.equal(monteItem.photo_file, null);
    assert.equal(monteItem.photo_kind, null);
  }));

test('DELETE /api/admin/users/:id : supprime aussi le fichier avatar sur disque', () =>
  withServerApp(async ({ db, dir, call }) => {
    const bossId = addUser(db, { providerId: 'boss', displayName: 'Boss' });
    const aliceId = addUser(db, { providerId: 'alice', displayName: 'Alice' });
    const bobId = addUser(db, { providerId: 'bob', displayName: 'Bob' });

    const boss = cookieOf(db, bossId);
    const alice = cookieOf(db, aliceId);
    const bob = cookieOf(db, bobId);

    await call(alice, 'PUT', '/api/profile/avatar', PNG);
    await call(bob, 'PUT', '/api/profile/avatar', JPG);
    const aliceAvatarPath = join(avatarsDir(dir), `u${aliceId}.png`);
    const bobAvatarPath = join(avatarsDir(dir), `u${bobId}.jpg`);
    assert.ok(existsSync(aliceAvatarPath));
    assert.ok(existsSync(bobAvatarPath));

    const del = await call(boss, 'DELETE', `/api/admin/users/${aliceId}`);
    assert.equal(del.status, 204);
    assert.ok(!existsSync(aliceAvatarPath));
    assert.ok(existsSync(bobAvatarPath));
  }));

test('mode local (serverMode = false) : toutes les routes profil/avatars/collections renvoient 404', async () => {
  const tmp = tmpDataDir();
  const app = await startApp(tmp.dir);
  try {
    for (const [m, p, b] of [
      ['GET', '/api/profile'],
      ['PATCH', '/api/profile', { is_public: true }],
      ['PUT', '/api/profile/avatar'],
      ['DELETE', '/api/profile/avatar'],
      ['GET', '/avatars/1'],
      ['GET', '/api/collections'],
      ['GET', '/api/collections/1'],
    ]) {
      const r = await app.api(m, p, b);
      assert.equal(r.status, 404, `${m} ${p}`);
    }
  } finally {
    await app.close();
    tmp.cleanup();
  }
});
