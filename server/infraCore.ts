// NovaCloud infrastructure core — pure logic for the VM / container /
// network depth slice: IPv4 CIDR math, IPAM allocation, per-network
// firewall (security-group) rule validation + nftables rendering, VM and
// container resize validation, volume attach rules, and QMP message
// framing for graceful guest shutdown/reset. No I/O here: the Nova Agent
// (server/novaAgent.ts) applies these decisions on the host and reports
// honestly when a primitive (bridge, nft, qemu-img) is unavailable.
// Proprietary, not open source.

export interface ParsedCidr {
  cidr: string; // normalized network address form
  prefix: number;
  network: string;
  broadcast: string;
  gateway: string; // network + 1, where the bridge address lives
  firstUsable: string; // gateway + 1 (first allocatable)
  lastUsable: string; // broadcast - 1
  usableCount: number; // allocatable addresses (excl. network/gateway/broadcast)
  normalized: boolean; // true when the input had host bits set
}

export function ipToInt(ip: string): number {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) throw new Error(`Invalid IPv4 address: ${ip}`);
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) throw new Error(`Invalid IPv4 address: ${ip}`);
    const octet = Number(part);
    if (octet > 255) throw new Error(`Invalid IPv4 address: ${ip}`);
    value = value * 256 + octet;
  }
  return value >>> 0;
}

export function intToIp(value: number): string {
  const v = value >>> 0;
  return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join('.');
}

export function parseCidr(input: string): ParsedCidr {
  const text = String(input || '').trim();
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(text);
  if (!match) throw new Error('Invalid IPv4 CIDR (expected a.b.c.d/prefix)');
  const prefix = Number(match[2]);
  if (prefix < 8 || prefix > 30) {
    throw new Error('Network prefix must be between /8 and /30 so a gateway and allocatable addresses exist');
  }
  const address = ipToInt(match[1]);
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  const network = (address & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return {
    cidr: `${intToIp(network)}/${prefix}`,
    prefix,
    network: intToIp(network),
    broadcast: intToIp(broadcast),
    gateway: intToIp(network + 1),
    firstUsable: intToIp(network + 2),
    lastUsable: intToIp(broadcast - 1),
    usableCount: Math.max(0, broadcast - network - 2),
    normalized: network !== address,
  };
}

export function ipInCidr(ip: string, cidr: string): boolean {
  const parsed = parseCidr(cidr);
  const value = ipToInt(ip);
  return value >= ipToInt(parsed.network) && value <= ipToInt(parsed.broadcast);
}

export function cidrsOverlap(a: string, b: string): boolean {
  const pa = parseCidr(a);
  const pb = parseCidr(b);
  return ipToInt(pa.network) <= ipToInt(pb.broadcast)
    && ipToInt(pb.network) <= ipToInt(pa.broadcast);
}

/**
 * IPAM: pick the lowest free allocatable address in the network, or
 * validate a requested one. Network, gateway and broadcast addresses are
 * never allocated. Throws with an operator-readable reason.
 */
export function allocateIp(cidr: string, taken: string[], requested?: string): string {
  const parsed = parseCidr(cidr);
  const takenSet = new Set((taken || []).map((ip) => String(ip).trim()));
  const first = ipToInt(parsed.firstUsable);
  const last = ipToInt(parsed.lastUsable);
  if (requested) {
    const ip = String(requested).trim();
    const value = ipToInt(ip); // throws on malformed
    if (value < first || value > last) {
      throw new Error(
        `${ip} is not allocatable in ${parsed.cidr} `
        + `(allocatable ${parsed.firstUsable}–${parsed.lastUsable}; `
        + `${parsed.gateway} is the gateway)`,
      );
    }
    if (takenSet.has(ip)) throw new Error(`${ip} is already allocated in ${parsed.cidr}`);
    return ip;
  }
  for (let value = first; value <= last; value += 1) {
    const ip = intToIp(value);
    if (!takenSet.has(ip)) return ip;
  }
  throw new Error(`No free addresses left in ${parsed.cidr} (${parsed.usableCount} allocatable)`);
}

// --- Per-network firewall (security group) rules ---------------------------

export interface FirewallRule {
  id: string;
  direction: 'ingress' | 'egress';
  protocol: 'tcp' | 'udp' | 'icmp' | 'any';
  portFrom: number | null; // tcp/udp only; null = all ports
  portTo: number | null;
  cidr: string; // peer network (ingress source / egress destination)
  action: 'accept' | 'drop';
  description: string;
}

export function validateFirewallRule(input: any, fallbackId: string): FirewallRule {
  const direction = String(input?.direction || 'ingress');
  if (!['ingress', 'egress'].includes(direction)) throw new Error('Firewall direction must be ingress or egress');
  const protocol = String(input?.protocol || 'tcp');
  if (!['tcp', 'udp', 'icmp', 'any'].includes(protocol)) throw new Error('Firewall protocol must be tcp, udp, icmp or any');
  const action = String(input?.action || 'accept');
  if (!['accept', 'drop'].includes(action)) throw new Error('Firewall action must be accept or drop');
  // Peer CIDR may be a single host: accept /32 here even though tenant
  // networks are /8–/30.
  const cidrText = String(input?.cidr || '').trim();
  const cidrMatch = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidrText);
  if (!cidrMatch || Number(cidrMatch[2]) > 32) throw new Error('Firewall rule needs a peer IPv4 CIDR (a.b.c.d/prefix)');
  const peerPrefix = Number(cidrMatch[2]);
  const peerAddr = ipToInt(cidrMatch[1]);
  const peerMask = peerPrefix === 0 ? 0 : (0xffffffff << (32 - peerPrefix)) >>> 0;
  const cidr = `${intToIp((peerAddr & peerMask) >>> 0)}/${peerPrefix}`;
  let portFrom: number | null = null;
  let portTo: number | null = null;
  if (protocol === 'tcp' || protocol === 'udp') {
    if (input?.portFrom !== undefined && input?.portFrom !== null && input?.portFrom !== '') {
      portFrom = Number(input.portFrom);
      portTo = input?.portTo === undefined || input?.portTo === null || input?.portTo === ''
        ? portFrom : Number(input.portTo);
      if (!Number.isInteger(portFrom) || !Number.isInteger(portTo)
        || portFrom < 1 || portTo > 65535 || portFrom > portTo) {
        throw new Error('Firewall ports must be a valid range within 1–65535');
      }
    }
  } else if (input?.portFrom !== undefined && input?.portFrom !== null && input?.portFrom !== '') {
    throw new Error(`Firewall ports apply to tcp/udp rules, not ${protocol}`);
  }
  const id = String(input?.id || fallbackId).trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error('Invalid firewall rule id');
  return {
    id,
    direction: direction as FirewallRule['direction'],
    protocol: protocol as FirewallRule['protocol'],
    portFrom,
    portTo,
    cidr,
    action: action as FirewallRule['action'],
    description: String(input?.description || '').trim().slice(0, 160),
  };
}

