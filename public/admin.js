import './account.js';
import { STATUS, esc, frDate, gauge, kitsLabel, money, parsePrice, plate, priceDone, shown, tray } from './render.js';

const $ = (s, r = document) => r.querySelector(s);
const on = (type, sel, fn) =>
  document.addEventListener(type, (e) => {
    const t = e.target.closest?.(sel);
    if (t) fn(t, e);
  });

const boot = JSON.parse($('#boot')?.textContent || '{}');
const myId = boot.me?.id ?? null;

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).catch(() => {
    throw Object.assign(new Error('serveur injoignable'), { status: 0 });
  });
  const data = r.status === 204 ? null : await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(data?.error || `erreur ${r.status}`), { status: r.status });
  return data;
}

/* Toast notifications */
const toastEl = $('#toast');
let toastTimer;
const clearToast = () => toastEl?.replaceChildren();
function toast(msg) {
  if (!toastEl) return;
  clearTimeout(toastTimer);
  toastEl.replaceChildren(Object.assign(document.createElement('span'), { textContent: msg }));
  toastTimer = setTimeout(clearToast, 5000);
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#editor')?.open && toastEl?.firstChild) clearToast();
});

const fmtIsoDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
};
const providerLabel = (p) => (p === 'google' ? 'Google' : p === 'discord' ? 'Discord' : p || '—');
const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
function renderPager(page, total, limit, attr) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  if (totalPages <= 1) return '';
  return `<div class="adm-pager">
<button type="button" class="btn sm" ${attr}="${page - 1}"${page <= 1 ? ' disabled' : ''}>Précédent</button>
<span>Page ${page} sur ${totalPages}</span>
<button type="button" class="btn sm" ${attr}="${page + 1}"${page >= totalPages ? ' disabled' : ''}>Suivant</button>
</div>`;
}

/* « Actualiser » toolbar (Catalogue, Photos, Prix) */
const sync = $('#sync-status');
const running = new Set();
const JOBS = {
  'act-import': {
    url: '/api/import',
    status: '/api/import/status',
    syncPost: true,
    running: 'Import en cours depuis Canal BD… La navigation reste possible.',
    already: 'Un import est déjà en cours : suivi de son avancement…',
    done: (r) => `Import terminé : ${kitsLabel(r?.total ?? 0)} (${r?.imported ?? 0} nouveau${(r?.imported ?? 0) > 1 ? 'x' : ''}).`,
    fail: async (e) => {
      const n = await api('GET', '/api/kits?limit=1').then((r) => r.total, () => 0);
      return `Import interrompu : ${e.message}.${n ? ` Les ${kitsLabel(n)} déjà importés restent disponibles.` : ''}`;
    },
  },
  'act-photos': {
    url: '/api/photos/refresh',
    status: '/api/photos/status',
    running: 'Recherche des photos manquantes… (environ une seconde par kit)',
    already: 'Une recherche de photos est déjà en cours : suivi de son avancement…',
    progress: (p) => `Recherche des photos manquantes… ${p.tried} sur ${p.total} kits traités, ${plural(p.found, 'trouvée')}.`,
    done: (r) => (r?.tried ? `Photos : ${plural(r.found, 'trouvée')} sur ${plural(r.tried, 'kit')} sans photo.` : 'Tous les kits ont déjà une photo.'),
    lost: 'Le serveur a redémarré pendant la recherche. Relancez « Actualiser les photos ».',
    fail: async (e) => (e.message === JOBS['act-photos'].lost ? e.message : `Recherche de photos interrompue : ${e.message}`),
  },
  'act-prices': {
    url: '/api/prices/refresh',
    status: '/api/prices/status',
    running: 'Relevé des prix en cours… (une requête toutes les deux secondes environ)',
    already: 'Un relevé des prix est déjà en cours : suivi de son avancement…',
    progress: (p) => `Relevé des prix en cours… ${p.done ?? p.tried ?? 0} sur ${p.total ?? '?'} kits traités.`,
    done: priceDone,
    fail: async (e) => `Relevé des prix interrompu : ${e.message}`,
  },
};

