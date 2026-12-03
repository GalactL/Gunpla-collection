import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from '../routes/index.js';
import { LINK_COLUMNS, USER_MAX_BYTES, avatarsDir, detectExt, rmFile } from '../photos/store.js';

export const BIO_MAX_LENGTH = 280;

const formatProfile = (row) => ({
  id: row.id,
  displayName: row.display_name,
  isPublic: Boolean(row.is_public),
  bio: row.bio ?? '',
  hasAvatar: Boolean(row.avatar_file),
});

export function getProfile(db, userId) {
  const row = db.prepare('SELECT id, display_name, is_public, bio, avatar_file FROM users WHERE id = ?').get(userId);
  return row ? formatProfile(row) : null;
}

export function updateProfile(db, userId, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Corps JSON objet attendu');
  }
  const sets = [];
  const args = [];
  if (Object.hasOwn(body, 'is_public')) {
    if (typeof body.is_public !== 'boolean') {
      throw new HttpError(400, 'Le champ « is_public » doit être un booléen');
    }
    sets.push('is_public = ?');
    args.push(body.is_public ? 1 : 0);
  }
  if (Object.hasOwn(body, 'bio')) {
    if (typeof body.bio !== 'string') {
      throw new HttpError(400, 'Le champ « bio » doit être une chaîne');
    }
    const bio = body.bio.trim();
    if (bio.length > BIO_MAX_LENGTH) {
      throw new HttpError(400, `La bio ne doit pas dépasser ${BIO_MAX_LENGTH} caractères`);
    }
    sets.push('bio = ?');
    args.push(bio);
  }
  if (!sets.length) throw new HttpError(400, 'Aucune modification fournie');
  const r = db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...args, userId);
  if (!r.changes) throw new HttpError(404, 'Utilisateur introuvable');
  return getProfile(db, userId);
}

export function saveAvatar({ db, dataDir, userId, bytes }) {
  if (bytes.length > USER_MAX_BYTES) throw new HttpError(413, 'Image trop volumineuse (2 Mo max)');
  const ext = detectExt(bytes);
  if (!ext) throw new HttpError(400, "Format d'image non reconnu (JPEG, PNG ou WebP attendu)");
  const old = db.prepare('SELECT avatar_file FROM users WHERE id = ?').get(userId);
  if (!old) throw new HttpError(404, 'Utilisateur introuvable');
  const dir = avatarsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const file = `u${userId}.${ext}`;
  const tmp = join(dir, `${file}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, bytes);
  renameSync(tmp, join(dir, file));
  db.prepare('UPDATE users SET avatar_file = ? WHERE id = ?').run(file, userId);
  if (old.avatar_file && old.avatar_file !== file) rmFile(dir, old.avatar_file);
  return { file, hasAvatar: true };
}

export function deleteAvatar({ db, dataDir, userId }) {
  const old = db.prepare('SELECT avatar_file FROM users WHERE id = ?').get(userId);
  if (!old?.avatar_file) return false;
  db.prepare('UPDATE users SET avatar_file = NULL WHERE id = ?').run(userId);
  rmFile(avatarsDir(dataDir), old.avatar_file);
  return true;
}

export function getAvatarFile(db, userId, viewerId = null) {
  const user = db.prepare('SELECT id, is_public, banned_at, avatar_file FROM users WHERE id = ?').get(userId);
  if (!user || !user.avatar_file || user.banned_at !== null) return null;
  if (viewerId !== userId && user.is_public !== 1) return null;
  return user.avatar_file;
}

export function listPublicCollections(db) {
  return db
    .prepare(
      `SELECT u.id, u.display_name, u.bio, u.avatar_file,
              (SELECT COUNT(*) FROM copies c WHERE c.user_id = u.id AND c.status = 'souhaite') AS wishlist_count,
              (SELECT COUNT(*) FROM copies c WHERE c.user_id = u.id AND c.status IN ('possede', 'monte')) AS collection_count
       FROM users u
       WHERE u.is_public = 1 AND u.banned_at IS NULL
       ORDER BY u.display_name COLLATE NOCASE, u.id`,
    )
    .all()
    .map((u) => ({
      id: u.id,
      displayName: u.display_name,
      bio: u.bio ?? '',
      hasAvatar: Boolean(u.avatar_file),
      wishlistCount: Number(u.wishlist_count ?? 0),
      collectionCount: Number(u.collection_count ?? 0),
    }));
}

// Strictement public : aucun champ privé de copies (price_cents, purchased_on, purchased_at, notes) ni user_photos.
const PUBLIC_COPY_SELECT = `
  SELECT c.id, c.kit_id, c.status,
         k.title, k.grade, k.scale, k.series, k.franchise, k.removed, k.source_url,
         k.price_cents AS catalogue_price_cents, k.price_source, k.price_state, k.price_checked_at,
         p.file AS photo_file, p.kind AS photo_kind,
         ${LINK_COLUMNS}
  FROM copies c
  JOIN kits k ON k.id = c.kit_id
  LEFT JOIN photos p ON p.kit_id = c.kit_id AND p.kind = 'auto'
  LEFT JOIN image_links l ON l.kit_id = c.kit_id
  WHERE c.user_id = ?
  ORDER BY c.id`;

export function getPublicCollection(db, userId) {
  const row = db
    .prepare('SELECT id, display_name, bio, avatar_file FROM users WHERE id = ? AND is_public = 1 AND banned_at IS NULL')
    .get(userId);
  if (!row) return null;
  const copies = db.prepare(PUBLIC_COPY_SELECT).all(userId);
  const wishlist = [];
  const collection = [];
  for (const c of copies) {
    if (c.status === 'souhaite') wishlist.push(c);
    else if (c.status === 'possede' || c.status === 'monte') collection.push(c);
  }
  return {
    user: {
      id: row.id,
      displayName: row.display_name,
      bio: row.bio ?? '',
      hasAvatar: Boolean(row.avatar_file),
    },
    wishlist,
    collection,
  };
}