/**
 * Render the nftables ruleset for one tenant bridge. Only explicit rules
 * are enforced (chain policy accept): Nova never silently blackholes a
 * tenant network, and an empty rule set renders an empty chain. Ingress
 * matches traffic leaving the bridge toward guests (oifname), egress
 * matches traffic entering from guests (iifname).
 */
export function renderNftables(bridge: string, rules: FirewallRule[]): string {
  if (!/^[A-Za-z0-9_.:-]{1,32}$/.test(bridge)) throw new Error('Invalid bridge name');
  const table = `nova_fw_${bridge.replace(/[^A-Za-z0-9_]/g, '_')}`;
  const lines = [
    `table inet ${table} {`,
    '  chain forward {',
    '    type filter hook forward priority -10; policy accept;',
  ];
  for (const rule of rules) {
    const parts: string[] = [];
    parts.push(rule.direction === 'ingress' ? `oifname "${bridge}"` : `iifname "${bridge}"`);
    parts.push(rule.direction === 'ingress' ? `ip saddr ${rule.cidr}` : `ip daddr ${rule.cidr}`);
    if (rule.protocol === 'tcp' || rule.protocol === 'udp') {
      parts.push(`meta l4proto ${rule.protocol}`);
      if (rule.portFrom !== null) {
        parts.push(rule.portFrom === rule.portTo
          ? `${rule.protocol} dport ${rule.portFrom}`
          : `${rule.protocol} dport ${rule.portFrom}-${rule.portTo}`);
      }
    } else if (rule.protocol === 'icmp') {
      parts.push('meta l4proto icmp');
    }
    parts.push(rule.action);
    lines.push(`    ${parts.join(' ')} comment "nova:${rule.id}"`);
  }
  lines.push('  }', '}', '');
  return lines.join('\n');
}

