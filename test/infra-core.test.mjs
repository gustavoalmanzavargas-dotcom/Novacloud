import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateFloatingIp, allocateIp, cidrsOverlap, deriveMac,
  evaluateVolumeAttach, ipInCidr, normalizeMac, parseCidr,
  parseFloatingPool, parseQmpReply, qmpCommandLine,
  renderContainerNetworkUnit, renderDnsmasqConfig, renderFloatingNft,
  renderNftables,
  pickLeastConnectionsTarget, pickLoadBalancerTarget, pickSourceIpHashTarget,
  pickWeightedRoundRobinTarget,
  validateContainerResize, validateDhcpConfig,
  validateFirewallRule, validateLoadBalancer,
  validateVmResize,
} from '../server/infraCore.ts';

test('cidr: parse/normalize/gateway/bounds', () => {
  const p = parseCidr('10.200.20.0/24');
  assert.equal(p.cidr, '10.200.20.0/24');
  assert.equal(p.gateway, '10.200.20.1');
  assert.equal(p.firstUsable, '10.200.20.2');
  assert.equal(p.lastUsable, '10.200.20.254');
  assert.equal(p.broadcast, '10.200.20.255');
  assert.equal(p.usableCount, 253);
  assert.equal(p.normalized, false);
  const host = parseCidr('10.200.20.77/24');
  assert.equal(host.cidr, '10.200.20.0/24');
  assert.equal(host.normalized, true);
  assert.throws(() => parseCidr('10.0.0.0/31'), /\/8 and \/30/);
  assert.throws(() => parseCidr('10.0.0.0'), /Invalid IPv4 CIDR/);
  assert.throws(() => parseCidr('999.0.0.0/24'), /Invalid IPv4/);
  const small = parseCidr('192.168.9.0/30');
  assert.equal(small.usableCount, 1); // .1 gateway, .2 allocatable
});

test('cidr: overlap + membership', () => {
  assert.equal(cidrsOverlap('10.200.20.0/24', '10.200.20.128/25'), true);
  assert.equal(cidrsOverlap('10.200.20.0/24', '10.200.21.0/24'), false);
  assert.equal(cidrsOverlap('10.0.0.0/8', '10.200.20.0/24'), true);
  assert.equal(ipInCidr('10.200.20.9', '10.200.20.0/24'), true);
  assert.equal(ipInCidr('10.200.21.9', '10.200.20.0/24'), false);
});

test('ipam: lowest free, requested, conflicts, exhaustion', () => {
  assert.equal(allocateIp('10.200.20.0/24', []), '10.200.20.2');
  assert.equal(allocateIp('10.200.20.0/24', ['10.200.20.2', '10.200.20.3']), '10.200.20.4');
  assert.equal(allocateIp('10.200.20.0/24', [], '10.200.20.50'), '10.200.20.50');
  assert.throws(() => allocateIp('10.200.20.0/24', ['10.200.20.50'], '10.200.20.50'), /already allocated/);
  assert.throws(() => allocateIp('10.200.20.0/24', [], '10.200.20.1'), /gateway/);
  assert.throws(() => allocateIp('10.200.20.0/24', [], '10.200.21.5'), /not allocatable/);
  assert.equal(allocateIp('192.168.9.0/30', []), '192.168.9.2');
  assert.throws(() => allocateIp('192.168.9.0/30', ['192.168.9.2']), /No free addresses/);
});

