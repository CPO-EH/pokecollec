#!/usr/bin/env bash
# Installation UNIQUE de PokeCollec sur le serveur (même modèle que lumi / remind / advisor).
#
#   Usage :  APP_URL=https://pokecollec.ton-domaine.fr bash deploy/setup-server.sh
#
# Ce que ça fait (idempotent, ne touche pas aux autres apps) :
#   1. utilisateur dédié `pokecollec` + Docker ROOTLESS (install-rootless-docker.sh, comme lumi) ;
#   2. rôle + base `pokecollec` sur le Postgres mutualisé (conteneur pg-shared), mot de passe aléatoire
#      généré SUR le serveur et écrit directement dans pokecollec.env (jamais affiché) ;
#   3. /home/pokecollec/app/pokecollec.env (chmod 600) pré-rempli : base, stockage disque, APP_URL et
#      SETTINGS_KEY (aléatoire). Les clés Anthropic et Mailjet se saisissent ensuite dans l'administration de l'appli.
#
# Réglages : PK_SSH_HOST (192.168.1.43)  PK_SSH_USER (root)  PK_SSH_KEY (~/.ssh/lumi_ed25519)  PK_SSH_PORT (22)
set -euo pipefail

SSH_HOST="${PK_SSH_HOST:-192.168.1.43}"
SSH_USER="${PK_SSH_USER:-root}"
SSH_KEY="${PK_SSH_KEY:-$HOME/.ssh/lumi_ed25519}"
SSH_PORT="${PK_SSH_PORT:-22}"
APP_URL="${APP_URL:?Indique APP_URL=https://… (adresse publique de l\'appli)}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="$SSH_USER@$SSH_HOST"
SSH_OPTS=(-i "$SSH_KEY" -p "$SSH_PORT" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new)
SCP_OPTS=(-i "$SSH_KEY" -P "$SSH_PORT" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new)

echo "==> Envoi des fichiers d'installation vers $TARGET"
scp "${SCP_OPTS[@]}" "$HERE/install-rootless-docker.sh" "$HERE/pokecollec.env.example" "$TARGET:/tmp/"

ssh "${SSH_OPTS[@]}" "$TARGET" "APP_URL='$APP_URL' DB_HOST='$SSH_HOST' bash -s" <<'EOF'
set -euo pipefail
U=pokecollec
APP=/home/$U/app

echo "==> 1/3  Utilisateur $U + Docker rootless"
LUMI_USER=$U bash /tmp/install-rootless-docker.sh
rm -f /tmp/install-rootless-docker.sh

echo "==> 2/3  Base PostgreSQL « pokecollec » sur pg-shared"
PG_UID="$(id -u pgsql)"
PSQL=(sudo -u pgsql env "XDG_RUNTIME_DIR=/run/user/$PG_UID" "DOCKER_HOST=unix:///run/user/$PG_UID/docker.sock" "PATH=/usr/bin:/bin"
      docker exec -i pg-shared psql -v ON_ERROR_STOP=1 -U postgres -d postgres -tA)
mkdir -p "$APP"
if [ -f "$APP/pokecollec.env" ]; then
  echo "   pokecollec.env déjà présent : base et mot de passe inchangés."
else
  PASS="$(openssl rand -hex 24)"
  if [ "$("${PSQL[@]}" -c "SELECT 1 FROM pg_roles WHERE rolname='pokecollec'")" = "1" ]; then
    "${PSQL[@]}" -c "ALTER ROLE pokecollec WITH LOGIN PASSWORD '$PASS'" >/dev/null
  else
    "${PSQL[@]}" -c "CREATE ROLE pokecollec WITH LOGIN PASSWORD '$PASS' CONNECTION LIMIT 40" >/dev/null
  fi
  if [ "$("${PSQL[@]}" -c "SELECT 1 FROM pg_database WHERE datname='pokecollec'")" != "1" ]; then
    "${PSQL[@]}" -c "CREATE DATABASE pokecollec OWNER pokecollec" >/dev/null
  fi
  "${PSQL[@]}" -c "REVOKE ALL ON DATABASE pokecollec FROM PUBLIC" >/dev/null
  sudo -u pgsql env "XDG_RUNTIME_DIR=/run/user/$PG_UID" "DOCKER_HOST=unix:///run/user/$PG_UID/docker.sock" "PATH=/usr/bin:/bin" \
    docker exec -i pg-shared psql -v ON_ERROR_STOP=1 -U postgres -d pokecollec -q \
    -c "REVOKE ALL ON SCHEMA public FROM PUBLIC" -c "ALTER SCHEMA public OWNER TO pokecollec"
  echo "   rôle + base créés."

  echo "==> 3/3  $APP/pokecollec.env"
  sed -e "s#^APP_URL=.*#APP_URL=$APP_URL#" \
      -e "s#^DATABASE_URL=.*#DATABASE_URL=postgres://pokecollec:$PASS@$DB_HOST:5432/pokecollec#" \
      -e "s#^STORAGE_DRIVER=.*#STORAGE_DRIVER=fs#" \
      -e "s#^SETTINGS_KEY=.*#SETTINGS_KEY=$(openssl rand -hex 32)#" \
      /tmp/pokecollec.env.example > "$APP/pokecollec.env"
  unset PASS
fi
rm -f /tmp/pokecollec.env.example
chown -R "$U:$U" "$APP"
chmod 600 "$APP/pokecollec.env"
echo
echo "   Clés Anthropic et Mailjet : à saisir dans l'appli (Administration → Clés et services)."
EOF

echo "==> OK. Ensuite :  bash deploy/redeploy.sh"