// --- Resize / attach validation --------------------------------------------

export interface VmSize { vcpu: number; memoryMb: number; diskGb: number }

export function validateVmResize(current: VmSize, input: any): VmSize & { diskGrowGb: number } {
  const vcpu = input?.vcpu === undefined ? current.vcpu : Number(input.vcpu);
  const memoryMb = input?.memoryMb === undefined ? current.memoryMb : Number(input.memoryMb);
  const diskGb = input?.diskGb === undefined ? current.diskGb : Number(input.diskGb);
  if (!Number.isInteger(vcpu) || vcpu < 1 || vcpu > 256) throw new Error('VM vCPU must be between 1 and 256');
  if (!Number.isInteger(memoryMb) || memoryMb < 512 || memoryMb > 1048576) {
    throw new Error('VM memory must be between 512 and 1048576 MiB');
  }
  if (!Number.isFinite(diskGb) || diskGb < current.diskGb) {
    throw new Error(`VM disk can only grow (current ${current.diskGb} GiB); shrinking a qcow2 in place is not offered`);
  }
  if (diskGb > 65536) throw new Error('VM disk must be at most 65536 GiB');
  return { vcpu, memoryMb, diskGb, diskGrowGb: diskGb - current.diskGb };
}

export function validateContainerResize(
  current: { cpuLimit: number; memoryMb: number },
  input: any,
): { cpuLimit: number; memoryMb: number } {
  const cpuLimit = input?.cpuLimit === undefined ? current.cpuLimit : Number(input.cpuLimit);
  const memoryMb = input?.memoryMb === undefined ? current.memoryMb : Number(input.memoryMb);
  if (!Number.isInteger(cpuLimit) || cpuLimit < 1 || cpuLimit > 64) {
    throw new Error('Container CPU limit must be between 1 and 64');
  }
  if (!Number.isInteger(memoryMb) || memoryMb < 256 || memoryMb > 262144) {
    throw new Error('Container memory must be between 256 and 262144 MiB');
  }
  return { cpuLimit, memoryMb };
}

export function evaluateVolumeAttach(input: {
  volumeAttachedTo: string | null;
  vmId: string;
  vmRunning: boolean;
  alreadyAttachedIds: string[];
  volumeId: string;
}): { ok: boolean; status: number; error?: string } {
  if (input.alreadyAttachedIds.includes(input.volumeId) && input.volumeAttachedTo === input.vmId) {
    return { ok: true, status: 200 }; // idempotent re-attach
  }
  if (input.volumeAttachedTo && input.volumeAttachedTo !== input.vmId) {
    return { ok: false, status: 409, error: 'Volume is attached to another VM; detach it there first' };
  }
  if (input.vmRunning) {
    return { ok: false, status: 409, error: 'Stop the VM before attaching or detaching volumes (hot-plug is not built yet)' };
  }
  return { ok: true, status: 200 };
}

// --- QMP framing (graceful guest powerdown / reset) -------------------------

export function qmpCapabilitiesLine(): string {
  return JSON.stringify({ execute: 'qmp_capabilities' }) + '\n';
}

export function qmpCommandLine(command: 'system_powerdown' | 'system_reset' | 'query-status'): string {
  return JSON.stringify({ execute: command }) + '\n';
}

/** Extract the first QMP reply (return/error) from buffered lines,
 *  ignoring the greeting and asynchronous events. */
export function parseQmpReply(buffer: string): { done: boolean; ok: boolean; error?: string; rest: string } {
  const lines = String(buffer || '').split('\n');
  const rest = lines.pop() ?? '';
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { continue; }
    if (parsed && typeof parsed === 'object' && 'return' in parsed) {
      return { done: true, ok: true, rest };
    }
    if (parsed && typeof parsed === 'object' && parsed.error) {
      return { done: true, ok: false, error: String(parsed.error.desc || parsed.error.class || 'QMP error'), rest };
    }
    // greeting {QMP:...} and {event:...} are not replies; keep scanning.
  }
  return { done: false, ok: false, rest: buffer };
}

// --- DHCP (dnsmasq reservations) -------------------------------------------
// DHCP serves the IPAM reservations: only allocations with a known MAC get
// a dhcp-host line (static-only range, no dynamic pool to fight IPAM).
// Allocations without a MAC are counted and reported, never invented.