test('firewall: validation', () => {
  const rule = validateFirewallRule(
    { direction: 'ingress', protocol: 'tcp', portFrom: 443, cidr: '203.0.113.9/32', action: 'accept' }, 'r1');
  assert.equal(rule.portTo, 443);
  assert.equal(rule.cidr, '203.0.113.9/32');
  const range = validateFirewallRule(
    { direction: 'egress', protocol: 'udp', portFrom: 53, portTo: 54, cidr: '0.0.0.0/0', action: 'drop' }, 'r2');
  assert.equal(range.portTo, 54);
  assert.throws(() => validateFirewallRule({ protocol: 'tcp', portFrom: 90, portTo: 80, cidr: '0.0.0.0/0' }, 'x'), /valid range/);
  assert.throws(() => validateFirewallRule({ protocol: 'icmp', portFrom: 8, cidr: '0.0.0.0/0' }, 'x'), /tcp\/udp/);
  assert.throws(() => validateFirewallRule({ protocol: 'tcp', cidr: 'not-a-cidr' }, 'x'), /peer IPv4 CIDR/);
  assert.throws(() => validateFirewallRule({ direction: 'sideways', cidr: '0.0.0.0/0' }, 'x'), /ingress or egress/);
});

test('firewall: nftables rendering is explicit-rules-only', () => {
  const rules = [
    validateFirewallRule({ id: 'https-in', direction: 'ingress', protocol: 'tcp', portFrom: 443, cidr: '0.0.0.0/0', action: 'accept' }, 'a'),
    validateFirewallRule({ id: 'dns-out', direction: 'egress', protocol: 'udp', portFrom: 53, cidr: '1.1.1.1/32', action: 'accept' }, 'b'),
    validateFirewallRule({ id: 'block', direction: 'ingress', protocol: 'any', cidr: '198.51.100.0/24', action: 'drop' }, 'c'),
  ];
  const text = renderNftables('nvb0123456789', rules);
  assert.match(text, /table inet nova_fw_nvb0123456789/);
  assert.match(text, /policy accept/);
  assert.match(text, /oifname "nvb0123456789" ip saddr 0\.0\.0\.0\/0 meta l4proto tcp tcp dport 443 accept/);
  assert.match(text, /iifname "nvb0123456789" ip daddr 1\.1\.1\.1\/32 meta l4proto udp udp dport 53 accept/);
  assert.match(text, /ip saddr 198\.51\.100\.0\/24 drop/);
  const empty = renderNftables('novabr0', []);
  assert.match(empty, /policy accept/);
  assert.doesNotMatch(empty, /dport/);
  assert.throws(() => renderNftables('bad;bridge', []), /Invalid bridge/);
});

test('resize: vm grow-only disk, bounds; container bounds', () => {
  const cur = { vcpu: 2, memoryMb: 4096, diskGb: 32 };
  assert.deepEqual(validateVmResize(cur, { vcpu: 4, diskGb: 64 }),
    { vcpu: 4, memoryMb: 4096, diskGb: 64, diskGrowGb: 32 });
  assert.throws(() => validateVmResize(cur, { diskGb: 16 }), /only grow/);
  assert.throws(() => validateVmResize(cur, { vcpu: 0 }), /vCPU/);
  assert.throws(() => validateVmResize(cur, { memoryMb: 128 }), /memory/);
  assert.deepEqual(validateContainerResize({ cpuLimit: 1, memoryMb: 1024 }, { memoryMb: 2048 }),
    { cpuLimit: 1, memoryMb: 2048 });
  assert.throws(() => validateContainerResize({ cpuLimit: 1, memoryMb: 1024 }, { cpuLimit: 65 }), /CPU/);
});

test('volume attach rules', () => {
  const base = { volumeAttachedTo: null, vmId: 'vm1', vmRunning: false, alreadyAttachedIds: [], volumeId: 'v1' };
  assert.equal(evaluateVolumeAttach(base).ok, true);
  assert.equal(evaluateVolumeAttach({ ...base, vmRunning: true }).status, 409);
  assert.equal(evaluateVolumeAttach({ ...base, volumeAttachedTo: 'vm2' }).status, 409);
  assert.equal(evaluateVolumeAttach(
    { ...base, volumeAttachedTo: 'vm1', alreadyAttachedIds: ['v1'], vmRunning: true }).ok, true);
});

