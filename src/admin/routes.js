import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HttpError, sendJson } from '../routes/index.js';
import { requireAdmin } from '../auth/guard.js';
import {
  LINK_COLUMNS,
  MAX_BYTES,
  MIME,
  avatarsDir,
  deleteAllUserPhotos,
  deleteKitUserPhotos,
  deleteOfficialPhoto,
  deleteUserPhoto,
  getUserPhoto,
  photosDir,
  readRaw,
  rmFile,
  saveOfficialPhoto,
  unlinkPhotoFiles,
} from '../photos/store.js';

const MAX_LIMIT = 100;
const STATUSES = ['souhaite', 'possede', 'monte'];
const TRI_VALUES = new Set(['0', '1', 'all']);
const MAX_PRICE_CENTS = 100_000 * 100;

const idOf = (raw, msg = 'Introuvable') => {
  if (!/^[1-9]\d{0,14}$/.test(String(raw ?? ''))) throw new HttpError(404, msg);
  return Number(raw);
};

const intParam = (query, name, def, min, max) => {
  const raw = query.get(name);
  if (raw === null || raw === '') return def;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, `Paramètre « ${name} » invalide`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new HttpError(400, `Paramètre « ${name} » invalide`);
  return n;
};

const triParam = (query, name) => {
  const raw = query.get(name);
  if (raw === null || raw === '') return 'all';
  if (!TRI_VALUES.has(raw)) throw new HttpError(400, `Paramètre « ${name} » invalide`);
  return raw;
};

const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');

function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function assertObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Corps JSON objet attendu');
  }
}

function parseFlag(v, name) {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === 0 || v === 1) return v;
  throw new HttpError(400, `Le champ « ${name} » doit être un booléen`);
}

function parseOptionalText(v, name, maxLen = 200) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new HttpError(400, `Le champ « ${name} » doit être une chaîne`);
  const t = v.trim();
  if (!t) return null;
  if (t.length > maxLen) throw new HttpError(400, `Le champ « ${name} » est trop long`);
  return t;
}

function parseReleaseDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (!isDate(v)) throw new HttpError(400, 'Le champ « release_date » doit être au format AAAA-MM-JJ ou null');
  return v;
}

function parsePriceCents(v) {
  if (v === null || v === undefined || v === '') return null;
  if (!Number.isInteger(v) || v < 0 || v > MAX_PRICE_CENTS) {
    throw new HttpError(400, 'Le champ « price_cents » doit être un entier positif ou null');
  }
  return v;
}

const isEnvAdmin = (authConfig, row) => authConfig.admins.has(`${row.provider}:${row.provider_id}`);

const USER_SELECT = `
  SELECT u.id, u.provider, u.provider_id, u.display_name, u.created_at, u.is_admin, u.banned_at,
         (SELECT COUNT(*) FROM copies c WHERE c.user_id = u.id) AS copies_count,
         (SELECT COUNT(*) FROM user_photos up WHERE up.user_id = u.id) AS photos_count,
         (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS sessions_count
  FROM users u`;

function formatUser(authConfig, row) {
  const envAdmin = isEnvAdmin(authConfig, row);
  const admin = envAdmin || Boolean(row.is_admin);
  const adminSource = envAdmin ? 'env' : row.is_admin ? 'db' : null;
  return {
    id: row.id,
    provider: row.provider,
    displayName: row.display_name,
    createdAt: row.created_at,
    admin,
    adminSource,
    bannedAt: row.banned_at ?? null,
    copiesCount: Number(row.copies_count ?? 0),
    photosCount: Number(row.photos_count ?? 0),
    sessionsCount: Number(row.sessions_count ?? 0),
  };
}

const KIT_SELECT = `
  SELECT k.id, k.source_id, k.raw_title, k.title, k.grade, k.scale, k.series, k.franchise, k.shelf,
         k.release_date, k.source_url, k.imported_at, k.price_cents, k.price_source, k.price_state,
         k.price_checked_at, k.hidden, k.removed, k.manual_override,
         (SELECT COUNT(*) FROM copies c WHERE c.kit_id = k.id) AS copies_count,
         p.file AS photo_file, p.kind AS photo_kind, p.updated_at AS photo_updated_at,
         ${LINK_COLUMNS}
  FROM kits k
  LEFT JOIN photos p ON p.kit_id = k.id AND p.kind = 'auto'
  LEFT JOIN image_links l ON l.kit_id = k.id`;

