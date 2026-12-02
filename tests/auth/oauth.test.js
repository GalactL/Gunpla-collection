import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request, createServer } from 'node:http';
import { openDb } from '../../src/db/index.js';
import { createRouter } from '../../src/routes/index.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { readSession } from '../../src/auth/session.js';
import registerAuth from '../../src/auth/routes.js';
import { tmpDataDir } from '../helpers/index.js';

const PUBLIC = 'gunpla.example.org';
const env = { GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsecret', DISCORD_CLIENT_ID: 'did', DISCORD_CLIENT_SECRET: 'dsecret', PUBLIC_URL: `https://${PUBLIC}` };
const both = loadAuthConfig(env);
const googleOnly = loadAuthConfig({ GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsecret', PUBLIC_URL: `https://${PUBLIC}` });
const jwt = (payload) => `h.${Buffer.from(JSON.stringify({ aud: 'gid', iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 3600, ...payload })).toString('base64url')}.s`;
const nameValue = (setCookie) => [setCookie].flat()[0].split(';')[0];
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

// Faux fournisseurs : `behaviour` décide de la réponse à chaque URL ; `calls` garde ce qui a été envoyé.
function fakeFetch(behaviour = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : undefined;
    calls.push({ url: String(url), headers: init.headers, body });
    const handler = behaviour[String(url)];
    if (!handler) throw new Error('URL inattendue ' + url);
    return handler(body);
  };
  return Object.assign(fn, { calls });
}
const googleOk = (sub, name) => ({ 'https://oauth2.googleapis.com/token': () => json({ id_token: jwt({ sub, name }) }) });
const discordOk = (id, extra) => ({
  'https://discord.com/api/oauth2/token': () => json({ access_token: 'tok-d' }),
  'https://discord.com/api/users/@me': () => json({ id, username: 'user' + id, ...extra }),
});

async function startApp(config, fetch, ctxExtra = {}) {
  const tmp = tmpDataDir();
  const db = openDb(tmp.dir);
  const router = createRouter({ auth: { config, db } });
  registerAuth(router, { db, authConfig: config, fetch, ...ctxExtra });
  const server = createServer((req, res) => router.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, method: 'GET', path, headers: { host: PUBLIC, ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end();
    });
  // Parcours /start puis /callback ; retourne la réponse du callback et ce que /start a produit.
  const login = async (provider, { code = 'code-1', state } = {}) => {
    const start = await call(`/auth/${provider}/start`);
    const location = new URL(start.headers.location);
    const cookie = nameValue(start.headers['set-cookie']);
    const res = await call(`/auth/${provider}/callback?code=${code}&state=${encodeURIComponent(state ?? location.searchParams.get('state'))}`, { cookie });
    return { start, location, cookie, res };
  };
  return {
    db,
    call,
    login,
    close: async () => {
      await new Promise((r) => (server.closeAllConnections(), server.close(r)));
      db.close();
      tmp.cleanup();
    },
  };
}

async function withApp(config, fetch, fn, ctxExtra) {
  const app = await startApp(config, fetch, ctxExtra);
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

test('GET /auth/providers : seulement les fournisseurs configurés, accessible sans compte', () =>
  withApp(googleOnly, fakeFetch(), async (app) => {
    const res = await app.call('/auth/providers');
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text), [{ id: 'google', label: 'Google' }]);
  }));

test('fournisseur non configuré ou inconnu : 404 sur start et callback', () =>
  withApp(googleOnly, fakeFetch(), async (app) => {
    for (const p of ['discord', 'github']) {
      assert.equal((await app.call(`/auth/${p}/start`)).status, 404);
      assert.equal((await app.call(`/auth/${p}/callback?code=x&state=y`, { cookie: 'gunpla_oauth=y' })).status, 404);
    }
    assert.equal((await app.call('/auth/google/start')).status, 302);
  }));

test('start : redirection vers Google avec state, PKCE S256, redirect_uri public ; cookie court HttpOnly/Secure/SameSite=Lax', () =>
  withApp(both, fakeFetch(), async (app) => {
    const start = await app.call('/auth/google/start');
    assert.equal(start.status, 302);
    const url = new URL(start.headers.location);
    assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    const q = url.searchParams;
    assert.equal(q.get('client_id'), 'gid');
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('redirect_uri'), `https://${PUBLIC}/auth/google/callback`);
    assert.match(q.get('scope'), /^openid\b/);
    assert.ok(!q.get('scope').includes('email'));
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.ok(q.get('code_challenge').length >= 43);
    assert.ok(q.get('state').length >= 32);
    assert.ok(!url.search.includes('gsecret'));
    const cookie = [start.headers['set-cookie']].flat()[0];
    for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=600']) assert.ok(cookie.includes(attr), attr);
    assert.equal(nameValue(cookie), `gunpla_oauth=${q.get('state')}`); // seul le state est côté client

    const d = new URL((await app.call('/auth/discord/start')).headers.location);
    assert.equal(d.origin + d.pathname, 'https://discord.com/oauth2/authorize');
    assert.equal(d.searchParams.get('scope'), 'identify');
    assert.equal(d.searchParams.get('redirect_uri'), `https://${PUBLIC}/auth/discord/callback`);
  }));