test('qmp framing: greeting/events skipped, reply + error parsed', () => {
  assert.equal(qmpCommandLine('system_powerdown'), '{"execute":"system_powerdown"}\n');
  const greeting = '{"QMP":{"version":{"qemu":{"micro":0,"minor":2,"major":8}},"capabilities":[]}}\n';
  assert.equal(parseQmpReply(greeting).done, false);
  const ok = parseQmpReply(`${greeting}{"event":"SHUTDOWN","data":{}}\n{"return":{}}\n`);
  assert.deepEqual([ok.done, ok.ok], [true, true]);
  const err = parseQmpReply('{"error":{"class":"GenericError","desc":"nope"}}\n');
  assert.deepEqual([err.done, err.ok, err.error], [true, false, 'nope']);
  assert.equal(parseQmpReply('{"return":{}').done, false); // partial line held
});

test('dhcp: config validation + mac normalization', () => {
  assert.equal(normalizeMac('52-54-00-AA-BB-CC'), '52:54:00:aa:bb:cc');
  assert.throws(() => normalizeMac('not-a-mac'), /Invalid MAC/);
  assert.throws(() => normalizeMac('ff:ff:ff:ff:ff:ff'), /Invalid MAC/);
  const cfg = validateDhcpConfig({ enabled: true, dnsServers: ['1.1.1.1', '1.1.1.1'] });
  assert.deepEqual(cfg, { enabled: true, leaseSeconds: 86400, dnsServers: ['1.1.1.1'] });
  assert.throws(() => validateDhcpConfig({ leaseSeconds: 60 }), /lease/);
  assert.throws(() => validateDhcpConfig({ dnsServers: ['999.1.1.1'] }), /Invalid IPv4/);
});

test('dhcp: dnsmasq render is static-reservation only', () => {
  const text = renderDnsmasqConfig({
    bridge: 'nvb0123456789', cidr: '10.200.20.0/24', gateway: '10.200.20.1',
    config: { enabled: true, leaseSeconds: 3600, dnsServers: ['10.200.20.1'] },
    reservations: [{ mac: '52:54:00:aa:bb:cc', ip: '10.200.20.2', label: 'Web VM!' }],
    leaseFile: '/var/lib/novacloud-agent/dhcp-x.leases',
  });
  assert.match(text, /interface=nvb0123456789/);
  assert.match(text, /dhcp-range=10\.200\.20\.0,static,255\.255\.255\.0,3600s/);
  assert.match(text, /dhcp-option=option:router,10\.200\.20\.1/);
  assert.match(text, /dhcp-host=52:54:00:aa:bb:cc,10\.200\.20\.2,web-vm,3600s/);
  assert.doesNotMatch(text, /dhcp-range=10\.200\.20\.2,/); // no dynamic pool
  assert.throws(() => renderDnsmasqConfig({
    bridge: 'nvb0', cidr: '10.200.20.0/24', gateway: '10.200.20.1',
    config: { enabled: true, leaseSeconds: 3600, dnsServers: [] },
    reservations: [{ mac: '52:54:00:aa:bb:cc', ip: '10.200.21.2', label: 'x' }],
    leaseFile: '/tmp/x.leases',
  }), /outside/);
});

test('floating: pool parse + allocation', () => {
  assert.deepEqual(parseFloatingPool('203.0.113.16/28'),
    { cidr: '203.0.113.16/28', first: '203.0.113.17', last: '203.0.113.30', count: 14 });
  assert.deepEqual(parseFloatingPool('203.0.113.9'),
    { cidr: '203.0.113.9/32', first: '203.0.113.9', last: '203.0.113.9', count: 1 });
  assert.equal(allocateFloatingIp('203.0.113.16/28', ['203.0.113.17']), '203.0.113.18');
  assert.equal(allocateFloatingIp('203.0.113.16/28', [], '203.0.113.20'), '203.0.113.20');
  assert.throws(() => allocateFloatingIp('203.0.113.16/28', [], '203.0.113.16'), /not in floating pool/);
  assert.throws(() => allocateFloatingIp('203.0.113.9', ['203.0.113.9']), /No free floating/);
  assert.throws(() => parseFloatingPool('pool'), /pool must be/);
});