export interface DhcpConfig {
  enabled: boolean;
  leaseSeconds: number;
  dnsServers: string[];
}

export function normalizeMac(input: string): string {
  const text = String(input || '').trim().toLowerCase().replace(/-/g, ':');
  if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(text)) {
    throw new Error(`Invalid MAC address: ${input}`);
  }
  if (text === '00:00:00:00:00:00' || text === 'ff:ff:ff:ff:ff:ff') {
    throw new Error(`Invalid MAC address: ${input}`);
  }
  // Multicast bit (LSB of first octet): a station MAC is unicast. A
  // multicast "MAC" in a DHCP reservation would never match a real NIC.
  if (parseInt(text.slice(0, 2), 16) & 1) {
    throw new Error(`Invalid MAC address (multicast): ${input}`);
  }
  return text;
}

/** Deterministic locally-administered MAC for a Nova workload, derived
 *  from its stable id (FNV-1a over the seed, QEMU 52:54:00 prefix — the
 *  same prefix VM creation uses). Containers get the same MAC on every
 *  restart and across agent restarts, so their IPAM allocation can carry
 *  a real DHCP reservation instead of being counted withoutMac forever.
 *  Derivation is not uniqueness proof: allocateForOwner refuses a MAC
 *  already held by another owner on the same network. */
export function deriveMac(seed: string): string {
  const text = String(seed || '').trim();
  if (!text) throw new Error('A seed is required to derive a MAC address');
  let hash = 0x811c9dc5;
  const bytes: number[] = [];
  for (let round = 0; bytes.length < 3; round += 1) {
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i) + round;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    bytes.push((hash >>> 16) & 0xff);
  }
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join(':');
  return `52:54:00:${hex}`;
}

/** systemd-networkd unit written into a bridge container's rootfs: pins
 *  the derived MAC on the nspawn veth (host0 inside the container) and
 *  asks DHCPv4 for the reservation dnsmasq serves. Without this the
 *  container would present nspawn's own MAC and never match its
 *  dhcp-host line. Pure render; the agent writes the file and enables
 *  systemd-networkd in the rootfs. Real lease still needs a real bridge
 *  + dnsmasq + networkd on the host — reported, never assumed. */
export function renderContainerNetworkUnit(input: { mac: string; interfaceName?: string }): string {
  const mac = normalizeMac(input.mac);
  const iface = String(input.interfaceName || 'host0').trim();
  if (!/^[A-Za-z0-9_.:-]{1,32}$/.test(iface)) throw new Error('Invalid container interface name');
  return [
    '# NovaCloud container networking — generated, do not edit.',
    '[Match]',
    `Name=${iface}`,
    '',
    '[Link]',
    `MACAddress=${mac}`,
    '',
    '[Network]',
    'DHCP=ipv4',
    'IPv6AcceptRA=no',
    '',
    '[DHCPv4]',
    'UseDNS=yes',
    'UseRoutes=yes',
    '',
  ].join('\n');
}

export function validateDhcpConfig(input: any, current?: DhcpConfig): DhcpConfig {
  const enabled = input?.enabled === undefined ? Boolean(current?.enabled) : Boolean(input.enabled);
  const leaseSeconds = input?.leaseSeconds === undefined
    ? (current?.leaseSeconds ?? 86400) : Number(input.leaseSeconds);
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 300 || leaseSeconds > 2592000) {
    throw new Error('DHCP lease must be between 300 and 2592000 seconds');
  }
  const rawDns = input?.dnsServers === undefined ? (current?.dnsServers ?? []) : input.dnsServers;
  if (!Array.isArray(rawDns) || rawDns.length > 4) {
    throw new Error('DHCP DNS servers must be a list of at most 4 IPv4 addresses');
  }
  const dnsServers = rawDns.map((ip: any) => {
    const text = String(ip || '').trim();
    ipToInt(text); // throws on malformed
    return text;
  });
  return { enabled, leaseSeconds, dnsServers: [...new Set(dnsServers)] };
}

export interface DhcpReservation { mac: string; ip: string; label: string }

