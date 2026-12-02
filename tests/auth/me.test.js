import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createServer } from '../../src/server.js';
import { loadAuthConfig } from '../../src/auth/config.js';
import { createSession } from '../../src/auth/session.js';
import { tmpDataDir } from '../helpers/index.js';

const PUBLIC = 'gunpla.example.org';
const serverConfig = loadAuthConfig({ GOOGLE_CLIENT_ID: 'i', GOOGLE_CLIENT_SECRET: 's', PUBLIC_URL: `https://${PUBLIC}`, ADMIN_IDS: 'google:boss' });

async function withServer(authConfig, fn) {
  const tmp = tmpDataDir();
  const app = createServer({ dataDir: tmp.dir, allowedHosts: [PUBLIC, '127.0.0.1'], authConfig });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  // node:http (fetch ne laisse pas fixer l'en-tête Host, que le mode serveur contrôle)
  const me = (cookie) =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: app.server.address().port, path: '/api/me', headers: { host: authConfig?.serverMode ? PUBLIC : `127.0.0.1:${app.server.address().port}`, ...(cookie ? { cookie } : {}) } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end();
    });
  try {
    await fn(app, me);
  } finally {
    await app.close();
    tmp.cleanup();
  }
}
const addUser = (db, id, name) =>
  Number(db.prepare("INSERT INTO users (provider, provider_id, display_name, created_at) VALUES ('google', ?, ?, '2026-01-01')").run(id, name).lastInsertRowid);

test('/api/me en mode local : { mode: "local" }', () =>
  withServer(undefined, async (app, me) => {
    const r = await me();
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.text), { mode: 'local' });
  }));

test("/api/me en mode serveur : anonyme, connecté, administrateur ; jamais d'identifiant de fournisseur", () =>
  withServer(serverConfig, async (app, me) => {
    assert.deepEqual(JSON.parse((await me()).text), { mode: 'server', user: null });
    const alice = addUser(app.db, 'g-alice', 'Alice');
    const boss = addUser(app.db, 'boss', 'Chef');
    const a = await me(createSession(app.db, alice).cookie.split(';')[0]);
    assert.deepEqual(JSON.parse(a.text), { mode: 'server', user: { displayName: 'Alice', admin: false } });
    const b = await me(createSession(app.db, boss).cookie.split(';')[0]);
    assert.deepEqual(JSON.parse(b.text), { mode: 'server', user: { displayName: 'Chef', admin: true } });
    for (const t of [a.text, b.text]) assert.ok(!/g-alice|boss|google/.test(t.replace('Chef', '')));
  }));