async function runJob(id) {
  if (running.has(id)) return;
  const btn = $(`#${id}`);
  const j = JOBS[id];
  if (!btn || !j) return;
  running.add(id);
  btn.setAttribute('aria-busy', 'true');
  btn.setAttribute('aria-disabled', 'true');
  $('#stripe').hidden = false;
  sync.textContent = j.running;
  try {
    let poll = !j.syncPost;
    let result = await api('POST', j.url).catch((e) => {
      if (!(j.status && e.status === 409)) throw e;
      poll = true;
      if (j.already) sync.textContent = j.already;
      return null;
    });
    while (poll && j.status) {
      await new Promise((r) => setTimeout(r, 2000));
      const st = await api('GET', j.status).catch((e) => {
        if (j.lost && (e.status === 0 || e.status === 404)) throw new Error(j.lost);
        throw e;
      });
      if (st.running) {
        if (st.progress && j.progress) sync.textContent = j.progress(st.progress);
        continue;
      }
      if (st.last?.error) throw new Error(st.last.error);
      if (!st.last && j.lost) throw new Error(j.lost);
      result = st.last;
      break;
    }
    const msg = j.done(result);
    sync.textContent = msg;
    toast(msg);
  } catch (e) {
    const errMsg = await j.fail(e);
    sync.textContent = `${errMsg} `;
    const retry = Object.assign(document.createElement('button'), { type: 'button', className: 'lk', textContent: 'Réessayer' });
    retry.onclick = () => runJob(id);
    sync.append(retry);
    toast(errMsg);
  } finally {
    running.delete(id);
    btn.removeAttribute('aria-busy');
    btn.removeAttribute('aria-disabled');
    $('#stripe').hidden = !running.size;
  }
  await refreshHeaderCounts();
  if (activeTab === 'kits') await loadKits();
}
on('click', '#act-import, #act-photos, #act-prices', (b) => runJob(b.id));

if (!$('#stripe').hidden) {
  (async () => {
    while ((await api('GET', '/api/update/status').catch(() => ({ running: false }))).running) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!running.size) {
      $('#stripe').hidden = true;
      sync.textContent = 'Mise à jour terminée.';
    }
    await refreshHeaderCounts();
  })();
}

async function refreshHeaderCounts() {
  const all = await api('GET', '/api/kits?limit=1').catch(() => null);
  if (all && $('#n-kits')) $('#n-kits').textContent = all.total.toLocaleString('fr-FR');
}

/* Tabs */
let activeTab = 'users';
const tabButtons = () => [...document.querySelectorAll('.adm-tabs [role=tab]')];
function selectTab(name, focus = false) {
  activeTab = name;
  for (const btn of tabButtons()) {
    const onTab = btn.dataset.tab === name;
    btn.setAttribute('aria-selected', String(onTab));
    btn.tabIndex = onTab ? 0 : -1;
    const panel = $(`#${btn.getAttribute('aria-controls')}`);
    if (panel) panel.hidden = !onTab;
    if (onTab && focus) btn.focus();
  }
  if (name === 'users') loadUsers();
  else if (name === 'kits') loadKits();
  else if (name === 'collections') loadCollections();
}
on('click', '.adm-tabs [role=tab]', (b) => selectTab(b.dataset.tab));
on('keydown', '.adm-tabs [role=tab]', (b, e) => {
  const tabs = tabButtons();
  const idx = tabs.indexOf(b);
  let next = -1;
  if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
  else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = tabs.length - 1;
  if (next >= 0) {
    e.preventDefault();
    selectTab(tabs[next].dataset.tab, true);
  }
});

/* State */
let usersCache = [];
const kitsState = { q: '', hidden: 'all', removed: 'all', page: 1, limit: 50, total: 0, kits: [] };
const colState = { sub: 'copies', userId: '', status: '', q: '', page: 1, limit: 50, total: 0, copies: [], photos: [] };

/* =========================================================================
   Tab 1 — Utilisateurs
   ========================================================================= */
async function loadUsers() {
  const panel = $('#panel-users');
  panel.setAttribute('aria-busy', 'true');
  try {
    const { users } = await api('GET', '/api/admin/users');
    usersCache = users;
    renderUsers();
  } catch (e) {
    panel.innerHTML = `<p class="adm-err" role="alert">Chargement des utilisateurs impossible : ${esc(e.message)}</p>`;
  } finally {
    panel.removeAttribute('aria-busy');
  }
}

