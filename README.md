# Cyverax Nova

> **Proprietary software — active development.** Cyverax Nova is not open source. Development/evaluation access does not grant production-use rights. A valid Cyverax Nova license is required for authorized production, commercial, or continued licensed use. See [LICENSE](LICENSE).

Cyverax Nova is a self-hosted cloud platform with its own control plane, resource model, jobs, host protocol, and management UI.

## Architecture

NovaCloud is its own cloud control plane. The Nova UI communicates only with the Nova control API.

```text
NovaCloud UI
    |
Nova Control API + PostgreSQL
    |
Nova Scheduler / Jobs
    |
Nova Agent
    |
Linux host primitives
KVM/QEMU | qcow2 | Linux bridge/TAP | nftables | filesystems
```

**v1.1.0 — mobile dashboard + GUI first-admin.** At <=768px the
console gets a bottom nav (Home / Compute / Apps / Network / More),
the sidebar becomes a slide-in drawer, content stacks and the page
never scrolls sideways; desktop is unchanged. A fresh install with
no users now offers **Create your administrator account** in the
GUI (`POST /api/auth/setup`, only while the users table is empty,
race-safe; `needsSetup` in `GET /api/auth/config`) — no CLI or
seeded-admin step needed, and setup closes permanently once the
first admin exists. Verified at 360/390/430px and desktop. Not
full production: real-host tests remain Gustavo-side.

Nova owns the API contract, host registration, resource state, lifecycle operations, job tracking, audit records, image catalog, network model, storage model, permissions, and licensing. Linux/KVM/QEMU are execution primitives underneath Nova; no third-party cloud-management API is required by the control plane.

## Current native compute foundation

The Nova Agent currently provides:

- real host capability and telemetry discovery
- authenticated controller-to-agent communication
- local KVM/QEMU VM creation
- qcow2 disk creation
- start, stop, shutdown, reboot, and delete
- Nova-managed TAP interfaces attached to a Nova bridge
- local image inventory and HTTP/HTTPS image import
- qcow2 snapshot creation/list/rollback for stopped VMs
- Nova host registration and last-seen telemetry in PostgreSQL
- Nova job records for long-running/control operations
- audit events for compute lifecycle actions

The controller can run separately from compute hosts. A compute host needs `/dev/kvm` for hardware-accelerated VM execution.

## Nova Identity + Hybrid Management

Directory (tenants/domains/OUs/groups/devices/roles), Group Policy-style
policy engine with RSoP, OIDC federation, SCCM/WSUS/MDT-Autopilot control
planes, hybrid on-prem+cloud sync, NovaMail and Nova Sites administration,
managed SQL (PostgreSQL-first), Horus/Nexus Workspace/NexusRMM/NovaMDM/
LightNas stack integration, and versioned Terms acceptance. Parity states
are honest — partial and not-built items are labeled, never simulated.
See [docs/HYBRID.md](docs/HYBRID.md).

## NovaGate identity + Nova Horizon

NovaGate is the identity authority inside NovaCloud: SAML 2.0 IdP with
assertion signing, LDAP directory server (opt-in), Kerberos KDC
(AS/TGS wire protocol, opt-in port, aes256 + preauthentication; real
krb5/Windows client interop still to prove on a deployed instance),
RSAT-style journaled operations with
both-ways replication between instances, and the managed graph database
service that provisions Horus's graph instance. **Nova Horizon** (own repo/instance, `Ceyeberkepp/novahorizon`)
is the separate suite entrance running on NovaCloud; set `NOVAHORIZON_URL`
to that instance and this console's `/horizon` redirects to it (unset:
the embedded surface still serves, nothing breaks pre-deploy) — one login, app tiles
with real status, Needs attention / Suite health panels, Settings with
Terms and About. *Endless solutions. Endless support.* See
[docs/NOVAGATE-HORIZON.md](docs/NOVAGATE-HORIZON.md).

## NovaMail

Real SMTP receive, authenticated submission (sender ownership enforced),
IMAP4rev1 and POP3 mailbox access and an outbound MX relay queue over the same
PostgreSQL mailboxes the admin plane manages — opt-in by
`NOVAMAIL_SMTP_PORT` / `NOVAMAIL_SUBMISSION_PORT` / `NOVAMAIL_IMAP_PORT` /
`NOVAMAIL_POP3_PORT` / `NOVAMAIL_POP3S_PORT`, `NOVAMAIL_RELAY=1`, with
STARTTLS/STLS and DKIM signing when the operator configures cert/key
files; CalDAV/CardDAV not built. **Settings > Mail** (admin) configures
outbound delivery without env edits: direct-MX or smart-host SMTP
(host/port/STARTTLS/SSL, write-only encrypted password), SMTP/IMAP
auto-discovery from a mailbox address (discovered / provider-preset /
guessed, labelled), branded NovaCloud templates (password reset,
verification, test) with preview, and a test send that verifies only
when the smart host accepts it. GUI settings win over the
`NOVA_AUTH_MAIL_FROM` / `NOVAMAIL_RELAY` env bootstrap. See
[docs/NOVAMAIL.md](docs/NOVAMAIL.md).