test('callback : state faux, absent ou cookie absent = 400, aucun appel au fournisseur', async () => {
  const fetch = fakeFetch(googleOk('g1', 'Alice'));
  await withApp(both, fetch, async (app) => {
    const start = await app.call('/auth/google/start');
    const state = new URL(start.headers.location).searchParams.get('state');
    const cookie = nameValue(start.headers['set-cookie']);
    assert.equal((await app.call('/auth/google/callback?code=c&state=autre', { cookie })).status, 400);
    assert.equal((await app.call('/auth/google/callback?code=c', { cookie })).status, 400);
    assert.equal((await app.call(`/auth/google/callback?code=c&state=${state}`)).status, 400); // pas de cookie
    assert.equal((await app.call(`/auth/google/callback?code=c&state=${state}`, { cookie: 'gunpla_oauth=autre' })).status, 400);
    assert.equal((await app.call(`/auth/google/callback?state=${state}`, { cookie })).status, 400); // pas de code
    assert.equal(fetch.calls.length, 0);
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0);
  });
});

test('PKCE : code_verifier envoyé au fournisseur, cohérent avec le challenge S256 de /start, jamais côté client', async () => {
  const fetch = fakeFetch(googleOk('g1', 'Alice'));
  await withApp(both, fetch, async (app) => {
    const { location, cookie, res } = await app.login('google', { code: 'le-code' });
    assert.equal(res.status, 302);
    assert.equal(fetch.calls.length, 1);
    const sent = fetch.calls[0].body;
    assert.equal(fetch.calls[0].url, 'https://oauth2.googleapis.com/token');
    assert.equal(sent.code, 'le-code');
    assert.equal(sent.grant_type, 'authorization_code');
    assert.equal(sent.client_id, 'gid');
    assert.equal(sent.client_secret, 'gsecret');
    assert.equal(sent.redirect_uri, `https://${PUBLIC}/auth/google/callback`);
    assert.equal(createHash('sha256').update(sent.code_verifier).digest('base64url'), location.searchParams.get('code_challenge'));
    assert.ok(!cookie.includes(sent.code_verifier));
    assert.ok(!location.search.includes(sent.code_verifier));
  });
});

test('compte créé puis repris : même provider+id = même users.id, display_name mis à jour ; session posée', async () => {
  let name = 'Alice';
  const fetch = fakeFetch({ 'https://oauth2.googleapis.com/token': () => json({ id_token: jwt({ sub: 'g1', name, email: 'a@b.c' }) }) });
  await withApp(both, fetch, async (app) => {
    const first = await app.login('google');
    assert.equal(first.res.status, 302);
    assert.equal(first.res.headers.location, '/');
    const cookies = first.res.headers['set-cookie'];
    const sessionCookie = cookies.find((c) => c.startsWith('gunpla_session='));
    for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax']) assert.ok(sessionCookie.includes(attr), attr);
    assert.ok(cookies.some((c) => c.startsWith('gunpla_oauth=;') && c.includes('Max-Age=0'))); // état consommé
    const user = readSession(app.db, { headers: { cookie: nameValue(sessionCookie) } });
    assert.equal(user.displayName, 'Alice');
    assert.equal(user.provider, 'google');

    name = 'Alice Renommée';
    const second = await app.login('google');
    assert.equal(second.res.status, 302);
    const rows = app.db.prepare('SELECT * FROM users').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, user.id);
    assert.equal(rows[0].display_name, 'Alice Renommée');
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 2);
    assert.ok(!JSON.stringify(rows).includes('a@b.c')); // jamais d'e-mail
  });
});