function renderUsers() {
  const panel = $('#panel-users');
  if (!usersCache.length) {
    panel.innerHTML = '<p class="adm-empty">Aucun utilisateur enregistré.</p>';
    return;
  }
  const rows = usersCache
    .map((u) => {
      const isEnv = u.adminSource === 'env';
      const isSelf = myId !== null && u.id === myId;
      const isBanned = Boolean(u.bannedAt);
      const roleTag = isEnv
        ? '<span class="tag ok-t">Admin (env)</span>'
        : u.adminSource === 'db'
          ? '<span class="tag ok-t">Admin (base)</span>'
          : '<span class="tag">Utilisateur</span>';
      const statusTag = isBanned ? '<span class="tag gone">Suspendu</span>' : '<span class="tag">Actif</span>';
      const roleDisabled = isEnv || (isSelf && u.admin);
      const roleTitle = isEnv ? 'Administrateur défini par ADMIN_IDS' : isSelf && u.admin ? 'Impossible de vous retirer vos propres droits' : '';
      const banDisabled = isEnv || isSelf;
      const banTitle = isEnv ? 'Administrateur défini par ADMIN_IDS' : isSelf ? 'Impossible de vous bannir vous-même' : '';
      const delDisabled = isEnv || isSelf;
      const delTitle = isEnv ? 'Administrateur défini par ADMIN_IDS' : isSelf ? 'Impossible de supprimer votre propre compte' : '';

      return `<tr data-user-id="${u.id}">
<td class="adm-id">#${u.id}</td>
<td>${esc(providerLabel(u.provider))}</td>
<td><strong>${esc(u.displayName)}</strong>${isSelf ? ' <span class="tag">Vous</span>' : ''}</td>
<td>${esc(fmtIsoDate(u.createdAt))}</td>
<td>${u.copiesCount} ex. · ${u.photosCount} photo${u.photosCount > 1 ? 's' : ''} · ${u.sessionsCount} sess.</td>
<td>${roleTag}</td>
<td>${statusTag}</td>
<td><div class="adm-acts">
<button type="button" class="btn sm" data-uact="toggle-admin"${roleDisabled ? ' disabled' : ''}${roleTitle ? ` title="${esc(roleTitle)}"` : ''}>${u.admin ? 'Rétrograder' : 'Promouvoir'}</button>
<button type="button" class="btn sm${isBanned ? '' : ' warn'}" data-uact="toggle-ban"${banDisabled ? ' disabled' : ''}${banTitle ? ` title="${esc(banTitle)}"` : ''}>${isBanned ? 'Débannir' : 'Bannir'}</button>
<button type="button" class="btn sm" data-uact="revoke"${u.sessionsCount === 0 ? ' disabled' : ''}>Révoquer sessions</button>
<button type="button" class="btn sm warn" data-uact="delete"${delDisabled ? ' disabled' : ''}${delTitle ? ` title="${esc(delTitle)}"` : ''}>Supprimer</button>
</div></td>
</tr>`;
    })
    .join('');

  panel.innerHTML = `<div class="adm-bar"><span class="adm-count">${plural(usersCache.length, 'utilisateur')}</span></div>
<div class="adm-wrap"><table class="adm-table">
<thead><tr><th>ID</th><th>Fournisseur</th><th>Nom affiché</th><th>Inscription</th><th>Stats</th><th>Rôle</th><th>Statut</th><th>Actions</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>`;
}

on('click', '[data-uact]', async (btn) => {
  if (btn.disabled) return;
  const tr = btn.closest('tr[data-user-id]');
  const id = Number(tr?.dataset.userId);
  const u = usersCache.find((x) => x.id === id);
  if (!u) return;
  const act = btn.dataset.uact;

  if (act === 'delete') {
    if (!window.confirm(`Supprimer définitivement le compte « ${u.displayName} » ainsi que ses exemplaires et photos ?`)) return;
  }

  btn.disabled = true;
  try {
    if (act === 'toggle-admin') {
      const updated = await api('PATCH', `/api/admin/users/${id}`, { admin: !u.admin });
      toast(updated.admin ? `${updated.displayName} est maintenant administrateur.` : `Droits administrateur retirés à ${updated.displayName}.`);
    } else if (act === 'toggle-ban') {
      const updated = await api('PATCH', `/api/admin/users/${id}`, { banned: !u.bannedAt });
      toast(updated.bannedAt ? `${updated.displayName} a été banni.` : `${updated.displayName} a été débanni.`);
    } else if (act === 'revoke') {
      const r = await api('POST', `/api/admin/users/${id}/revoke-sessions`);
      toast(`${plural(r.revoked, 'session')} révoquée${r.revoked > 1 ? 's' : ''} pour ${u.displayName}.`);
    } else if (act === 'delete') {
      await api('DELETE', `/api/admin/users/${id}`);
      toast(`Utilisateur « ${u.displayName} » supprimé.`);
    }
    await loadUsers();
  } catch (e) {
    toast(`Action impossible : ${e.message}`);
    btn.disabled = false;
  }
});