test('floating: nft DNAT/SNAT rendering', () => {
  const text = renderFloatingNft([
    { floatingIp: '203.0.113.17', fixedIp: '10.200.20.2', bridge: 'nvb0123456789' },
  ]);
  assert.match(text, /table inet nova_fip/);
  assert.match(text, /ip daddr 203\.0\.113\.17 dnat ip to 10\.200\.20\.2/);
  assert.match(text, /oifname != "nvb0123456789" ip saddr 10\.200\.20\.2 snat ip to 203\.0\.113\.17/);
  assert.throws(() => renderFloatingNft([
    { floatingIp: 'bad', fixedIp: '10.0.0.2', bridge: 'nvb0' },
  ]), /Invalid IPv4/);
});

test('container mac: deterministic derivation + networkd unit', () => {
  const a = deriveMac('3f8a1c2e-1111-4000-8000-000000000001');
  assert.match(a, /^52:54:00:[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}$/);
  assert.equal(deriveMac('3f8a1c2e-1111-4000-8000-000000000001'), a); // stable across restarts
  assert.notEqual(deriveMac('3f8a1c2e-1111-4000-8000-000000000002'), a);
  assert.equal(normalizeMac(a), a); // unicast, locally administered
  assert.throws(() => deriveMac(''), /seed/);
  assert.throws(() => normalizeMac('01:00:5e:00:00:01'), /multicast/);
  const unit = renderContainerNetworkUnit({ mac: a });
  assert.match(unit, /\[Match\]\nName=host0/);
  assert.match(unit, new RegExp(`MACAddress=${a}`));
  assert.match(unit, /DHCP=ipv4/);
  assert.throws(() => renderContainerNetworkUnit({ mac: 'nope' }), /Invalid MAC/);
  assert.throws(() => renderContainerNetworkUnit({ mac: a, interfaceName: 'a b' }), /interface/);
  // The derived MAC flows into a real dnsmasq reservation line.
  const conf = renderDnsmasqConfig({
    bridge: 'nvb0123456789', cidr: '10.200.20.0/24', gateway: '10.200.20.1',
    config: { enabled: true, leaseSeconds: 3600, dnsServers: [] },
    reservations: [{ mac: a, ip: '10.200.20.5', label: 'ct-web' }],
    leaseFile: '/tmp/x.leases',
  });
  assert.match(conf, new RegExp(`dhcp-host=${a},10\\.200\\.20\\.5,ct-web,3600s`));
});

test('load balancer: validation defaults and refusals', () => {
  const config = validateLoadBalancer({
    name: 'web-1', listenerPort: 8080,
    targets: [{ ip: '10.200.20.10' }, { ip: '10.200.20.11', port: 80 }],
  });
  assert.equal(config.targets[0].port, 8080); // defaults to listener port
  assert.equal(config.enabled, true);
  assert.equal(config.algorithm, 'round_robin'); // default, incl. old records
  assert.deepEqual(config.targets.map((t) => [t.maxConnections, t.draining]),
    [[0, false], [0, false]]); // old records: unlimited, not draining
  const capped = validateLoadBalancer({
    name: 'web', listenerPort: 80,
    targets: [{ ip: '10.0.0.2', maxConnections: 5, draining: true }],
  });
  assert.deepEqual([capped.targets[0].maxConnections, capped.targets[0].draining], [5, true]);
  for (const maxConnections of [-1, 10001, 1.5, 'many']) {
    assert.throws(() => validateLoadBalancer({
      name: 'web', listenerPort: 80, targets: [{ ip: '10.0.0.2', maxConnections }],
    }), /maxConnections .* between 0/);
  }
  assert.throws(() => validateLoadBalancer({
    name: 'web', listenerPort: 80, targets: [{ ip: '10.0.0.2', draining: 'yes' }],
  }), /draining .* true or false/);
  assert.deepEqual(config.healthCheck, {
    intervalSeconds: 10, timeoutSeconds: 3, unhealthyThreshold: 2, healthyThreshold: 1,
  });
  assert.throws(() => validateLoadBalancer({ name: 'bad name!', listenerPort: 80, targets: [{ ip: '10.0.0.2' }] }), /name/);
  assert.throws(() => validateLoadBalancer({ name: 'web', listenerPort: 0, targets: [{ ip: '10.0.0.2' }] }), /listener port/);
  assert.throws(() => validateLoadBalancer({ name: 'web', listenerPort: 80, targets: [] }), /1-32 targets/);
  assert.throws(() => validateLoadBalancer({
    name: 'web', listenerPort: 80,
    targets: [{ ip: '10.0.0.2', port: 80 }, { ip: '10.0.0.2', port: 80 }],
  }), /Duplicate/);
  assert.throws(() => validateLoadBalancer({
    name: 'web', listenerPort: 80, targets: [{ ip: 'not-an-ip' }],
  }), /Invalid IPv4/);
  assert.throws(() => validateLoadBalancer({
    name: 'web', listenerPort: 80, targets: [{ ip: '10.0.0.2' }],
    healthCheck: { intervalSeconds: 5, timeoutSeconds: 5 },
  }), /below the interval/);
});

