import { createHash, randomBytes } from 'node:crypto';

export const SESSION_COOKIE = 'gunpla_session';
export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

// Mode local : un seul utilisateur implicite, administrateur, jamais de 401, jamais de cookie.
export const LOCAL_USER = Object.freeze({ id: 0, admin: true, local: true });

// Seul le hash du jeton est stocké : une base copiée ne permet pas de se connecter.
const hash = (token) => createHash('sha256').update(token).digest('hex');
const cookie = (value, maxAgeSeconds) => `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;

export function cookieValue(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || null;
  }
  return null;
}
const tokenOf = (req) => cookieValue(req, SESSION_COOKIE);

// Mode serveur seulement (HTTPS derrière le proxy) : le mode local n'appelle jamais ceci, donc aucun cookie.
// Retourne { cookie, expiresAt } ; l'appelant fait res.setHeader('set-cookie', cookie). Purge aussi les sessions expirées.
export function createSession(db, userId, now = Date.now()) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + SESSION_MS;
  db.prepare('INSERT INTO sessions (id_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hash(token), userId, expiresAt);
  return { cookie: cookie(token, SESSION_MS / 1000), expiresAt };
}

// -> { id, provider, providerId, displayName, isAdmin, bannedAt } ou null (absente, inconnue, expirée ou bannie).
export function readSession(db, req, now = Date.now()) {
  const token = tokenOf(req);
  if (!token) return null;
  const idHash = hash(token);
  const row =
    db
      .prepare(
        `SELECT u.id, u.provider, u.provider_id AS providerId, u.display_name AS displayName,
                u.is_admin AS isAdmin, u.banned_at AS bannedAt
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.expires_at > ?`,
      )
      .get(idHash, now) ?? null;
  if (!row) return null;
  if (row.bannedAt) {
    db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(idHash);
    return null;
  }
  return row;
}

export function destroySession(db, req, res) {
  const token = tokenOf(req);
  if (token) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hash(token));
  if (res) res.setHeader('set-cookie', cookie('', 0));
}