/* =========================================================================
   Tab 2 — Catalogue
   ========================================================================= */
function renderKitsShell() {
  const panel = $('#panel-kits');
  if ($('#adm-kits-bar', panel)) return;
  panel.innerHTML = `<div class="adm-bar" id="adm-kits-bar">
<input class="fld q" type="search" id="adm-kq" placeholder="Rechercher un kit, série, franchise, source…" aria-label="Rechercher un kit">
<select class="fld" id="adm-khidden" aria-label="Filtrer par visibilité">
  <option value="all">Visibilité : Tous</option>
  <option value="0">Visibles</option>
  <option value="1">Masqués</option>
</select>
<select class="fld" id="adm-kremoved" aria-label="Filtrer par statut Canal BD">
  <option value="all">Canal BD : Tous</option>
  <option value="0">Actifs</option>
  <option value="1">Supprimés</option>
</select>
<button type="button" class="btn pri" id="adm-kadd">Ajouter un kit</button>
<span class="adm-count" id="adm-kcount"></span>
</div>
<div id="adm-kbody"></div>`;
}

async function loadKits() {
  renderKitsShell();
  const body = $('#adm-kbody');
  body.setAttribute('aria-busy', 'true');
  try {
    const fetchPage = () => {
      const p = new URLSearchParams({
        page: String(kitsState.page),
        limit: String(kitsState.limit),
        hidden: kitsState.hidden,
        removed: kitsState.removed,
      });
      if (kitsState.q) p.set('q', kitsState.q);
      return api('GET', `/api/admin/kits?${p}`);
    };
    let r = await fetchPage();
    if (r.kits.length === 0 && kitsState.page > 1 && r.total > 0) {
      kitsState.page = Math.max(1, Math.ceil(r.total / kitsState.limit));
      r = await fetchPage();
    }
    kitsState.total = r.total;
    kitsState.kits = r.kits;
    renderKitsTable();
  } catch (e) {
    body.innerHTML = `<p class="adm-err" role="alert">Chargement du catalogue impossible : ${esc(e.message)}</p>`;
  } finally {
    body.removeAttribute('aria-busy');
  }
}

function renderKitsTable() {
  $('#adm-kcount').textContent = kitsLabel(kitsState.total);
  const body = $('#adm-kbody');
  if (!kitsState.kits.length) {
    body.innerHTML = '<p class="adm-empty">Aucun kit ne correspond à ces filtres.</p>';
    return;
  }
  const rows = kitsState.kits
    .map((k) => {
      const tags = [];
      if (k.hidden) tags.push('<span class="tag warn-t">Masqué</span>');
      if (k.manualOverride) tags.push('<span class="tag ok-t">Manuel</span>');
      if (k.removed) tags.push('<span class="tag gone">Supprimé</span>');
      if (shown(k) && k.photo_uncertain) tags.push('<span class="tag warn-t">Photo à vérifier</span>');
      const priceText =
        k.price_state === 'unavailable'
          ? '<span class="mut">Indisponible</span>'
          : k.price_cents != null
            ? esc(money(k.price_cents))
            : '<span class="mut">—</span>';
      const delDisabled = k.copiesCount > 0;
      const delTitle = delDisabled ? 'Présent dans des collections ; masquez-le plutôt' : '';
      const verifyBtn =
        shown(k) && k.photo_uncertain
          ? '<button type="button" class="btn sm blue" data-kact="verify-photo">Valider photo</button>'
          : '';
      const delPhotoBtn = k.photo_file
        ? '<button type="button" class="btn sm warn" data-kact="del-photo">Suppr. photo</button>'
        : '';
      const titleEl =
        k.hidden && !k.removed
          ? `<span class="adm-kit-title">${esc(k.title)}</span>`
          : `<a class="adm-kit-title" href="/kit/${k.id}">${esc(k.title)}</a>`;

      return `<tr data-kit-id="${k.id}">
<td>${tray(k, k.id, true)}</td>
<td class="adm-id">#${k.id}</td>
<td>${titleEl}<span class="adm-kit-sub">${esc(k.source_id)}</span></td>
<td>${plate(k) || '<span class="mut">—</span>'}</td>
<td>${esc(k.franchise || '—')}${k.series ? `<span class="adm-kit-sub">${esc(k.series)}</span>` : ''}</td>
<td class="num">${priceText}</td>
<td><div class="adm-tags">${tags.length ? tags.join('') : '<span class="mut">—</span>'}</div></td>
<td class="num">${k.copiesCount}</td>
<td><div class="adm-acts">
<button type="button" class="btn sm" data-kact="edit">Modifier</button>
<button type="button" class="btn sm" data-kact="toggle-hidden">${k.hidden ? 'Afficher' : 'Masquer'}</button>
<button type="button" class="btn sm" data-kact="upload-photo">${k.photo_file ? 'Remplacer photo' : 'Photo'}</button>
${verifyBtn}${delPhotoBtn}
<button type="button" class="btn sm warn" data-kact="delete"${delDisabled ? ' disabled' : ''}${delTitle ? ` title="${esc(delTitle)}"` : ''}>Supprimer</button>
</div></td>
</tr>`;
    })
    .join('');

  const pager = renderPager(kitsState.page, kitsState.total, kitsState.limit, 'data-kpage');

  body.innerHTML = `<div class="adm-wrap"><table class="adm-table">
<thead><tr><th>Photo</th><th>ID</th><th>Titre</th><th>Grade / Échelle</th><th>Franchise / Série</th><th class="num">Prix</th><th>Statut</th><th class="num">Exemplaires</th><th>Actions</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>${pager}`;
}