## Infrastructure depth (VM / container / network)

Tenant networks reject overlapping or host-bit CIDRs, carry IPAM
allocations (VM/container creation with `networkId` reserves an
address, released on delete) and per-network firewall rules enforced
via nftables on the tenant bridge when available — stored with an
honest `applied: false` reason otherwise. Stopped VMs resize
(vCPU/memory, disk grow-only) and attach/detach qcow2 volumes; tenant
resource changes apply through the agent before the record updates.
VM shutdown is a QMP guest powerdown with the outcome reported, reboot
a QMP reset when running. Containers can attach to a tenant bridge and
resize CPU/memory (live via systemd when running). DHCP serves the IPAM
reservations via dnsmasq (static-only, stable container MACs), floating
IPs DNAT/SNAT via nftables from an operator-declared pool, and internal
TCP load balancers listen on the tenant gateway and proxy round-robin
(or least-connections, when configured) to allocated targets with real
TCP health checks and live active-connection counts — each stored with an
honest `applied: false` reason when the host primitive is unavailable.
Nova Horizon reads real infrastructure counts from the
token-authenticated `GET /api/horizon/infra-summary`. No hot-plug, live
resize/migration, or public load-balancer VIP yet. See
[docs/INFRA.md](docs/INFRA.md).

## Nova Sites WOPI host

Nova Sites documents can be co-edited through a real WOPI host
(CheckFileInfo/GetFile/PutFile/Lock over the Sites blob store,
membership-enforced session tokens). No editor is bundled: point
`NOVA_WOPI_EDITOR_URL` or `NOVA_WOPI_DISCOVERY_URL` at an external
Collabora/OnlyOffice. See [docs/WOPI.md](docs/WOPI.md).

## Licensing

NovaCloud is privately developed proprietary software. Source availability in this repository does **not** grant permission to copy, redistribute, modify, sublicense, resell, host for third parties, or deploy the software outside expressly authorized development/evaluation use.

The current builds are for authorized development and testing. Production, commercial, enterprise, hosted-service, redistribution, and other operational use require a valid license or separate written authorization from the software owner.

## Install the Nova controller

Use Debian 12 or Debian 13 with at least 2 CPU cores, 4 GB RAM, 20 GB storage, systemd, working DNS, and Internet access.

```bash
curl -fsSL https://raw.githubusercontent.com/gustavoalmanzavargas-dotcom/Novacloud/main/bootstrap.sh | sudo bash
```

The controller installer configures PostgreSQL, the Nova API/UI service, authentication, Nginx, and optionally a Nova Agent endpoint.

### Manual controller installation

```bash
apt update && apt install -y git
git clone https://github.com/gustavoalmanzavargas-dotcom/Novacloud.git
cd Novacloud
sudo bash install.sh
```

## Install a Nova compute agent

Run this on a Debian-based Linux compute host where KVM is available:

```bash
cd /opt/novacloud
sudo bash scripts/install-nova-agent.sh
```

The script installs the Nova-owned agent service and the low-level Linux virtualization dependencies, creates the default `novabr0` network, enables forwarding/NAT for the development network, and prints the controller URL/token settings.

Configure the controller with:

```bash
NOVA_AGENT_URL=http://COMPUTE-HOST-IP:9443
NOVA_AGENT_TOKEN=THE-TOKEN-PRINTED-BY-THE-AGENT-INSTALLER
```

Keep the agent token secret. It grants host-control authority.


## Update an installed controller

```bash
cd /opt/novacloud
sudo git pull
sudo npm install
sudo npm run db:migrate
sudo npm run build
sudo systemctl restart novacloud
```

## Troubleshooting

```bash
systemctl status novacloud --no-pager
journalctl -u novacloud -n 100 --no-pager
curl http://127.0.0.1:3000/api/health
nginx -t
```

For a compute host:

```bash
systemctl status nova-agent --no-pager
journalctl -u nova-agent -n 100 --no-pager
```