test('même identifiant chez deux fournisseurs = deux comptes ; Discord : global_name sinon username', async () => {
  const fetch = fakeFetch({ ...googleOk('42', 'Gee'), ...discordOk('42', { global_name: 'Disco', avatar: 'abc', email: 'x@y.z' }) });
  await withApp(both, fetch, async (app) => {
    await app.login('google');
    const { res } = await app.login('discord');
    assert.equal(res.status, 302);
    const rows = app.db.prepare('SELECT provider, provider_id, display_name FROM users ORDER BY id').all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { provider: 'google', provider_id: '42', display_name: 'Gee' },
      { provider: 'discord', provider_id: '42', display_name: 'Disco' },
    ]);
    const tokenCall = fetch.calls.find((c) => c.url.endsWith('/oauth2/token'));
    assert.ok(tokenCall.body.code_verifier);
    assert.equal(fetch.calls.find((c) => c.url.endsWith('/users/@me')).headers.authorization, 'Bearer tok-d');
  });
  const noGlobal = fakeFetch(discordOk('7', {}));
  await withApp(both, noGlobal, async (app) => {
    await app.login('discord');
    assert.equal(app.db.prepare('SELECT display_name FROM users').get().display_name, 'user7');
  });
});

test('rejouer le callback avec le même state échoue (état consommé)', async () => {
  const fetch = fakeFetch(googleOk('g1', 'Alice'));
  await withApp(both, fetch, async (app) => {
    const { location, cookie, res } = await app.login('google');
    assert.equal(res.status, 302);
    const state = location.searchParams.get('state');
    const replay = await app.call(`/auth/google/callback?code=code-1&state=${state}`, { cookie });
    assert.equal(replay.status, 400);
    assert.equal(fetch.calls.length, 1);
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 1);
  });
});

test('state d\'un autre fournisseur refusé ; refus de l\'utilisateur (error=) = 400 sans appel', async () => {
  const fetch = fakeFetch({ ...googleOk('g1', 'A'), ...discordOk('d1', {}) });
  await withApp(both, fetch, async (app) => {
    const g = await app.call('/auth/google/start');
    const state = new URL(g.headers.location).searchParams.get('state');
    const cookie = nameValue(g.headers['set-cookie']);
    assert.equal((await app.call(`/auth/discord/callback?code=c&state=${state}`, { cookie })).status, 400);
    const denied = await app.call(`/auth/google/callback?error=access_denied&state=${state}`, { cookie });
    assert.equal(denied.status, 400);
    assert.equal(fetch.calls.length, 0);
  });
});

test('erreur du fournisseur ou du réseau = 502 en français, sans corps du fournisseur, sans secret', async () => {
  const LEAK = 'CORPS-SECRET-DU-FOURNISSEUR';
  const cases = {
    'jeton refusé': { 'https://oauth2.googleapis.com/token': () => json({ error: LEAK }, 400) },
    'réseau': { 'https://oauth2.googleapis.com/token': () => { throw new Error(LEAK); } },
    'id_token absent': { 'https://oauth2.googleapis.com/token': () => json({ note: LEAK }) },
    'id_token illisible': { 'https://oauth2.googleapis.com/token': () => json({ id_token: LEAK }) },
    'sans sub': { 'https://oauth2.googleapis.com/token': () => json({ id_token: jwt({ name: LEAK }) }) },
  };
  const logged = [];
  const origError = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    for (const [label, behaviour] of Object.entries(cases)) {
      await withApp(both, fakeFetch(behaviour), async (app) => {
        const { res } = await app.login('google');
        assert.equal(res.status, 502, label);
        assert.match(JSON.parse(res.text).error, /fournisseur/i, label);
        assert.ok(!res.text.includes(LEAK) && !res.text.includes('gsecret'), label);
        assert.equal(app.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0, label);
        assert.equal(app.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0, label);
      });
    }
    await withApp(both, fakeFetch({ 'https://discord.com/api/oauth2/token': () => json({ access_token: 't' }), 'https://discord.com/api/users/@me': () => json({ message: LEAK }, 401) }), async (app) => {
      const { res } = await app.login('discord');
      assert.equal(res.status, 502);
      assert.ok(!res.text.includes(LEAK));
    });
  } finally {
    console.error = origError;
  }
  assert.ok(!logged.join('\n').includes(LEAK));
});

