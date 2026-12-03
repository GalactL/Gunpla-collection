import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from '../routes/index.js';
import catalogueRoutes from '../catalogue/routes.js';
import { listCopies, ownerOf, ownerWhere } from '../collection/service.js';
import { getProfile, getPublicCollection, listPublicCollections } from '../profile/service.js';
import { ICON, PAGE, SORTS, catalogueMain, collectionMain, collectionsDirectoryMain, esc, kitMain, kitsLabel, publicCollectionMain } from '../../public/render.js';
import { LABELS } from '../auth/oauth.js';

const PUBLIC = fileURLToPath(new URL('../../public/', import.meta.url));
const TYPES = { css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml', woff2: 'font/woff2' };
const FILTERS = ['q', 'grade', 'scale', 'franchise', 'series', 'uncertain', 'new', 'removed', 'sort', 'price_min', 'price_max'];

const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

const sbarHtml = () => `<div class="sbar" role="group" aria-label="Actualiser">
<button type="button" class="sb" id="act-import" aria-label="Actualiser le catalogue">${ICON.refresh}Catalogue</button>
<button type="button" class="sb" id="act-photos" aria-label="Actualiser les photos">${ICON.refresh}Photos</button>
<button type="button" class="sb" id="act-prices" aria-label="Actualiser les prix">${ICON.refresh}Prix</button>
</div>`;

function adminMain() {
  return `<div class="adm-head">
<h1>Administration</h1>
${sbarHtml()}
</div>
<div class="adm-tabs" role="tablist" aria-label="Sections d’administration">
<button type="button" role="tab" id="tab-users" aria-selected="true" aria-controls="panel-users" data-tab="users">Utilisateurs</button>
<button type="button" role="tab" id="tab-kits" aria-selected="false" aria-controls="panel-kits" data-tab="kits" tabindex="-1">Catalogue</button>
<button type="button" role="tab" id="tab-collections" aria-selected="false" aria-controls="panel-collections" data-tab="collections" tabindex="-1">Collections</button>
</div>
<section id="panel-users" role="tabpanel" aria-labelledby="tab-users" class="adm-panel"></section>
<section id="panel-kits" role="tabpanel" aria-labelledby="tab-kits" class="adm-panel" hidden></section>
<section id="panel-collections" role="tabpanel" aria-labelledby="tab-collections" class="adm-panel" hidden></section>`;
}

function loginMain(providers) {
  const links = providers
    .map((p) => `<a class="btn" href="/auth/${esc(p.id)}/start">Se connecter avec ${esc(p.label)}</a>`)
    .join('');
  return `<section class="titlecard login-card" aria-labelledby="login-h">
<h1 id="login-h">Connexion</h1>
<p>Connectez-vous pour gérer votre collection personnelle de maquettes. Le catalogue reste consultable sans compte.</p>
<div class="login-acts">${links}</div>
</section>`;
}

function collectionInviteMain(providers) {
  const links = providers
    .map((p) => `<a class="btn" href="/auth/${esc(p.id)}/start">Se connecter avec ${esc(p.label)}</a>`)
    .join('');
  return `<section class="titlecard" aria-labelledby="inv-h">
<h2 id="inv-h">Ma collection est personnelle</h2>
<p>Connectez-vous pour suivre vos kits souhaités, possédés et montés. Le catalogue reste consultable sans compte.</p>
<div class="kph-acts">${links || '<a class="btn" href="/login">Log in</a>'}</div>
</section>`;
}

function shell({ view, title, h, main, boot, updating, serverMode = false, user = null }) {
  const tab = (v, href, label, n, id) =>
    `<a href="${href}"${v === view || (v === 'catalogue' && view === 'kit') ? ' aria-current="page"' : ''}>${label} <small id="${id}">${n.toLocaleString('fr-FR')}</small></a>`;
  const who = user ? (user.admin ? 'admin' : 'user') : 'anon';
  const htmlAttrs = serverMode ? ` lang="fr" data-mode="server" data-who="${who}"` : ' lang="fr"';
  const collectionsTab = serverMode
    ? `<a href="/collections"${view === 'collections' || view === 'public-collection' ? ' aria-current="page"' : ''}>Collections</a>`
    : '';
  const adminTab = serverMode && user?.admin ? `<a href="/admin" data-nav="admin"${view === 'admin' ? ' aria-current="page"' : ''}>Administration</a>` : '';
  const authNav = serverMode
    ? `<div class="auth-nav" role="group" aria-label="Compte">${
        user
          ? `<span class="acct-name">${esc(user.displayName)}</span><button type="button" class="btn-auth logout" id="logout">Log out</button>`
          : `<a class="btn-auth login" href="/login"${view === 'login' ? ' aria-current="page"' : ''}>Log in</a>`
      }</div>`
    : '';
  const status = h.at ? `Importé le ${new Date(h.at).toLocaleDateString('fr-FR')} · ${kitsLabel(h.kits)}` : 'Catalogue jamais importé';
  const script = view === 'admin' ? '/assets/admin.js' : view === 'login' ? '/assets/account.js' : '/assets/app.js';
  return `<!doctype html>
<html${htmlAttrs}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · Archive maquettes</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/app.css">
<script>document.documentElement.classList.add('js');try{const n=+localStorage.getItem('cols');if(n>=3&&n<=10){const s=document.documentElement.style;s.setProperty('--cols',n);s.setProperty('--min','0px');s.setProperty('--mc',Math.min(n,3));s.setProperty('--tc',Math.min(n,5))}}catch{}</script>
<script type="module" src="${script}"></script>
</head>
<body data-view="${view}">
<a class="skip" href="#main">Aller au contenu</a>
<header class="tb">
<nav class="tabs" aria-label="Vues">${tab('catalogue', '/', 'Catalogue Maquettes', h.kits, 'n-kits')}${tab('collection', '/collection', 'Ma collection', h.copies, 'n-copies')}${collectionsTab}${adminTab}</nav>
<div class="sync">
<p id="sync-status" role="status">${updating ? "Mise à jour en cours… La navigation reste possible." : status}</p>
${serverMode ? authNav : sbarHtml()}
</div>
</header>
<div class="stripe" id="stripe"${updating ? "" : " hidden"}></div>
<main id="main" tabindex="-1">${main}</main>
<div id="toast" class="toast" role="status"></div>
<dialog id="editor" class="panel" aria-labelledby="ed-h"><div class="frame"><form id="ed-form" class="inner" novalidate></form></div></dialog>
<dialog id="lightbox" class="lightbox" aria-label="Aperçu agrandi de la photo"><button type="button" class="x" data-act="close-zoom" aria-label="Fermer l’aperçu">×</button><img id="lb-img" alt=""></dialog>
<input type="file" id="file" accept="image/jpeg,image/png,image/webp" hidden>
<script type="application/json" id="boot">${json(boot)}</script>
</body>
</html>`;
}

function send(res, html) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

export default function routes(router, { db, auto = {}, authConfig = { serverMode: false } }) {
  const serverMode = Boolean(authConfig?.serverMode);
  const providers = serverMode
    ? Object.keys(authConfig.providers || {}).map((id) => ({ id, label: LABELS[id] ?? id }))
    : [];
  // The catalogue API handlers, called in-process, so the first page is exactly what /api/kits returns.
  const api = {};
  catalogueRoutes({ add: (method, path, fn) => (api[`${method} ${path}`] = fn) }, { db });

  // Pages rendues côté serveur : seules les copies du visiteur (anonyme : aucune), tout en mode local.
  const header = (owner) => {
    const k = db.prepare('SELECT COUNT(*) AS n, MAX(imported_at) AS at FROM kits WHERE hidden = 0 AND removed = 0').get();
    const [w, a] = ownerWhere(owner);
    return { kits: k.n, at: k.at, copies: db.prepare(`SELECT COUNT(*) AS n FROM copies ${w}`).get(...a).n };
  };
  const places = (owner) => {
    const [w, a] = ownerWhere(owner);
    return db.prepare(`SELECT DISTINCT purchased_at AS p FROM copies WHERE purchased_at <> '' ${w ? 'AND' + w.slice(5) : ''} ORDER BY p COLLATE NOCASE`).all(...a).map((r) => r.p);
  };

  router.add('GET', '/', (req, res, { query }) => {
    const filters = {};
    for (const k of FILTERS) if (query.get(k)?.trim()) filters[k] = query.get(k).trim();
    for (const k of ['uncertain', 'new', 'removed']) if (filters[k] !== '1') delete filters[k];
    if (filters.new) delete filters.removed; // mutually exclusive: Nouveautés wins in a hand-typed URL
    for (const k of ['price_min', 'price_max']) if (filters[k] && !/^\d+$/.test(filters[k])) delete filters[k];
    if (Number(filters.price_min) > Number(filters.price_max)) delete filters.price_min, delete filters.price_max;
    if (filters.sort && !SORTS.some(([s]) => s === filters.sort)) delete filters.sort;
    const page = api['GET /api/kits'](req, res, { query: new URLSearchParams({ ...filters, limit: PAGE }) });
    const o = ownerOf(req.user);
    const [w, a] = ownerWhere(o);
    const owned = Object.fromEntries(db.prepare(`SELECT kit_id, COUNT(*) AS n FROM copies ${w} GROUP BY kit_id`).all(...a).map((r) => [r.kit_id, r.n]));
    const h = header(o);
    const main = catalogueMain({ facets: api['GET /api/kits/facets'](req, res, { query: new URLSearchParams(filters) }), filters, dbTotal: h.kits, ...page, owned });
    send(res, shell({ view: 'catalogue', updating: auto.running, title: 'Catalogue Maquettes', h, main, boot: { kits: page.kits, owned, places: places(o), copyTotal: h.copies }, serverMode, user: req.user ?? null }));
  });

  router.add('GET', '/kit/:id', (req, res, { params }) => {
    const id = /^\d{1,9}$/.test(params.id) ? Number(params.id) : 0;
    const kit = id && api['GET /api/kits'](req, res, { query: new URLSearchParams({ id, limit: 1 }) }).kits[0];
    if (!kit) throw new HttpError(404, 'Kit introuvable');
    const o = ownerOf(req.user);
    const copies = listCopies(db, o).filter((c) => c.kit_id === id);
    const h = header(o);
    const owned = { [id]: copies.length };
    send(res, shell({ view: 'kit', updating: auto.running, title: kit.title, h, main: kitMain(kit, copies), boot: { kits: [kit], owned, places: places(o), copyTotal: h.copies }, serverMode, user: req.user ?? null }));
  });

  router.add('GET', '/collection', (req, res) => {
    const o = ownerOf(req.user);
    const copies = listCopies(db, o);
    const h = header(o);
    const profile = serverMode && req.user ? getProfile(db, req.user.id) : null;
    const main = serverMode && !req.user ? collectionInviteMain(providers) : collectionMain(copies, { serverMode, profile });
    send(res, shell({
      view: 'collection',
      updating: auto.running,
      title: 'Ma collection',
      h,
      main,
      boot: { copies, places: places(o), copyTotal: h.copies, ...(profile ? { profile } : {}) },
      serverMode,
      user: req.user ?? null,
    }));
  });

  if (serverMode) {
    router.add('GET', '/login', (req, res) => {
      if (req.user) {
        res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
        return res.end();
      }
      const h = header(ownerOf(null));
      send(res, shell({ view: 'login', updating: auto.running, title: 'Connexion', h, main: loginMain(providers), boot: {}, serverMode: true, user: null }));
    });

    const idOf = (raw) => (/^[1-9]\d{0,14}$/.test(String(raw ?? '')) ? Number(raw) : 0);

    router.add('GET', '/collections', (req, res) => {
      const o = ownerOf(req.user);
      const h = header(o);
      const users = listPublicCollections(db);
      send(res, shell({
        view: 'collections',
        updating: auto.running,
        title: 'Collections publiques',
        h,
        main: collectionsDirectoryMain(users),
        boot: { collections: users },
        serverMode: true,
        user: req.user ?? null,
      }));
    });

    router.add('GET', '/collections/:id', (req, res, { params, query }) => {
      const id = idOf(params.id);
      const data = id ? getPublicCollection(db, id) : null;
      if (!data) throw new HttpError(404, 'Collection introuvable');
      const tab = query.get('tab') === 'wishlist' ? 'wishlist' : 'collection';
      const o = ownerOf(req.user);
      const h = header(o);
      send(res, shell({
        view: 'public-collection',
        updating: auto.running,
        title: data.user.displayName,
        h,
        main: publicCollectionMain(data, tab),
        boot: { publicCollection: data, tab },
        serverMode: true,
        user: req.user ?? null,
      }));
    });

    router.add('GET', '/admin', (req, res) => {
      if (!req.user) {
        res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
        return res.end();
      }
      if (!req.user.admin) throw new HttpError(403, 'Réservé à l’administrateur');
      const o = ownerOf(req.user);
      const h = header(o);
      send(res, shell({ view: 'admin', updating: auto.running, title: 'Administration', h, main: adminMain(), boot: { me: { id: req.user.id } }, serverMode: true, user: req.user }));
    });
  }

  // public/ and public/fonts/ only: the name is whitelisted before it touches the filesystem.
  const asset = (dir, re, cache) => (req, res, { params }) => {
    const m = re.exec(params.file);
    if (!m) throw new HttpError(404, 'Introuvable');
    let body;
    try {
      body = readFileSync(join(PUBLIC, dir, params.file));
    } catch {
      throw new HttpError(404, 'Introuvable');
    }
    res.writeHead(200, { 'content-type': TYPES[m[1]], 'cache-control': cache, 'x-content-type-options': 'nosniff' });
    res.end(body);
  };
  router.add('GET', '/assets/:file', asset('', /^[a-z0-9-]+\.(css|js|svg)$/, 'no-cache'));
  router.add('GET', '/assets/fonts/:file', asset('fonts', /^[a-z0-9-]+\.(woff2)$/, 'public, max-age=86400'));
}
