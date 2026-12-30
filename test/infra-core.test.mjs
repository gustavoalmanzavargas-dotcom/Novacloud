import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateIp, cidrsOverlap, evaluateVolumeAttach, ipInCidr, parseCidr,
  parseQmpReply, qmpCommandLine, renderNftables, validateContainerResize,
  validateFirewallRule, validateVmResize,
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
