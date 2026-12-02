import { HttpError, sendJson } from '../routes/index.js';
import { requireUser } from '../auth/guard.js';
import { createCopy, deleteCopy, listCopies, updateCopy } from './service.js';

const idOf = (p) => {
  const id = Number(p.id);
  if (!Number.isInteger(id)) throw new HttpError(404, 'Exemplaire introuvable');
  return id;
};

// Mode serveur : id de l'utilisateur (401 si anonyme). Mode local : null = pas de filtre, comme avant.
const owner = (req) => {
  const u = requireUser(req);
  return u.local ? null : u.id;
};

export default function routes(router, { db }) {
  router.add('GET', '/api/copies', (req) => listCopies(db, owner(req)));
  router.add('POST', '/api/copies', (req, res, { body }) => sendJson(res, 201, createCopy(db, body, owner(req))));
  router.add('PATCH', '/api/copies/:id', (req, res, { params, body }) => updateCopy(db, idOf(params), body, owner(req)));
  router.add('DELETE', '/api/copies/:id', (req, res, { params }) => deleteCopy(db, idOf(params), owner(req)));
}
