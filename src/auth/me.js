// Qui est connecté ? Publique, disponible aussi en mode local. Jamais d'identifiant de fournisseur ni de secret.
export default function registerMe(router, { authConfig }) {
  router.add('GET', '/api/me', (req) => {
    if (!authConfig.serverMode) return { mode: 'local' };
    return { mode: 'server', user: req.user ? { displayName: req.user.displayName, admin: Boolean(req.user.admin) } : null };
  });
}
