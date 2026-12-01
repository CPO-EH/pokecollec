#!/usr/bin/env bash
#
# Build + (re)démarrage du conteneur PokeCollec. À lancer en tant qu'utilisateur rootless `pokecollec`,
# depuis la racine du projet (là où sont docker-compose.yml, Dockerfile et pokecollec.env).
#
#   ./deploy/deploy.sh                                        # build + up sur le port 3004
#   POKECOLLEC_PUBLISH=3005 POKECOLLEC_INSTANCE=-2 ./deploy/deploy.sh   # 2e instance (montée en charge)
set -euo pipefail

cd "$(dirname "$0")/.."

[ -f docker-compose.yml ] || { echo "docker-compose.yml introuvable dans $(pwd)" >&2; exit 1; }
[ -f pokecollec.env ] || { echo "pokecollec.env manquant (cp deploy/pokecollec.env.example pokecollec.env, remplir, chmod 600)" >&2; exit 1; }

echo "== Build de l'image"
docker compose build

echo "== Démarrage (port publié : ${POKECOLLEC_PUBLISH:-3004})"
docker compose -p "pokecollec${POKECOLLEC_INSTANCE:-}" up -d

echo "== Santé"
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${POKECOLLEC_PUBLISH:-3004}/healthz" >/dev/null 2>&1; then echo "OK"; break; fi
  sleep 1
  [ "$i" = 30 ] && { echo "Pas de réponse : docker compose logs --tail 50" >&2; exit 1; }
done
docker compose -p "pokecollec${POKECOLLEC_INSTANCE:-}" ps
echo
echo "Logs : docker compose logs -f"
