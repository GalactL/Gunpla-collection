import { test, before, after } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { createServer } from '../../src/server.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import { addKit, startApp, tmpDataDir } from '../helpers/index.js';

const config = loadAuthConfig({
  GOOGLE_CLIENT_ID: 'i',
  GOOGLE_CLIENT_SECRET: 's',
  PUBLIC_URL: 'https://gunpla.example.org',
  ADMIN_IDS: 'google:boss',
});

test('mode local : pas d’onglet Collections, pas de panneau Profil public, /collections renvoie 404', async () => {
  const tmp = tmpDataDir();
  const local = await startApp(tmp.dir);
  try {
    const home = await fetch(`${local.base}/`);
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.doesNotMatch(homeHtml, /href="\/collections"/);

    const col = await fetch(`${local.base}/collection`);
    assert.equal(col.status, 200);
    const colHtml = await col.text();
    assert.doesNotMatch(colHtml, /href="\/collections"/);
    assert.doesNotMatch(colHtml, /id="prof-form"/);
    assert.doesNotMatch(colHtml, /Profil public/);

    assert.equal((await fetch(`${local.base}/collections`)).status, 404);
    assert.equal((await fetch(`${local.base}/collections/1`)).status, 404);
  } finally {
    await local.close();
    tmp.cleanup();
  }
});

let tmp, app, kitOwned, kitWish, pubId, privId, banId, pubCookie;

const get = (cookie, path) =>
  new Promise((resolve, reject) => {
    const headers = { host: 'gunpla.example.org', ...(cookie && { cookie }) };
    request({ host: '127.0.0.1', port: app.server.address().port, method: 'GET', path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    })
      .on('error', reject)
      .end();
  });

const addUser = (pid, name) =>
  Number(app.db.prepare("INSERT INTO users (provider, provider_id, display_name, created_at) VALUES ('google', ?, ?, '2026-01-01')").run(pid, name).lastInsertRowid);

before(async () => {
  tmp = tmpDataDir();
  app = createServer({ dataDir: tmp.dir, authConfig: config });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  kitOwned = addKit(app.db, 1, 'RX-78-2 <Gundam>');
  kitWish = addKit(app.db, 2, 'MS-06S Zaku II');
  app.db.prepare("UPDATE kits SET grade = 'RG', scale = '1/144', series = 'Mobile Suit Gundam' WHERE id = ?").run(kitOwned);
  app.db.prepare("UPDATE kits SET grade = 'MG', scale = '1/100', series = 'Mobile Suit Gundam' WHERE id = ?").run(kitWish);
  pubId = addUser('pub', 'Amuro <Ray>');
  privId = addUser('priv', 'Char Privé');
  banId = addUser('ban', 'Gihren Banni');
  pubCookie = createSession(app.db, pubId).cookie.split(';')[0];
});

after(async () => {
  await app.close();
  tmp.cleanup();
});

test('mode serveur : onglet Collections dans la navbar et état vide sur /collections', async () => {
  const home = await get(null, '/');
  assert.equal(home.status, 200);
  assert.match(home.text, /<a href="\/collections">Collections<\/a>/);

  const dir = await get(null, '/collections');
  assert.equal(dir.status, 200);
  assert.match(dir.text, /<a href="\/collections" aria-current="page">Collections<\/a>/);
  assert.match(dir.text, /<h1>Collections publiques<\/h1>/);
  assert.match(dir.text, /Aucune collection publique pour le moment\./);
});

test('mode serveur : /collection affiche Profil public uniquement si connecté', async () => {
  const anon = await get(null, '/collection');
  assert.equal(anon.status, 200);
  assert.doesNotMatch(anon.text, /id="prof-form"/);
  assert.doesNotMatch(anon.text, /id="prof-public"/);

  const authed = await get(pubCookie, '/collection');
  assert.equal(authed.status, 200);
  assert.match(authed.text, /id="pub-prof-h">Profil public<\/h2>/);
  assert.match(authed.text, /id="prof-public"/);
  assert.match(authed.text, /Rendre ma collection publique/);
  assert.match(authed.text, /id="prof-bio"[^>]*maxlength="280"/);
  assert.match(authed.text, /id="prof-bio-cnt">0 \/ 280<\/span>/);
  assert.match(authed.text, /class="avatar monogram"/);
  assert.match(authed.text, /id="prof-av-del" hidden/);
});

