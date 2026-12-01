# PokeCollec

Application web installable (PWA) pour gérer une collection de cartes Pokémon, sans passer par un store :

- **Scanner** : photo avec la caméra (ou import d'une photo), lecture du nom, du numéro (`025/165`) et de la langue par OCR (Tesseract.js, dans le navigateur).
- **Reconnaissance** : identification de la carte via l'API [TCGdex](https://tcgdex.dev) (nom + numéro + total de l'extension).
- **Langues** : langue détectée sur la carte, alerte si elle diffère de celle choisie, et vérification de l'existence de la carte en FR / EN / DE / ES / IT / PT / JA.
- **Cote** : prix Cardmarket (€ : tendance, bas, moyennes 1/7/30 j, reverse) et TCGplayer ($), lien vers les offres Cardmarket.
- **Comptes** : collection sauvegardée en ligne et synchronisée entre appareils (ou en local sans compte), variante, état, quantité, prix d'achat, valeur totale, actualisation des cotes, export JSON/CSV et import.
- **Hors-ligne** : service worker (interface, images et fiches déjà consultées).

Aucune dépendance ni étape de build : ce sont des fichiers statiques.

## Lancer en local

```powershell
python -m http.server 8080
```

Puis ouvrir http://localhost:8080. La caméra fonctionne sur `localhost` ; sur un téléphone il faut du **HTTPS**.

## Mettre en ligne (pour l'utiliser sur le téléphone)

Déposer le dossier tel quel sur n'importe quel hébergement statique HTTPS : GitHub Pages, Netlify (glisser-déposer le dossier sur app.netlify.com/drop), Cloudflare Pages…

Ensuite sur le téléphone :
- **Android / Chrome** : menu ⋮ → « Installer l'application ».
- **iPhone / Safari** : Partager → « Sur l'écran d'accueil ».

## Comptes, synchronisation et IA (serveur Cloudflare)

Le dossier `worker/` contient le serveur (Cloudflare Worker + base D1, offre gratuite) :

- **Comptes** pseudo + mot de passe (mots de passe hachés PBKDF2, 5 essais ratés = blocage 15 min).
  Le **premier compte créé devient administrateur**. Ensuite, créer un compte demande le code d'invitation (`INVITE_CODE`).
- **Synchronisation** : la collection est enregistrée en ligne et synchronisée entre les appareils
  (la modification la plus récente l'emporte, les changements hors ligne sont envoyés au retour du réseau).
  Sans compte, l'appli fonctionne comme avant, en local.
- **Lecture par IA** (Claude Haiku 5.5, ≈ 0,02 centime par scan) réservée aux comptes connectés, avec un quota
  quotidien par compte (`AI_DAILY_QUOTA` dans `wrangler.toml`, 50 par défaut ; illimité pour l'administrateur).
  Si l'IA échoue ou que le quota est atteint, l'appli revient à la lecture classique.
- **Administration** (Réglages › Administration des comptes) : statistiques, inscriptions (code d'invitation, ouverture/fermeture), quota IA par défaut et par compte, réinitialisation de mot de passe, droits admin, désactivation, déconnexion à distance, consultation d'une collection, suppression de compte.

Mise en place (une fois ; sous PowerShell, utiliser `npx.cmd`) :

```powershell
cd worker
npm install
npx.cmd wrangler login
npx.cmd wrangler d1 migrations apply pokecollec --remote
npx.cmd wrangler deploy
npx.cmd wrangler secret put ANTHROPIC_API_KEY
```

- `ANTHROPIC_API_KEY` : clé créée sur console.anthropic.com (compte avec crédit).
- Le code d'invitation se règle dans l'appli (Administration). Le secret `INVITE_CODE` reste possible en secours.
- Les sites autorisés à appeler le serveur sont dans `worker/wrangler.toml` (`ALLOWED_ORIGINS`).

## Structure

| Fichier | Rôle |
|---|---|
| `index.html`, `css/app.css` | Interface |
| `js/app.js` | Vues (scanner, recherche, collection, réglages) et fiche carte |
| `js/scanner.js` | Caméra, découpe de l'image, OCR, détection de langue |
| `js/api.js` | API TCGdex, identification, calcul de la cote |
| `js/db.js` | Stockage IndexedDB + réglages |
| `js/account.js` | Compte, connexion, synchronisation |
| `worker/` | Serveur : comptes, synchro, IA (Cloudflare Worker + D1) |
| `sw.js`, `manifest.webmanifest` | PWA (hors-ligne, installation) |

Après une modification, incrémenter `VERSION` dans `sw.js` pour forcer la mise à jour chez les utilisateurs.

## Conseils de scan

Carte à plat, bien éclairée, sans reflet, remplissant le cadre. Si la lecture se trompe, corriger le nom ou le numéro puis « Identifier ». Les cartes full art (texte petit sur illustration) sont les plus difficiles : la liste de candidats permet de choisir la bonne.

Les cotes Cardmarket fournies par TCGdex sont communes à toutes les langues : une carte japonaise ou allemande peut valoir plus ou moins.

Application non officielle. Pokémon est une marque de Nintendo / Creatures / GAME FREAK / The Pokémon Company.
