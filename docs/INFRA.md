# NovaCloud infrastructure depth (VM / container / network)

NovaCloud is the AWS-equivalent infrastructure layer: VMs (KVM/QEMU),
containers (systemd-nspawn), tenant networks (Linux bridge + NAT),
volumes (qcow2), managed databases and NovaGate identity. Nova Horizon
is the separate suite entrance running on top of it — never a page in
this console.

## Networks: CIDR, IPAM, firewall

- `POST /api/networking/vpcs` creates a tenant network. The CIDR must be
  the network address (`10.200.20.0/24`, not `.77/24`), prefix /8–/30,
  and must not overlap an existing Nova network — overlaps are rejected
  with the conflicting network named.
- IPAM allocations live on the network record:
  `POST /api/networking/vpcs/:id/allocations`
  (`{ownerType: vm|container|manual, ownerId, label, ip?}`) reserves the
  lowest free address or a requested one; the gateway (network+1),
  network and broadcast addresses are never allocated.
  `DELETE /api/networking/vpcs/:id/allocations/:ip` releases one.
  A network with live allocations or attached VMs/containers cannot be
  deleted.
- VM and container creation accept `networkId` (+ optional `ipAddress`)
  and allocate automatically; deleting the VM/container releases the
  address. With DHCP enabled (below) a VM guest gets its reserved
  address automatically; otherwise the allocation is a reservation
  record and the guest needs static configuration inside the guest.
- Per-network firewall (security group):
  `PUT /api/networking/vpcs/:id/firewall` with `{rules: [...]}` — each
  rule is `{direction: ingress|egress, protocol: tcp|udp|icmp|any,
  portFrom, portTo, cidr, action: accept|drop, description}` (max 100).
  Rules render to an nftables table for the tenant bridge and are
  applied with `nft -c` check then load. Only explicit rules are
  enforced (chain policy accept), so an empty rule set changes nothing.
  When the network has no bridge (QEMU user NAT) or `nft` is missing,
  rules are stored and the response says `applied: false` with the
  reason — never a silent success.

## DHCP + floating IPs

- `PUT /api/networking/vpcs/:id/dhcp` with
  `{enabled, leaseSeconds, dnsServers}` serves the network's IPAM
  reservations via dnsmasq on the tenant bridge: static-only
  (`dhcp-range=<network>,static,…`, no dynamic pool fighting IPAM),
  `dhcp-host` per allocation with a known MAC (VMs record their MAC at
  creation; bridge containers get a stable derived MAC — see below;
  manual allocations may pass `mac`), router = gateway,
  optional DNS servers. Allocation changes re-render and restart
  dnsmasq. Allocations without a MAC (manual, no `mac` passed) are
  counted in `dhcp.applied.withoutMac` and get no lease — never
  invented. A MAC already held by another owner on the network is
  refused at allocation time, and multicast MACs are rejected. No
  bridge (QEMU user NAT) or no dnsmasq on the host ⇒ stored with
  `applied: false` and the reason.
- Floating IPs: `POST /api/networking/floating-ips`
  (`{poolCidr, ip?, label}`) allocates from an operator-declared public
  pool (CIDR or single address); `POST …/:id/associate`
  (`{networkId, fixedIp}`) binds it to an allocated fixed address and
  renders nftables DNAT (inbound) + SNAT (outbound) in table
  `nova_fip`; `…/disassociate` unbinds, `DELETE …/:id` releases
  (disassociate first). Releasing the fixed allocation or deleting its
  VM/container disassociates automatically. Enforcement needs a real
  bridge + nftables, and the pool must actually be routed to this host
  by the upstream — Nova reports `applied: false` honestly instead of
  pretending public routing exists.

## Load balancers (internal TCP)

- `POST /api/networking/load-balancers` with `{networkId, name,
  listenerPort, targets: [{ip, port?, weight?, maxConnections?,
  draining?}], healthCheck?, enabled?,
  algorithm?, idleTimeoutSeconds?}` creates an internal TCP load balancer: the Nova Agent
  listens on the tenant network's gateway address (the bridge address
  guests already route to) and proxies each connection to a target
  that is not known-unhealthy — round-robin by default, or
  `algorithm: "least_connections"` for the target with the fewest
  live proxied connections (ties spread from the round-robin cursor;
  per-target `activeConnections` is reported live, runtime only), or
  `algorithm: "source_ip_hash"` for sticky sessions: the client
  address hashes to the same target every connection while the
  target set/health are stable, scanning forward past unhealthy
  targets; no session table is kept, or
  `algorithm: "weighted_round_robin"` for smooth weighted
  distribution: each target's `weight` (integer 1-100, default 1)
  is its exact share of connections over a cycle, spread smoothly
  (3:1 ⇒ a a b a, not a a a b); an unhealthy target's share is
  skipped, not banked, so it does not burst on recovery.
  A target may also carry `maxConnections` (integer 0-10000,
  0/absent = unlimited; active + pending connects count, the slot
  is reserved at pick time so a burst cannot overshoot) and
  `draining: true` (no new connections, existing ones finish —
  set it via `PUT` before removing a target). When every
  non-unhealthy target is draining or at cap the connection is
  refused and counted in `refusedNoEligibleTarget`, separate from
  `refusedNoHealthyTarget`; per-target `pendingConnections` is
  reported live. Records stored before algorithms/weights existed stay
  round-robin with weight 1, unlimited and not draining; any
  other algorithm value is refused. Targets must be IPAM allocations on that
  network (allocate first, same rule as floating-IP fixed addresses);
  target port defaults to the listener port. One enabled listener per
  network+port.