test('mode serveur : annuaire /collections et vue publique /collections/:id échappés et en lecture seule', async () => {
  app.db.prepare("UPDATE users SET is_public = 1, bio = 'Fan de <b>Gunpla</b> & RG', avatar_file = ? WHERE id = ?").run(`u${pubId}.png`, pubId);
  app.db.prepare("UPDATE users SET is_public = 1, bio = 'Banni', banned_at = '2026-02-01' WHERE id = ?").run(banId);
  app.db
    .prepare(
      "INSERT INTO copies (kit_id, status, notes, price_cents, purchased_on, purchased_at, created_at, user_id) VALUES (?, 'monte', 'Ma note secrète', 3590, '2026-04-01', 'Boutique secrète', '2026-01-01', ?)",
    )
    .run(kitOwned, pubId);
  app.db
    .prepare(
      "INSERT INTO copies (kit_id, status, notes, price_cents, purchased_on, purchased_at, created_at, user_id) VALUES (?, 'souhaite', 'Souhait secret', 4990, '2026-04-02', 'Autre boutique', '2026-01-02', ?)",
    )
    .run(kitWish, pubId);

  // Annuaire
  const dir = await get(null, '/collections');
  assert.equal(dir.status, 200);
  assert.match(dir.text, new RegExp(`href="/collections/${pubId}"`));
  assert.match(dir.text, /Amuro &#60;Ray&#62;/);
  assert.ok(!dir.text.includes('Amuro <Ray>'), 'displayName doit être échappé');
  assert.match(dir.text, /Fan de &#60;b&#62;Gunpla&#60;\/b&#62; &#38; RG/);
  assert.ok(!dir.text.includes('<b>Gunpla</b>'), 'bio doit être échappée');
  assert.match(dir.text, new RegExp(`src="/avatars/${pubId}"`));
  assert.match(dir.text, /Wishlist · <b>1<\/b>/);
  assert.match(dir.text, /Collection · <b>1<\/b>/);
  assert.ok(!dir.text.includes('Char Privé'));
  assert.ok(!dir.text.includes('Gihren Banni'));

  // Vue publique par défaut (onglet Collection actif)
  const pub = await get(null, `/collections/${pubId}`);
  assert.equal(pub.status, 200);
  assert.match(pub.text, /<a href="\/collections" aria-current="page">Collections<\/a>/);
  assert.match(pub.text, new RegExp(`class="avatar lg" src="/avatars/${pubId}"`));
  assert.match(pub.text, /<h1>Amuro &#60;Ray&#62;<\/h1>/);
  assert.match(pub.text, /<p class="pbio">Fan de &#60;b&#62;Gunpla&#60;\/b&#62; &#38; RG<\/p>/);
  assert.match(pub.text, /id="tab-pub-collection" aria-selected="true"/);
  assert.match(pub.text, /id="tab-pub-wishlist" aria-selected="false"/);
  assert.match(pub.text, /<section id="panel-pub-collection"[^>]*class="pub-panel">/);
  assert.match(pub.text, /<section id="panel-pub-wishlist"[^>]*class="pub-panel" hidden>/);
  assert.match(pub.text, /RX-78-2 &#60;Gundam&#62;/);
  assert.match(pub.text, /MS-06S Zaku II/);

  // Lecture seule stricte : aucun bouton d’édition/ajout/wishlist
  assert.doesNotMatch(pub.text, /data-act="edit"/);
  assert.doesNotMatch(pub.text, /data-act="wish"/);
  assert.doesNotMatch(pub.text, /data-act="add"/);

  // Aucune donnée privée dans HTML ni #boot
  for (const priv of ['Ma note secrète', 'Souhait secret', 'Boutique secrète', 'Autre boutique', '3590', '4990', '2026-04-01', '2026-04-02']) {
    assert.ok(!pub.text.includes(priv), `Ne doit pas exposer ${priv}`);
  }

  // Paramètre ?tab=wishlist
  const wishTab = await get(null, `/collections/${pubId}?tab=wishlist`);
  assert.equal(wishTab.status, 200);
  assert.match(wishTab.text, /id="tab-pub-collection" aria-selected="false"/);
  assert.match(wishTab.text, /id="tab-pub-wishlist" aria-selected="true"/);
  assert.match(wishTab.text, /<section id="panel-pub-collection"[^>]*class="pub-panel" hidden>/);
  assert.match(wishTab.text, /<section id="panel-pub-wishlist"[^>]*class="pub-panel">/);

  // Monogramme quand l’avatar est retiré
  app.db.prepare('UPDATE users SET avatar_file = NULL WHERE id = ?').run(pubId);
  const mono = await get(null, `/collections/${pubId}`);
  assert.equal(mono.status, 200);
  assert.match(mono.text, /<span class="avatar monogram lg" aria-hidden="true">A<\/span>/);

  // 404 pour privé, banni, inconnu et ID invalide
  for (const path of [`/collections/${privId}`, `/collections/${banId}`, '/collections/999999', '/collections/abc', '/collections/0', '/collections/-1']) {
    assert.equal((await get(null, path)).status, 404, path);
  }
});
