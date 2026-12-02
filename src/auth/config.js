// Mode serveur seulement si un fournisseur OAuth a son identifiant ET son secret. Les secrets restent ici : jamais journalisés.
const PROVIDERS = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  discord: ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET'],
};

export function loadAuthConfig(env = process.env) {
  const providers = {};
  for (const [name, [idKey, secretKey]] of Object.entries(PROVIDERS)) {
    const clientId = (env[idKey] ?? '').trim();
    const clientSecret = (env[secretKey] ?? '').trim();
    if (clientId && clientSecret) providers[name] = { clientId, clientSecret };
  }
  const serverMode = Object.keys(providers).length > 0;

  let publicUrl = null;
  if (serverMode) {
    let url;
    try {
      url = new URL((env.PUBLIC_URL ?? '').trim());
    } catch {}
    if (!url || url.protocol !== 'https:') {
      throw new Error('PUBLIC_URL est obligatoire en mode serveur et doit être une adresse https (ex. https://gunpla.exemple.org).');
    }
    publicUrl = url.origin;
  }

  const admins = new Set();
  (env.ADMIN_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .forEach((entry, i) => {
      if (!entry) return;
      if (!/^(google|discord):\S+$/.test(entry)) throw new Error(`ADMIN_IDS : l'entrée n°${i + 1} est invalide (attendu google:<id> ou discord:<id>).`);
      admins.add(entry);
    });

  return { serverMode, providers, publicUrl, admins };
}
