#!/usr/bin/env bash
set -Eeuo pipefail

REPOSITORY_URL="https://github.com/gustavoalmanzavargas-dotcom/Novacloud.git"

if [[ ${EUID} -ne 0 ]]; then
  echo "Run with sudo: curl -fsSL https://raw.githubusercontent.com/gustavoalmanzavargas-dotcom/Novacloud/main/bootstrap.sh | sudo bash"
  exit 1
fi

if [[ ! -r /etc/os-release ]]; then
  echo "Unable to identify this operating system."
  exit 1
fi

# Parse os-release as data (never source it). Debian 12+ / Ubuntu 22.04+.
OS_ID="$(sed -n 's/^ID=//p' /etc/os-release | head -1 | tr -d '"')"
OS_VER="$(sed -n 's/^VERSION_ID=//p' /etc/os-release | head -1 | tr -d '"')"
os_ok=0
case "${OS_ID}" in
  debian) [[ "${OS_VER%%.*}" =~ ^[0-9]+$ && "${OS_VER%%.*}" -ge 12 ]] && os_ok=1 ;;
  ubuntu) maj="${OS_VER%%.*}"; min="${OS_VER#*.}"; min="${min%%.*}"
          [[ "$maj" =~ ^[0-9]+$ && "$min" =~ ^[0-9]+$ ]] && (( maj*100+min >= 2204 )) && os_ok=1 ;;
esac
if [[ "${os_ok}" -ne 1 ]]; then
  echo "Cyverax Nova supports Debian 12+ and Ubuntu 22.04+ (found ${OS_ID} ${OS_VER})."
  exit 1
fi

# Bare container: bootstrap curl/git first, nothing assumed present.
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl git

BOOTSTRAP_DIR="$(mktemp -d /tmp/novacloud-bootstrap.XXXXXX)"
cleanup() {
  rm -rf -- "${BOOTSTRAP_DIR}"
}
trap cleanup EXIT

git clone --depth 1 "${REPOSITORY_URL}" "${BOOTSTRAP_DIR}/Novacloud"
bash "${BOOTSTRAP_DIR}/Novacloud/scripts/nova-preflight.sh" || true

if [[ "${NOVA_UNATTENDED:-}" == "1" ]]; then
  bash "${BOOTSTRAP_DIR}/Novacloud/install.sh"
elif [[ -r /dev/tty ]]; then
  bash "${BOOTSTRAP_DIR}/Novacloud/install.sh" </dev/tty
else
  echo "An interactive terminal is required, or set NOVA_UNATTENDED=1 (first admin is then created in the GUI)."
  exit 1
fi
