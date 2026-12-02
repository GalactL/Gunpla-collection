# Panel Administrateur (utilisateurs, catalogue global et collections)

Statut : acceptée. Date : 2026-12-02. Issue : [#5](https://github.com/GalactL/Gunpla-collection/issues/5).

## Pourquoi
En mode serveur (OAuth Google / Discord), l'administrateur ne dispose aujourd'hui que des boutons « Actualiser » (catalogue, photos, prix) et de la validation des photos incertaines. Il n'existe aucune interface ni API pour gérer les comptes utilisateurs, modérer leurs contenus, ou administrer directement le catalogue global (ajout, édition, masquage, photos).

## Résultat
En mode serveur uniquement (`serverMode = true`), une page dédiée `/admin` est accessible aux administrateurs, avec un lien « Administration » dans la barre de navigation (masqué aux non-admins). Elle regroupe trois onglets : **Utilisateurs**, **Catalogue**, et **Collections**, ainsi que les boutons d'actualisation (Catalogue, Photos, Prix) qui sont retirés de l'en-tête globale en mode serveur.

## État actuel (vérifié)
- `src/auth/config.js` : `ADMIN_IDS` (`google:<id>,discord:<id>`), `serverMode = Object.keys(providers).length > 0`.
- `src/auth/guard.js` : `requireUser(req)` (401) et `requireAdmin(req)` (403).
- `src/auth/session.js` : `sessions (id_hash, user_id, expires_at)` et `readSession(db, req)`.
- `src/db/index.js` : tables `users`, `sessions`, `kits`, `photos`, `image_links`, `copies` (`user_id`, sans `ON DELETE CASCADE` sur `kit_id`), `user_photos`, `kit_reads`.
- `src/catalogue/import.js` : `UPSERT` et `applyScope(db, since)` mettent à jour et masquent les kits selon Canal BD.
- `src/web/routes.js` : sert `/`, `/collection`, `/kit/:id` avec `#boot` JSON et `public/account.js` (`data-who="admin|user|anon"`).

## Dans le périmètre

**Activation et accès.**
- Actif **uniquement en mode serveur** (`authConfig.serverMode === true`). En mode local (`serverMode === false`), `/admin` et `/api/admin/*` ne sont pas enregistrés (404).
- Toutes les routes `/api/admin/*` exigent `requireAdmin(req)` (401 si anonyme, 403 si non-admin).
- `GET /admin` : accessible uniquement si `req.user?.admin` ; sinon redirection `302` vers `/` (si anonyme) ou `403` (si connecté non-admin).
- Lien « Administration » dans l'en-tête (`public/app.css` / `public/account.js`) visible uniquement lorsque `data-mode="server"` et `data-who="admin"`.
- **Déplacement des boutons « Actualiser » (Catalogue, Photos, Prix)** : en mode serveur, `.sbar` est supprimée/absente de l'en-tête globale (toutes pages publiques) et ces trois actions d'actualisation sont placées dans `/admin`. En mode local (`serverMode = false`), l'en-tête conserve ses boutons « Actualiser » à l'identique.

**Gestion des utilisateurs (onglet Utilisateurs).**
- Schéma `users` étendu (migration idempotente) : `is_admin INTEGER NOT NULL DEFAULT 0`, `banned_at TEXT`.
- Un utilisateur est admin si présent dans `ADMIN_IDS` (`adminSource: 'env'`) **ou** si `users.is_admin = 1` (`adminSource: 'db'`).
- Liste des utilisateurs (`GET /api/admin/users`) : `id`, `provider`, `displayName`, `createdAt`, `admin`, `adminSource` (`'env' | 'db' | null`), `bannedAt`, `copiesCount`, `photosCount`, `sessionsCount`.
- Révocation des sessions (`POST /api/admin/users/:id/revoke-sessions`) : supprime toutes les lignes `sessions` de l'utilisateur.
- Suspension / bannissement (`PATCH /api/admin/users/:id` avec `{ banned: boolean }`) :
  - Met à jour `banned_at` et, en cas de bannissement, supprime toutes ses sessions.
  - `readSession` et le callback OAuth (`src/auth/routes.js`) rejettent tout utilisateur banni (connexion refusée avec message clair, session invalidée).
- Promotion / rétrogradation admin (`PATCH /api/admin/users/:id` avec `{ admin: boolean }`) : met à jour `users.is_admin`.
- Suppression de compte (`DELETE /api/admin/users/:id`) : supprime l'utilisateur, ses `sessions`, `copies`, `kit_reads`, `user_photos` **et les fichiers photo disque** associés (`<dataDir>/photos/u<userId>-*`).
- **Invariants de sécurité** :
  - Un admin ne peut pas se bannir, se supprimer, ni se rétrograder lui-même (`400` / `409`).
  - Un admin défini via `ADMIN_IDS` (`adminSource === 'env'`) ne peut pas être rétrogradé, banni ou supprimé depuis l'UI/API (`403` / `409`).

**Gestion du catalogue global (onglet Catalogue).**
- Liste paginée / filtrable de tous les kits (`GET /api/admin/kits`), y compris `hidden = 1` et `removed = 1`.
- Création manuelle (`POST /api/admin/kits`) : `title` requis ; `grade`, `scale`, `series`, `franchise`, `shelf`, `release_date`, `price_cents`, `hidden` optionnels ; `source_id` généré sous la forme `manual:<uuid>`, `manual_override = 1`.
- Modification (`PATCH /api/admin/kits/:id`) : met à jour les métadonnées/prix/`hidden` et passe `manual_override = 1`.
- Suppression (`DELETE /api/admin/kits/:id`) : autorisée uniquement si aucun exemplaire (`copies`) ne référence le kit (sinon `409 Conflict` invitant à le masquer via `hidden = 1`). Supprime aussi la photo officielle associée (`photos` + fichier disque) et les `image_links` / `photo_refusals` / `kit_reads`.
- Protection contre l'import Canal BD (`src/catalogue/import.js`) : `UPSERT` et `applyScope` ne modifient ni les métadonnées/prix ni `hidden` des kits ayant `manual_override = 1`.
- Gestion de la photo officielle : remplacement (`PUT /api/admin/kits/:id/photo`, `kind = 'auto'`, `uncertain = 0`), suppression (`DELETE /api/admin/kits/:id/photo`), et validation existante (`POST /api/kits/:id/photo/verified`).

**Collections des utilisateurs — lecture et modération (onglet Collections).**
- Consultation (`GET /api/admin/copies` avec filtre optionnel `userId`, `status`, `q` ; `GET /api/admin/user-photos` avec filtre `userId`) : affiche les exemplaires (`copies` avec utilisateur, kit, statut, notes, prix, date) et les photos personnelles (`user_photos` avec aperçu).
- Modération : suppression d'un exemplaire (`DELETE /api/admin/copies/:id`) ou d'une photo personnelle (`DELETE /api/admin/user-photos/:userId/:kitId`, avec suppression du fichier disque).
- Aucune création ni modification d'exemplaire au nom d'un utilisateur.

## Hors périmètre
- Mode local (`serverMode = false`).
- Création ou édition d'exemplaires au nom d'un autre utilisateur.
- Journal d'audit persistant, notifications e-mail, avatars OAuth.
- Refonte des pages publiques `/` et `/collection` (seul le lien « Administration » est ajouté dans l'en-tête pour les admins).

## Critères d'acceptation
- [ ] En mode local (`serverMode = false`), `GET /admin` et `/api/admin/*` renvoient `404` et aucun lien Administration n'apparaît.
- [ ] En mode serveur, un visiteur anonyme ou un utilisateur non-admin reçoit `401`/`403` sur `/api/admin/*`, et est redirigé/refusé sur `GET /admin`.
- [ ] Un admin peut lister les utilisateurs, révoquer leurs sessions, bannir/débannir un compte (un compte banni ne peut plus se connecter ni utiliser une ancienne session), promouvoir/rétrograder un admin en base, et supprimer un compte (avec suppression effective de ses `copies`, `kit_reads`, `sessions`, `user_photos` et fichiers disque).
- [ ] Auto-protection : impossible de se bannir/supprimer/rétrograder soi-même, et impossible de modifier/bannir/supprimer un admin issu de `ADMIN_IDS`.
- [ ] Un admin peut créer un kit manuel, modifier un kit existant, le masquer/afficher (`hidden`), remplacer/supprimer sa photo officielle ; un import Canal BD ultérieur ne réécrase pas un kit `manual_override = 1` ni ne le remasque.
- [ ] La suppression d'un kit référencé par au moins une `copy` est refusée (`409`).
- [ ] Un admin peut consulter les collections et photos personnelles des utilisateurs, et supprimer un exemplaire ou une photo personnelle (fichier disque inclus).

## Contraintes
- Aucune nouvelle dépendance (`package.json` inchangé, Node 24 + `node:sqlite`).
- Textes de l'interface et messages d'erreur en français.
- Aucun secret ni identifiant OAuth (`provider_id`) journalisé dans la console serveur.
- Migrations SQLite idempotentes au démarrage (`src/db/index.js`).

## Vérification
- Tests automatisés (`npm test`) couvrant : mode local (404), contrôles d'accès (401/403), cycle de vie utilisateur (sessions, ban, promotion, suppression + nettoyage disque, auto-protection et protection `ADMIN_IDS`), CRUD catalogue + non-écrasement par `importMaquettes`, modération des collections/photos perso.
- Vérification manuelle/navigateur du rendu de `/admin` (3 onglets, thèmes clair/sombre) en mode serveur.