test('limite par IP sur /auth/* : 429 au-delà de 20 requêtes par minute', () =>
  withApp(both, fakeFetch(), async (app) => {
    for (let i = 0; i < 20; i++) assert.equal((await app.call('/auth/google/start')).status, 302, `requête ${i + 1}`);
    assert.equal((await app.call('/auth/google/start')).status, 429);
    assert.equal((await app.call('/auth/discord/start')).status, 429);
  }));

test("GET /auth/providers est exempté de la limite par IP (l'interface le charge à chaque page)", () =>
  withApp(both, fakeFetch(), async (app) => {
    for (let i = 0; i < 40; i++) assert.equal((await app.call('/auth/providers')).status, 200, `requête ${i + 1}`);
    assert.equal((await app.call('/auth/google/start')).status, 302); // et ne consomme pas le quota de /start
  }));

test('id_token Google : aud, azp, iss, exp et format JWT vérifiés ; les deux formes d\'iss de Google sont acceptées', async () => {
  const past = Math.floor(Date.now() / 1000) - 10;
  const bad = {
    'autre aud': jwt({ sub: 'g1', aud: 'autre-client' }),
    'mauvais azp': jwt({ sub: 'g1', azp: 'autre-client' }),
    'mauvais iss': jwt({ sub: 'g1', iss: 'https://evil.example' }),
    'sans aud': jwt({ sub: 'g1', aud: undefined }),
    'expiré': jwt({ sub: 'g1', exp: past }),
    'sans exp': jwt({ sub: 'g1', exp: undefined }),
    '2 segments': `h.${Buffer.from(JSON.stringify({ sub: 'g1', aud: 'gid', iss: 'https://accounts.google.com', exp: past + 3600 })).toString('base64url')}`,
    'sub trop long': jwt({ sub: 'x'.repeat(256) }),
  };
  for (const [nom, id_token] of Object.entries(bad)) {
    const fetch = fakeFetch({ 'https://oauth2.googleapis.com/token': () => json({ id_token }) });
    await withApp(googleOnly, fetch, async (app) => {
      const { res } = await app.login('google');
      assert.equal(res.status, 502, nom);
      assert.ok(!/autre-client|evil|g1/.test(res.text), nom);
      assert.equal(app.db.prepare('SELECT COUNT(*) n FROM users').get().n, 0, nom);
    });
  }
  for (const iss of ['https://accounts.google.com', 'accounts.google.com']) {
    const fetch = fakeFetch({ 'https://oauth2.googleapis.com/token': () => json({ id_token: jwt({ sub: 'g1', name: 'Ok', iss, azp: 'gid' }) }) });
    await withApp(googleOnly, fetch, async (app) => assert.equal((await app.login('google')).res.status, 302, iss));
  }
});

test('Discord : access_token absent ou avec espaces = 502 sans appeler /users/@me', async () => {
  for (const access_token of [undefined, '', 'tok avec espace', 'tok\r\nX-Inject: 1']) {
    const fetch = fakeFetch({
      'https://discord.com/api/oauth2/token': () => json({ access_token }),
      'https://discord.com/api/users/@me': () => json({ id: '42', username: 'u' }),
    });
    await withApp(both, fetch, async (app) => {
      assert.equal((await app.login('discord')).res.status, 502);
      assert.equal(fetch.calls.length, 1);
    });
  }
});

test('TRUST_PROXY=1 : IPv6 normalisée en /64 pour la limite par IP', () =>
  withApp(
    both,
    fakeFetch(),
    async (app) => {
      for (let i = 0; i < 20; i++) assert.equal((await app.call('/auth/google/start', { 'x-forwarded-for': `2001:db8:1234:5678::${i + 1}` })).status, 302);
      assert.equal((await app.call('/auth/google/start', { 'x-forwarded-for': '2001:db8:1234:5678:aaaa::1' })).status, 429);
      assert.equal((await app.call('/auth/google/start', { 'x-forwarded-for': '2001:db8:1234:9999::1' })).status, 302);
    },
    { env: { TRUST_PROXY: '1' } },
  ));