function formatKit(row) {
  return {
    id: row.id,
    source_id: row.source_id,
    raw_title: row.raw_title,
    title: row.title,
    grade: row.grade,
    scale: row.scale,
    series: row.series,
    franchise: row.franchise,
    shelf: row.shelf,
    release_date: row.release_date,
    source_url: row.source_url,
    imported_at: row.imported_at,
    price_cents: row.price_cents,
    price_source: row.price_source,
    price_state: row.price_state,
    price_checked_at: row.price_checked_at,
    hidden: row.hidden,
    removed: row.removed,
    manualOverride: Boolean(row.manual_override),
    copiesCount: Number(row.copies_count ?? 0),
    photo_file: row.photo_file ?? null,
    photo_kind: row.photo_kind ?? null,
    photo_updated_at: row.photo_updated_at ?? null,
    photo_link: row.photo_link ?? null,
    photo_thumb: row.photo_thumb ?? null,
    photo_uncertain: row.photo_uncertain ?? 0,
  };
}

const getAdminKit = (db, id) => {
  const row = db.prepare(`${KIT_SELECT} WHERE k.id = ?`).get(id);
  return row ? formatKit(row) : null;
};

const getAdminUser = (db, authConfig, id) => {
  const row = db.prepare(`${USER_SELECT} WHERE u.id = ?`).get(Date.now(), id);
  return row ? formatUser(authConfig, row) : null;
};