export function renderDnsmasqConfig(input: {
  bridge: string;
  cidr: string;
  gateway: string;
  config: DhcpConfig;
  reservations: DhcpReservation[];
  leaseFile: string;
}): string {
  if (!/^[A-Za-z0-9_.:-]{1,32}$/.test(input.bridge)) throw new Error('Invalid bridge name');
  const parsed = parseCidr(input.cidr);
  const netmask = intToIp((0xffffffff << (32 - parsed.prefix)) >>> 0);
  const lines = [
    '# NovaCloud DHCP for one tenant bridge — generated, do not edit.',
    'port=0', // DHCP only; NovaMail/NovaGate own DNS surfaces elsewhere.
    `interface=${input.bridge}`,
    'bind-interfaces',
    'dhcp-authoritative',
    // Static-only: IPAM owns the address plan, dnsmasq only hands out
    // the reservations below. No dynamic pool.
    `dhcp-range=${parsed.network},static,${netmask},${input.config.leaseSeconds}s`,
    `dhcp-option=option:router,${input.gateway}`,
  ];
  if (input.config.dnsServers.length) {
    lines.push(`dhcp-option=option:dns-server,${input.config.dnsServers.join(',')}`);
  }
  lines.push(`dhcp-leasefile=${input.leaseFile}`);
  const seenMac = new Set<string>();
  const seenIp = new Set<string>();
  for (const reservation of input.reservations) {
    const mac = normalizeMac(reservation.mac);
    if (!ipInCidr(reservation.ip, parsed.cidr)) {
      throw new Error(`DHCP reservation ${reservation.ip} is outside ${parsed.cidr}`);
    }
    if (seenMac.has(mac)) throw new Error(`Duplicate DHCP MAC ${mac}`);
    if (seenIp.has(reservation.ip)) throw new Error(`Duplicate DHCP address ${reservation.ip}`);
    seenMac.add(mac);
    seenIp.add(reservation.ip);
    const host = String(reservation.label || '').trim().toLowerCase()
      .replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
    lines.push(host
      ? `dhcp-host=${mac},${reservation.ip},${host},${input.config.leaseSeconds}s`
      : `dhcp-host=${mac},${reservation.ip},${input.config.leaseSeconds}s`);
  }
  lines.push('');
  return lines.join('\n');
}

// --- Floating IPs -----------------------------------------------------------
// A floating IP is allocated from an operator-declared public pool CIDR
// and associated to a fixed IPAM address on a tenant network. Association
// renders nftables DNAT (inbound) + SNAT (outbound) so the fixed address
// answers on the floating one. The pool must be routed to this host by
// the operator's upstream — Nova cannot conjure public routing.

export interface FloatingPool { cidr: string; first: string; last: string; count: number }

export function parseFloatingPool(input: string): FloatingPool {
  const text = String(input || '').trim();
  const match = /^(?:(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})|(\d{1,3}(?:\.\d{1,3}){3}))$/.exec(text);
  if (!match) throw new Error('Floating IP pool must be an IPv4 CIDR or a single IPv4 address');
  const prefix = match[3] ? 32 : Number(match[2]);
  if (prefix < 8 || prefix > 32) throw new Error('Floating IP pool prefix must be between /8 and /32');
  const address = ipToInt(match[3] || match[1]);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (address & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  // /31 and /32 pools: every address is usable (point-to-point / host).
  const first = prefix >= 31 ? network : network + 1;
  const last = prefix >= 31 ? broadcast : broadcast - 1;
  return {
    cidr: `${intToIp(network)}/${prefix}`,
    first: intToIp(first),
    last: intToIp(last),
    count: Math.max(0, last - first + 1),
  };
}

export function allocateFloatingIp(poolCidr: string, taken: string[], requested?: string): string {
  const pool = parseFloatingPool(poolCidr);
  const takenSet = new Set((taken || []).map((ip) => String(ip).trim()));
  const first = ipToInt(pool.first);
  const last = ipToInt(pool.last);
  if (requested) {
    const ip = String(requested).trim();
    const value = ipToInt(ip);
    if (value < first || value > last) {
      throw new Error(`${ip} is not in floating pool ${pool.cidr} (usable ${pool.first}–${pool.last})`);
    }
    if (takenSet.has(ip)) throw new Error(`${ip} is already allocated as a floating IP`);
    return ip;
  }
  for (let value = first; value <= last; value += 1) {
    const ip = intToIp(value);
    if (!takenSet.has(ip)) return ip;
  }
  throw new Error(`No free floating IPs left in pool ${pool.cidr} (${pool.count} usable)`);
}