- Health checks are real TCP connects from the agent
  (`healthCheck: {intervalSeconds, timeoutSeconds,
  unhealthyThreshold, healthyThreshold}`, defaults 10/3/2/1). A target
  crossing the unhealthy threshold is skipped; a connect failure on a
  live connection retries the next target before any client bytes
  move and counts toward health. Upstream connects carry the
  health-check timeout as a connect deadline, so a target that
  silently drops SYNs fails over instead of stalling the client
  until the OS TCP timeout. Stopping/removing/restarting a balancer
  terminates its live proxied connections, so `close()` never hangs
  on an idle connection and the listener port is actually freed.
  `idleTimeoutSeconds` (integer 0-86400, 0/absent = disabled, the
  old behaviour) terminates a proxied connection after that many
  seconds with no bytes in either direction — bytes either way
  reset the clock — counted live in `idleTimeouts`. `GET /api/networking/load-balancers`
  reports live `running`, per-target health/connections/last error,
  and totals — runtime state only, never persisted as fact.
- `PUT /api/networking/load-balancers/:id` updates name/port/targets/
  health check/enabled/algorithm (omitted fields keep their current
  values) and restarts the proxy; `DELETE …/:id` stops
  and removes it. Releasing a target allocation removes that target
  from every load balancer using it (zero targets left ⇒ not
  listening, said plainly). Enabled load balancers restore on agent
  restart. A network with load balancers cannot be deleted.
- Honest limits: internal only — no public VIP yet (a floating IP
  cannot point at the gateway, which is not an allocation; external
  exposure stays floating-IP-to-one-fixed-address). No bridge
  (QEMU user NAT), a disabled record, or a gateway address the agent
  cannot bind ⇒ stored with `applied: false` and the reason, never a
  silent success. TCP only; no TLS termination, no L7 routing.
  Real-guest proof still needs
  Gustavo's host test.

## VMs: resize, volumes, graceful power

- `PATCH /api/compute/vms/:id` resizes a **stopped** VM
  (`{vcpu, memoryMb, diskGb}`); disk grows only, via `qemu-img resize`.
  Tenant resource changes (`PATCH /api/clients/:id/resources`) now apply
  through the same agent path and update the tenant record only after
  the agent confirms.
- `POST /api/storage/volumes/:id/attach` (`{vmId}`) /
  `POST /api/storage/volumes/:id/detach` attach qcow2 volumes as extra
  virtio drives on next boot. Attach/detach require a stopped VM
  (hot-plug is not built); deleting a VM detaches its volumes without
  deleting them.
- VM `shutdown` asks the guest to power down over QMP
  (`system_powerdown`, 20 s wait) and reports `shutdownMode`:
  `guest-powerdown`, or honestly `forced-*` when QMP is unavailable or
  the guest ignores it. `stop` stays the hard power-off. `reboot` uses
  QMP `system_reset` when the guest is running, else a hard restart,
  reported as `rebootMode`.

## Containers: bridge networking, resize

- Container creation accepts `networkId` to attach to a tenant bridge
  (`systemd-nspawn --network-bridge`) with an IPAM reservation, instead
  of the default private namespace. Bridge containers get a stable
  derived MAC (`52:54:00:…`, deterministic from the container id, same
  on every restart; returned as `mac`), the allocation carries it so
  DHCP serves the reserved address, and the agent writes a
  systemd-networkd unit into the rootfs
  (`etc/systemd/network/10-nova-bridge.network`: pins that MAC on
  `host0`, `DHCP=ipv4`) and enables systemd-networkd there. Containers
  created before this are backfilled on their next start. A real lease
  still needs a real bridge + dnsmasq + networkd on the host — unproven
  until Gustavo's host test, like the rest of the host primitives.
- `PATCH /api/containers/:id` updates CPU/memory limits; on a running
  container the new limits are applied live with
  `systemctl set-property --runtime` and the response reports
  `appliedLive`.

## Nova Horizon link

`GET /api/horizon/infra-summary` returns real infrastructure counts
(hosts/hostsOnline, VMs, containers, networks, volumes, tenants) to the
separate Nova Horizon instance. It is bearer-token authenticated with
`NOVACLOUD_HORIZON_TOKEN` (set the same value as `NOVACLOUD_STATUS_TOKEN`
in Horizon) and answers 501 until configured. Counts only — it grants
no console access.

## Honest limits

- Single compute host model: no live migration, no multi-host
  scheduling, no hot-plug, no live resize. Load balancers are
  internal TCP only (gateway listener, no public VIP/L7/TLS yet).
  DHCP/floating IPs are single-host (dnsmasq + nftables on the agent
  host); floating pools need upstream routing to that host.
- Firewall enforcement needs a real bridge + nftables on the host and
  root-equivalent agent privileges; user-NAT networks store rules only.
- Real-host proof (KVM guest powerdown, nft enforcement, dnsmasq lease
  to a real guest, floating-IP reachability, load-balancer reachability
  from a real guest, nspawn bridge)
  still needs Gustavo's container/host test; the pure logic
  (`server/infraCore.ts`) is unit-tested, the host primitives are not
  claimed proven from CI alone.
