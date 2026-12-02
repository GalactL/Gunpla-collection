import { LOCAL_USER, destroySession, readSession } from '../auth/session.js';

const MAX_BODY = 1024 * 1024;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Corps de requête trop volumineux'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, 'JSON invalide'));
      }
    });
    req.on('error', reject);
  });
}

// Hostnames accepted in the Host header (port must be the one actually listening):
// blocks DNS rebinding. Cross-site writes are blocked by the Origin check + strict JSON content-type.
export const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export const isLoopbackHost = (host) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(host).toLowerCase());

// Startup warning (French) when HOST exposes the unauthenticated site beyond this machine; null otherwise.
export const hostWarning = (host) =>
  isLoopbackHost(host) ? null : `Attention : le site n'a pas de mot de passe ; HOST=${host} l'ouvre à tout votre réseau.`;

// publicHost/publicOrigin (mode serveur, derrière un proxy) : l'hôte(+port) et l'origine publics de PUBLIC_URL remplacent LOCAL_HOSTS et le port d'écoute n'est plus comparé.
function checkOrigin(req, allowedHosts, publicHost, publicOrigin) {
  const host = String(req.headers.host ?? '').toLowerCase();
  if (publicHost) {
    if (host !== publicHost) throw new HttpError(403, 'Hôte non autorisé');
  } else {
    const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
    if (!m || !allowedHosts.includes(m[1]) || Number(m[2]) !== req.socket.localPort) throw new HttpError(403, 'Hôte non autorisé');
  }
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const origin = req.headers.origin;
  if (origin === undefined) {
    const sfs = req.headers['sec-fetch-site'];
    if (sfs && sfs !== 'same-origin') throw new HttpError(403, 'Origine non autorisée');
    return;
  }
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {}
  if (publicOrigin) {
    if (parsed?.origin.toLowerCase() !== publicOrigin) throw new HttpError(403, 'Origine non autorisée');
  } else if (parsed?.host.toLowerCase() !== host) {
    throw new HttpError(403, 'Origine non autorisée');
  }
}

// Handler: (req, res, { params, query, body }). Either write to res yourself
// (HTML, files, uploads) or return a value: undefined -> 204, else JSON 200.
// Throw HttpError(status, message) for error replies.
// body is the parsed JSON only when content-type is application/json;
// otherwise the request stream is left unread (uploads).
// auth = { config, db } (config de loadAuthConfig). Sans auth ou hors mode serveur : mode local, req.user = utilisateur implicite.
// Mode serveur : req.user = { id, displayName, admin } d'une session valide, sinon null.
export function createRouter({ allowedHosts = LOCAL_HOSTS, auth } = {}) {
  const routes = [];
  const serverMode = Boolean(auth?.config.serverMode);
  const publicHost = serverMode ? new URL(auth.config.publicUrl).host.toLowerCase() : null;
  const publicOrigin = serverMode ? auth.config.publicUrl.toLowerCase() : null;
  const resolveUser = (req) => {
    if (!serverMode) return LOCAL_USER;
    const s = readSession(auth.db, req);
    if (!s) return null;
    const envAdmin = auth.config.admins.has(`${s.provider}:${s.providerId}`);
    const admin = envAdmin || Boolean(s.isAdmin);
    const adminSource = envAdmin ? 'env' : s.isAdmin ? 'db' : null;
    const user = { id: s.id, displayName: s.displayName, admin };
    Object.defineProperty(user, 'adminSource', { value: adminSource, enumerable: false });
    return user;
  };
  // Mode serveur : toute réponse JSON peut dépendre du cookie, donc jamais partagée ni mise en cache.
  const json = (res, status, data) => {
    if (serverMode) (res.setHeader('cache-control', 'private, no-store'), res.setHeader('vary', 'cookie'));
    sendJson(res, status, data);
  };
  const self = {
    add(method, pattern, handler) {
      const keys = [];
      const re = new RegExp(
        '^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$',
      );
      routes.push({ method: method.toUpperCase(), re, keys, handler });
    },
    async handle(req, res) {
      try {
        checkOrigin(req, allowedHosts, publicHost, publicOrigin);
        req.user = resolveUser(req);
        const url = new URL(req.url, 'http://localhost');
        let pathMatched = false;
        for (const r of routes) {
          const m = r.re.exec(url.pathname);
          if (!m) continue;
          pathMatched = true;
          if (r.method !== req.method) continue;
          const params = {};
          try {
            r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
          } catch {
            throw new HttpError(400, 'Adresse invalide');
          }
          const isJson = /^\s*application\/json\s*(;|$)/i.test(req.headers['content-type'] || '');
          const body = isJson ? await readJson(req) : undefined;
          const out = await r.handler(req, res, { params, query: url.searchParams, body });
          if (!res.headersSent) {
            if (out === undefined) {
              res.writeHead(204);
              res.end();
            } else json(res, 200, out);
          }
          return;
        }
        throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'Méthode non autorisée' : 'Introuvable');
      } catch (err) {
        if (res.headersSent) return res.end();
        if (err instanceof HttpError) return json(res, err.status, { error: err.message });
        console.error(err);
        json(res, 500, { error: 'Erreur interne' });
      }
    },
  };
  self.add('POST', '/auth/logout', (req, res) => {
    if (serverMode) destroySession(auth.db, req, res);
  });
  return self;
}