let kitDebounce;
on('input', '#adm-kq', (inp) => {
  clearTimeout(kitDebounce);
  kitDebounce = setTimeout(() => {
    kitsState.q = inp.value.trim();
    kitsState.page = 1;
    loadKits();
  }, 250);
});
on('change', '#adm-khidden', (sel) => {
  kitsState.hidden = sel.value;
  kitsState.page = 1;
  loadKits();
});
on('change', '#adm-kremoved', (sel) => {
  kitsState.removed = sel.value;
  kitsState.page = 1;
  loadKits();
});
on('click', '[data-kpage]', (b) => {
  if (b.disabled) return;
  kitsState.page = Number(b.dataset.kpage);
  loadKits();
});
on('click', '#adm-kadd', () => openKitDialog(null));

/* Kit photo upload (PUT /api/admin/kits/:id/photo) */
const fileInput = $('#file');
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];
let uploadKitId = null;

fileInput?.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  const kitId = uploadKitId;
  uploadKitId = null;
  if (!file || !kitId) return;
  if (!ALLOWED_MIME.includes(file.type)) {
    return toast('Format accepté : JPEG, PNG ou WebP.');
  }
  if (file.size > 8 * 1024 * 1024) {
    return toast('Image trop volumineuse (8 Mo maximum).');
  }
  try {
    const r = await fetch(`/api/admin/kits/${kitId}/photo`, {
      method: 'PUT',
      headers: { 'content-type': file.type },
      body: file,
    });
    const data = await r.json().catch(() => null);
    if (!r.ok) throw new Error(data?.error || `erreur ${r.status}`);
    toast('Photo officielle enregistrée.');
    await loadKits();
  } catch (e) {
    toast(`Envoi de la photo impossible : ${e.message}`);
  }
});

on('click', '[data-kact]', async (btn) => {
  if (btn.disabled) return;
  const tr = btn.closest('tr[data-kit-id]');
  const id = Number(tr?.dataset.kitId);
  const kit = kitsState.kits.find((x) => x.id === id);
  if (!kit) return;
  const act = btn.dataset.kact;

  if (act === 'edit') return openKitDialog(kit);
  if (act === 'upload-photo') {
    uploadKitId = id;
    fileInput.value = '';
    fileInput.click();
    return;
  }
  if (act === 'delete') {
    if (!window.confirm(`Supprimer définitivement le kit « ${kit.title} » du catalogue ?`)) return;
  }
  if (act === 'del-photo') {
    if (!window.confirm(`Supprimer la photo officielle de « ${kit.title} » ?`)) return;
  }

  btn.disabled = true;
  try {
    if (act === 'toggle-hidden') {
      const updated = await api('PATCH', `/api/admin/kits/${id}`, { hidden: !kit.hidden });
      toast(updated.hidden ? `« ${updated.title} » masqué.` : `« ${updated.title} » affiché.`);
    } else if (act === 'verify-photo') {
      await api('POST', `/api/kits/${id}/photo/verified`);
      toast('Photo marquée comme vérifiée.');
    } else if (act === 'del-photo') {
      await api('DELETE', `/api/admin/kits/${id}/photo`);
      toast('Photo officielle supprimée.');
    } else if (act === 'delete') {
      await api('DELETE', `/api/admin/kits/${id}`);
      toast(`Kit « ${kit.title} » supprimé.`);
    }
    await refreshHeaderCounts();
    await loadKits();
  } catch (e) {
    toast(`Action impossible : ${e.message}`);
    btn.disabled = false;
  }
});

