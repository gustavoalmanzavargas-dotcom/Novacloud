# NovaCloud install (v1.2.0)

NovaCloud is the AWS-equivalent infrastructure layer (VMs, containers,
networking, storage, managed databases, NovaGate identity). Nova Horizon
is the separate suite entrance running on it — install Horizon from its
own repo/instance, not from here.

## Supported hosts

Debian 12+ and Ubuntu 22.04+ (x86_64/arm64), systemd, at least
2 CPU / 4 GB RAM / 20 GB storage for the controller. A compute host
additionally needs `/dev/kvm` for VM execution; without it the
controller still runs and preflight says so plainly — VM capability is
never simulated.

## One-paste install (bare container or VM)

```bash
curl -fsSL https://raw.githubusercontent.com/gustavoalmanzavargas-dotcom/Novacloud/main/bootstrap.sh | sudo bash
```

Bootstrap installs `ca-certificates curl git` first (nothing assumed on
a bare container), clones this repository, runs
`scripts/nova-preflight.sh`, then `install.sh`. Unattended:
`NOVA_UNATTENDED=1` plus optional `NOVA_APP_HOST`.

## First administrator

No seeded admin and no install-time password prompt: open the console
after install and use **Create your administrator account** (GUI
first-admin, closes permanently once the first admin exists). Create it
immediately — until then anyone who can reach the console could claim
it. Seeding remains possible for automation only: set both
`NOVA_ADMIN_EMAIL` and `NOVA_ADMIN_PASSWORD` (12+ characters); setting
only one is refused.

## Preflight

```bash
bash scripts/nova-preflight.sh          # human report, installs nothing
bash scripts/nova-preflight.sh --json   # machine-readable
bash scripts/nova-preflight.sh --strict # exit 3 if apt/systemd missing
NOVA_INSTALL_DRY_RUN=1 sudo bash install.sh  # OS gate + plan, no changes
```

Preflight parses `/etc/os-release` as data (never sources it) and
reports real host capabilities: systemd, apt, node, `/dev/kvm`, nft,
dnsmasq, qemu-img, systemd-nspawn, memory and free disk. Missing
compute primitives are reported, not hidden: e.g. no KVM means no VM
execution on that host, no nft/dnsmasq means firewall/DHCP records stay
`applied: false` until the host provides them.

## Honest limits

Not full production. Real-host proof (KVM guest, bridge + dnsmasq
lease, nft enforcement, Ubuntu host install) still needs Gustavo's
host/container test; the installer logic is verified by
`test/preflight.test.mjs` and dry-run, not by a live Ubuntu install yet.
