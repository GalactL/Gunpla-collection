import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HttpError } from '../routes/index.js';

export const MAX_BYTES = 8 * 1024 * 1024;
// Mode serveur : photo perso d'un utilisateur, plus petite et plafonnée en nombre.
export const USER_MAX_BYTES = 2 * 1024 * 1024;
export const USER_MAX_PHOTOS = 50;
export const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

// Raw request body, capped. Keeps draining (without storing) past the cap so the
// client gets the 413 instead of a connection reset.
export function readRaw(req, max = MAX_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= max) chunks.push(c);
      else if (size > 4 * max) {
        reject(new HttpError(413, `Image trop volumineuse (${max / 1024 / 1024} Mo max)`));
        req.destroy();
      }
    });
    req.on('end', () =>
      size > max ? reject(new HttpError(413, `Image trop volumineuse (${max / 1024 / 1024} Mo max)`)) : resolve(Buffer.concat(chunks)),
    );
    req.on('error', reject);
  });
}

// Image type from magic bytes only (never trust Content-Type or file names).
export function detectExt(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

export const photosDir = (dataDir) => join(dataDir, 'photos');
export const avatarsDir = (dataDir) => join(dataDir, 'avatars');
export const getPhoto = (db, kitId) => db.prepare('SELECT * FROM photos WHERE kit_id = ?').get(kitId);

// Shared by the catalogue and the collection: JOIN image_links as l (and photos as p) to use these.
// A local photo always wins; a link only counts when it has a url (NULL = searched, nothing found).
export const LINK_UNCERTAIN_SQL = 'COALESCE(p.uncertain, CASE WHEN l.url IS NOT NULL THEN l.uncertain END, 0)';
export const LINK_COLUMNS = `CASE WHEN p.kit_id IS NULL THEN l.url END AS photo_link,
  CASE WHEN p.kit_id IS NULL THEN l.thumb_url END AS photo_thumb,
  ${LINK_UNCERTAIN_SQL} AS photo_uncertain`;

export const getLink = (db, kitId) => db.prepare('SELECT * FROM image_links WHERE kit_id = ?').get(kitId);
export const deleteLink = (db, kitId) => void db.prepare('DELETE FROM image_links WHERE kit_id = ?').run(kitId);

// A link is only ever shown by the browser: https, no credentials, bounded, no whitespace/control characters.
export function validLink(v, required) {
  if (v == null) return !required;
  if (typeof v !== 'string' || !v || v.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

const canWriteLink = (db, kitId) =>
  Number.isSafeInteger(kitId) && db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kitId) && !getPhoto(db, kitId);

// Stores an uncertain link; returns null (never throws) for an invalid link, an unknown kit or a kit with a local photo.
export function saveLink({ db, kitId, url, thumbUrl = null, pageUrl = null }) {
  if (!validLink(url, true) || !validLink(thumbUrl, false) || !validLink(pageUrl, false)) return null;
  if (!canWriteLink(db, kitId)) return null;
  db.prepare(
    `INSERT INTO image_links (kit_id, url, thumb_url, page_url, uncertain, searched_at) VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(kit_id) DO UPDATE SET url = excluded.url, thumb_url = excluded.thumb_url, page_url = excluded.page_url,
       uncertain = 1, searched_at = excluded.searched_at`,
  ).run(kitId, url, thumbUrl, pageUrl, new Date().toISOString());
  return { url, thumbUrl, pageUrl };
}

// Remembers "searched, nothing found" (url NULL); never overwrites an existing row.
export function markSearched(db, kitId) {
  if (!canWriteLink(db, kitId)) return false;
  db.prepare('INSERT OR IGNORE INTO image_links (kit_id, url, searched_at) VALUES (?, NULL, ?)').run(kitId, new Date().toISOString());
  return true;
}

// 'auto' never replaces a 'user' photo (returns null) unless force=true (admin); 'user' replaces anything.
// Synchronous end to end, so the check and the write cannot interleave.
export function savePhoto({ db, dataDir, kitId, bytes, kind, sourceUrl = null, uncertain = false, force = false }) {
  if (bytes.length > MAX_BYTES) throw new HttpError(413, 'Image trop volumineuse (8 Mo max)');
  const ext = detectExt(bytes);
  if (!ext) throw new HttpError(400, "Format d'image non reconnu (JPEG, PNG ou WebP attendu)");
  if (!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kitId)) throw new HttpError(404, 'Kit introuvable');
  const old = getPhoto(db, kitId);
  if (kind === 'auto' && !force && old?.kind === 'user') return null;

  const dir = photosDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const file = `${kitId}.${ext}`;
  const tmp = join(dir, `${file}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, bytes);
  renameSync(tmp, join(dir, file));
  db.prepare(
    `INSERT INTO photos (kit_id, kind, file, source_url, updated_at, uncertain) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(kit_id) DO UPDATE SET kind = excluded.kind, file = excluded.file,
       source_url = excluded.source_url, updated_at = excluded.updated_at, uncertain = excluded.uncertain`,
  ).run(kitId, kind, file, sourceUrl, new Date().toISOString(), kind === 'auto' && uncertain ? 1 : 0);
  deleteLink(db, kitId); // a local photo replaces any fallback link
  if (old && old.file !== file) {
    const oldPath = join(dir, basename(old.file));
    if (existsSync(oldPath)) unlinkSync(oldPath);
  }
  return { file, kind };
}

export const getUserPhoto = (db, userId, kitId) => db.prepare('SELECT * FROM user_photos WHERE user_id = ? AND kit_id = ?').get(userId, kitId);

export const rmFile = (dir, file) => {
  const path = join(dir, basename(file));
  if (existsSync(path)) unlinkSync(path);
};

// Mode serveur : photo perso de userId pour kitId, dans user_photos (jamais dans photos), fichier u<userId>-<kitId>.<ext>.
// Un remplacement n'augmente pas le compte. Synchrone de bout en bout comme savePhoto.
export function saveUserPhoto({ db, dataDir, userId, kitId, bytes }) {
  if (bytes.length > USER_MAX_BYTES) throw new HttpError(413, 'Image trop volumineuse (2 Mo max)');
  const ext = detectExt(bytes);
  if (!ext) throw new HttpError(400, "Format d'image non reconnu (JPEG, PNG ou WebP attendu)");
  if (!db.prepare('SELECT 1 FROM kits WHERE id = ?').get(kitId)) throw new HttpError(404, 'Kit introuvable');
  const old = getUserPhoto(db, userId, kitId);
  if (!old && db.prepare('SELECT COUNT(*) AS n FROM user_photos WHERE user_id = ?').get(userId).n >= USER_MAX_PHOTOS)
    throw new HttpError(400, `Limite de ${USER_MAX_PHOTOS} photos personnelles atteinte`);
  const dir = photosDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const file = `u${userId}-${kitId}.${ext}`;
  const tmp = join(dir, `${file}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, bytes);
  renameSync(tmp, join(dir, file));
  db.prepare(
    `INSERT INTO user_photos (user_id, kit_id, file, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, kit_id) DO UPDATE SET file = excluded.file, updated_at = excluded.updated_at`,
  ).run(userId, kitId, file, new Date().toISOString());
  if (old && old.file !== file) rmFile(dir, old.file);
  return { file, kind: 'user' };
}

export function unlinkPhotoFiles(dataDir, files) {
  const dir = photosDir(dataDir);
  for (const file of files) rmFile(dir, file);
}

// Remplace ou enregistre la photo officielle d'un kit (admin) : kind='auto', uncertain=0, remplace toute photo précédente.
export function saveOfficialPhoto(db, dataDir, kitId, buf) {
  return savePhoto({ db, dataDir, kitId, bytes: buf, kind: 'auto', sourceUrl: null, uncertain: false, force: true });
}

// Supprime la photo officielle d'un kit (ligne DB ; fichier disque sauf unlink: false).
export function deleteOfficialPhoto(db, dataDir, kitId, { unlink = true } = {}) {
  const old = getPhoto(db, kitId);
  if (!old) return null;
  db.prepare('DELETE FROM photos WHERE kit_id = ?').run(kitId);
  if (unlink) rmFile(photosDir(dataDir), old.file);
  return old.file;
}

// Ne touche qu'à la photo perso de cet utilisateur.
export function deleteUserPhoto({ db, dataDir, userId, kitId }) {
  const old = getUserPhoto(db, userId, kitId);
  if (!old) return false;
  db.prepare('DELETE FROM user_photos WHERE user_id = ? AND kit_id = ?').run(userId, kitId);
  rmFile(photosDir(dataDir), old.file);
  return true;
}

// Supprime toutes les photos perso d'un utilisateur (lignes DB ; fichiers disque sauf unlink: false).
export function deleteAllUserPhotos(db, dataDir, userId, { unlink = true } = {}) {
  const files = db.prepare('SELECT file FROM user_photos WHERE user_id = ?').all(userId).map((r) => r.file);
  db.prepare('DELETE FROM user_photos WHERE user_id = ?').run(userId);
  if (unlink) unlinkPhotoFiles(dataDir, files);
  return files;
}

// Supprime toutes les photos perso liées à un kit (lignes DB ; fichiers disque sauf unlink: false).
export function deleteKitUserPhotos(db, dataDir, kitId, { unlink = true } = {}) {
  const files = db.prepare('SELECT file FROM user_photos WHERE kit_id = ?').all(kitId).map((r) => r.file);
  db.prepare('DELETE FROM user_photos WHERE kit_id = ?').run(kitId);
  if (unlink) unlinkPhotoFiles(dataDir, files);
  return files;
}