/* Kit Create / Edit Dialog */
const dlg = $('#editor');
const edForm = $('#ed-form');
let editingKit = null;

function openKitDialog(kit) {
  editingKit = kit;
  const isEdit = Boolean(kit);
  const priceStr = kit?.price_cents != null ? (kit.price_cents / 100).toFixed(2).replace('.', ',') : '';
  edForm.innerHTML = `<div class="ed-head"><h2 id="ed-h" tabindex="-1">${isEdit ? 'Modifier le kit' : 'Ajouter un kit'}</h2><button type="button" class="x" data-act="close" aria-label="Fermer">×</button></div>
<div class="fields">
<label>Titre *<input name="title" required maxlength="300" value="${esc(kit?.title ?? '')}"></label>
<label>Grade<input name="grade" maxlength="50" placeholder="HG, MG, RG, PG, SD…" value="${esc(kit?.grade ?? '')}"></label>
<label>Échelle<input name="scale" maxlength="50" placeholder="1/144, 1/100, 1/60…" value="${esc(kit?.scale ?? '')}"></label>
<label>Franchise<input name="franchise" maxlength="100" placeholder="Gundam, Evangelion…" value="${esc(kit?.franchise ?? '')}"></label>
<label>Série<input name="series" maxlength="200" value="${esc(kit?.series ?? '')}"></label>
<label>Rayon<input name="shelf" maxlength="100" value="${esc(kit?.shelf ?? '')}"></label>
<label>Date de sortie<input type="date" name="release_date" value="${esc(kit?.release_date ?? '')}"></label>
<label>Prix catalogue (€)<input name="price" inputmode="decimal" autocomplete="off" placeholder="42,90" value="${esc(priceStr)}"></label>
<label class="chk"><input type="checkbox" name="hidden" value="1"${kit?.hidden ? ' checked' : ''}> Masquer du catalogue public</label>
</div>
<p class="err" id="ed-err" role="alert"></p>
<div class="ed-acts">
<button type="submit" class="btn pri" id="ed-save">${isEdit ? 'Enregistrer' : 'Créer le kit'}</button>
<button type="button" class="btn" data-act="close">Annuler</button>
</div>`;
  dlg.showModal();
  $('#ed-h')?.focus();
}

on('click', '#ed-form [data-act=close]', () => dlg.close());
dlg?.addEventListener('click', (e) => e.target === dlg && dlg.close());
dlg?.addEventListener('close', () => {
  editingKit = null;
  edForm.replaceChildren();
});

edForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(edForm);
  const errEl = $('#ed-err');
  errEl.textContent = '';

  const title = String(fd.get('title') || '').trim();
  if (!title) {
    errEl.textContent = 'Le titre est obligatoire.';
    edForm.elements.title?.focus();
    return;
  }
  const price = parsePrice(fd.get('price'));
  if (price === undefined) {
    errEl.textContent = 'Prix invalide : écrivez par exemple 42,90.';
    edForm.elements.price?.focus();
    return;
  }

  const body = {
    title,
    grade: String(fd.get('grade') || '').trim() || null,
    scale: String(fd.get('scale') || '').trim() || null,
    franchise: String(fd.get('franchise') || '').trim() || null,
    series: String(fd.get('series') || '').trim() || null,
    shelf: String(fd.get('shelf') || '').trim() || null,
    release_date: String(fd.get('release_date') || '').trim() || null,
    price_cents: price,
    hidden: Boolean(fd.get('hidden')),
  };

  const saveBtn = $('#ed-save');
  saveBtn.disabled = true;
  try {
    if (editingKit) {
      await api('PATCH', `/api/admin/kits/${editingKit.id}`, body);
      toast(`Kit « ${title} » mis à jour.`);
    } else {
      await api('POST', '/api/admin/kits', body);
      toast(`Kit « ${title} » créé.`);
    }
    dlg.close();
    await refreshHeaderCounts();
    await loadKits();
  } catch (err) {
    errEl.textContent = `Enregistrement impossible : ${err.message}`;
    saveBtn.disabled = false;
  }
});

