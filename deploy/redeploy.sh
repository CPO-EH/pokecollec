#!/usr/bin/env bash
# Redéploiement de PokeCollec sur le serveur — DOCKER ROOTLESS sous l'utilisateur `pokecollec`
# (même modèle que lumi / remind / advisor).
#
#   Usage :  bash deploy/redeploy.sh
#
# Archive le code local, l'envoie par scp, (re)build l'image et redémarre le conteneur.
#   - PRÉSERVE le volume `pokecollec-data` (photos) et le pokecollec.env distant.
#   - Ne touche pas aux autres apps (lumi, remind, advisor, pg-shared).
# Prérequis : bash deploy/setup-server.sh (une fois), clés remplies dans /home/pokecollec/app/pokecollec.env.
#
# Réglages : PK_SSH_HOST (192.168.1.43)  PK_SSH_USER (root)  PK_SSH_KEY (~/.ssh/lumi_ed25519)
#            PK_SSH_PORT (22)  PK_APP_PORT (3004)
set -euo pipefail

SSH_HOST="${PK_SSH_HOST:-192.168.1.43}"
SSH_USER="${PK_SSH_USER:-root}"
SSH_KEY="${PK_SSH_KEY:-$HOME/.ssh/lumi_ed25519}"
SSH_PORT="${PK_SSH_PORT:-22}"
APP_PORT="${PK_APP_PORT:-3004}"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARBALL="$(mktemp -t pokecollec-deploy.XXXXXX).tgz"
TARGET="$SSH_USER@$SSH_HOST"
SSH_OPTS=(-i "$SSH_KEY" -p "$SSH_PORT" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new)
SCP_OPTS=(-i "$SSH_KEY" -P "$SSH_PORT" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new)

echo "==> 1/3  Archive du code  ($REPO)"
tar czf "$TARBALL" -C "$REPO" --exclude='node_modules' \
  Dockerfile .dockerignore docker-compose.yml index.html manifest.webmanifest sw.js css js icons \
  server/package.json server/package-lock.json server/src server/migrations server/scripts

echo "==> 2/3  Envoi vers $TARGET"
scp "${SCP_OPTS[@]}" "$TARBALL" "$TARGET:/tmp/pokecollec-deploy.tgz"
rm -f "$TARBALL"

echo "==> 3/3  Build + redémarrage ROOTLESS (volume + pokecollec.env préservés)"
ssh "${SSH_OPTS[@]}" "$TARGET" "APP_PORT='$APP_PORT' bash -s" <<'EOF'
set -euo pipefail
U=pokecollec
UID_R="$(id -u "$U")"
APP="/home/$U/app"
RD=(env "XDG_RUNTIME_DIR=/run/user/$UID_R" "DOCKER_HOST=unix:///run/user/$UID_R/docker.sock" "PATH=/usr/bin:/bin")

mkdir -p "$APP"
# Code remplacé à chaque déploiement (anciens fichiers supprimés), secrets conservés.
rm -rf "$APP/css" "$APP/js" "$APP/icons" "$APP/server"
tar xzf /tmp/pokecollec-deploy.tgz -C "$APP"
rm -f /tmp/pokecollec-deploy.tgz
if [ ! -f "$APP/pokecollec.env" ]; then
  echo "   !! pokecollec.env ABSENT dans $APP — lance d'abord deploy/setup-server.sh." >&2
  exit 1
fi
chown -R "$U:$U" "$APP"
chmod 600 "$APP/pokecollec.env"

sudo -u "$U" "${RD[@]}" docker compose -p pokecollec -f "$APP/docker-compose.yml" --project-directory "$APP" build
sudo -u "$U" "${RD[@]}" docker compose -p pokecollec -f "$APP/docker-compose.yml" --project-directory "$APP" up -d
for i in $(seq 1 30); do
  curl -fsS -m 3 "http://127.0.0.1:${APP_PORT}/healthz" >/dev/null 2>&1 && break
  sleep 1
done
echo "   conteneur : $(sudo -u "$U" "${RD[@]}" docker ps --filter name=pokecollec --format '{{.Status}}')"
printf '   healthz : '; curl -s -m 6 "http://127.0.0.1:${APP_PORT}/healthz" || { echo 'KO'; sudo -u "$U" "${RD[@]}" docker logs --tail 30 pokecollec; exit 1; }
echo
EOF

echo "==> OK — PokeCollec à jour sur $SSH_HOST (port $APP_PORT), Docker ROOTLESS. Données conservées."