test('load balancer: round-robin pick skips unhealthy, null when all down', () => {
  assert.deepEqual(pickLoadBalancerTarget(['healthy', 'healthy'], 0), { index: 0, nextCursor: 1 });
  assert.deepEqual(pickLoadBalancerTarget(['healthy', 'healthy'], 1), { index: 1, nextCursor: 0 });
  assert.deepEqual(pickLoadBalancerTarget(['unhealthy', 'healthy'], 0), { index: 1, nextCursor: 0 });
  assert.deepEqual(pickLoadBalancerTarget(['unknown', 'unhealthy'], 0), { index: 0, nextCursor: 1 });
  assert.equal(pickLoadBalancerTarget(['unhealthy', 'unhealthy'], 0), null);
  assert.equal(pickLoadBalancerTarget([], 0), null);
});

test('load balancer: least-connections pick, validation, unhealthy skipped', () => {
  const config = validateLoadBalancer({
    name: 'web', listenerPort: 80, algorithm: 'least_connections',
    targets: [{ ip: '10.0.0.2' }, { ip: '10.0.0.3' }],
  });
  assert.equal(config.algorithm, 'least_connections');
  assert.throws(() => validateLoadBalancer({
    name: 'web', listenerPort: 80, algorithm: 'sticky',
    targets: [{ ip: '10.0.0.2' }],
  }), /algorithm must be round_robin, least_connections, source_ip_hash or weighted_round_robin/);
  // Fewest active wins regardless of cursor.
  assert.deepEqual(
    pickLeastConnectionsTarget(['healthy', 'healthy'], [3, 1], 0),
    { index: 1, nextCursor: 0 });
  assert.deepEqual(
    pickLeastConnectionsTarget(['healthy', 'healthy'], [0, 2], 1),
    { index: 0, nextCursor: 1 });
  // Ties scan from the cursor, so equal targets spread.
  assert.deepEqual(
    pickLeastConnectionsTarget(['healthy', 'healthy'], [1, 1], 0),
    { index: 0, nextCursor: 1 });
  assert.deepEqual(
    pickLeastConnectionsTarget(['healthy', 'healthy'], [1, 1], 1),
    { index: 1, nextCursor: 0 });
  // Unhealthy never wins, even idle; unknown is tried.
  assert.deepEqual(
    pickLeastConnectionsTarget(['unhealthy', 'unknown'], [0, 9], 0),
    { index: 1, nextCursor: 0 });
  assert.equal(pickLeastConnectionsTarget(['unhealthy'], [0], 0), null);
  assert.equal(pickLeastConnectionsTarget([], [], 0), null);
});

