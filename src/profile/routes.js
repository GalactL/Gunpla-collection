import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HttpError } from '../routes/index.js';
import { requireUser } from '../auth/guard.js';
import { MIME, USER_MAX_BYTES, avatarsDir, readRaw } from '../photos/store.js';
import {
  deleteAvatar,
  getAvatarFile,
  getProfile,
  getPublicCollection,
  listPublicCollections,
  saveAvatar,
  updateProfile,
} from './service.js';

const idOf = (raw, msg = 'Introuvable') => {
  if (!/^[1-9]\d{0,14}$/.test(String(raw ?? ''))) throw new HttpError(404, msg);
  return Number(raw);
};

// Routes de profil et collections publiques : enregistrées par server.js uniquement en mode serveur.
export default function registerProfile(router, { db, dataDir }) {
  router.add('GET', '/api/profile', (req) => {
    const user = requireUser(req);
    const profile = getProfile(db, user.id);
    if (!profile) throw new HttpError(404, 'Utilisateur introuvable');
    return profile;
  });

  router.add('PATCH', '/api/profile', (req, res, { body }) => {
    const user = requireUser(req);
    return updateProfile(db, user.id, body);
  });

  router.add('PUT', '/api/profile/avatar', async (req) => {
    const user = requireUser(req);
    const bytes = await readRaw(req, USER_MAX_BYTES);
    saveAvatar({ db, dataDir, userId: user.id, bytes });
    return { hasAvatar: true };
  });

  router.add('DELETE', '/api/profile/avatar', (req) => {
    const user = requireUser(req);
    deleteAvatar({ db, dataDir, userId: user.id });
  });

  router.add('GET', '/avatars/:id', (req, res, { params }) => {
    const id = idOf(params.id, 'Avatar introuvable');
    const file = getAvatarFile(db, id, req.user?.id ?? null);
    if (!file) throw new HttpError(404, 'Avatar introuvable');
    const ext = file.split('.').pop();
    let body;
    try {
      body = readFileSync(join(avatarsDir(dataDir), basename(file)));
    } catch {
      throw new HttpError(404, 'Avatar introuvable');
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

  router.add('GET', '/api/collections', () => listPublicCollections(db));

  router.add('GET', '/api/collections/:id', (req, res, { params }) => {
    const id = idOf(params.id, 'Collection introuvable');
    const result = getPublicCollection(db, id);
    if (!result) throw new HttpError(404, 'Collection introuvable');
    return result;
  });
}
