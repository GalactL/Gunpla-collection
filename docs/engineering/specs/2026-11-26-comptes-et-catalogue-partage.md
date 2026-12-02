# Comptes utilisateurs et catalogue partagé (déploiement sur un VPS)

Statut : acceptée. Date : 2026-11-26.

## Pourquoi
Le dépôt doit pouvoir être publié sur un VPS. Aujourd'hui l'appli suppose un seul utilisateur local : la collection, l'état « lu » des nouveautés et les photos ajoutées à la main sont globaux, et n'importe qui peut lancer les mises à jour.

## Résultat
Deux modes. Sans configuration OAuth, rien ne change : un seul utilisateur implicite, aucun compte, boutons Actualiser présents. Avec configuration serveur, les comptes sont actifs : chaque utilisateur a sa collection, le catalogue est partagé, et les recherches de photos sont faites par le serveur (seul l'admin peut les forcer).

## État actuel (vérifié)
- `src/db/index.js` : tables `kits`, `photos` (clé primaire `kit_id`, `kind` `auto`/`user`), `image_links`, `photo_refusals`, `copies` ; aucune table d'utilisateur ni de session. `kits.read_at` est global. La base est ouverte et migrée au démarrage (`migrate`).
- `src/routes/index.js` : routeur maison, vérification de l'Host contre `allowedHosts` (par défaut `LOCAL_HOSTS`, port d'écoute exigé) et de l'Origin sur les écritures ; aucune authentification.
- `src/server.js` : `allowedHosts = [...LOCAL_HOSTS, HOST]`, écoute sur `127.0.0.1` par défaut ; `startAutoUpdate` (règle des 7 jours, `src/update.js`) appelle les jobs `jobs.import`, `jobs.photos`, prix.
- `src/collection/routes.js` et `service.js` : CRUD sur `copies` sans propriétaire.
- `src/catalogue/routes.js` : `POST /api/import`, `POST /api/kits/read`, `POST /api/kits/:id/read` (écrivent `kits.read_at`), `GET /api/kits` (le calcul « nouveau » lit `read_at`).
- `src/photos/routes.js` : `PUT /api/kits/:id/photo` (kind `user`, remplace la photo pour tous), `POST /api/kits/:id/photo/verified`, `POST /api/photos/refresh`, `GET /photos/:kitId`. Les prix ont `POST /api/prices/refresh` (`src/catalogue/prices-routes.js`).
- `src/photos/store.js` : `MAX_BYTES` = 8 Mo, fichier nommé `<kitId>.<ext>` (une seule photo par kit).
- `public/app.js` : boutons Actualiser (import, photos, prix) aux lignes 65-95, appels `/api/copies` et `/api/kits/*/read`.

## Dans le périmètre
**Mode et configuration.** Le mode serveur est actif si les variables OAuth d'au moins un fournisseur sont définies. Un fournisseur non configuré est masqué. Variables : adresse publique (remplace `LOCAL_HOSTS` dans `allowedHosts` en mode serveur ; la vérification d'Origin reste), identifiants et secrets Google / Discord, liste d'admins `google:<id>` / `discord:<id>`.

**Connexion.** Inscription libre, OAuth seulement : Google et Discord (scope `identify` uniquement, ni e-mail ni serveurs). Flux code + PKCE + `state`, écrit avec `fetch` et `node:crypto`, aucune nouvelle dépendance. Identité = (fournisseur, identifiant interne), jamais e-mail ni pseudo ; la même personne chez deux fournisseurs a deux comptes. Nom affiché = pseudo du fournisseur, pas d'avatar. Aucun mot de passe stocké.

**Sessions.** Table de sessions en base, 30 jours, cookie `HttpOnly; Secure; SameSite=Lax`, déconnexion possible. Limite de requêtes par IP sur les routes d'ouverture de session (`/auth/*`). HTTPS assuré par un proxy (Caddy ou Nginx) ; la section README de déploiement derrière proxy l'explique.

**Accès.** Visiteur non connecté : lecture seule du catalogue et des photos du serveur. Collection, état « lu » et photos perso exigent la connexion (401 sinon). `POST /api/import`, `/api/photos/refresh`, `/api/prices/refresh` : 403 pour un non-admin, côté serveur et pas seulement masqués ; boutons Actualiser réservés à l'admin. Les mises à jour automatiques du serveur continuent (règle des 7 jours).

**Données par utilisateur.**
- `copies` : colonne propriétaire, toutes les requêtes filtrées par utilisateur.
- `read_at` : table `(user, kit)` à la place de `kits.read_at` ; le calcul « nouveau » en mode serveur lit cette table.
- Photos perso : `photos.kind = 'user'` devient propre à son auteur, visible de lui seul, par-dessus la photo du serveur (`auto`) qui reste la photo commune. Fichiers nommés avec l'utilisateur pour ne pas s'écraser. Quota : 2 Mo par photo et 50 photos par utilisateur (en mode local la limite actuelle de 8 Mo est conservée).
- `POST /api/kits/:id/photo/verified` ne modifie plus que les photos du serveur, et seulement pour l'admin.

**Migration : aucune.** En mode serveur la base démarre avec le catalogue seul. Les copies, `read_at` et photos `user` d'une base locale existante ne sont rattachés à aucun compte : ils sont non repris et non supprimés (lignes laissées en base, inaccessibles par l'API en mode serveur). Aucune suppression de kit du catalogue.

## Hors périmètre
Mot de passe, e-mail, autres fournisseurs, liaison de comptes, avatars, modération, automatisation du déploiement VPS (hors section README). Suite possible : suppression de compte automatisée (supprimer le compte, ses copies, ses lectures, ses photos et ses fichiers).

## Risque à noter
Le visiteur anonyme peut consulter le catalogue et les photos du serveur : le site republie alors publiquement des données d'un site tiers (canalbd) et des images de boutiques. C'est un choix explicite de l'utilisateur.

## Critères d'acceptation
- [ ] Sans configuration OAuth : tous les tests existants passent, le zip local n'a aucun changement de comportement, boutons Actualiser présents.
- [ ] Avec configuration : anonyme `GET /api/copies` = 401, lecture du catalogue et de `/photos/:kitId` = 200.
- [ ] Non-admin sur `POST /api/import`, `/api/photos/refresh`, `/api/prices/refresh` = 403 ; admin = accepté.
- [ ] Deux utilisateurs : collections, « lu » et photos perso isolés (A ne voit rien de B, une photo perso de A n'apparaît pas pour B ni pour l'anonyme).
- [ ] Quota photo : refus au-delà de 2 Mo et de 50 photos.
- [ ] Flux OAuth testé avec un faux fournisseur (`fetch` simulé) : `state` incorrect refusé, PKCE (`code_verifier`) contrôlé, fournisseur non configuré absent et inutilisable.
- [ ] Cookie `HttpOnly`, `Secure`, `SameSite=Lax`, expiration à 30 jours ; déconnexion invalide la session ; limite par IP effective.
- [ ] Base locale existante ouverte en mode serveur : catalogue intact, aucune donnée supprimée.
- [ ] Section README de déploiement derrière Caddy ou Nginx présente.

## Contraintes
Aucune nouvelle dépendance. Secrets uniquement dans l'environnement, jamais dans les logs. Texte de l'interface et du README en français. Aucun identifiant de fournisseur ni jeton dans les journaux.

## Vérification
Tests par mode ; tests des routes protégées (401, 403) ; isolation entre deux utilisateurs ; flux OAuth avec faux fournisseur ; `npm test` ; contrôle manuel du cookie derrière un proxy HTTPS.