test('load balancer: source-ip hash is sticky, skips unhealthy, validates', () => {
  const config = validateLoadBalancer({
    name: 'web', listenerPort: 80, algorithm: 'source_ip_hash',
    targets: [{ ip: '10.0.0.2' }, { ip: '10.0.0.3' }, { ip: '10.0.0.4' }],
  });
  assert.equal(config.algorithm, 'source_ip_hash');
  const health = ['healthy', 'healthy', 'healthy'];
  // Same client, same target, every time.
  const first = pickSourceIpHashTarget(health, '10.200.20.50');
  for (let i = 0; i < 20; i += 1) {
    assert.deepEqual(pickSourceIpHashTarget(health, '10.200.20.50'), first);
  }
  // IPv4-mapped IPv6 form of the same client lands on the same target.
  assert.deepEqual(pickSourceIpHashTarget(health, '::ffff:10.200.20.50'), first);
  // Different clients spread over more than one target.
  const seen = new Set();
  for (let i = 2; i < 60; i += 1) {
    seen.add(pickSourceIpHashTarget(health, `10.200.20.${i}`).index);
  }
  assert.ok(seen.size >= 2, `spread: ${[...seen]}`);
  // Pinned target unhealthy: moves to the next healthy, deterministically.
  const down = health.map((h, i) => (i === first.index ? 'unhealthy' : h));
  const moved = pickSourceIpHashTarget(down, '10.200.20.50');
  assert.notEqual(moved.index, first.index);
  assert.deepEqual(pickSourceIpHashTarget(down, '10.200.20.50'), moved);
  assert.equal(pickSourceIpHashTarget(['unhealthy'], '10.0.0.9'), null);
  assert.equal(pickSourceIpHashTarget([], '10.0.0.9'), null);
});

test('load balancer: weighted round-robin smooth proportion, validation', () => {
  const config = validateLoadBalancer({
    name: 'web', listenerPort: 80, algorithm: 'weighted_round_robin',
    targets: [{ ip: '10.0.0.2', weight: 3 }, { ip: '10.0.0.3' }],
  });
  assert.equal(config.algorithm, 'weighted_round_robin');
  assert.deepEqual(config.targets.map((t) => t.weight), [3, 1]); // omitted = 1
  for (const weight of [0, 101, 1.5, 'heavy']) {
    assert.throws(() => validateLoadBalancer({
      name: 'web', listenerPort: 80,
      targets: [{ ip: '10.0.0.2', weight }],
    }), /weight .* between 1 and 100/);
  }
  // Smooth 3:1 — a a b a repeating, exact proportion, no burst.
  let current = [0, 0];
  const picks = [];
  for (let i = 0; i < 8; i += 1) {
    const pick = pickWeightedRoundRobinTarget(['healthy', 'healthy'], [3, 1], current);
    picks.push(pick.index);
    current = pick.nextCurrentWeights;
  }
  assert.deepEqual(picks, [0, 0, 1, 0, 0, 0, 1, 0]);
  assert.deepEqual(current, [0, 0]); // full cycles return to zero
  // Equal weights alternate like plain round-robin.
  current = [0, 0];
  const equal = [];
  for (let i = 0; i < 4; i += 1) {
    const pick = pickWeightedRoundRobinTarget(['healthy', 'healthy'], [1, 1], current);
    equal.push(pick.index);
    current = pick.nextCurrentWeights;
  }
  assert.deepEqual(equal, [0, 1, 0, 1]);
  // Unhealthy target never wins and its score is untouched, so it
  // resumes its share on recovery instead of bursting to catch up.
  const skipped = pickWeightedRoundRobinTarget(['unhealthy', 'healthy'], [100, 1], [7, 0]);
  assert.equal(skipped.index, 1);
  assert.equal(skipped.nextCurrentWeights[0], 7);
  assert.equal(pickWeightedRoundRobinTarget(['unhealthy'], [5], [0]), null);
  assert.equal(pickWeightedRoundRobinTarget([], [], []), null);
  // Invalid stored weight counts as 1, never throws.
  assert.equal(pickWeightedRoundRobinTarget(['healthy'], [0], [0]).index, 0);
});
