import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAuthConfig } from '../../src/auth/config.js';

const google = { GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsecret' };

test('config : rien de configuré = mode local', () => {
  const c = loadAuthConfig({});
  assert.equal(c.serverMode, false);
  assert.deepEqual(c.providers, {});
  assert.equal(c.publicUrl, null);
});

test('config : mode serveur seulement avec identifiant ET secret', () => {
  assert.equal(loadAuthConfig({ GOOGLE_CLIENT_ID: 'gid' }).serverMode, false);
  assert.equal(loadAuthConfig({ DISCORD_CLIENT_SECRET: 's' }).serverMode, false);
  const c = loadAuthConfig({ ...google, DISCORD_CLIENT_ID: 'did', PUBLIC_URL: 'https://gunpla.example.org/' });
  assert.equal(c.serverMode, true);
  assert.deepEqual(Object.keys(c.providers), ['google']);
  assert.deepEqual(c.providers.google, { clientId: 'gid', clientSecret: 'gsecret' });
  assert.equal(c.publicUrl, 'https://gunpla.example.org');
});

test('config : PUBLIC_URL manquant ou non https = erreur claire en mode serveur, sans secret dans le message', () => {
  for (const PUBLIC_URL of [undefined, '', 'gunpla.example.org', 'http://gunpla.example.org']) {
    assert.throws(
      () => loadAuthConfig({ ...google, PUBLIC_URL }),
      (err) => /PUBLIC_URL/.test(err.message) && !err.message.includes('gsecret'),
    );
  }
  assert.doesNotThrow(() => loadAuthConfig({ PUBLIC_URL: 'http://localhost' })); // mode local : ignoré
});

test('config : ADMIN_IDS parsé, entrée invalide refusée', () => {
  const env = { ...google, PUBLIC_URL: 'https://g.example.org' };
  const c = loadAuthConfig({ ...env, ADMIN_IDS: ' google:123 , discord:456,, ' });
  assert.deepEqual([...c.admins].sort(), ['discord:456', 'google:123']);
  assert.equal(loadAuthConfig(env).admins.size, 0);
  assert.throws(() => loadAuthConfig({ ...env, ADMIN_IDS: 'facebook:1' }), /ADMIN_IDS/);
});
