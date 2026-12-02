import { HttpError } from '../routes/index.js';
import { cookieValue, createSession, destroySession } from './session.js';
import { LABELS, authorizeUrl, fetchIdentity, randomToken } from './oauth.js';

const STATE_COOKIE = 'gunpla_oauth';
const STATE_MS = 10 * 60 * 1000;
const MAX_PENDING = 1000;
const MAX_PENDING_PER_IP = 5;
const MAX_HITS = 10_000;
const SWEEP_MS = 10_000;
const LIMIT = { max: 20, windowMs: 60_000 };
const stateCookie = (value, maxAge) => `${STATE_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/auth; Max-Age=${maxAge}`;
const BANNED_HTML = `<!DOCTYPE html>
<html lang="fr">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Compte suspendu</title></head>
<body><main><h1>Compte suspendu</h1><p>Compte suspendu par un administrateur.</p><p><a href="/">Retour à l’accueil</a></p></main></body>
</html>`;

// Mode serveur seulement (index.js du serveur l'appelle quand authConfig.serverMode).
// ctx : { db, authConfig, fetch?, env? } ; fetch et env sont injectables pour les tests.
export default function registerAuth(router, ctx) {
  const { db, authConfig } = ctx;
  const doFetch = ctx.fetch ?? globalThis.fetch;
  // Derrière un proxy, remoteAddress est celle du proxy : sans TRUST_PROXY=1 on garde la socket (X-Forwarded-For est falsifiable).
  // Avec TRUST_PROXY=1 on prend le dernier élément de X-Forwarded-For (celui que le proxy de confiance a ajouté).
  const trustProxy = (ctx.env ?? process.env).TRUST_PROXY === '1';
  const hits = new Map(); // ip -> horodatages (fenêtre glissante) ; shortcut: en mémoire, perdu au redémarrage, à remplacer si plusieurs processus
  const pending = new Map(); // state -> { provider, verifier, expires, ip } ; le verifier ne quitte jamais le serveur
  let lastSweep = 0;

  const clientIp = (req) => {
    const fwd = trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
    const ip = fwd || req.socket.remoteAddress || '?';
    return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
  };

  const limit = (req) => {
    const now = Date.now();
    const ip = clientIp(req);
    if (now - lastSweep >= SWEEP_MS) {
      lastSweep = now;
      for (const [k, v] of hits) if (v.at(-1) <= now - LIMIT.windowMs) hits.delete(k);
    }
    const recent = (hits.get(ip) ?? []).filter((t) => t > now - LIMIT.windowMs);
    hits.delete(ip);
    if (recent.length >= LIMIT.max) {
      hits.set(ip, recent);
      throw new HttpError(429, 'Trop de tentatives, réessayez dans une minute.');
    }
    recent.push(now);
    if (hits.size >= MAX_HITS) hits.delete(hits.keys().next().value);
    hits.set(ip, recent);
    return ip;
  };
  const credentials = (provider) => {
    const c = Object.hasOwn(authConfig.providers, provider) ? authConfig.providers[provider] : null;
    if (!c) throw new HttpError(404, 'Fournisseur de connexion inconnu');
    return c;
  };
  const redirectUri = (provider) => `${authConfig.publicUrl}/auth/${provider}/callback`;

  // Sans limite par IP : l'interface l'appelle à chaque page (derrière un proxy sans TRUST_PROXY, toute la clientèle partage une IP). Réponse statique, sans secret.
  router.add('GET', '/auth/providers', () => {
    return Object.keys(authConfig.providers).map((id) => ({ id, label: LABELS[id] }));
  });

  router.add('GET', '/auth/:provider/start', (req, res, { params }) => {
    const ip = limit(req);
    const { clientId } = credentials(params.provider);
    const now = Date.now();
    let countForIp = 0;
    let oldestForIp;
    for (const [k, v] of pending) {
      if (v.expires <= now) pending.delete(k);
      else if (v.ip === ip) {
        if (!oldestForIp) oldestForIp = k;
        countForIp++;
      }
    }
    if (countForIp >= MAX_PENDING_PER_IP) pending.delete(oldestForIp);
    else if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
    const state = randomToken();
    const verifier = randomToken();
    pending.set(state, { provider: params.provider, verifier, expires: now + STATE_MS, ip });
    res.writeHead(302, {
      location: authorizeUrl(params.provider, clientId, redirectUri(params.provider), state, verifier),
      'set-cookie': stateCookie(state, STATE_MS / 1000),
      'cache-control': 'no-store',
    });
    res.end();
  });

  router.add('GET', '/auth/:provider/callback', async (req, res, { params, query }) => {
    limit(req);
    const creds = credentials(params.provider);
    const clear = stateCookie('', 0);
    const state = query.get('state');
    const entry = state && state === cookieValue(req, STATE_COOKIE) ? pending.get(state) : undefined;
    if (!entry || entry.provider !== params.provider || entry.expires <= Date.now()) {
      if (entry && entry.expires <= Date.now()) pending.delete(state);
      res.setHeader('set-cookie', clear);
      throw new HttpError(400, 'Connexion refusée : la demande est invalide ou expirée. Recommencez.');
    }
    pending.delete(state); // à usage unique : rejouer le callback échoue
    res.setHeader('set-cookie', clear); // aussi posé sur les erreurs ci-dessous (sendJson fusionne les en-têtes déjà fixés)
    const code = query.get('code');
    if (query.get('error') || !code) throw new HttpError(400, 'Connexion annulée ou refusée.');

    const { providerId, displayName } = await fetchIdentity(params.provider, creds, { redirectUri: redirectUri(params.provider), code, verifier: entry.verifier, fetch: doFetch });
    const { id, banned_at: bannedAt } = db
      .prepare(
        `INSERT INTO users (provider, provider_id, display_name, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (provider, provider_id) DO UPDATE SET display_name = CASE WHEN users.banned_at IS NULL THEN excluded.display_name ELSE users.display_name END RETURNING id, banned_at`,
      )
      .get(params.provider, providerId, displayName, new Date().toISOString());
    destroySession(db, req);
    if (bannedAt) {
      res.writeHead(403, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': clear,
        'cache-control': 'no-store',
      });
      res.end(BANNED_HTML);
      return;
    }
    res.writeHead(302, { location: '/', 'set-cookie': [createSession(db, id).cookie, clear], 'cache-control': 'no-store' });
    res.end();
  });
}