export interface FloatingMapping { floatingIp: string; fixedIp: string; bridge: string }

export function renderFloatingNft(mappings: FloatingMapping[]): string {
  const lines = [
    'table inet nova_fip {',
    '  chain prerouting {',
    '    type nat hook prerouting priority -100; policy accept;',
  ];
  for (const mapping of mappings) {
    ipToInt(mapping.floatingIp);
    ipToInt(mapping.fixedIp);
    if (!/^[A-Za-z0-9_.:-]{1,32}$/.test(mapping.bridge)) throw new Error('Invalid bridge name');
    lines.push(`    ip daddr ${mapping.floatingIp} dnat ip to ${mapping.fixedIp} comment "nova:fip-in"`);
  }
  lines.push(
    '  }',
    '  chain postrouting {',
    '    type nat hook postrouting priority 100; policy accept;',
  );
  for (const mapping of mappings) {
    lines.push(`    oifname != "${mapping.bridge}" ip saddr ${mapping.fixedIp} snat ip to ${mapping.floatingIp} comment "nova:fip-out"`);
  }
  lines.push('  }', '}', '');
  return lines.join('\n');
}

// --- Load balancers (internal TCP + health checks) ------------------------
// An internal load balancer listens on the tenant network's gateway
// address (the bridge address guests already route to) and proxies TCP
// to IPAM-allocated targets on that network, round-robin by default or
// least-connections / source-IP hash / weighted round-robin (per-target
// weight) when configured. The agent owns
// the real proxy + TCP health checks (server/loadBalancer.ts); this core
// only validates the shape and picks targets. No public VIP is claimed:
// a floating IP cannot point at the gateway (it is not an allocation),
// so external exposure stays floating-IP-to-one-fixed-address for now.

export interface LoadBalancerTarget {
  ip: string; port: number; weight: number;
  /** 0 = unlimited (default, incl. old records); else hard cap on
   *  active+pending proxied connections to this target. */
  maxConnections: number;
  /** Draining targets get no new connections; existing ones finish. */
  draining: boolean;
}
export interface LoadBalancerHealthCheck {
  intervalSeconds: number;
  timeoutSeconds: number;
  unhealthyThreshold: number;
  healthyThreshold: number;
}
export type LoadBalancerAlgorithm = 'round_robin' | 'least_connections' | 'source_ip_hash' | 'weighted_round_robin';

export interface LoadBalancerConfig {
  name: string;
  listenerPort: number;
  targets: LoadBalancerTarget[];
  healthCheck: LoadBalancerHealthCheck;
  enabled: boolean;
  algorithm: LoadBalancerAlgorithm;
  /** 0 = disabled (default, incl. old records); else a proxied
   *  connection with no bytes in either direction for this many
   *  seconds is terminated by the proxy. */
  idleTimeoutSeconds: number;
}

