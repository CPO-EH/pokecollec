# PokeCollec auto-hébergé (grand public)

Un seul conteneur sert l'appli **et** l'API, derrière HAProxy, sur le même modèle que Lumi / Advisor :
Docker rootless, utilisateur dédié, port hôte **3004**, secrets dans `pokecollec.env`.

| Brique | Rôle |
|---|---|
| Conteneur `pokecollec` (Node 24) | appli + API (comptes, synchro, IA, paiements, admin) |
| PostgreSQL mutualisé | base `pokecollec` (comptes, cartes, quotas, paiements) |
| Stockage S3 (MinIO, R2, OVH…) | photos des cartes, hors de la base |
| SMTP | emails de confirmation et de mot de passe oublié |
| Anthropic | lecture des cartes par IA (facturée à l'usage) |
| Stripe (facultatif) | achat de packs de scans / pass |

## 1. Préparer l'hôte (une fois)

```bash
# Utilisateur dédié + Docker rootless (comme pour lumi)
sudo useradd -m -s /bin/bash pokecollec
# … installation de Docker rootless pour cet utilisateur (même procédure que lumi) …

# Base PostgreSQL (en superutilisateur, après avoir changé le mot de passe dans le fichier)
psql -U postgres -f deploy/postgres-init.sql
```

Le Postgres mutualisé doit accepter les connexions du conteneur (`host.docker.internal`, réseau Docker de
l'utilisateur rootless) : même réglage `pg_hba.conf` / `listen_addresses` que pour Advisor.

## 2. Configurer

```bash
su - pokecollec
git clone <dépôt> pokecollec && cd pokecollec
cp deploy/pokecollec.env.example pokecollec.env && chmod 600 pokecollec.env
nano pokecollec.env   # APP_URL, DATABASE_URL, S3_*, SMTP_URL, ANTHROPIC_API_KEY, (STRIPE_*)
```

**Photos.** MinIO ne publie plus d'image Docker gratuite : si tu as déjà un MinIO, renseigne `S3_*` ;
sinon un bucket Cloudflare R2 / OVH / Scaleway fonctionne tel quel (`S3_PATH_STYLE=0` pour R2).
Pour démarrer sur un seul serveur sans S3 : `STORAGE_DRIVER=fs` (photos dans le volume `pokecollec-data`).

**Clés Anthropic et Mailjet : dans l'appli.** Administration → *Clés et services* : saisie, boutons « Tester la clé »
et « M'envoyer un email de test ». Elles sont chiffrées en base avec `SETTINGS_KEY` (générée par `setup-server.sh`,
à ne jamais changer) et ne sont jamais réaffichées. Les valeurs de `pokecollec.env` servent seulement de secours.

**Emails (Mailjet).**
1. Mailjet → *Expéditeurs et domaines* : ajoute ton domaine et publie chez ton registrar/Cloudflare les enregistrements
   **SPF** (TXT `v=spf1 include:spf.mailjet.com ~all`, à fusionner avec un SPF existant) et **DKIM** (TXT fourni par Mailjet),
   puis attends que Mailjet les affiche comme validés. Ajoute aussi un **DMARC** (`_dmarc` TXT `v=DMARC1; p=none`) pour
   éviter les spams chez Gmail/Outlook.
2. Mailjet → *Paramètres du compte → Clés API* : copie la clé API et la clé secrète dans Administration → Clés et services.
3. Expéditeur avec une adresse de ce domaine (ex. `PokeCollec <no-reply@ton-domaine.fr>`), puis « M'envoyer un email de test ».
4. Test : crée un compte avec ton adresse ; le lien de confirmation doit arriver en moins d'une minute. En cas d'échec,
   l'erreur est dans `docker compose logs` et l'envoi apparaît (ou non) dans Mailjet → *Statistiques*.

Sans `SMTP_URL`, les liens sont seulement écrits dans les logs (pratique pour tester, pas pour la prod).
L'offre gratuite de Mailjet couvre 200 emails par jour (6 000 par mois) : suffisant au démarrage, à surveiller si les
inscriptions décollent.

## 3. Lancer

```bash
./deploy/deploy.sh                 # build + démarrage + test de santé
docker compose logs -f
```

Puis ajouter les blocs de `deploy/haproxy.cfg.example` à HAProxy, et l'entrée DNS (proxy Cloudflare).
Le premier compte créé sur l'appli devient administrateur (sans email à confirmer).

## 4. Reprendre les données de la version Cloudflare

Sur le poste où `wrangler` est connecté :

```bash
cd server && npm install && cd ..
node server/scripts/export-d1.js d1-export.json
scp d1-export.json serveur:/tmp/
```

Sur le serveur (base vide) :

```bash
docker cp /tmp/d1-export.json pokecollec:/app/data/
docker compose exec pokecollec node scripts/import.js /app/data/d1-export.json
docker compose exec pokecollec rm /app/data/d1-export.json
```

Comptes, mots de passe et collections sont repris ; les photos sont sorties vers le stockage.
Les anciens comptes n'ont pas d'email : l'appli leur propose d'en ajouter un (utile pour « mot de passe oublié »).
Ensuite chacun ouvre la nouvelle adresse, se reconnecte, et la synchronisation ramène sa collection.

## 5. Paiements Stripe (quand tu veux ouvrir les achats)

1. Clé secrète dans `STRIPE_SECRET_KEY`.
2. Webhook Stripe → `https://<APP_URL>/billing/webhook`, événements `checkout.session.completed`,
   `checkout.session.async_payment_succeeded`, `checkout.session.expired` ; son secret dans `STRIPE_WEBHOOK_SECRET`.
3. Prix et offres : Administration → Offres (les prix de départ sont indicatifs).

## Montée en charge

- **Plusieurs instances** : `POKECOLLEC_PUBLISH=3005 POKECOLLEC_INSTANCE=-2 ./deploy/deploy.sh`, puis décommenter
  `server pokecollec2` dans HAProxy. Les instances sont sans état (sessions, quotas, réglages en base ;
  photos en S3) ; les migrations sont protégées par un verrou.
- **Connexions Postgres** : `DB_POOL_MAX` par instance (10 par défaut) — garder `instances × DB_POOL_MAX` sous la
  limite du rôle (`CONNECTION LIMIT 40`).
- **Budget IA** : Administration → plafond global des scans gratuits et plafond absolu par jour.

## Sauvegardes

- Base : avec les sauvegardes du Postgres mutualisé (ou `pg_dump -Fc pokecollec`).
- Photos : réplication du bucket (`mc mirror`, `rclone sync`) ou sauvegarde du volume `pokecollec-data` en mode `fs`.

## Tests

```bash
cd server && npm install && npm test   # PostgreSQL embarqué (PGlite), aucun service externe
```