// Routes d'administration : enregistrées par server.js uniquement en mode serveur (authConfig.serverMode).
export default function registerAdmin(router, { db, dataDir, authConfig }) {
  // --- Utilisateurs ---

  router.add('GET', '/api/admin/users', (req) => {
    requireAdmin(req);
    const rows = db.prepare(`${USER_SELECT} ORDER BY u.id ASC`).all(Date.now());
    return { users: rows.map((r) => formatUser(authConfig, r)) };
  });

  router.add('POST', '/api/admin/users/:id/revoke-sessions', (req, res, { params }) => {
    requireAdmin(req);
    const targetId = idOf(params.id, 'Utilisateur introuvable');
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(targetId)) {
      throw new HttpError(404, 'Utilisateur introuvable');
    }
    const r = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
    return { revoked: Number(r.changes) };
  });

  router.add('PATCH', '/api/admin/users/:id', (req, res, { params, body }) => {
    const actor = requireAdmin(req);
    const targetId = idOf(params.id, 'Utilisateur introuvable');
    const target = db.prepare('SELECT id, provider, provider_id, is_admin, banned_at FROM users WHERE id = ?').get(targetId);
    if (!target) throw new HttpError(404, 'Utilisateur introuvable');
    assertObject(body);

    const hasBanned = Object.hasOwn(body, 'banned');
    const hasAdmin = Object.hasOwn(body, 'admin');
    if (!hasBanned && !hasAdmin) throw new HttpError(400, 'Aucune modification fournie');
    if (hasBanned && typeof body.banned !== 'boolean') throw new HttpError(400, 'Le champ « banned » doit être un booléen');
    if (hasAdmin && typeof body.admin !== 'boolean') throw new HttpError(400, 'Le champ « admin » doit être un booléen');

    if (target.id === actor.id) {
      if (body.banned === true) throw new HttpError(409, 'Impossible de vous bannir vous-même.');
      if (body.admin === false) throw new HttpError(409, 'Impossible de vous retirer vos propres droits administrateur.');
    }
    if (isEnvAdmin(authConfig, target)) {
      if (hasBanned) throw new HttpError(403, 'Impossible de modifier le bannissement d’un administrateur défini par ADMIN_IDS.');
      if (hasAdmin) throw new HttpError(403, 'Impossible de modifier les droits d’un administrateur défini par ADMIN_IDS.');
    }

    db.exec('BEGIN');
    try {
      if (hasBanned) {
        const bannedAt = body.banned ? new Date().toISOString() : null;
        db.prepare('UPDATE users SET banned_at = ? WHERE id = ?').run(bannedAt, targetId);
        if (body.banned) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
      }
      if (hasAdmin) {
        db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(body.admin ? 1 : 0, targetId);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return getAdminUser(db, authConfig, targetId);
  });

  router.add('DELETE', '/api/admin/users/:id', (req, res, { params }) => {
    const actor = requireAdmin(req);
    const targetId = idOf(params.id, 'Utilisateur introuvable');
    const target = db.prepare('SELECT id, provider, provider_id, avatar_file FROM users WHERE id = ?').get(targetId);
    if (!target) throw new HttpError(404, 'Utilisateur introuvable');
    if (target.id === actor.id) throw new HttpError(409, 'Impossible de supprimer votre propre compte.');
    if (isEnvAdmin(authConfig, target)) throw new HttpError(403, 'Impossible de supprimer un administrateur défini par ADMIN_IDS.');

    let filesToDelete;
    db.exec('BEGIN');
    try {
      filesToDelete = deleteAllUserPhotos(db, dataDir, targetId, { unlink: false });
      db.prepare('DELETE FROM copies WHERE user_id = ?').run(targetId);
      db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    unlinkPhotoFiles(dataDir, filesToDelete);
    if (target.avatar_file) rmFile(avatarsDir(dataDir), target.avatar_file);
  });

  // --- Catalogue global ---

  router.add('GET', '/api/admin/kits', (req, res, { query }) => {
    requireAdmin(req);
    const page = intParam(query, 'page', 1, 1, Number.MAX_SAFE_INTEGER);
    const limit = intParam(query, 'limit', 50, 1, MAX_LIMIT);
    const offset = (page - 1) * limit;
    const hidden = triParam(query, 'hidden');
    const removed = triParam(query, 'removed');
    const q = (query.get('q') || '').trim();

    const where = [];
    const args = [];
    if (hidden !== 'all') (where.push('k.hidden = ?'), args.push(Number(hidden)));
    if (removed !== 'all') (where.push('k.removed = ?'), args.push(Number(removed)));
    if (q) {
      const like = `%${escapeLike(q)}%`;
      where.push("(k.title LIKE ? ESCAPE '\\' OR k.raw_title LIKE ? ESCAPE '\\' OR k.series LIKE ? ESCAPE '\\' OR k.franchise LIKE ? ESCAPE '\\' OR k.source_id LIKE ? ESCAPE '\\' OR k.grade LIKE ? ESCAPE '\\')");
      args.push(like, like, like, like, like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM kits k ${clause}`).get(...args).n;
    const kits = db
      .prepare(`${KIT_SELECT} ${clause} ORDER BY k.id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset)
      .map(formatKit);
    return { total, page, limit, kits };
  });

  router.add('POST', '/api/admin/kits', (req, res, { body }) => {
    requireAdmin(req);
    assertObject(body);
    const title = parseOptionalText(body.title, 'title', 300);
    if (!title) throw new HttpError(400, 'Le titre est obligatoire.');

    const grade = parseOptionalText(body.grade, 'grade', 50);
    const scale = parseOptionalText(body.scale, 'scale', 50);
    const series = parseOptionalText(body.series, 'series', 200);
    const franchise = parseOptionalText(body.franchise, 'franchise', 100);
    const shelf = parseOptionalText(body.shelf, 'shelf', 100);
    const releaseDate = parseReleaseDate(body.release_date);
    const priceCents = parsePriceCents(body.price_cents);
    const hidden = Object.hasOwn(body, 'hidden') ? parseFlag(body.hidden, 'hidden') : 0;

    const now = new Date().toISOString();
    const sourceId = `manual:${randomUUID()}`;
    const priceSource = priceCents !== null ? 'manual' : null;
    const priceState = priceCents !== null ? 'priced' : null;
    const priceCheckedAt = priceCents !== null ? now : null;

    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO kits (source_id, raw_title, title, grade, scale, series, franchise, shelf, release_date,
                           imported_at, hidden, price_cents, price_source, price_state, price_checked_at, manual_override)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1)`,
      )
      .run(sourceId, title, title, grade, scale, series, franchise, shelf, releaseDate, hidden, priceCents, priceSource, priceState, priceCheckedAt);

    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('vary', 'cookie');
    sendJson(res, 201, getAdminKit(db, Number(lastInsertRowid)));
  });

  router.add('PATCH', '/api/admin/kits/:id', (req, res, { params, body }) => {
    requireAdmin(req);
    const kitId = idOf(params.id, 'Kit introuvable');
    if (!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kitId)) {
      throw new HttpError(404, 'Kit introuvable');
    }
    assertObject(body);

    const sets = [];
    const args = [];
    const assign = (col, val) => (sets.push(`${col} = ?`), args.push(val));

    if (Object.hasOwn(body, 'title')) {
      const title = parseOptionalText(body.title, 'title', 300);
      if (!title) throw new HttpError(400, 'Le titre ne peut pas être vide.');
      assign('title', title);
    }
    for (const [field, maxLen] of [['grade', 50], ['scale', 50], ['series', 200], ['franchise', 100], ['shelf', 100]]) {
      if (Object.hasOwn(body, field)) assign(field, parseOptionalText(body[field], field, maxLen));
    }
    if (Object.hasOwn(body, 'release_date')) assign('release_date', parseReleaseDate(body.release_date));
    if (Object.hasOwn(body, 'price_cents')) {
      const priceCents = parsePriceCents(body.price_cents);
      assign('price_cents', priceCents);
      if (priceCents !== null) {
        assign('price_source', 'manual');
        assign('price_state', 'priced');
        assign('price_checked_at', new Date().toISOString());
      } else {
        assign('price_source', null);
        assign('price_state', null);
        assign('price_checked_at', null);
      }
    }
    if (Object.hasOwn(body, 'hidden')) assign('hidden', parseFlag(body.hidden, 'hidden'));

    if (!sets.length) throw new HttpError(400, 'Aucune modification fournie');
    sets.push('manual_override = 1');
    db.prepare(`UPDATE kits SET ${sets.join(', ')} WHERE id = ?`).run(...args, kitId);
    return getAdminKit(db, kitId);
  });

  router.add('DELETE', '/api/admin/kits/:id', (req, res, { params }) => {
    requireAdmin(req);
    const kitId = idOf(params.id, 'Kit introuvable');
    if (!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kitId)) {
      throw new HttpError(404, 'Kit introuvable');
    }
    if (db.prepare('SELECT 1 FROM copies WHERE kit_id = ? LIMIT 1').get(kitId)) {
      throw new HttpError(409, 'Impossible de supprimer un kit présent dans des collections ; masquez-le plutôt.');
    }

    const filesToDelete = [];
    db.exec('BEGIN');
    try {
      const officialFile = deleteOfficialPhoto(db, dataDir, kitId, { unlink: false });
      if (officialFile) filesToDelete.push(officialFile);
      filesToDelete.push(...deleteKitUserPhotos(db, dataDir, kitId, { unlink: false }));
      db.prepare('DELETE FROM image_links WHERE kit_id = ?').run(kitId);
      db.prepare('DELETE FROM photo_refusals WHERE kit_id = ?').run(kitId);
      db.prepare('DELETE FROM kit_reads WHERE kit_id = ?').run(kitId);
      db.prepare('DELETE FROM kits WHERE id = ?').run(kitId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    unlinkPhotoFiles(dataDir, filesToDelete);
  });

  router.add('PUT', '/api/admin/kits/:id/photo', async (req, res, { params }) => {
    requireAdmin(req);
    const kitId = idOf(params.id, 'Kit introuvable');
    if (!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kitId)) {
      throw new HttpError(404, 'Kit introuvable');
    }
    const bytes = await readRaw(req, MAX_BYTES);
    const saved = saveOfficialPhoto(db, dataDir, kitId, bytes);
    return { ...saved, uncertain: 0 };
  });

  router.add('DELETE', '/api/admin/kits/:id/photo', (req, res, { params }) => {
    requireAdmin(req);
    const kitId = idOf(params.id, 'Kit introuvable');
    if (!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kitId)) {
      throw new HttpError(404, 'Kit introuvable');
    }
    deleteOfficialPhoto(db, dataDir, kitId);
  });

  // --- Collections utilisateurs (lecture + modération) ---

  router.add('GET', '/api/admin/copies', (req, res, { query }) => {
    requireAdmin(req);
    const page = intParam(query, 'page', 1, 1, Number.MAX_SAFE_INTEGER);
    const limit = intParam(query, 'limit', 50, 1, MAX_LIMIT);
    const offset = (page - 1) * limit;
    const userId = intParam(query, 'userId', null, 1, Number.MAX_SAFE_INTEGER);
    const status = (query.get('status') || '').trim();
    if (status && !STATUSES.includes(status)) throw new HttpError(400, 'Paramètre « status » invalide');
    const q = (query.get('q') || '').trim();

    const where = [];
    const args = [];
    if (userId !== null) (where.push('c.user_id = ?'), args.push(userId));
    if (status) (where.push('c.status = ?'), args.push(status));
    if (q) {
      const like = `%${escapeLike(q)}%`;
      where.push("(k.title LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\' OR c.notes LIKE ? ESCAPE '\\')");
      args.push(like, like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db
      .prepare(`SELECT COUNT(*) AS n FROM copies c LEFT JOIN users u ON u.id = c.user_id JOIN kits k ON k.id = c.kit_id ${clause}`)
      .get(...args).n;
    const copies = db
      .prepare(
        `SELECT c.id, c.user_id, c.kit_id, c.status, c.notes, c.price_cents, c.purchased_on, c.purchased_at, c.created_at,
                u.display_name AS user_display_name, u.provider AS user_provider,
                k.title AS kit_title, k.grade AS kit_grade, k.scale AS kit_scale
         FROM copies c
         LEFT JOIN users u ON u.id = c.user_id
         JOIN kits k ON k.id = c.kit_id
         ${clause}
         ORDER BY c.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset)
      .map((r) => ({
        id: r.id,
        userId: r.user_id ?? null,
        userDisplayName: r.user_display_name ?? null,
        userProvider: r.user_provider ?? null,
        kitId: r.kit_id,
        kitTitle: r.kit_title,
        kitGrade: r.kit_grade,
        kitScale: r.kit_scale,
        status: r.status,
        notes: r.notes,
        price_cents: r.price_cents,
        purchased_on: r.purchased_on,
        purchased_at: r.purchased_at,
        created_at: r.created_at,
      }));
    return { total, page, limit, copies };
  });

  router.add('DELETE', '/api/admin/copies/:id', (req, res, { params }) => {
    requireAdmin(req);
    const copyId = idOf(params.id, 'Exemplaire introuvable');
    const r = db.prepare('DELETE FROM copies WHERE id = ?').run(copyId);
    if (!r.changes) throw new HttpError(404, 'Exemplaire introuvable');
  });

  router.add('GET', '/api/admin/user-photos', (req, res, { query }) => {
    requireAdmin(req);
    const userId = intParam(query, 'userId', null, 1, Number.MAX_SAFE_INTEGER);
    const where = userId !== null ? 'WHERE up.user_id = ?' : '';
    const args = userId !== null ? [userId] : [];
    const photos = db
      .prepare(
        `SELECT up.user_id, up.kit_id, up.file, up.updated_at,
                u.display_name AS user_display_name, u.provider AS user_provider,
                k.title AS kit_title, k.grade AS kit_grade
         FROM user_photos up
         JOIN users u ON u.id = up.user_id
         JOIN kits k ON k.id = up.kit_id
         ${where}
         ORDER BY up.updated_at DESC, up.user_id ASC, up.kit_id ASC`,
      )
      .all(...args)
      .map((r) => ({
        userId: r.user_id,
        userDisplayName: r.user_display_name,
        userProvider: r.user_provider,
        kitId: r.kit_id,
        kitTitle: r.kit_title,
        kitGrade: r.kit_grade,
        file: r.file,
        updatedAt: r.updated_at,
        url: `/api/admin/user-photos/${r.user_id}/${r.kit_id}`,
      }));
    return { photos };
  });

  router.add('GET', '/api/admin/user-photos/:userId/:kitId', (req, res, { params }) => {
    requireAdmin(req);
    const userId = idOf(params.userId, 'Photo introuvable');
    const kitId = idOf(params.kitId, 'Photo introuvable');
    const row = getUserPhoto(db, userId, kitId);
    if (!row) throw new HttpError(404, 'Photo introuvable');
    const ext = row.file.split('.').pop();
    let body;
    try {
      body = readFileSync(join(photosDir(dataDir), basename(row.file)));
    } catch {
      throw new HttpError(404, 'Photo introuvable');
    }
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'private, no-store',
      vary: 'Cookie',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
  });

  router.add('DELETE', '/api/admin/user-photos/:userId/:kitId', (req, res, { params }) => {
    requireAdmin(req);
    const userId = idOf(params.userId, 'Photo introuvable');
    const kitId = idOf(params.kitId, 'Photo introuvable');
    if (!deleteUserPhoto({ db, dataDir, userId, kitId })) {
      throw new HttpError(404, 'Photo introuvable');
    }
  });
}
