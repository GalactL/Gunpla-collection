import { HttpError } from '../routes/index.js';

export function requireUser(req) {
  if (!req.user) throw new HttpError(401, 'Connexion requise');
  return req.user;
}

export function requireAdmin(req) {
  const user = requireUser(req);
  if (!user.admin) throw new HttpError(403, 'Réservé à l’administrateur');
  return user;
}