/* =========================================================================
   Tab 3 — Collections (Exemplaires + Photos personnelles)
   ========================================================================= */
function renderCollectionsShell() {
  const panel = $('#panel-collections');
  if ($('#adm-col-subtabs', panel)) return;
  panel.innerHTML = `<div class="adm-subtabs" id="adm-col-subtabs" role="group" aria-label="Sous-sections collections">
<button type="button" data-csub="copies" aria-pressed="true">Exemplaires</button>
<button type="button" data-csub="photos" aria-pressed="false">Photos personnelles</button>
</div>
<div class="adm-bar" id="adm-col-bar">
<select class="fld" id="adm-cuser" aria-label="Filtrer par utilisateur"><option value="">Tous les utilisateurs</option></select>
<select class="fld" id="adm-cstatus" aria-label="Filtrer par statut">
  <option value="">Tous les statuts</option>
  <option value="souhaite">Souhaité</option>
  <option value="possede">Possédé</option>
  <option value="monte">Monté</option>
</select>
<input class="fld q" type="search" id="adm-cq" placeholder="Rechercher un kit, utilisateur ou note…" aria-label="Rechercher dans les collections">
<span class="adm-count" id="adm-ccount"></span>
</div>
<div id="adm-cbody"></div>`;
}

function populateUserFilter() {
  const sel = $('#adm-cuser');
  if (!sel) return;
  const cur = colState.userId;
  sel.innerHTML = `<option value="">Tous les utilisateurs</option>${usersCache
    .map((u) => `<option value="${u.id}"${String(u.id) === String(cur) ? ' selected' : ''}>${esc(u.displayName)} (#${u.id})</option>`)
    .join('')}`;
}

async function loadCollections() {
  renderCollectionsShell();
  if (!usersCache.length) {
    const r = await api('GET', '/api/admin/users').catch(() => ({ users: [] }));
    usersCache = r.users || [];
  }
  populateUserFilter();
  for (const b of document.querySelectorAll('#adm-col-subtabs button')) {
    b.setAttribute('aria-pressed', String(b.dataset.csub === colState.sub));
  }
  const isCopies = colState.sub === 'copies';
  $('#adm-cstatus').hidden = !isCopies;
  $('#adm-cq').hidden = !isCopies;

  const body = $('#adm-cbody');
  body.setAttribute('aria-busy', 'true');
  try {
    if (isCopies) {
      const fetchPage = () => {
        const p = new URLSearchParams({ page: String(colState.page), limit: String(colState.limit) });
        if (colState.userId) p.set('userId', colState.userId);
        if (colState.status) p.set('status', colState.status);
        if (colState.q) p.set('q', colState.q);
        return api('GET', `/api/admin/copies?${p}`);
      };
      let r = await fetchPage();
      if (r.copies.length === 0 && colState.page > 1 && r.total > 0) {
        colState.page = Math.max(1, Math.ceil(r.total / colState.limit));
        r = await fetchPage();
      }
      colState.total = r.total;
      colState.copies = r.copies;
      renderAdminCopies();
    } else {
      const p = new URLSearchParams();
      if (colState.userId) p.set('userId', colState.userId);
      const qs = p.size ? `?${p}` : '';
      const r = await api('GET', `/api/admin/user-photos${qs}`);
      colState.photos = r.photos;
      renderAdminPhotos();
    }
  } catch (e) {
    body.innerHTML = `<p class="adm-err" role="alert">Chargement impossible : ${esc(e.message)}</p>`;
  } finally {
    body.removeAttribute('aria-busy');
  }
}

function renderAdminCopies() {
  $('#adm-ccount').textContent = plural(colState.total, 'exemplaire');
  const body = $('#adm-cbody');
  if (!colState.copies.length) {
    body.innerHTML = '<p class="adm-empty">Aucun exemplaire ne correspond à ces filtres.</p>';
    return;
  }
  const rows = colState.copies
    .map((c) => {
      const who = c.userDisplayName
        ? `${esc(c.userDisplayName)} <span class="adm-kit-sub">${esc(providerLabel(c.userProvider))} · #${c.userId}</span>`
        : '<span class="mut">Local</span>';
      const dateStr = frDate(c.purchased_on) || fmtIsoDate(c.created_at);
      return `<tr data-copy-id="${c.id}">
<td>${who}</td>
<td>${plate({ grade: c.kitGrade, scale: c.kitScale })} <a class="adm-kit-title" href="/kit/${c.kitId}">${esc(c.kitTitle)}</a></td>
<td class="c-st">${STATUS[c.status] ? gauge(c.status) : esc(c.status)}</td>
<td class="num">${c.price_cents != null ? esc(money(c.price_cents)) : '<span class="mut">—</span>'}</td>
<td>${esc(dateStr)}</td>
<td>${c.notes ? `<span class="note" title="${esc(c.notes)}">${esc(c.notes)}</span>` : '<span class="mut">—</span>'}</td>
<td><button type="button" class="btn sm warn" data-cact="del-copy">Supprimer</button></td>
</tr>`;
    })
    .join('');

  const pager = renderPager(colState.page, colState.total, colState.limit, 'data-cpage');

  body.innerHTML = `<div class="adm-wrap"><table class="adm-table">
<thead><tr><th>Utilisateur</th><th>Kit</th><th>Statut</th><th class="num">Prix</th><th>Date</th><th>Notes</th><th>Actions</th></tr></thead>
<tbody>${rows}</tbody>
</table></div>${pager}`;
}

