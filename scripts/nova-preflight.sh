#!/usr/bin/env bash
# NovaCloud host preflight: honest capability report, installs nothing.
# Usage: nova-preflight.sh [--json] [--strict]
# Exit: 0 supported, 2 unsupported OS/arch, 3 --strict with missing required tools.
set -uo pipefail
JSON=0; STRICT=0
for a in "$@"; do case "$a" in --json) JSON=1;; --strict) STRICT=1;; *) echo "unknown arg: $a" >&2; exit 64;; esac; done
OS_RELEASE="${NOVA_OS_RELEASE:-/etc/os-release}"
ID="unknown"; VERSION_ID="0"; PRETTY_NAME="unknown"
if [[ -r "$OS_RELEASE" ]]; then
  # Parse, never source: os-release is data, not code to execute.
  ID="$(sed -n 's/^ID=//p' "$OS_RELEASE" | head -1 | tr -d '"')"
  VERSION_ID="$(sed -n 's/^VERSION_ID=//p' "$OS_RELEASE" | head -1 | tr -d '"')"
  PRETTY_NAME="$(sed -n 's/^PRETTY_NAME=//p' "$OS_RELEASE" | head -1 | tr -d '"')"
fi
ARCH="${NOVA_ARCH:-$(uname -m)}"
supported=0; reason=""
case "$ID" in
  debian) major="${VERSION_ID%%.*}"; [[ "$major" =~ ^[0-9]+$ && "$major" -ge 12 ]] && supported=1 || reason="Debian 12+ required (found ${VERSION_ID})";;
  ubuntu) # 22.04+ : compare as major*100+minor
    maj="${VERSION_ID%%.*}"; min="${VERSION_ID#*.}"; min="${min%%.*}"
    if [[ "$maj" =~ ^[0-9]+$ && "$min" =~ ^[0-9]+$ ]] && (( maj*100+min >= 2204 )); then supported=1; else reason="Ubuntu 22.04+ required (found ${VERSION_ID})"; fi;;
  *) reason="Unsupported OS '${ID}': NovaCloud installer supports Debian 12+ and Ubuntu 22.04+";;
esac
case "$ARCH" in x86_64|aarch64|arm64) ;; *) supported=0; reason="Unsupported architecture '${ARCH}' (x86_64/arm64 only)";; esac
has(){ command -v "$1" >/dev/null 2>&1 && echo true || echo false; }
kvm=false; [[ -e "${NOVA_KVM_DEVICE:-/dev/kvm}" ]] && kvm=true
systemd=false; [[ -d /run/systemd/system ]] && systemd=true
mem_mb=0; [[ -r /proc/meminfo ]] && mem_mb=$(( $(awk '/^MemTotal:/{print $2}' /proc/meminfo) / 1024 ))
disk_free_mb=$(df -Pm "${NOVA_DISK_PATH:-/}" 2>/dev/null | awk 'NR==2{print $4}'); disk_free_mb="${disk_free_mb:-0}"
apt=$(has apt-get); curl_b=$(has curl); git_b=$(has git); node_b=$(has node); nft=$(has nft); dnsmasq=$(has dnsmasq); qemu_img=$(has qemu-img); nspawn=$(has systemd-nspawn)
# Controller needs apt+systemd; KVM/nft/dnsmasq/qemu/nspawn are compute-host
# capabilities: reported honestly, absence never blocks the controller.
missing_required=""
[[ "$apt" == true ]] || missing_required="${missing_required} apt-get"
[[ "$systemd" == true ]] || missing_required="${missing_required} systemd"
if [[ $JSON -eq 1 ]]; then
  esc(){ printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
  cat <<EOF
{"supported":$([[ $supported -eq 1 ]] && echo true || echo false),"reason":"$(esc "$reason")","os":{"id":"$(esc "$ID")","version":"$(esc "$VERSION_ID")","pretty":"$(esc "$PRETTY_NAME")"},"arch":"$(esc "$ARCH")","systemd":$systemd,"apt":$apt,"curl":$curl_b,"git":$git_b,"node":$node_b,"compute":{"kvm":$kvm,"nft":$nft,"dnsmasq":$dnsmasq,"qemuImg":$qemu_img,"systemdNspawn":$nspawn},"memoryMb":$mem_mb,"diskFreeMb":$disk_free_mb,"missingRequired":"$(esc "${missing_required# }")"}
EOF
else
  echo "NovaCloud preflight: ${PRETTY_NAME} (${ID} ${VERSION_ID}, ${ARCH})"
  [[ $supported -eq 1 ]] && echo "  OS: supported" || echo "  OS: NOT supported - $reason"
  echo "  systemd=$systemd apt=$apt curl=$curl_b git=$git_b node=$node_b"
  echo "  compute host: kvm=$kvm nft=$nft dnsmasq=$dnsmasq qemu-img=$qemu_img systemd-nspawn=$nspawn"
  echo "  memory=${mem_mb}MB diskFree=${disk_free_mb}MB"
  [[ -n "$missing_required" ]] && echo "  missing required:${missing_required}"
  [[ "$kvm" == true ]] || echo "  note: no /dev/kvm - controller can run, VM execution cannot (real-host capability, not simulated)"
fi
[[ $supported -eq 1 ]] || exit 2
if [[ $STRICT -eq 1 && -n "$missing_required" ]]; then exit 3; fi
exit 0