export function validateLoadBalancer(input: any): LoadBalancerConfig {
  const name = String(input?.name || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) {
    throw new Error('Load balancer name must be 1-63 chars: letters, digits, dot, dash, underscore');
  }
  const listenerPort = Number(input?.listenerPort);
  if (!Number.isInteger(listenerPort) || listenerPort < 1 || listenerPort > 65535) {
    throw new Error('Load balancer listener port must be between 1 and 65535');
  }
  const rawTargets = input?.targets;
  if (!Array.isArray(rawTargets) || rawTargets.length < 1 || rawTargets.length > 32) {
    throw new Error('Load balancer needs 1-32 targets');
  }
  const seen = new Set<string>();
  const targets = rawTargets.map((raw: any) => {
    const ip = String(raw?.ip || '').trim();
    ipToInt(ip); // throws on malformed
    const port = raw?.port === undefined || raw?.port === null || raw?.port === ''
      ? listenerPort : Number(raw.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Load balancer target port for ${ip} must be between 1 and 65535`);
    }
    const weight = raw?.weight === undefined || raw?.weight === null || raw?.weight === ''
      ? 1 : Number(raw.weight);
    if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
      throw new Error(`Load balancer target weight for ${ip} must be an integer between 1 and 100`);
    }
    const maxConnections = raw?.maxConnections === undefined || raw?.maxConnections === null
      || raw?.maxConnections === '' ? 0 : Number(raw.maxConnections);
    if (!Number.isInteger(maxConnections) || maxConnections < 0 || maxConnections > 10000) {
      throw new Error(`Load balancer target maxConnections for ${ip} must be an integer between 0 (unlimited) and 10000`);
    }
    if (raw?.draining !== undefined && typeof raw.draining !== 'boolean') {
      throw new Error(`Load balancer target draining for ${ip} must be true or false`);
    }
    const draining = raw?.draining === true;
    const key = `${ip}:${port}`;
    if (seen.has(key)) throw new Error(`Duplicate load balancer target ${key}`);
    seen.add(key);
    return { ip, port, weight, maxConnections, draining };
  });
  const hc = input?.healthCheck || {};
  const healthCheck: LoadBalancerHealthCheck = {
    intervalSeconds: hc.intervalSeconds === undefined ? 10 : Number(hc.intervalSeconds),
    timeoutSeconds: hc.timeoutSeconds === undefined ? 3 : Number(hc.timeoutSeconds),
    unhealthyThreshold: hc.unhealthyThreshold === undefined ? 2 : Number(hc.unhealthyThreshold),
    healthyThreshold: hc.healthyThreshold === undefined ? 1 : Number(hc.healthyThreshold),
  };
  if (!Number.isInteger(healthCheck.intervalSeconds)
    || healthCheck.intervalSeconds < 2 || healthCheck.intervalSeconds > 300) {
    throw new Error('Health check interval must be between 2 and 300 seconds');
  }
  if (!Number.isInteger(healthCheck.timeoutSeconds)
    || healthCheck.timeoutSeconds < 1 || healthCheck.timeoutSeconds > 30
    || healthCheck.timeoutSeconds >= healthCheck.intervalSeconds) {
    throw new Error('Health check timeout must be 1-30 seconds and below the interval');
  }
  if (!Number.isInteger(healthCheck.unhealthyThreshold)
    || healthCheck.unhealthyThreshold < 1 || healthCheck.unhealthyThreshold > 10
    || !Number.isInteger(healthCheck.healthyThreshold)
    || healthCheck.healthyThreshold < 1 || healthCheck.healthyThreshold > 10) {
    throw new Error('Health check thresholds must be between 1 and 10');
  }
  const rawAlgorithm = input?.algorithm;
  if (rawAlgorithm !== undefined && rawAlgorithm !== null && rawAlgorithm !== ''
    && rawAlgorithm !== 'round_robin' && rawAlgorithm !== 'least_connections'
    && rawAlgorithm !== 'source_ip_hash' && rawAlgorithm !== 'weighted_round_robin') {
    throw new Error('Load balancer algorithm must be round_robin, least_connections, source_ip_hash or weighted_round_robin');
  }
  const idleTimeoutSeconds = input?.idleTimeoutSeconds === undefined
    || input?.idleTimeoutSeconds === null || input?.idleTimeoutSeconds === ''
    ? 0 : Number(input.idleTimeoutSeconds);
  if (!Number.isInteger(idleTimeoutSeconds)
    || idleTimeoutSeconds < 0 || idleTimeoutSeconds > 86400) {
    throw new Error('Load balancer idleTimeoutSeconds must be an integer between 0 (disabled) and 86400');
  }
  return {
    name,
    listenerPort,
    targets,
    healthCheck,
    idleTimeoutSeconds,
    enabled: input?.enabled === undefined ? true : Boolean(input.enabled),
    algorithm: rawAlgorithm === 'least_connections' || rawAlgorithm === 'source_ip_hash'
      || rawAlgorithm === 'weighted_round_robin'
      ? rawAlgorithm : 'round_robin',
  };
}

export type LoadBalancerTargetHealth = 'unknown' | 'healthy' | 'unhealthy';

/**
 * Round-robin pick: starting at cursor, return the first target that is
 * not known-unhealthy (unknown targets are tried — health checks have
 * not judged them yet, and a connect failure retries the next target),
 * plus the cursor for the next pick. Null when every target is
 * unhealthy or there are no targets.
 */
export function pickLoadBalancerTarget(
  health: LoadBalancerTargetHealth[],
  cursor: number,
): { index: number; nextCursor: number } | null {
  if (!health.length) return null;
  const start = ((Math.floor(cursor) % health.length) + health.length) % health.length;
  for (let offset = 0; offset < health.length; offset += 1) {
    const index = (start + offset) % health.length;
    if (health[index] !== 'unhealthy') {
      return { index, nextCursor: (index + 1) % health.length };
    }
  }
  return null;
}

/**
 * Least-connections pick: among targets that are not known-unhealthy,
 * return the one with the fewest ACTIVE connections right now (real
 * runtime count from the proxy, never a stored guess). Ties break by
 * scanning from cursor, so equal targets still spread round-robin
 * instead of pinning the first target. A missing/invalid active count
 * counts as 0 only for that entry's comparison -- callers pass the
 * proxy's live array, one entry per target. Null when every target is
 * unhealthy or there are no targets.
 */
export function pickLeastConnectionsTarget(
  health: LoadBalancerTargetHealth[],
  activeConnections: number[],
  cursor: number,
): { index: number; nextCursor: number } | null {
  if (!health.length) return null;
  const start = ((Math.floor(cursor) % health.length) + health.length) % health.length;
  let best: number | null = null;
  let bestActive = Number.POSITIVE_INFINITY;
  for (let offset = 0; offset < health.length; offset += 1) {
    const index = (start + offset) % health.length;
    if (health[index] === 'unhealthy') continue;
    const raw = activeConnections[index];
    const active = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
    if (active < bestActive) {
      best = index;
      bestActive = active;
      if (active === 0 && offset === 0) break;
    }
  }
  if (best === null) return null;
  return { index: best, nextCursor: (best + 1) % health.length };
}

/**
 * Source-IP hash pick (sticky sessions): the same client address
 * hashes (FNV-1a over the address string, IPv4-mapped IPv6 prefix
 * stripped so one client cannot land on two targets by address
 * family) to the same starting target every connection, then scans
 * forward past known-unhealthy targets exactly like round-robin.
 * While the target set and health are stable a client stays pinned;
 * when its target is unhealthy it moves to the next healthy one and
 * stays there until health changes again — no session table is kept,
 * so nothing is invented or leaked between restarts. An empty client
 * address hashes as the empty string (still deterministic). Null
 * when every target is unhealthy or there are no targets.
 */
export function pickSourceIpHashTarget(
  health: LoadBalancerTargetHealth[],
  clientIp: string,
): { index: number; nextCursor: number } | null {
  if (!health.length) return null;
  const normalized = String(clientIp || '').trim().toLowerCase()
    .replace(/^::ffff:/, '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const start = hash % health.length;
  for (let offset = 0; offset < health.length; offset += 1) {
    const index = (start + offset) % health.length;
    if (health[index] !== 'unhealthy') {
      return { index, nextCursor: (index + 1) % health.length };
    }
  }
  return null;
}

/**
 * Weighted round-robin pick (smooth, nginx-style): each eligible
 * (not known-unhealthy) target's running score grows by its weight,
 * the highest score wins (ties: lowest index), and the winner's score
 * drops by the total eligible weight. Over a full cycle each target
 * receives connections in exact proportion to its weight, spread
 * smoothly instead of in bursts (weights 3:1 => a a b a, not a a a b).
 * Weights are validated 1-100 at config time; an invalid weight here
 * counts as 1. The caller owns the score array (runtime only, one
 * entry per target, starts at zeros) and stores nextCurrentWeights
 * for the next pick; an unhealthy target's score is left untouched,
 * so it resumes its share when it recovers instead of bursting to
 * catch up. Null when every target is unhealthy or there are none.
 */
export function pickWeightedRoundRobinTarget(
  health: LoadBalancerTargetHealth[],
  weights: number[],
  currentWeights: number[],
): { index: number; nextCursor: number; nextCurrentWeights: number[] } | null {
  if (!health.length) return null;
  const weightOf = (index: number): number => {
    const raw = weights[index];
    return Number.isInteger(raw) && raw >= 1 && raw <= 100 ? raw : 1;
  };
  const next = health.map((_, index) => {
    const raw = currentWeights[index];
    return Number.isFinite(raw) ? raw : 0;
  });
  let total = 0;
  let best: number | null = null;
  for (let index = 0; index < health.length; index += 1) {
    if (health[index] === 'unhealthy') continue;
    const weight = weightOf(index);
    total += weight;
    next[index] += weight;
    if (best === null || next[index] > next[best]) best = index;
  }
  if (best === null) return null;
  next[best] -= total;
  return { index: best, nextCursor: (best + 1) % health.length, nextCurrentWeights: next };
}
