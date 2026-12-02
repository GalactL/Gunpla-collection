import { HttpError } from '../routes/index.js';
import { LINK_COLUMNS } from '../photos/store.js';

const STATUSES = ['souhaite', 'possede', 'monte'];

function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const nullable = (check) => (v) => v === null || check(v);
const FIELDS = {
  status: [(v) => STATUSES.includes(v), `status doit valoir ${STATUSES.join(', ')}`],
  notes: [(v) => typeof v === 'string', 'notes doit être une chaîne'],
  price_cents: [nullable((v) => Number.isInteger(v) && v >= 0), 'price_cents doit être un entier >= 0 ou null'],
  purchased_on: [nullable(isDate), 'purchased_on doit être AAAA-MM-JJ ou null'],
  purchased_at: [nullable((v) => typeof v === 'string'), 'purchased_at doit être une chaîne ou null'],
};

// Returns the validated fields of body; throws 400 on any unknown/invalid field.
function validate(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Corps JSON objet attendu');
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (!allowed.includes(k)) throw new HttpError(400, `Champ inconnu : ${k}`);
    const [ok, msg] = FIELDS[k];
    if (!ok(v)) throw new HttpError(400, msg);
    out[k] = v;
  }
  return out;
}

// Mode serveur (owner non null) : les anciennes photos manuelles de la base locale (kind='user') ne sont pas servies,
// et la photo perso de l'utilisateur (user_photos) prend la place de celle du serveur.
const selectFor = (owner) => `
  SELECT c.*, k.title, k.grade, k.scale, k.series, k.franchise, k.removed, k.source_url, k.price_cents AS catalogue_price_cents,
         k.price_source, k.price_state, k.price_checked_at, p.file AS photo_file, p.kind AS photo_kind, up.file AS user_file,
         ${LINK_COLUMNS}
  FROM copies c JOIN kits k ON k.id = c.kit_id LEFT JOIN photos p ON p.kit_id = c.kit_id${owner === null ? '' : " AND p.kind = 'auto'"}
  LEFT JOIN image_links l ON l.kit_id = c.kit_id
  LEFT JOIN user_photos up ON up.kit_id = c.kit_id AND up.user_id = ?`;

const withUserPhoto = (row) => {
  if (!row) return row;
  const { user_file, ...c } = row;
  return user_file ? { ...c, photo_file: user_file, photo_kind: 'user', photo_uncertain: 0, photo_link: null, photo_thumb: null } : c;
};

// owner : null = mode local (aucun filtre), sinon id utilisateur (0 = anonyme : aucune copie). Obligatoire : un oubli lève, il ne fuit pas.
// Les lignes user_id NULL d'avant n'appartiennent à personne en mode serveur.
export const ownerOf = (user) => (user?.local ? null : (user?.id ?? 0));

export function ownerWhere(owner, col = 'user_id') {
  if (owner === undefined) throw new TypeError('owner obligatoire (null = mode local)');
  return owner === null ? ['', []] : [`WHERE ${col} = ?`, [owner]];
}

function getCopy(db, id, owner) {
  const [w, a] = ownerWhere(owner, 'c.user_id');
  return withUserPhoto(db.prepare(`${selectFor(owner)} ${w ? `${w} AND` : 'WHERE'} c.id = ?`).get(owner, ...a, id));
}

export function listCopies(db, owner) {
  const [w, a] = ownerWhere(owner, 'c.user_id');
  return db.prepare(`${selectFor(owner)} ${w} ORDER BY c.id`).all(owner, ...a).map(withUserPhoto);
}

export function createCopy(db, body, owner) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Corps JSON objet attendu');
  ownerWhere(owner);
  const { kitId, ...rest } = body;
  if (!Number.isInteger(kitId)) throw new HttpError(400, 'kitId doit être un entier');
  if (rest.status === undefined) throw new HttpError(400, 'status est obligatoire');
  const f = validate(rest, Object.keys(FIELDS));
  const kitSql = owner === null ? 'SELECT 1 FROM kits WHERE id = ?' : 'SELECT 1 FROM kits WHERE id = ? AND (hidden = 0 OR removed = 1)';
  if (!db.prepare(kitSql).get(kitId)) throw new HttpError(404, 'Kit introuvable');
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO copies (kit_id, status, notes, price_cents, purchased_on, purchased_at, created_at, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(kitId, f.status, f.notes ?? '', f.price_cents ?? null, f.purchased_on ?? null, f.purchased_at ?? null, new Date().toISOString(), owner);
  if (owner === null) db.prepare('UPDATE kits SET hidden = 0 WHERE id = ?').run(kitId); // a kit with a copy is never masked (mode local)
  return getCopy(db, Number(lastInsertRowid), owner);
}

export function updateCopy(db, id, body, owner) {
  if (!getCopy(db, id, owner)) throw new HttpError(404, 'Exemplaire introuvable');
  const f = validate(body, Object.keys(FIELDS));
  const keys = Object.keys(f);
  if (!keys.length) throw new HttpError(400, 'Aucun champ à modifier');
  db.prepare(`UPDATE copies SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k]), id);
  return getCopy(db, id, owner);
}

export function deleteCopy(db, id, owner) {
  if (!getCopy(db, id, owner)) throw new HttpError(404, 'Exemplaire introuvable');
  db.prepare('DELETE FROM copies WHERE id = ?').run(id);
}