function renderAdminPhotos() {
  const n = colState.photos.length;
  $('#adm-ccount').textContent = `${n} photo${n > 1 ? 's' : ''} personnelle${n > 1 ? 's' : ''}`;
  const body = $('#adm-cbody');
  if (!colState.photos.length) {
    body.innerHTML = '<p class="adm-empty">Aucune photo personnelle enregistrée.</p>';
    return;
  }
  const cards = colState.photos
    .map(
      (p) => `<article class="adm-pcard" data-photo-user="${p.userId}" data-photo-kit="${p.kitId}">
<div class="tray"><img src="${esc(p.url)}" alt="${esc(`Photo personnelle : ${p.kitTitle}`)}" loading="lazy" decoding="async"></div>
<div class="adm-pmeta">
<b><a href="/kit/${p.kitId}">${esc(p.kitTitle)}</a></b>
<span>${esc(p.userDisplayName)} (${esc(providerLabel(p.userProvider))}) · ${esc(fmtIsoDate(p.updatedAt))}</span>
</div>
<button type="button" class="btn sm warn" data-cact="del-uphoto">Supprimer</button>
</article>`,
    )
    .join('');
  body.innerHTML = `<div class="adm-pgrid">${cards}</div>`;
}

on('click', '#adm-col-subtabs button', (b) => {
  colState.sub = b.dataset.csub;
  colState.page = 1;
  loadCollections();
});
on('change', '#adm-cuser', (sel) => {
  colState.userId = sel.value;
  colState.page = 1;
  loadCollections();
});
on('change', '#adm-cstatus', (sel) => {
  colState.status = sel.value;
  colState.page = 1;
  loadCollections();
});
let colDebounce;
on('input', '#adm-cq', (inp) => {
  clearTimeout(colDebounce);
  colDebounce = setTimeout(() => {
    colState.q = inp.value.trim();
    colState.page = 1;
    loadCollections();
  }, 250);
});
on('click', '[data-cpage]', (b) => {
  if (b.disabled) return;
  colState.page = Number(b.dataset.cpage);
  loadCollections();
});

on('click', '[data-cact=del-copy]', async (btn) => {
  const tr = btn.closest('tr[data-copy-id]');
  const id = Number(tr?.dataset.copyId);
  if (!id || !window.confirm('Supprimer définitivement cet exemplaire ?')) return;
  btn.disabled = true;
  try {
    await api('DELETE', `/api/admin/copies/${id}`);
    toast('Exemplaire supprimé.');
    await loadCollections();
  } catch (e) {
    toast(`Suppression impossible : ${e.message}`);
    btn.disabled = false;
  }
});

on('click', '[data-cact=del-uphoto]', async (btn) => {
  const card = btn.closest('.adm-pcard');
  const userId = Number(card?.dataset.photoUser);
  const kitId = Number(card?.dataset.photoKit);
  if (!userId || !kitId || !window.confirm('Supprimer définitivement cette photo personnelle ?')) return;
  btn.disabled = true;
  try {
    await api('DELETE', `/api/admin/user-photos/${userId}/${kitId}`);
    toast('Photo personnelle supprimée.');
    await loadCollections();
  } catch (e) {
    toast(`Suppression impossible : ${e.message}`);
    btn.disabled = false;
  }
});

/* Initial load */
loadUsers();
