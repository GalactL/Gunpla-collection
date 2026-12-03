/* Comptes (mode serveur seulement). La barre de session et les attributs data-mode / data-who sur <html>
   sont rendus côté serveur sans aucune mutation de l'en-tête. Ce module câble uniquement le bouton #logout. */
const logout = document.querySelector?.('#logout');
logout?.addEventListener('click', async () => {
  if (logout.getAttribute('aria-disabled') === 'true') return;
  logout.setAttribute('aria-disabled', 'true');
  logout.disabled = true;
  await fetch('/auth/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});
