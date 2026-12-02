import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from '../routes/index.js';

export const LABELS = { google: 'Google', discord: 'Discord' };

// Google : scope `openid profile` (nom, jamais d'e-mail). Discord : `identify` seulement.
const ENDPOINTS = {
  google: { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', scope: 'openid profile' },
  discord: { authorize: 'https://discord.com/oauth2/authorize', token: 'https://discord.com/api/oauth2/token', me: 'https://discord.com/api/users/@me', scope: 'identify' },
};

export const randomToken = () => randomBytes(32).toString('base64url');
export const challengeOf = (verifier) => createHash('sha256').update(verifier).digest('base64url');

export function authorizeUrl(provider, clientId, redirectUri, state, verifier) {
  const e = ENDPOINTS[provider];
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: e.scope,
    state,
    code_challenge: challengeOf(verifier),
    code_challenge_method: 'S256',
  });
  return `${e.authorize}?${q}`;
}

// Message générique : jamais le corps, le code, le jeton ni l'identifiant renvoyés par le fournisseur.
const fail = () => new HttpError(502, 'Connexion impossible : le fournisseur a répondu avec une erreur. Réessayez plus tard.');

const GOOGLE_ISS = ['https://accounts.google.com', 'accounts.google.com'];
const clean =(v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

// -> { providerId, displayName } ; toute anomalie (réseau, statut, forme) = 502 générique.
export async function fetchIdentity(provider, { clientId, clientSecret }, { redirectUri, code, verifier, fetch }) {
  const e = ENDPOINTS[provider];
  const get = async (url, init) => {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw 0;
    return res.json();
  };
  try {
    const token = await get(e.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret, code_verifier: verifier }),
    });
    let id, name;
    if (provider === 'google') {
      // Le id_token vient directement du endpoint TLS de Google (échange avec notre secret) : on lit sa charge sans vérifier la signature.
      if (typeof token?.id_token !== 'string') throw 0;
      const parts = token.id_token.split('.');
      if (parts.length !== 3 || !parts[1]) throw 0;
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (
        !payload ||
        typeof payload !== 'object' ||
        payload.aud !== clientId ||
        (payload.azp && payload.azp !== clientId) ||
        !GOOGLE_ISS.includes(payload.iss) ||
        !(typeof payload.exp === 'number' && payload.exp * 1000 > Date.now())
      ) {
        throw 0;
      }
      [id, name] = [payload.sub, payload.name];
    } else {
      if (typeof token?.access_token !== 'string' || !/^\S+$/.test(token.access_token)) throw 0;
      const me = await get(e.me, { headers: { authorization: `Bearer ${token.access_token}`, accept: 'application/json' } });
      [id, name] = [me?.id, me?.global_name || me?.username];
    }
    const providerId = typeof id === 'string' ? id.trim() : '';
    if (!/^\S{1,255}$/.test(providerId)) throw 0;
    return { providerId, displayName: clean(name, 64) ?? `Compte ${LABELS[provider]}` };
  } catch {
    throw fail();
  }
}
