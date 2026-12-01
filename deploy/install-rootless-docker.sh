#!/usr/bin/env bash
#
# Installe Docker ROOTLESS pour un utilisateur dédié non privilégié.
# À lancer UNE FOIS, en root (ou sudo). Idempotent.
#
#   sudo LUMI_USER=lumi ./install-rootless-docker.sh
#
# Après ça, le daemon Docker tourne sous l'utilisateur (pas en root), démarre au
# boot (linger), et les conteneurs tournent en non-root. Voir DOCKER.md.
set -euo pipefail

LUMI_USER="${LUMI_USER:-lumi}"

if [ "$(id -u)" -ne 0 ]; then
  echo "Ce script doit être lancé en root (sudo)." >&2
  exit 1
fi

echo "== 1/5  Prérequis système (uidmap, dbus-user-session, slirp4netns, fuse-overlayfs, rootless-extras)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y uidmap dbus-user-session slirp4netns fuse-overlayfs docker-ce-rootless-extras

echo "== 1bis  AppArmor : autoriser rootlesskit à créer des user namespaces (Ubuntu >= 23.10)"
# Ubuntu 24.04 active kernel.apparmor_restrict_unprivileged_userns=1, qui bloque
# les userns non privilégiés. Plutôt que de désactiver ce durcissement
# globalement, on autorise le SEUL binaire rootlesskit via un profil dédié.
if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ]; then
  RK="$(command -v rootlesskit || echo /usr/bin/rootlesskit)"
  PROFILE_NAME="$(echo "$RK" | sed -e 's@^/@@' -e 's@/@.@g')"
  cat > "/etc/apparmor.d/${PROFILE_NAME}" <<EOF
abi <abi/4.0>,
include <tunables/global>
"${RK}" flags=(unconfined) {
  userns,
  include if exists <local/${PROFILE_NAME}>
}
EOF
  systemctl reload apparmor.service 2>/dev/null || systemctl restart apparmor.service || true
  echo "   profil AppArmor créé : /etc/apparmor.d/${PROFILE_NAME}"
else
  echo "   non requis."
fi

echo "== 2/5  Utilisateur dédié : $LUMI_USER"
if ! id "$LUMI_USER" >/dev/null 2>&1; then
  useradd -m -s /bin/bash "$LUMI_USER"
  echo "   créé."
else
  echo "   déjà présent."
fi

# Plages subuid/subgid (nécessaires au mapping rootless).
if ! grep -q "^${LUMI_USER}:" /etc/subuid; then
  usermod --add-subuids 100000-165535 "$LUMI_USER"
  echo "   subuid ajoutés."
fi
if ! grep -q "^${LUMI_USER}:" /etc/subgid; then
  usermod --add-subgids 100000-165535 "$LUMI_USER"
  echo "   subgid ajoutés."
fi

echo "== 3/5  Linger (le service user démarre au boot, sans session interactive)"
loginctl enable-linger "$LUMI_USER"

UID_N="$(id -u "$LUMI_USER")"
RUNTIME="/run/user/${UID_N}"
# Attendre que le gestionnaire systemd --user de l'utilisateur soit prêt.
for _ in $(seq 1 20); do
  [ -S "${RUNTIME}/bus" ] && break
  sleep 0.5
done

run_as_user() {
  sudo -u "$LUMI_USER" \
    XDG_RUNTIME_DIR="$RUNTIME" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=${RUNTIME}/bus" \
    PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    "$@"
}

echo "== 4/5  Installation du daemon Docker rootless pour $LUMI_USER"
run_as_user dockerd-rootless-setuptool.sh install

echo "== 5/5  Activation au démarrage"
run_as_user systemctl --user enable docker
run_as_user systemctl --user restart docker

# Persiste DOCKER_HOST pour les sessions de l'utilisateur.
BASHRC="/home/${LUMI_USER}/.bashrc"
if ! grep -q "DOCKER_HOST=unix://${RUNTIME}/docker.sock" "$BASHRC" 2>/dev/null; then
  {
    echo ""
    echo "# Docker rootless"
    echo "export XDG_RUNTIME_DIR=${RUNTIME}"
    echo "export DOCKER_HOST=unix://${RUNTIME}/docker.sock"
    echo "export PATH=/usr/bin:\$PATH"
  } >> "$BASHRC"
  chown "$LUMI_USER":"$LUMI_USER" "$BASHRC"
fi

echo
echo "OK. Vérifier avec :"
echo "  sudo -iu $LUMI_USER docker info --format '{{.SecurityOptions}}'   # doit montrer rootless"
echo "  sudo -iu $LUMI_USER docker version"
