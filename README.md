# Ma collection Gunpla

Catalogue de maquettes et suivi de ma collection (souhaité, possédé, monté). Par défaut c'est un site perso, local, sans compte (tout ce qui suit, jusqu'à « Déployer sur un VPS »). Il peut aussi être mis en ligne sur un serveur avec des comptes Google et Discord : voir « Déployer sur un VPS (comptes Google et Discord) ».

## Démarrer

Le plus simple : double-cliquer sur `demarrer.bat` (Windows) ou lancer `./demarrer.sh` (Linux). Le lanceur installe les dépendances la première fois, démarre le site et ouvre le navigateur (voir « Installer chez un ami » pour Node).

À la main, avec Node.js 24 ou plus récent :

```
npm install   # une seule fois, après le clonage
npm start
```

Puis ouvrir l'adresse affichée (par défaut http://localhost:3000). Le serveur n'écoute que sur 127.0.0.1 (local uniquement, l'API n'a pas d'authentification) ; le port se change avec la variable `PORT`, l'interface avec `HOST` (l'en-tête `Host` doit être `localhost`, `127.0.0.1`, `[::1]` ou la valeur de `HOST`, et les écritures cross-origin sont refusées). Les boutons « Actualiser » lancent une mise à jour à la demande ; une mise à jour automatique a aussi lieu à l'ouverture (voir plus bas).

> **Attention :** le site n'a pas de mot de passe. Régler `HOST` sur autre chose que `127.0.0.1`, `localhost` ou `::1` (par exemple `0.0.0.0`) l'ouvre à tout votre réseau : n'importe qui peut alors lire et modifier votre collection. Le serveur l'écrit dans la console au démarrage.
## Où sont mes données

Tout vit dans le dossier `data/` à la racine du projet (ou dans `DATA_DIR` s'il est défini) :

- `gunpla.db` : la base SQLite (catalogue, exemplaires, notes, prix) ;
- les photos stockées localement.

Les données persistent entre les redémarrages. Le dossier est ignoré par git.

## Déplacer mes données

1. Arrêter le site.
2. Copier tout le dossier `data/` vers le nouvel emplacement (les fichiers `gunpla.db-wal` et `gunpla.db-shm`, s'ils existent, font partie de la base : copier le dossier en entier).
3. Lancer avec `DATA_DIR` pointant vers ce dossier, par exemple `DATA_DIR=/chemin/vers/data npm start` (PowerShell : `$env:DATA_DIR="D:\gunpla\data"; npm start`).

## Mise à jour automatique

À l'ouverture du serveur, si la dernière mise à jour du catalogue date de plus de 7 jours (ou n'a jamais eu lieu), le site enchaîne en tâche de fond : import du catalogue, relevé des prix, puis photos. Un bandeau « Mise à jour en cours » s'affiche et le site reste utilisable. Un échec réseau est noté dans le journal (une ligne par étape) et ne bloque rien ; jamais deux mises à jour en même temps. Les boutons « Actualiser » forcent une mise à jour à tout moment.

- Photos : HLJ, puis Gundam Planet, puis USA Gundam Store, puis A-Z Toy Hobby, puis Las Cale Model en repli, interrogés en parallèle (chaque kit garde cet ordre de priorité). Aucune clé ni compte. Un kit refusé par une source (pas de fiche correspondante) n'y est pas redemandé pendant 7 jours tant que les règles de correspondance, son nom et son grade ne changent pas ; `POST /api/photos/refresh?force=1` ignore cette mémoire. Le wiki Gundam (gundam.fandom.com) vient en dernier recours : illustration du mecha, toujours marquée « à vérifier », elle ne remplace jamais une photo de boutique.
- Un kit qui disparaît de la source est masqué (jamais supprimé, sa photo reste), sauf s'il est dans la collection ; il réapparaît s'il revient. Un import vide ou en erreur ne masque rien.
- Un kit sans photo affiche « Introuvable » et un bouton « Chercher une photo » (recherche d'images dans un nouvel onglet) ; l'ajout de sa propre photo reste possible.

### Mesurer l'effet d'un changement des règles de photos

Le gain réel ne se lit qu'avec le réseau (les tests utilisent des sources simulées), sur la machine qui a la vraie base :

1. Avant le changement, lancer « Actualiser les photos » avec `POST /api/photos/refresh?force=1` (ou le bouton) pour ignorer la mémoire des refus, puis attendre la fin.
2. Noter le récapitulatif `job done` du journal du serveur (kits essayés, trouvés), les lignes par source (trouvées, à vérifier, assouplies, refusées) et `last.sources` de `GET /api/photos/status`.
3. Appliquer le changement, redémarrer le serveur, relancer exactement la même actualisation forcée.
4. Comparer les deux séries : kits trouvés, photos « à vérifier » (filtre du catalogue) et détail par source. Parcourir les lignes de refus et de photos douteuses pour vérifier qu'aucune photo n'est celle d'un autre kit.
5. Une mesure n'est valable que si le réseau était stable pendant les deux passes (les erreurs réseau comptent comme des ratés).


## Installer chez un ami

1. Envoyer le zip de la dernière release (voir « Publier une version » plus bas : page Releases du dépôt GitHub, fichier `gunpla-collection-vX.Y.Z.zip`), ou le projet par `git clone`, ou par un zip fait avec `git archive` :
   `git archive --format=zip -o gunpla.zip HEAD`. Ne JAMAIS envoyer `data/` (ta base et tes photos), `node_modules/` ni `.node/` : `git clone` et `git archive` ne les contiennent pas, un simple « clic droit, compresser » du dossier, si.
2. Chez l'ami : sous Windows, placer le dossier du site près de la racine d'un disque (par exemple `C:\gunpla`) : l'archive de Node contient des chemins très longs et l'extraction peut dépasser la limite de longueur de chemin de Windows. Puis double-cliquer sur `demarrer.bat` (Windows) ou lancer `./demarrer.sh` (Linux ; `chmod +x demarrer.sh` si le bit exécutable a été perdu). Le site s'ouvre dans le navigateur ; Ctrl+C dans la fenêtre l'arrête. Si le site tourne déjà sur le port (3000 par défaut, variable `PORT`), le lanceur n'en démarre pas un second et ouvre simplement le navigateur.
3. Node.js est téléchargé automatiquement s'il manque (ou s'il est plus ancien que 24.0.0) : le lanceur demande d'abord confirmation, télécharge l'archive officielle depuis https://nodejs.org/dist (environ 30 Mo), vérifie sa somme SHA-256 contre le `SHASUMS256.txt` de la même version (somme fausse : arrêt, rien n'est extrait), puis l'extrait dans le dossier `.node/` du site. Aucun droit administrateur, rien n'est installé dans le système. Windows 64 bits (x64) et Linux x64 ou arm64 sont gérés ; ailleurs, installer Node.js à la main depuis https://nodejs.org.
4. La base est vide au départ ; aucune clé, aucun compte. La première mise à jour (catalogue, prix, photos) se lance toute seule à l'ouverture et prend un moment ; les boutons « Actualiser » permettent de la relancer à la main.

### Changer la version de Node téléchargée

La version est épinglée à un seul endroit par lanceur : la variable `NODE_VERSION` en haut de `demarrer.bat` et de `demarrer.sh` (par exemple `v24.19.0`). Pour la changer : choisir une version 24.x.y publiée sur https://nodejs.org/dist/, modifier les DEUX lignes, supprimer le dossier `.node/` pour forcer un nouveau téléchargement. `demarrer.bat` est enregistré en Windows-1252 (pas en UTF-8) : l'éditer avec un éditeur qui conserve cet encodage.

## Publier une version

1. Monter `version` dans `package.json` (et `package-lock.json`, par exemple avec `npm version 1.0.1 --no-git-tag-version`), puis fusionner dans `main`.
2. Depuis `main` à jour : `git tag v1.0.1 && git push origin v1.0.1`. Le tag doit être exactement `v` + la version de `package.json`, sinon le workflow s'arrête sans rien publier.
3. Le workflow `.github/workflows/release.yml` lance les tests, puis crée la Release GitHub (notes générées) avec un seul fichier : `gunpla-collection-v1.0.1.zip`, visible dans l'onglet Releases du dépôt. Une release déjà publiée n'est pas modifiée : pour corriger, publier la version suivante.

Un tag avec un tiret (par exemple `v1.1.0-rc.1`, avec la même version dans `package.json`) est publié comme préversion.

En cas d'échec (tag différent de la version, ou Release créée sans son zip) : supprimer le tag et, s'il existe, la Release (`git push --delete origin v1.0.1`, `git tag -d v1.0.1`, `gh release delete v1.0.1 --yes`), corriger, puis recréer le tag.

Le zip contient un dossier `gunpla-collection/` avec `src/`, `public/`, `scripts/`, `demarrer.bat`, `demarrer.sh`, `package.json`, `package-lock.json`, `README.md`, `LICENSE` et `.gitattributes` (les textes de licence des polices, `public/fonts/OFL-*.txt`, sont dans `public/`). Il ne contient ni tests, ni docs, ni `data/`, ni `node_modules/`, ni `.node/` : il est valable pour Windows et Linux, Node est téléchargé au premier démarrage.

Pour l'envoyer à un ami : lui donner le zip de la page Releases, qu'il décompresse (près de la racine d'un disque sous Windows) puis suit « Installer chez un ami ».

## Déployer sur un VPS (comptes Google et Discord)

Cette section ne concerne que la mise en ligne. Sur son propre ordinateur rien ne change : sans les variables ci-dessous, le site reste en « mode local » (un seul utilisateur, pas de connexion, tout est autorisé).

Le « mode serveur » s'active tout seul dès qu'un fournisseur de connexion est configuré. Alors : le catalogue est visible sans compte (lecture seule) ; la collection, les « lu » et les photos personnelles sont propres à chaque compte ; seuls les administrateurs voient les boutons « Actualiser » (catalogue, photos, prix).

### 1. Créer les accès chez Google et Discord

Sur la console Google Cloud (identifiants OAuth, type « Application Web ») et sur le portail développeur Discord (onglet OAuth2), déclarer exactement ces URL de rappel, avec l'adresse publique du site (remplacer `<PUBLIC_URL>`, par exemple `https://gunpla.exemple.org`) :

- Google : `<PUBLIC_URL>/auth/google/callback`
- Discord : `<PUBLIC_URL>/auth/discord/callback`

Chaque fournisseur donne un identifiant client et un secret. On peut n'en configurer qu'un seul. Le site ne demande que le nom public (Google : profil ; Discord : `identify`), jamais l'adresse e-mail.

### 2. Les variables à définir

| Variable | Rôle |
| --- | --- |
| `PUBLIC_URL` | Adresse publique du site, en `https://` (obligatoire en mode serveur). |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Accès Google (les deux ensemble). |
| `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` | Accès Discord (les deux ensemble). |
| `ADMIN_IDS` | Les administrateurs, au format `google:<id>,discord:<id>` (identifiant interne du compte chez le fournisseur : `sub` pour Google, identifiant numérique pour Discord). Vide : personne n'est administrateur. |
| `TRUST_PROXY=1` | **Obligatoire derrière Caddy ou Nginx.** Sans elle, tous les visiteurs ont l'adresse IP du proxy et la limite de tentatives de connexion les bloque ensemble. |
| `HOST`, `PORT`, `DATA_DIR` | Comme en local. Garder `HOST=127.0.0.1` : seul le proxy sur la même machine doit joindre le site. |

Les secrets ne se mettent jamais dans git : fichier d'environnement du service (par exemple `EnvironmentFile=` avec systemd) lisible par le seul utilisateur du service. Exemple de lancement : `PUBLIC_URL=https://gunpla.exemple.org TRUST_PROXY=1 GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... ADMIN_IDS=google:123456789 npm start`. Si la configuration est incomplète (par exemple `PUBLIC_URL` absente), le site refuse de démarrer et le dit.

### 3. HTTPS obligatoire, via un proxy

Le cookie de session est `Secure` : il n'est envoyé qu'en HTTPS, donc le site doit être servi en HTTPS, sinon la connexion ne marche pas. Le proxy doit transmettre l'en-tête `Host` public (celui de `PUBLIC_URL`, le site refuse tout autre nom d'hôte) ainsi que `X-Forwarded-For` et `X-Forwarded-Proto`.

Caddy (`Caddyfile`, le HTTPS et le certificat sont automatiques ; Caddy transmet déjà `Host` et `X-Forwarded-*`) :

```
gunpla.exemple.org {
    reverse_proxy 127.0.0.1:3000
}
```

Nginx (certificat à part, par exemple avec certbot) :

```
server {
    listen 443 ssl;
    server_name gunpla.exemple.org;
    client_max_body_size 3m;
    # ssl_certificate et ssl_certificate_key : voir certbot

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

### Limites connues

- Les demandes de connexion en cours sont gardées en mémoire du processus : un seul processus du site à la fois (pas de répartition de charge), et une connexion commencée pendant un redémarrage doit être recommencée.
- Une base locale existante qui passe en mode serveur reste ouverte : le catalogue est conservé, mais ses exemplaires de collection, ses « lu » et ses photos personnelles d'avant ne sont pas repris par les comptes (ils ne sont pas supprimés non plus : revenir en mode local les retrouve).
- Le catalogue est visible par tout le monde, sans compte.
- Photos personnelles en mode serveur : 2 Mo par image, 50 par compte (en mode local : 8 Mo).

### Catalogue public : données d'un site tiers

Le catalogue vient d'un site tiers (Canal BD), importé tel quel, avec des photos d'autres boutiques ou des liens vers elles. En mode serveur il est montré à des visiteurs anonymes : cela revient à republier ces données publiquement. Vérifier que c'est acceptable (conditions du site source, droits sur les images) avant de rendre l'adresse publique ; le site n'est qu'un outil de suivi personnel et ne prétend à aucun droit sur ces contenus.

## Problèmes connus

- Contraste forcé de Windows : la note d'un exemplaire dans le registre de la collection s'affiche en bleu (constaté sur une capture, cause non étudiée). Sans conséquence sur l'usage.

## Tests

```
npm test
```

## Licence

- Le code est sous licence MIT (voir `LICENSE`).
- Les polices IBM Plex Sans et Saira Semi Condensed, dans `public/fonts`, sont sous licence SIL Open Font License 1.1 (textes dans `public/fonts/OFL-*.txt`).
- Les photos et les données du catalogue appartiennent à leurs propriétaires : elles sont récupérées localement, pour un usage personnel, et ne sont pas redistribuées avec ce dépôt.
- Gundam, Bandai et les autres noms de marques appartiennent à leurs propriétaires ; ce projet n'est ni affilié ni approuvé par eux.
