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
