/* Comptes (mode serveur seulement). En mode local /api/me répond { mode: 'local' } et la page reste telle quelle :
   aucune barre de connexion, aucun attribut posé. Le HTML reste le même pour tous ; les droits ne sont qu'une
   présentation (le serveur refuse de toute façon : 401 anonyme, 403 non-administrateur). */
import { esc } from './render.js';

const getJson = (url) => fetch(url).then((r) => (r.ok ? r.json() : null), () => null);

export default (async () => {
  const me = await getJson('/api/me');
  if (me?.mode !== 'server') return me;
  const root = document.documentElement;
  const who = me.user ? (me.user.admin ? 'admin' : 'user') : 'anon';
  root.dataset.mode = 'server';
  root.dataset.who = who;

  const providers = me.user ? [] : (await getJson('/auth/providers')) || [];
  const loginLinks = (cls) => providers.map((p) => `<a class="btn ${cls}" href="/auth/${esc(p.id)}/start">Se connecter avec ${esc(p.label)}</a>`).join('');
  const bar = document.createElement('div');
  bar.className = 'acct';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Compte');
  bar.innerHTML = me.user
    ? `<span id="acct-name">Connecté : ${esc(me.user.displayName)}${me.user.admin ? ' (administrateur)' : ''}</span><button type="button" class="btn sm" id="logout">Se déconnecter</button>`
    : `<span>Connectez-vous pour gérer votre collection.</span>${loginLinks('sm')}`;
  document.querySelector('.tb').append(bar);
  bar.querySelector('#logout')?.addEventListener('click', async (e) => {
    e.target.setAttribute('aria-disabled', 'true');
    await fetch('/auth/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  // Anonyme : la collection est remplacée par une invite (le catalogue reste en lecture seule).
  if (who === 'anon' && document.body.dataset.view === 'collection')
    document.querySelector('#main').innerHTML = `<section class="titlecard" aria-labelledby="inv-h"><h2 id="inv-h">Ma collection est personnelle</h2><p>Connectez-vous pour suivre vos kits souhaités, possédés et montés. Le catalogue reste consultable sans compte.</p><div class="kph-acts">${loginLinks('')}</div></section>`;
  return me;
})();