test('pending OAuth : plafond de 5 états actifs par IP (ne chasse pas un autre utilisateur)', () =>
  withApp(
    both,
    fakeFetch(googleOk('g1', 'Alice')),
    async (app) => {
      const victimStart = await app.call('/auth/google/start', { 'x-forwarded-for': '10.0.0.1' });
      const victimState = new URL(victimStart.headers.location).searchParams.get('state');
      const victimCookie = nameValue(victimStart.headers['set-cookie']);

      const starts = [];
      for (let i = 0; i < 6; i++) {
        const s = await app.call('/auth/google/start', { 'x-forwarded-for': '10.0.0.2' });
        assert.equal(s.status, 302);
        starts.push({ state: new URL(s.headers.location).searchParams.get('state'), cookie: nameValue(s.headers['set-cookie']) });
      }
      assert.equal((await app.call(`/auth/google/callback?code=c&state=${starts[0].state}`, { 'x-forwarded-for': '10.0.0.2', cookie: starts[0].cookie })).status, 400);
      assert.equal((await app.call(`/auth/google/callback?code=c&state=${starts[5].state}`, { 'x-forwarded-for': '10.0.0.2', cookie: starts[5].cookie })).status, 302);
      assert.equal((await app.call(`/auth/google/callback?code=c&state=${victimState}`, { 'x-forwarded-for': '10.0.0.1', cookie: victimCookie })).status, 302);
    },
    { env: { TRUST_PROXY: '1' } },
  ));

test('NB5 : cache-control no-store sur 302, nettoyage gunpla_oauth sur 400, remplacement de session existante', () =>
  withApp(both, fakeFetch(googleOk('g1', 'Alice')), async (app) => {
    const start = await app.call('/auth/google/start');
    assert.equal(start.status, 302);
    assert.equal(start.headers['cache-control'], 'no-store');
    const state = new URL(start.headers.location).searchParams.get('state');
    const oauthCookie = nameValue(start.headers['set-cookie']);

    const bad = await app.call('/auth/google/callback?code=c&state=invalide', { cookie: oauthCookie });
    assert.equal(bad.status, 400);
    assert.ok([bad.headers['set-cookie']].flat().some((c) => c.startsWith('gunpla_oauth=;') && c.includes('Max-Age=0')));

    const first = await app.call(`/auth/google/callback?code=c&state=${state}`, { cookie: oauthCookie });
    assert.equal(first.status, 302);
    assert.equal(first.headers['cache-control'], 'no-store');
    const oldSessionCookie = nameValue(first.headers['set-cookie'].find((c) => c.startsWith('gunpla_session=')));
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 1);

    const start2 = await app.call('/auth/google/start');
    const state2 = new URL(start2.headers.location).searchParams.get('state');
    const oauthCookie2 = nameValue(start2.headers['set-cookie']);
    const second = await app.call(`/auth/google/callback?code=c&state=${state2}`, { cookie: `${oldSessionCookie}; ${oauthCookie2}` });
    assert.equal(second.status, 302);
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 1);
    assert.equal(readSession(app.db, { headers: { cookie: oldSessionCookie } }), null);
  }));

test('TRUST_PROXY=1 : l\'IP est le dernier élément de X-Forwarded-For ; sinon X-Forwarded-For est ignoré', async () => {
  await withApp(both, fakeFetch(), async (app) => {
    for (let i = 0; i < 21; i++) await app.call('/auth/google/start', { 'x-forwarded-for': `1.1.1.${i}` });
    assert.equal((await app.call('/auth/google/start', { 'x-forwarded-for': '9.9.9.9' })).status, 429); // même socket : usurpation sans effet
  });
  await withApp(
    both,
    fakeFetch(),
    async (app) => {
      for (let i = 0; i < 20; i++) assert.equal((await app.call('/auth/google/start', { 'x-forwarded-for': `6.6.6.6, 2.2.2.2` })).status, 302);
      assert.equal((await app.call('/auth/google/start', { 'x-forwarded-for': '6.6.6.7, 2.2.2.2' })).status, 429); // même dernier élément
      assert.equal((await app.call('/auth/google/start', { 'x-forwarded-for': '6.6.6.6, 3.3.3.3' })).status, 302); // autre client derrière le proxy
    },
    { env: { TRUST_PROXY: '1' } },
  );
});
