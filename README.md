# PokeCollec

Application web installable (PWA) pour gérer une collection de cartes Pokémon, sans passer par un store :

- **Scanner** : photo avec la caméra (ou import d'une photo), lecture du nom, du numéro (`025/165`) et de la langue par OCR (Tesseract.js, dans le navigateur).
- **Reconnaissance** : identification de la carte via l'API [TCGdex](https://tcgdex.dev) (nom + numéro + total de l'extension).
- **Langues** : langue détectée sur la carte, alerte si elle diffère de celle choisie, et vérification de l'existence de la carte en FR / EN / DE / ES / IT / PT / JA.
- **Cote** : prix Cardmarket (€ : tendance, bas, moyennes 1/7/30 j, reverse) et TCGplayer ($), lien vers les offres Cardmarket.
- **Collection** : stockée sur l'appareil (IndexedDB), variante, état, quantité, prix d'achat, valeur totale, actualisation des cotes, export JSON/CSV et import.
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

## Reconnaissance par IA (Claude Haiku 5.5)

La lecture classique (OCR) se trompe souvent. Avec l'IA, la photo est envoyée à un petit relais
Cloudflare Worker (dossier `worker/`) qui la fait lire par Claude Haiku 5.5 : environ 0,02 centime par scan.
La clé API Anthropic reste dans le relais, jamais dans l'appli ; un code d'accès empêche les inconnus de l'utiliser.
Sans relais configuré (ou s'il ne répond pas), l'appli revient automatiquement à l'OCR.

Mise en place (une fois) :

```powershell
cd worker
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put APP_TOKEN
```

- `ANTHROPIC_API_KEY` : clé créée sur console.anthropic.com (compte avec crédit).
- `APP_TOKEN` : un code d'accès de ton choix, à saisir ensuite dans l'appli (Réglages › Reconnaissance IA), avec l'adresse `https://pokecollec-ia.<ton-sous-domaine>.workers.dev` affichée par `wrangler deploy`.
- Les sites autorisés à appeler le relais sont dans `worker/wrangler.toml` (`ALLOWED_ORIGINS`).

## Structure

| Fichier | Rôle |
|---|---|
| `index.html`, `css/app.css` | Interface |
| `js/app.js` | Vues (scanner, recherche, collection, réglages) et fiche carte |
| `js/scanner.js` | Caméra, découpe de l'image, OCR, détection de langue |
| `js/api.js` | API TCGdex, identification, calcul de la cote |
| `js/db.js` | Stockage IndexedDB + réglages |
| `sw.js`, `manifest.webmanifest` | PWA (hors-ligne, installation) |

Après une modification, incrémenter `VERSION` dans `sw.js` pour forcer la mise à jour chez les utilisateurs.

## Conseils de scan

Carte à plat, bien éclairée, sans reflet, remplissant le cadre. Si la lecture se trompe, corriger le nom ou le numéro puis « Identifier ». Les cartes full art (texte petit sur illustration) sont les plus difficiles : la liste de candidats permet de choisir la bonne.

Les cotes Cardmarket fournies par TCGdex sont communes à toutes les langues : une carte japonaise ou allemande peut valoir plus ou moins.

Application non officielle. Pokémon est une marque de Nintendo / Creatures / GAME FREAK / The Pokémon Company.
