import express from 'express';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn, spawnSync } from 'child_process';
import http from 'http';
import https from 'https';
import net from 'net';
import {
  allocateFloatingIp, allocateIp, cidrsOverlap, deriveMac,
  evaluateVolumeAttach, normalizeMac, parseCidr, parseFloatingPool,
  parseQmpReply, renderContainerNetworkUnit,
  qmpCapabilitiesLine, qmpCommandLine, renderDnsmasqConfig,
  renderFloatingNft, renderNftables, validateContainerResize,
  validateDhcpConfig, validateFirewallRule, validateLoadBalancer,
  validateVmResize,
  type DhcpConfig, type FirewallRule, type LoadBalancerConfig,
} from './infraCore';
import { startLoadBalancer, type RunningLoadBalancer } from './loadBalancer';

type IpAllocation = {
  ip: string;
  ownerType: 'vm' | 'container' | 'manual';
  ownerId: string;
  label: string;
  mac?: string; // known MAC => DHCP reservation; absent => reservation only
  createdAt: string;
};

type FloatingIp = {
  id: string;
  address: string;
  poolCidr: string;
  label: string;
  status: 'allocated' | 'associated';
  networkId?: string;
  fixedIp?: string;
  applied?: { applied: boolean; detail: string; at: string };
  createdAt: string;
  updatedAt: string;
};

type NovaLoadBalancer = LoadBalancerConfig & {
  id: string;
  networkId: string;
  listenAddress: string; // tenant gateway the proxy binds (internal LB)
  applied?: { applied: boolean; detail: string; at: string };
  createdAt: string;
  updatedAt: string;
};

type NovaNetwork = {
  id: string;
  name: string;
  cidr: string;
  gateway: string;
  bridge: string;
  mode: 'bridge' | 'user';
  nat: boolean;
  allocations?: IpAllocation[];
  firewallRules?: FirewallRule[];
  firewallApplied?: { applied: boolean; detail: string; at: string };
  dhcp?: DhcpConfig & {
    applied?: { applied: boolean; detail: string; at: string; reservations: number; withoutMac: number };
  };
  createdAt: string;
  updatedAt: string;
};

type NovaApplication = {
  id: string;
  name: string;
  sourceType: 'git';
  repoUrl: string;
  branch: string;
  buildCommand: string;
  startCommand: string;
  outputDir: string;
  env: Record<string, string>;
  port: number;
  domain: string;
  workDir: string;
  unit: string;
  status: 'Running' | 'Stopped' | 'Failed' | 'Deploying';
  createdAt: string;
  updatedAt: string;
};

type NovaContainer = {
  id: string;
  name: string;
  base: 'debian-13';
  rootfs: string;
  machine: string;
  unit: string;
  cpuLimit: number;
  memoryMb: number;
  networkMode: 'private' | 'bridge';
  bridge?: string;
  networkId?: string;
  ipAddress?: string;
  mac?: string; // derived at creation (bridge mode) => DHCP reservation
  status: 'Running' | 'Stopped' | 'Failed' | 'Creating';
  createdAt: string;
  updatedAt: string;
};

type NovaVolume = {
  id: string;
  name: string;
  sizeGb: number;
  path: string;
  format: 'qcow2';
  status: 'Available' | 'In-Use';
  attachedTo: string | null;
  createdAt: string;
  updatedAt: string;
};

type InstanceState = {
  id: string;
  name: string;
  status: 'Running' | 'Stopped' | 'Failed';
  vcpu: number;
  memoryMb: number;
  diskGb: number;
  diskPath: string;
  imagePath?: string;
  bridge: string;
  tap: string;
  mac: string;
  pidFile: string;
  qmpSocket: string;
  networkMode: 'bridge' | 'user';
  acceleration: 'kvm' | 'tcg';
  bootMode: 'image' | 'blank';
  imageId?: string;
  networkId?: string;
  ipAddress?: string;
  attachedVolumeIds?: string[];
  vncDisplay: number;
  vncPort: number;
  createdAt: string;
  updatedAt: string;
};

const app = express();
app.use(express.json({ limit: '4mb' }));

const port = Number(process.env.NOVA_AGENT_PORT || 9443);
const bind = process.env.NOVA_AGENT_BIND || '127.0.0.1';
const token = String(process.env.NOVA_AGENT_TOKEN || '');
const stateDir = process.env.NOVA_AGENT_STATE_DIR || '/var/lib/novacloud-agent';
const instancesDir = path.join(stateDir, 'instances');
const imagesDir = path.join(stateDir, 'images');
const disksDir = path.join(stateDir, 'disks');
const networksDir = path.join(stateDir, 'networks');
const volumesDir = path.join(stateDir, 'volumes');
const appsDir = path.join(stateDir, 'apps');
const appSourcesDir = path.join(stateDir, 'app-sources');
const containersDir = path.join(stateDir, 'containers');
const floatingDir = path.join(stateDir, 'floating-ips');
const loadBalancersDir = path.join(stateDir, 'load-balancers');
const containerRootsDir = path.join(stateDir, 'container-roots');
const runDir = process.env.NOVA_AGENT_RUN_DIR || '/run/novacloud-agent';
const defaultBridge = process.env.NOVA_AGENT_BRIDGE || 'novabr0';

for (const dir of [stateDir, instancesDir, imagesDir, disksDir, networksDir, volumesDir, appsDir, appSourcesDir, containersDir, floatingDir, loadBalancersDir, containerRootsDir, runDir]) fs.mkdirSync(dir, { recursive: true });

function requireToken(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!token || req.headers.authorization !== `Bearer ${token}`) {
    return res.status(401).json({ error: 'Nova Agent authentication failed' });
  }
  next();
}
app.use('/v1', requireToken);

function commandExists(name: string) {
  return spawnSync('sh', ['-lc', `command -v ${name}`], { stdio: 'ignore' }).status === 0;
}

function run(command: string, args: string[], timeout = 30000) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `${command} failed`).trim());
  return (result.stdout || '').trim();
}

function safeId(value: string) {
  if (!/^[a-f0-9-]{36}$/.test(value)) throw new Error('Invalid instance identifier');
  return value;
}

function safeFilename(value: string) {
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(value)) throw new Error('Invalid filename');
  return value;
}

function jsonFile(dir: string, id: string) {
  return path.join(dir, `${safeId(id)}.json`);
}

function saveJson(target: string, value: unknown) {
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, target);
}

function readJson<T>(target: string): T {
  return JSON.parse(fs.readFileSync(target, 'utf8')) as T;
}

function listJson<T>(dir: string): T[] {
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      try { return readJson<T>(path.join(dir, name)); } catch { return null; }
    })
    .filter(Boolean) as T[];
}

function ensureNatRule(cidr: string) {
  if (!commandExists('nft')) return;
  const uplink = spawnSync('sh', ['-lc', "ip route | awk '/default/ {print $5; exit}'"], { encoding: 'utf8' }).stdout.trim();
  if (!uplink) return;
  spawnSync('nft', ['list', 'table', 'ip', 'nova_nat'], { stdio: 'ignore' }).status === 0 ||
    spawnSync('nft', ['add', 'table', 'ip', 'nova_nat'], { stdio: 'ignore' });
  spawnSync('nft', ['list', 'chain', 'ip', 'nova_nat', 'postrouting'], { stdio: 'ignore' }).status === 0 ||
    spawnSync('nft', ['add', 'chain', 'ip', 'nova_nat', 'postrouting', '{', 'type', 'nat', 'hook', 'postrouting', 'priority', '100', ';', 'policy', 'accept', ';', '}'], { stdio: 'ignore' });
  const listed = spawnSync('nft', ['list', 'chain', 'ip', 'nova_nat', 'postrouting'], { encoding: 'utf8' }).stdout || '';
  if (!listed.includes(cidr)) {
    run('nft', ['add', 'rule', 'ip', 'nova_nat', 'postrouting', 'ip', 'saddr', cidr, 'oifname', uplink, 'masquerade']);
  }
}

function instanceFile(id: string) {
  return path.join(instancesDir, `${safeId(id)}.json`);
}

function readInstance(id: string): InstanceState {
  return JSON.parse(fs.readFileSync(instanceFile(id), 'utf8'));
}

function saveInstance(instance: InstanceState) {
  instance.updatedAt = new Date().toISOString();
  const target = instanceFile(instance.id);
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(instance, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, target);
}

function pidFor(instance: InstanceState) {
  try {
    const pid = Number(fs.readFileSync(instance.pidFile, 'utf8').trim());
    if (pid > 1) {
      process.kill(pid, 0);
      return pid;
    }
  } catch {}
  return null;
}

function currentState(instance: InstanceState): InstanceState {
  const running = Boolean(pidFor(instance));
  return { ...instance, status: running ? 'Running' : 'Stopped' };
}

function listInstances() {
  return fs.readdirSync(instancesDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      try { return currentState(JSON.parse(fs.readFileSync(path.join(instancesDir, name), 'utf8'))); }
      catch { return null; }
    })
    .filter(Boolean) as InstanceState[];
}

function ensureTap(instance: InstanceState) {
  const existing = spawnSync('ip', ['link', 'show', instance.tap], { stdio: 'ignore' }).status === 0;
  if (!existing) run('ip', ['tuntap', 'add', 'dev', instance.tap, 'mode', 'tap']);
  run('ip', ['link', 'set', instance.tap, 'master', instance.bridge]);
  run('ip', ['link', 'set', instance.tap, 'up']);
}

function destroyTap(instance: InstanceState) {
  spawnSync('ip', ['link', 'del', instance.tap], { stdio: 'ignore' });
}

function canUseKvm() {
  return fs.existsSync('/dev/kvm') && commandExists('qemu-system-x86_64');
}

function canUseTapBridge(bridge: string) {
  if (!commandExists('ip') || bridge === 'user') return false;
  if (spawnSync('ip', ['link', 'show', bridge], { stdio: 'ignore' }).status !== 0) return false;
  if (!fs.existsSync('/dev/net/tun')) return false;
  const probe = `nvprobe${process.pid}`;
  const result = spawnSync('ip', ['tuntap', 'add', 'dev', probe, 'mode', 'tap'], { stdio: 'ignore' });
  if (result.status !== 0) return false;
  spawnSync('ip', ['link', 'del', probe], { stdio: 'ignore' });
  return true;
}

function nextVncDisplay() {
  const used = new Set(listInstances().map((item) => Number(item.vncDisplay || 0)).filter(Boolean));
  for (let display = 1; display <= 99; display += 1) {
    if (!used.has(display)) return display;
  }
  throw new Error('No Nova VNC console displays are available');
}

function writeNoVncTokens() {
  const tokenFile = path.join(stateDir, 'novnc.tokens');
  const lines = listInstances()
    .filter((item) => Number(item.vncPort || 0) > 0)
    .map((item) => `${item.id}: 127.0.0.1:${item.vncPort}`);
  fs.writeFileSync(tokenFile, lines.length ? lines.join('\n') + '\n' : '', { mode: 0o600 });
}

function startInstance(instance: InstanceState) {
  if (pidFor(instance)) return currentState(instance);
  if (!instance.vncDisplay || !instance.vncPort) {
    instance.vncDisplay = nextVncDisplay();
    instance.vncPort = 5900 + instance.vncDisplay;
    saveInstance(instance);
    writeNoVncTokens();
  }
  if (!commandExists('qemu-system-x86_64')) throw new Error('QEMU is not installed on this Nova host');

  const acceleration: 'kvm' | 'tcg' = canUseKvm() ? 'kvm' : 'tcg';
  const requestedBridge = instance.bridge || defaultBridge;
  const useBridge = canUseTapBridge(requestedBridge);
  const networkMode: 'bridge' | 'user' = useBridge ? 'bridge' : 'user';

  if (useBridge) ensureTap(instance);

  const args = [
    '-daemonize',
    '-pidfile', instance.pidFile,
    '-qmp', `unix:${instance.qmpSocket},server=on,wait=off`,
    '-name', instance.name,
    '-machine', acceleration === 'kvm' ? 'q35,accel=kvm' : 'q35,accel=tcg',
    '-cpu', acceleration === 'kvm' ? 'host' : 'max',
    '-smp', String(instance.vcpu),
    '-m', String(instance.memoryMb),
    '-drive', `file=${instance.diskPath},if=virtio,format=qcow2,cache=none`,
    '-display', 'none',
    '-serial', 'none',
    '-nodefaults',
    '-device', 'virtio-vga',
    '-device', 'qemu-xhci',
    '-device', 'usb-kbd',
    '-device', 'usb-tablet',
    '-vnc', `127.0.0.1:${instance.vncDisplay}`,
    '-no-reboot',
  ];

  if (networkMode === 'bridge') {
    args.push(
      '-netdev', `tap,id=net0,ifname=${instance.tap},script=no,downscript=no`,
      '-device', `virtio-net-pci,netdev=net0,mac=${instance.mac}`,
    );
  } else {
    args.push(
      '-netdev', 'user,id=net0,ipv6=off',
      '-device', `virtio-net-pci,netdev=net0,mac=${instance.mac}`,
    );
  }

  for (const volumeId of instance.attachedVolumeIds || []) {
    try {
      const volume = readJson<NovaVolume>(jsonFile(volumesDir, volumeId));
      if (fs.existsSync(volume.path)) {
        args.push('-drive', `file=${volume.path},if=virtio,format=qcow2,cache=none`);
      }
    } catch { /* missing volume record: boot disk still starts; attach state stays visible via API */ }
  }

  if (instance.imagePath && fs.existsSync(instance.imagePath) && /\.iso$/i.test(instance.imagePath)) {
    args.push('-drive', `file=${instance.imagePath},media=cdrom,readonly=on`, '-boot', 'order=d');
  }

  try {
    run('qemu-system-x86_64', args, 30000);
  } catch (error) {
    if (useBridge) destroyTap(instance);
    throw error;
  }

  spawnSync('sleep', ['0.25']);
  const startedPid = pidFor(instance);
  if (!startedPid) {
    instance.status = 'Failed';
    instance.networkMode = networkMode;
    instance.acceleration = acceleration;
    saveInstance(instance);
    if (useBridge) destroyTap(instance);
    throw new Error('QEMU exited before the VM reached running state. Check the selected boot image and VM configuration.');
  }

  instance.status = 'Running';
  instance.networkMode = networkMode;
  instance.acceleration = acceleration;
  saveInstance(instance);
  writeNoVncTokens();
  return currentState(instance);
}

function stopInstance(instance: InstanceState) {
  const pid = pidFor(instance);
  if (pid) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
    const until = Date.now() + 15000;
    while (Date.now() < until) {
      try { process.kill(pid, 0); } catch { break; }
      spawnSync('sleep', ['0.2']);
    }
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  if (instance.networkMode === 'bridge') destroyTap(instance);
  try { fs.unlinkSync(instance.pidFile); } catch {}
  try { fs.unlinkSync(instance.qmpSocket); } catch {}
  instance.status = 'Stopped';
  saveInstance(instance);
  return currentState(instance);
}

function qmpCommand(instance: InstanceState, command: 'system_powerdown' | 'system_reset'): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(instance.qmpSocket);
    let buffer = '';
    let stage: 'greeting' | 'capabilities' | 'command' = 'greeting';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('QMP timed out')); }, 5000);
    const fail = (error: Error) => { clearTimeout(timer); socket.destroy(); reject(error); };
    socket.on('error', fail);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (stage === 'greeting') {
        if (!buffer.includes('\n')) return;
        buffer = buffer.slice(buffer.indexOf('\n') + 1);
        stage = 'capabilities';
        socket.write(qmpCapabilitiesLine());
        return;
      }
      const reply = parseQmpReply(buffer);
      if (!reply.done) return;
      buffer = reply.rest;
      if (!reply.ok) return fail(new Error(reply.error || 'QMP command failed'));
      if (stage === 'capabilities') {
        stage = 'command';
        socket.write(qmpCommandLine(command));
        return;
      }
      clearTimeout(timer);
      socket.end();
      resolve();
    });
  });
}

async function gracefulShutdownInstance(instance: InstanceState) {
  const pid = pidFor(instance);
  if (!pid) return { ...stopInstance(instance), shutdownMode: 'already-stopped' as const };
  try {
    await qmpCommand(instance, 'system_powerdown');
  } catch {
    return { ...stopInstance(instance), shutdownMode: 'forced-no-qmp' as const };
  }
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    if (!pidFor(instance)) break;
    spawnSync('sleep', ['0.25']);
  }
  if (pidFor(instance)) {
    return { ...stopInstance(instance), shutdownMode: 'forced-after-powerdown-timeout' as const };
  }
  if (instance.networkMode === 'bridge') destroyTap(instance);
  try { fs.unlinkSync(instance.pidFile); } catch {}
  try { fs.unlinkSync(instance.qmpSocket); } catch {}
  instance.status = 'Stopped';
  saveInstance(instance);
  return { ...currentState(instance), shutdownMode: 'guest-powerdown' as const };
}

type NovaBlockDevice = {
  name: string;
  path: string;
  type: string;
  sizeBytes: number;
  model: string;
  serial: string;
  transport: string;
  rotational: boolean | null;
  filesystem: string;
  fsLabel: string;
  mountpoints: string[];
  readOnly: boolean;
  parent: string;
  children: NovaBlockDevice[];
};

function discoverBlockDevices(): NovaBlockDevice[] {
  if (!commandExists('lsblk')) return [];
  const output = spawnSync('lsblk', [
    '--json',
    '--bytes',
    '--output', 'NAME,PATH,TYPE,SIZE,MODEL,SERIAL,TRAN,ROTA,FSTYPE,LABEL,MOUNTPOINTS,RO,PKNAME',
  ], { encoding: 'utf8', timeout: 10000 });
  if (output.error || output.status !== 0) return [];
  try {
    const parsed = JSON.parse(output.stdout || '{"blockdevices":[]}');
    const normalize = (item: any): NovaBlockDevice => ({
      name: String(item.name || ''),
      path: String(item.path || ''),
      type: String(item.type || ''),
      sizeBytes: Number(item.size || 0),
      model: String(item.model || '').trim(),
      serial: String(item.serial || '').trim(),
      transport: String(item.tran || '').trim(),
      rotational: item.rota === null || item.rota === undefined ? null : Boolean(Number(item.rota)),
      filesystem: String(item.fstype || ''),
      fsLabel: String(item.label || ''),
      mountpoints: Array.isArray(item.mountpoints) ? item.mountpoints.filter(Boolean).map(String) : [],
      readOnly: Boolean(Number(item.ro || 0)),
      parent: String(item.pkname || ''),
      children: Array.isArray(item.children) ? item.children.map(normalize) : [],
    });
    return Array.isArray(parsed.blockdevices) ? parsed.blockdevices.map(normalize) : [];
  } catch {
    return [];
  }
}

function storageMounts() {
  const output = spawnSync('findmnt', ['--json', '--bytes', '--output', 'SOURCE,TARGET,FSTYPE,SIZE,USED,AVAIL,USE%'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  if (output.error || output.status !== 0) return [];
  try {
    const parsed = JSON.parse(output.stdout || '{"filesystems":[]}');
    return Array.isArray(parsed.filesystems) ? parsed.filesystems : [];
  } catch {
    return [];
  }
}

function hostFacts() {
  const cpus = os.cpus();
  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();
  const stat = fs.statfsSync(stateDir);
  const interfaces = Object.entries(os.networkInterfaces()).flatMap(([name, values]) =>
    (values || []).filter((entry) => entry.family === 'IPv4').map((entry) => ({
      name, address: entry.address, cidr: entry.cidr, internal: entry.internal,
    }))
  );
  return {
    id: crypto.createHash('sha256').update(os.hostname()).digest('hex').slice(0, 24),
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    architecture: os.arch(),
    cpuModel: cpus[0]?.model || 'Unknown',
    cpuCount: cpus.length,
    loadAverage: os.loadavg(),
    uptimeSeconds: os.uptime(),
    memory: {
      totalBytes: totalMemory,
      freeBytes: freeMemory,
      usedBytes: totalMemory - freeMemory,
    },
    storage: {
      path: stateDir,
      totalBytes: stat.blocks * stat.bsize,
      freeBytes: stat.bavail * stat.bsize,
      usedBytes: (stat.blocks - stat.bfree) * stat.bsize,
      devices: discoverBlockDevices(),
      mounts: storageMounts(),
    },
    capabilities: {
      kvm: fs.existsSync('/dev/kvm'),
      qemu: commandExists('qemu-system-x86_64'),
      qemuImg: commandExists('qemu-img'),
      acceleration: canUseKvm() ? 'kvm' : (commandExists('qemu-system-x86_64') ? 'tcg' : 'none'),
      userNetworking: commandExists('qemu-system-x86_64'),
      tapNetworking: canUseTapBridge(defaultBridge),
      dhcpServer: commandExists('dnsmasq'),
      floatingIpNat: commandExists('nft'),
      loadBalancer: true, // agent TCP proxy; binds the tenant gateway
      nftables: commandExists('nft'),
      iproute2: commandExists('ip'),
      bridge: defaultBridge,
      containers: commandExists('systemd-nspawn') && commandExists('debootstrap') && commandExists('nsenter'),
      containerRuntime: commandExists('systemd-nspawn') ? 'systemd-nspawn' : 'none',
    },
    interfaces,
    timestamp: new Date().toISOString(),
  };
}

function download(urlText: string, destination: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlText);
    if (!['http:', 'https:'].includes(url.protocol)) return reject(new Error('Only HTTP/HTTPS image URLs are allowed'));
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.get(url, { timeout: 30000 }, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        download(new URL(response.headers.location, url).toString(), destination).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Image download returned HTTP ${response.statusCode || 0}`));
        return;
      }
      const temp = `${destination}.part`;
      const file = fs.createWriteStream(temp, { mode: 0o600 });
      response.pipe(file);
      file.on('finish', () => {
        file.close();
        fs.renameSync(temp, destination);
        resolve();
      });
      file.on('error', reject);
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('Image download timed out')));
  });
}

function networkFile(id: string) {
  return jsonFile(networksDir, id);
}

function readNetwork(id: string): NovaNetwork {
  const network = readJson<NovaNetwork>(networkFile(id));
  network.allocations = network.allocations || [];
  network.firewallRules = network.firewallRules || [];
  return network;
}

function saveNetwork(network: NovaNetwork) {
  network.updatedAt = new Date().toISOString();
  saveJson(networkFile(network.id), network);
}

function allocateForOwner(network: NovaNetwork, ownerType: IpAllocation['ownerType'], ownerId: string, label: string, requested?: string, mac?: string) {
  const cleanMac = mac ? normalizeMac(mac) : undefined;
  if (cleanMac) {
    const clash = (network.allocations || []).find(
      (item) => item.mac === cleanMac && !(item.ownerId === ownerId && item.ownerType === ownerType));
    if (clash) {
      throw new Error(`MAC ${cleanMac} is already reserved for ${clash.ownerType} ${clash.label} (${clash.ip}) on this network`);
    }
  }
  const existing = (network.allocations || []).find((item) => item.ownerId === ownerId && item.ownerType === ownerType);
  if (existing && (!requested || existing.ip === requested)) {
    if (cleanMac && existing.mac !== cleanMac) {
      existing.mac = cleanMac;
      saveNetwork(network);
      refreshDhcp(network);
    }
    return existing;
  }
  if (existing) releaseAllocation(network, existing.ip);
  const ip = allocateIp(network.cidr, (network.allocations || []).map((item) => item.ip), requested);
  const allocation: IpAllocation = { ip, ownerType, ownerId, label, mac: cleanMac, createdAt: new Date().toISOString() };
  network.allocations = [...(network.allocations || []), allocation];
  saveNetwork(network);
  refreshDhcp(network);
  return allocation;
}

function releaseAllocation(network: NovaNetwork, ip: string) {
  const before = (network.allocations || []).length;
  network.allocations = (network.allocations || []).filter((item) => item.ip !== ip);
  if (network.allocations.length !== before) {
    saveNetwork(network);
    refreshDhcp(network);
    disassociateFloatingForFixed(network.id, ip);
    removeLoadBalancerTarget(network.id, ip);
  }
  return network.allocations.length !== before;
}

function releaseOwnerAllocations(ownerId: string) {
  for (const network of listJson<NovaNetwork>(networksDir)) {
    const allocations = network.allocations || [];
    const released = allocations.filter((item) => item.ownerId === ownerId);
    if (released.length) {
      network.allocations = allocations.filter((item) => item.ownerId !== ownerId);
      saveNetwork(network);
      refreshDhcp(network);
      for (const item of released) {
        disassociateFloatingForFixed(network.id, item.ip);
        removeLoadBalancerTarget(network.id, item.ip);
      }
    }
  }
}

// --- DHCP (dnsmasq) + floating IPs -----------------------------------------

function dhcpPaths(network: NovaNetwork) {
  return {
    conf: path.join(stateDir, `dhcp-${network.id}.conf`),
    leases: path.join(stateDir, `dhcp-${network.id}.leases`),
    pid: path.join(runDir, `dhcp-${network.id}.pid`),
  };
}

function stopDhcp(network: NovaNetwork) {
  const { pid } = dhcpPaths(network);
  try {
    const value = Number(fs.readFileSync(pid, 'utf8').trim());
    if (value > 1) process.kill(value, 'SIGTERM');
  } catch { /* not running */ }
  try { fs.unlinkSync(pid); } catch { /* already gone */ }
}

/** (Re)apply DHCP for a network. Honest applied:false when the bridge or
 *  dnsmasq is missing — reservations are stored either way. */
function refreshDhcp(network: NovaNetwork) {
  if (!network.dhcp) return undefined;
  const allocations = network.allocations || [];
  const reservations = allocations
    .filter((item) => item.mac)
    .map((item) => ({ mac: item.mac as string, ip: item.ip, label: item.label }));
  const withoutMac = allocations.length - reservations.length;
  const at = new Date().toISOString();
  const done = (applied: boolean, detail: string) => {
    network.dhcp = { ...network.dhcp as DhcpConfig, applied: { applied, detail, at, reservations: reservations.length, withoutMac } };
    saveNetwork(network);
    return network.dhcp.applied;
  };
  if (!network.dhcp.enabled) {
    stopDhcp(network);
    return done(false, 'DHCP is disabled for this network; IPAM reservations are stored only.');
  }
  if (network.mode !== 'bridge' || network.bridge === 'user') {
    return done(false, 'DHCP is stored but not serving: this network has no Linux bridge (QEMU user NAT mode).');
  }
  if (!commandExists('dnsmasq')) {
    return done(false, 'DHCP is stored but not serving: dnsmasq is not installed on this host.');
  }
  const paths = dhcpPaths(network);
  try {
    fs.writeFileSync(paths.conf, renderDnsmasqConfig({
      bridge: network.bridge, cidr: network.cidr, gateway: network.gateway,
      config: network.dhcp, reservations, leaseFile: paths.leases,
    }), { mode: 0o600 });
  } catch (error) {
    return done(false, `DHCP config rejected: ${error instanceof Error ? error.message : 'render failed'}`);
  }
  const check = spawnSync('dnsmasq', ['--test', '-C', paths.conf], { encoding: 'utf8', timeout: 15000 });
  if (check.status !== 0) {
    return done(false, `dnsmasq rejected the config: ${(check.stderr || check.stdout || 'check failed').trim()}`);
  }
  stopDhcp(network);
  const child = spawn('dnsmasq', ['-C', paths.conf, `--pid-file=${paths.pid}`],
    { detached: true, stdio: 'ignore' });
  child.unref();
  return done(true,
    `dnsmasq serving ${reservations.length} reservation(s) on bridge ${network.bridge}`
    + (withoutMac ? `; ${withoutMac} allocation(s) have no known MAC and get no DHCP lease.` : '.'));
}

function floatingFile(id: string) { return jsonFile(floatingDir, id); }
function listFloating(): FloatingIp[] { return listJson<FloatingIp>(floatingDir); }
function saveFloating(item: FloatingIp) {
  item.updatedAt = new Date().toISOString();
  saveJson(floatingFile(item.id), item);
}

/** Rewrite the nova_fip nft table from every associated mapping. */
function applyFloating() {
  const items = listFloating();
  const mappings = items
    .filter((item) => item.status === 'associated' && item.networkId && item.fixedIp)
    .flatMap((item) => {
      try {
        const network = readNetwork(item.networkId as string);
        return [{ floatingIp: item.address, fixedIp: item.fixedIp as string, bridge: network.bridge, id: item.id, mode: network.mode }];
      } catch { return []; }
    });
  const at = new Date().toISOString();
  const bridgeMappings = mappings.filter((m) => m.mode === 'bridge' && m.bridge !== 'user');
  let applied = false;
  let detail = 'Floating IP association stored but not enforced: no bridge-backed mapping.';
  if (!commandExists('nft')) {
    detail = 'Floating IP association stored but not enforced: nftables (nft) is not installed on this host.';
  } else if (bridgeMappings.length) {
    const rulesetPath = path.join(stateDir, 'nft-floating.nft');
    fs.writeFileSync(rulesetPath, renderFloatingNft(bridgeMappings), { mode: 0o600 });
    const check = spawnSync('nft', ['-c', '-f', rulesetPath], { encoding: 'utf8', timeout: 15000 });
    if (check.status !== 0) {
      detail = `nftables rejected the floating ruleset: ${(check.stderr || check.stdout || 'check failed').trim()}`;
    } else {
      spawnSync('nft', ['delete', 'table', 'inet', 'nova_fip'], { stdio: 'ignore' });
      const load = spawnSync('nft', ['-f', rulesetPath], { encoding: 'utf8', timeout: 15000 });
      if (load.status === 0) {
        applied = true;
        detail = `${bridgeMappings.length} floating mapping(s) enforced via nftables DNAT/SNAT. The pool must be routed to this host upstream.`;
      } else {
        detail = `nftables load failed: ${(load.stderr || load.stdout || 'load failed').trim()}`;
      }
    }
  } else if (commandExists('nft')) {
    spawnSync('nft', ['delete', 'table', 'inet', 'nova_fip'], { stdio: 'ignore' });
    detail = 'No bridge-backed floating mappings; nova_fip table cleared.';
  }
  for (const item of items) {
    if (item.status !== 'associated') continue;
    const mine = bridgeMappings.some((m) => m.id === item.id);
    item.applied = { applied: applied && mine, detail: mine ? detail : 'Association stored but not enforced: its network has no Linux bridge (QEMU user NAT mode).', at };
    saveFloating(item);
  }
  return { applied, detail, at };
}

function disassociateFloatingForFixed(networkId: string, fixedIp: string) {
  let changed = false;
  for (const item of listFloating()) {
    if (item.status === 'associated' && item.networkId === networkId && item.fixedIp === fixedIp) {
      item.status = 'allocated';
      item.networkId = undefined;
      item.fixedIp = undefined;
      item.applied = undefined;
      saveFloating(item);
      changed = true;
    }
  }
  if (changed) applyFloating();
}

// --- Load balancers (internal TCP proxy on the tenant gateway) ------------

const runningLoadBalancers = new Map<string, RunningLoadBalancer>();

function loadBalancerFile(id: string) { return jsonFile(loadBalancersDir, id); }
function listLoadBalancers(): NovaLoadBalancer[] {
  return listJson<NovaLoadBalancer>(loadBalancersDir);
}
function saveLoadBalancer(item: NovaLoadBalancer) {
  item.updatedAt = new Date().toISOString();
  saveJson(loadBalancerFile(item.id), item);
}

/** Stored record + live runtime state (health/counters are runtime
 *  only; a stopped proxy reports health unknown, never invented). */
function loadBalancerView(item: NovaLoadBalancer) {
  const running = runningLoadBalancers.get(item.id);
  return {
    ...item,
    running: Boolean(running),
    totalConnections: running?.totalConnections ?? 0,
    refusedNoHealthyTarget: running?.refusedNoHealthyTarget ?? 0,
    refusedNoEligibleTarget: running?.refusedNoEligibleTarget ?? 0,
    idleTimeouts: running?.idleTimeouts ?? 0,
    targetStates: item.targets.map((target) => {
      const state = running?.targets.find(
        (entry) => entry.ip === target.ip && entry.port === target.port);
      return state ? { ...state } : {
        ip: target.ip, port: target.port,
        weight: Number.isInteger(target.weight) ? target.weight : 1,
        maxConnections: Number.isInteger(target.maxConnections) ? target.maxConnections : 0,
        draining: target.draining === true,
        health: 'unknown' as const,
        consecutiveSuccesses: 0, consecutiveFailures: 0, connections: 0,
        activeConnections: 0,
        pendingConnections: 0,
        connectFailures: 0, lastCheckedAt: null, lastError: null,
      };
    }),
  };
}

async function stopLoadBalancer(id: string) {
  const running = runningLoadBalancers.get(id);
  if (running) {
    runningLoadBalancers.delete(id);
    await running.close();
  }
}

/** (Re)start the proxy for one record. Honest applied:false when the
 *  network has no bridge, the LB is disabled, it has no targets left,
 *  or the gateway address cannot be bound on this host. */
async function applyLoadBalancer(item: NovaLoadBalancer) {
  await stopLoadBalancer(item.id);
  const at = new Date().toISOString();
  const done = (applied: boolean, detail: string) => {
    item.applied = { applied, detail, at };
    saveLoadBalancer(item);
    return item.applied;
  };
  if (!item.enabled) {
    return done(false, 'Load balancer is disabled; configuration stored only.');
  }
  if (!item.targets.length) {
    return done(false, 'Load balancer has no targets left (their allocations were released); not listening.');
  }
  let network: NovaNetwork;
  try {
    network = readNetwork(item.networkId);
  } catch {
    return done(false, 'Load balancer network no longer exists; not listening.');
  }
  if (network.mode !== 'bridge' || network.bridge === 'user') {
    return done(false, 'Load balancer stored but not listening: this network has no Linux bridge (QEMU user NAT mode), so the gateway address is not on this host.');
  }
  item.listenAddress = network.gateway;
  try {
    const running = await startLoadBalancer(item, network.gateway);
    runningLoadBalancers.set(item.id, running);
    return done(true,
      `Listening on ${network.gateway}:${item.listenerPort} (internal), `
      + `${item.algorithm === 'least_connections' ? 'least-connections' : item.algorithm === 'source_ip_hash' ? 'source-IP hash' : item.algorithm === 'weighted_round_robin' ? 'weighted round-robin' : 'round-robin'} `
      + `to ${item.targets.length} target(s) with TCP health checks.`);
  } catch (error) {
    return done(false,
      `Load balancer stored but not listening: cannot bind ${network.gateway}:${item.listenerPort} `
      + `(${error instanceof Error ? error.message : 'bind failed'}).`);
  }
}

/** A released allocation stops being a target everywhere it was used. */
function removeLoadBalancerTarget(networkId: string, ip: string) {
  for (const item of listLoadBalancers()) {
    if (item.networkId !== networkId) continue;
    const before = item.targets.length;
    item.targets = item.targets.filter((target) => target.ip !== ip);
    if (item.targets.length !== before) {
      saveLoadBalancer(item);
      void applyLoadBalancer(item);
    }
  }
}

/** Restore enabled load balancers after an agent restart. */
async function restoreLoadBalancers() {
  for (const item of listLoadBalancers()) {
    if (item.enabled) await applyLoadBalancer(item);
  }
}

function applyFirewall(network: NovaNetwork) {
  const rules = network.firewallRules || [];
  if (network.mode !== 'bridge' || network.bridge === 'user') {
    return { applied: false, detail: 'Rules are stored but not enforced: this network has no Linux bridge (QEMU user NAT mode).', at: new Date().toISOString() };
  }
  if (!commandExists('nft')) {
    return { applied: false, detail: 'Rules are stored but not enforced: nftables (nft) is not installed on this host.', at: new Date().toISOString() };
  }
  const rulesetPath = path.join(stateDir, `nft-${network.id}.nft`);
  fs.writeFileSync(rulesetPath, renderNftables(network.bridge, rules), { mode: 0o600 });
  const check = spawnSync('nft', ['-c', '-f', rulesetPath], { encoding: 'utf8', timeout: 15000 });
  if (check.status !== 0) {
    return { applied: false, detail: `nftables rejected the ruleset: ${(check.stderr || check.stdout || 'check failed').trim()}`, at: new Date().toISOString() };
  }
  // Replace any previous table for this bridge, then load the new one.
  spawnSync('nft', ['delete', 'table', 'inet', `nova_fw_${network.bridge.replace(/[^A-Za-z0-9_]/g, '_')}`], { stdio: 'ignore' });
  const load = spawnSync('nft', ['-f', rulesetPath], { encoding: 'utf8', timeout: 15000 });
  if (load.status !== 0) {
    return { applied: false, detail: `nftables load failed: ${(load.stderr || load.stdout || 'load failed').trim()}`, at: new Date().toISOString() };
  }
  return { applied: true, detail: `${rules.length} rule(s) enforced on bridge ${network.bridge} via nftables (explicit rules only, chain policy accept).`, at: new Date().toISOString() };
}

app.get('/v1/health', (_req, res) => res.json({ status: 'ok', service: 'nova-agent', version: '0.1.0' }));
app.get('/v1/host', (_req, res) => res.json(hostFacts()));

app.get('/v1/storage/devices', (_req, res) => {
  const facts = hostFacts();
  res.json({
    statePath: facts.storage.path,
    stateFilesystem: {
      totalBytes: facts.storage.totalBytes,
      freeBytes: facts.storage.freeBytes,
      usedBytes: facts.storage.usedBytes,
    },
    devices: facts.storage.devices,
    mounts: facts.storage.mounts,
  });
});
app.get('/v1/instances', (_req, res) => res.json(listInstances()));

app.post('/v1/instances', (req, res) => {
  let createdId = '';
  try {
    const name = String(req.body?.name || '').trim();
    const vcpu = Number(req.body?.vcpu || 2);
    const memoryMb = Number(req.body?.memoryMb || 4096);
    const diskGb = Number(req.body?.diskGb || 32);
    let bridge = String(req.body?.bridge || defaultBridge).trim();
    const networkId = String(req.body?.networkId || '').trim();
    const requestedIp = String(req.body?.ipAddress || '').trim() || undefined;
    const imageId = String(req.body?.imageId || '').trim();
    const bootMode = String(req.body?.bootMode || 'image') === 'blank' ? 'blank' : 'image';
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) return res.status(400).json({ error: 'A valid instance name is required' });
    if (!Number.isInteger(vcpu) || vcpu < 1 || vcpu > 256 || memoryMb < 512 || diskGb < 4) {
      return res.status(400).json({ error: 'Instance resources are outside allowed limits' });
    }
    if (!/^[A-Za-z0-9_.:-]{1,32}$/.test(bridge)) return res.status(400).json({ error: 'Invalid bridge name' });
    let resolvedBridge = spawnSync('ip', ['link', 'show', bridge], { stdio: 'ignore' }).status === 0 ? bridge : 'user';

    if (bootMode === 'image' && !imageId) {
      return res.status(400).json({ error: 'Select a Nova image before creating this VM' });
    }

    const id = crypto.randomUUID();
    createdId = id;
    const mac = '52:54:00:' + crypto.randomBytes(3).toString('hex').match(/.{2}/g)!.join(':');
    let ipAddress: string | undefined;
    if (networkId) {
      const network = readNetwork(networkId);
      bridge = network.bridge;
      ipAddress = allocateForOwner(network, 'vm', id, name, requestedIp, mac).ip;
    }
    const diskPath = path.join(disksDir, `${id}.qcow2`);
    const imagePath = imageId ? path.join(imagesDir, safeFilename(imageId)) : undefined;
    if (imagePath && !fs.existsSync(imagePath)) return res.status(400).json({ error: 'Selected image does not exist on this Nova host' });
    if (networkId) {
      resolvedBridge = spawnSync('ip', ['link', 'show', bridge], { stdio: 'ignore' }).status === 0 ? bridge : 'user';
    }
    const vncDisplay = nextVncDisplay();
    const vncPort = 5900 + vncDisplay;

    if (imagePath && /\.qcow2$/i.test(imagePath)) {
      run('qemu-img', ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', imagePath, diskPath, `${diskGb}G`]);
    } else {
      run('qemu-img', ['create', '-f', 'qcow2', diskPath, `${diskGb}G`]);
    }

    const instance: InstanceState = {
      id,
      name,
      status: 'Stopped',
      vcpu,
      memoryMb,
      diskGb,
      diskPath,
      imagePath,
      imageId: imageId || undefined,
      bootMode,
      networkId: networkId || undefined,
      ipAddress,
      attachedVolumeIds: [],
      vncDisplay,
      vncPort,
      bridge: resolvedBridge,
      tap: `nv${id.replace(/-/g, '').slice(0, 10)}`,
      mac,
      pidFile: path.join(runDir, `${id}.pid`),
      qmpSocket: path.join(runDir, `${id}.qmp`),
      networkMode: resolvedBridge === 'user' ? 'user' : 'bridge',
      acceleration: canUseKvm() ? 'kvm' : 'tcg',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    saveInstance(instance);
    writeNoVncTokens();
    const shouldStart = bootMode === 'image' && req.body?.start !== false;
    res.status(201).json(shouldStart ? startInstance(instance) : currentState(instance));
  } catch (error) {
    if (createdId) releaseOwnerAllocations(createdId);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Instance creation failed' });
  }
});

app.patch('/v1/instances/:id', (req, res) => {
  try {
    const instance = readInstance(req.params.id);
    if (pidFor(instance)) {
      return res.status(409).json({ error: 'Stop the VM before resizing it (live resize is not built yet)' });
    }
    const size = validateVmResize(instance, req.body || {});
    if (size.diskGrowGb > 0) {
      run('qemu-img', ['resize', instance.diskPath, `${size.diskGb}G`]);
    }
    instance.vcpu = size.vcpu;
    instance.memoryMb = size.memoryMb;
    instance.diskGb = size.diskGb;
    saveInstance(instance);
    res.json(currentState(instance));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'VM resize failed' });
  }
});

app.get('/v1/instances/:id/console', (req, res) => {
  try {
    const instance = readInstance(req.params.id);
    if (!instance.vncPort) return res.status(409).json({ error: 'This VM does not have a graphical console configured' });
    res.json({
      id: instance.id,
      name: instance.name,
      type: 'vnc',
      token: instance.id,
      display: instance.vncDisplay,
      port: instance.vncPort,
      running: Boolean(pidFor(instance)),
    });
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : 'VM not found' });
  }
});

app.post('/v1/instances/:id/action', async (req, res) => {
  try {
    const instance = readInstance(req.params.id);
    const action = String(req.body?.action || '');
    if (action === 'start') return res.json(startInstance(instance));
    if (action === 'stop') return res.json(stopInstance(instance));
    if (action === 'shutdown') return res.json(await gracefulShutdownInstance(instance));
    if (action === 'reboot') {
      if (pidFor(instance)) {
        try {
          await qmpCommand(instance, 'system_reset');
          return res.json({ ...currentState(instance), rebootMode: 'guest-reset' });
        } catch { /* fall through to hard restart */ }
      }
      stopInstance(instance);
      return res.json({ ...startInstance(instance), rebootMode: 'hard-restart' });
    }
    return res.status(400).json({ error: 'Unsupported instance action' });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Instance action failed' });
  }
});

app.delete('/v1/instances/:id', (req, res) => {
  try {
    const instance = readInstance(req.params.id);
    stopInstance(instance);
    releaseOwnerAllocations(instance.id);
    for (const volumeId of instance.attachedVolumeIds || []) {
      try {
        const volume = readJson<NovaVolume>(jsonFile(volumesDir, volumeId));
        if (volume.attachedTo === instance.id) {
          volume.attachedTo = null;
          volume.status = 'Available';
          volume.updatedAt = new Date().toISOString();
          saveJson(jsonFile(volumesDir, volumeId), volume);
        }
      } catch {}
    }
    if (req.query.keepDisk !== 'true') {
      try { fs.unlinkSync(instance.diskPath); } catch {}
    }
    fs.unlinkSync(instanceFile(instance.id));
    res.status(204).end();
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Instance deletion failed' });
  }
});

function containerFile(id: string) {
  return jsonFile(containersDir, id);
}

function containerState(container: NovaContainer): NovaContainer {
  const active = spawnSync('systemctl', ['is-active', '--quiet', container.unit], { stdio: 'ignore' }).status === 0;
  return { ...container, status: active ? 'Running' : (container.status === 'Failed' ? 'Failed' : 'Stopped') };
}

/** Write the networkd unit that pins the container MAC + DHCPv4 into its
 *  rootfs and enable systemd-networkd there. Best-effort on the enable
 *  symlink (unit path differs by distro layout); the .network file is
 *  the contract. Returns false when the rootfs is not writable/present. */
function writeContainerNetwork(container: NovaContainer): boolean {
  if (!container.mac || !container.rootfs || !fs.existsSync(container.rootfs)) return false;
  try {
    const dir = path.join(container.rootfs, 'etc', 'systemd', 'network');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '10-nova-bridge.network'),
      renderContainerNetworkUnit({ mac: container.mac }), { mode: 0o644 });
    const wants = path.join(container.rootfs, 'etc', 'systemd', 'system', 'multi-user.target.wants');
    fs.mkdirSync(wants, { recursive: true });
    const link = path.join(wants, 'systemd-networkd.service');
    if (!fs.existsSync(link)) {
      try { fs.symlinkSync('/lib/systemd/system/systemd-networkd.service', link); } catch { /* already there */ }
    }
    return true;
  } catch {
    return false;
  }
}

/** Bridge containers created before MAC derivation have no MAC and get
 *  no DHCP lease. Backfill on start (stopped only): derive the stable
 *  MAC, attach it to the existing IPAM allocation (re-renders dnsmasq),
 *  and write the networkd unit. No-op for private containers. */
function ensureContainerMac(container: NovaContainer) {
  if (container.networkMode !== 'bridge' || !container.networkId) return;
  if (!container.mac) {
    container.mac = deriveMac(container.id);
    container.updatedAt = new Date().toISOString();
    saveJson(containerFile(container.id), container);
  }
  try {
    const network = readNetwork(container.networkId);
    allocateForOwner(network, 'container', container.id, container.name,
      container.ipAddress, container.mac);
  } catch { /* allocation conflict surfaces on next allocation change */ }
  writeContainerNetwork(container);
}

function startContainer(container: NovaContainer) {
  if (!commandExists('systemd-nspawn')) throw new Error('systemd-nspawn is not installed on this Nova host');
  if (spawnSync('systemctl', ['is-active', '--quiet', container.unit], { stdio: 'ignore' }).status === 0) {
    return containerState(container);
  }
  ensureContainerMac(container);
  const result = spawnSync('systemd-run', [
    '--unit', container.unit.replace(/\.service$/, ''),
    '--property', 'Delegate=yes',
    '--property', `MemoryMax=${container.memoryMb}M`,
    '--property', `CPUQuota=${Math.max(1, container.cpuLimit) * 100}%`,
    '--collect',
    'systemd-nspawn',
    '--quiet',
    '--machine', container.machine,
    '--directory', container.rootfs,
    ...(container.networkMode === 'bridge' && container.bridge
      ? [`--network-bridge=${container.bridge}`]
      : ['--private-network']),
    '--boot',
    '--register=yes',
  ], { encoding: 'utf8', timeout: 30000 });

  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'Container start failed').trim());
  spawnSync('sleep', ['1']);
  if (spawnSync('systemctl', ['is-active', '--quiet', container.unit], { stdio: 'ignore' }).status !== 0) {
    container.status = 'Failed';
    container.updatedAt = new Date().toISOString();
    saveJson(containerFile(container.id), container);
    const log = spawnSync('journalctl', ['-u', container.unit, '-n', '40', '--no-pager', '-o', 'cat'], { encoding: 'utf8' });
    throw new Error((log.stdout || log.stderr || 'Container process exited during startup').trim());
  }
  container.status = 'Running';
  container.updatedAt = new Date().toISOString();
  saveJson(containerFile(container.id), container);
  return containerState(container);
}

function stopContainer(container: NovaContainer) {
  spawnSync('machinectl', ['poweroff', container.machine], { stdio: 'ignore', timeout: 15000 });
  spawnSync('systemctl', ['stop', container.unit], { stdio: 'ignore', timeout: 15000 });
  container.status = 'Stopped';
  container.updatedAt = new Date().toISOString();
  saveJson(containerFile(container.id), container);
  return containerState(container);
}

app.get('/v1/containers', (_req, res) => {
  res.json(listJson<NovaContainer>(containersDir).map(containerState));
});

app.post('/v1/containers', (req, res) => {
  const id = crypto.randomUUID();
  let rootfs = '';
  try {
    const name = String(req.body?.name || '').trim();
    const cpuLimit = Number(req.body?.cpuLimit || 1);
    const memoryMb = Number(req.body?.memoryMb || 1024);
    const networkId = String(req.body?.networkId || '').trim();
    const requestedIp = String(req.body?.ipAddress || '').trim() || undefined;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) return res.status(400).json({ error: 'A valid container name is required' });
    if (!Number.isInteger(cpuLimit) || cpuLimit < 1 || cpuLimit > 64) return res.status(400).json({ error: 'Container CPU limit must be between 1 and 64' });
    if (!Number.isInteger(memoryMb) || memoryMb < 256 || memoryMb > 262144) return res.status(400).json({ error: 'Container memory must be between 256 and 262144 MiB' });
    if (!commandExists('systemd-nspawn') || !commandExists('debootstrap')) {
      return res.status(409).json({ error: 'Nova container runtime dependencies are not installed on this host' });
    }
    if (listJson<NovaContainer>(containersDir).some((item) => item.name === name)) {
      return res.status(409).json({ error: 'A container with that name already exists' });
    }

    rootfs = path.join(containerRootsDir, id);
    fs.mkdirSync(rootfs, { recursive: true });
    const bootstrap = spawnSync('debootstrap', [
      '--variant=minbase',
      '--include=systemd-sysv,ca-certificates,iproute2,procps,bash',
      'trixie',
      rootfs,
      'http://deb.debian.org/debian',
    ], { encoding: 'utf8', timeout: 300000 });
    if (bootstrap.error) throw bootstrap.error;
    if (bootstrap.status !== 0) throw new Error((bootstrap.stderr || bootstrap.stdout || 'Container base image creation failed').trim());

    fs.writeFileSync(path.join(rootfs, 'etc', 'hostname'), `${name}\n`);
    try { fs.copyFileSync('/etc/resolv.conf', path.join(rootfs, 'etc', 'resolv.conf')); } catch {}

    let bridge: string | undefined;
    let ipAddress: string | undefined;
    let mac: string | undefined;
    if (networkId) {
      const network = readNetwork(networkId);
      if (network.mode !== 'bridge' || network.bridge === 'user') {
        throw new Error('That network has no Linux bridge to attach a container to (QEMU user NAT mode)');
      }
      bridge = network.bridge;
      // Stable derived MAC: the allocation carries it, so DHCP serves
      // this container its reserved address like a VM.
      mac = deriveMac(id);
      ipAddress = allocateForOwner(network, 'container', id, name, requestedIp, mac).ip;
    }
    const container: NovaContainer = {
      id,
      name,
      base: 'debian-13',
      rootfs,
      machine: `nova-${id.replace(/-/g, '').slice(0, 16)}`,
      unit: `nova-ct-${id.replace(/-/g, '').slice(0, 16)}.service`,
      cpuLimit,
      memoryMb,
      networkMode: networkId ? 'bridge' : 'private',
      bridge,
      networkId: networkId || undefined,
      ipAddress,
      mac,
      status: 'Stopped',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    saveJson(containerFile(id), container);
    writeContainerNetwork(container);
    const shouldStart = req.body?.start !== false;
    res.status(201).json(shouldStart ? startContainer(container) : containerState(container));
  } catch (error) {
    if (!fs.existsSync(containerFile(id))) releaseOwnerAllocations(id);
    if (rootfs && !fs.existsSync(containerFile(id))) {
      try { fs.rmSync(rootfs, { recursive: true, force: true }); } catch {}
    }
    res.status(500).json({ error: error instanceof Error ? error.message : 'Container creation failed' });
  }
});

app.post('/v1/containers/:id/action', (req, res) => {
  try {
    const container = readJson<NovaContainer>(containerFile(req.params.id));
    const action = String(req.body?.action || '');
    if (action === 'start') return res.json(startContainer(container));
    if (action === 'stop' || action === 'shutdown') return res.json(stopContainer(container));
    if (action === 'restart') {
      stopContainer(container);
      return res.json(startContainer(container));
    }
    return res.status(400).json({ error: 'Unsupported container action' });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Container action failed' });
  }
});

app.patch('/v1/containers/:id', (req, res) => {
  try {
    const container = readJson<NovaContainer>(containerFile(req.params.id));
    const size = validateContainerResize(container, req.body || {});
    container.cpuLimit = size.cpuLimit;
    container.memoryMb = size.memoryMb;
    container.updatedAt = new Date().toISOString();
    saveJson(containerFile(container.id), container);
    let appliedLive = false;
    if (containerState(container).status === 'Running') {
      const result = spawnSync('systemctl', [
        'set-property', '--runtime', container.unit,
        `MemoryMax=${container.memoryMb}M`,
        `CPUQuota=${Math.max(1, container.cpuLimit) * 100}%`,
      ], { encoding: 'utf8', timeout: 15000 });
      appliedLive = result.status === 0;
    }
    res.json({ ...containerState(container), appliedLive });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Container resize failed' });
  }
});

app.post('/v1/containers/:id/exec', (req, res) => {
  try {
    const container = readJson<NovaContainer>(containerFile(req.params.id));
    const state = containerState(container);
    if (state.status !== 'Running') return res.status(409).json({ error: 'Start the container before opening its terminal' });
    const command = String(req.body?.command || '').trim();
    if (!command) return res.status(400).json({ error: 'Command is required' });
    if (command.length > 4096) return res.status(400).json({ error: 'Command is too long' });

    const leader = run('machinectl', ['show', container.machine, '--property=Leader', '--value']);
    if (!/^\d+$/.test(leader)) throw new Error('Unable to resolve the container process namespace');
    const result = spawnSync('nsenter', [
      '-t', leader, '-m', '-u', '-i', '-n', '-p', '--',
      '/bin/bash', '-lc', command,
    ], { encoding: 'utf8', timeout: 30000 });
    if (result.error) throw result.error;
    res.json({
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      code: result.status ?? 1,
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Container command failed' });
  }
});

app.delete('/v1/containers/:id', (req, res) => {
  try {
    const container = readJson<NovaContainer>(containerFile(req.params.id));
    stopContainer(container);
    releaseOwnerAllocations(container.id);
    fs.rmSync(container.rootfs, { recursive: true, force: true });
    fs.unlinkSync(containerFile(container.id));
    res.status(204).end();
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Container deletion failed' });
  }
});

app.get('/v1/images', (_req, res) => {
  const items = fs.readdirSync(imagesDir).filter((name) => !name.endsWith('.part')).map((name) => {
    const stat = fs.statSync(path.join(imagesDir, name));
    return {
      id: name,
      name,
      sizeBytes: stat.size,
      format: path.extname(name).slice(1).toLowerCase() || 'unknown',
      createdAt: stat.birthtime.toISOString(),
      updatedAt: stat.mtime.toISOString(),
    };
  });
  res.json(items);
});

app.post('/v1/images/upload', async (req, res) => {
  try {
    const filename = safeFilename(String(req.query?.filename || '').trim());
    const destination = path.join(imagesDir, filename);
    if (fs.existsSync(destination)) return res.status(409).json({ error: 'An image with that filename already exists' });
    const temp = `${destination}.part`;
    const file = fs.createWriteStream(temp, { mode: 0o600 });
    let received = 0;
    req.on('data', (chunk) => { received += chunk.length; });
    req.pipe(file);
    file.on('finish', () => {
      file.close();
      if (received < 1) {
        try { fs.unlinkSync(temp); } catch {}
        res.status(400).json({ error: 'Uploaded image is empty' });
        return;
      }
      fs.renameSync(temp, destination);
      res.status(201).json({
        id: filename,
        name: filename,
        sizeBytes: received,
        format: path.extname(filename).slice(1).toLowerCase() || 'unknown',
      });
    });
    file.on('error', (error) => {
      try { fs.unlinkSync(temp); } catch {}
      if (!res.headersSent) res.status(500).json({ error: error.message || 'Image upload failed' });
    });
    req.on('aborted', () => {
      file.destroy();
      try { fs.unlinkSync(temp); } catch {}
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Image upload failed' });
  }
});

app.post('/v1/images/import-url', async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim();
    const filename = safeFilename(String(req.body?.filename || '').trim());
    const destination = path.join(imagesDir, filename);
    if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'A valid HTTP/HTTPS URL is required' });
    if (fs.existsSync(destination)) return res.status(409).json({ error: 'An image with that filename already exists' });
    await download(url, destination);
    res.status(201).json({ id: filename, name: filename, sizeBytes: fs.statSync(destination).size });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Image import failed' });
  }
});

app.get('/v1/instances/:id/snapshots', (req, res) => {
  try {
    const instance = readInstance(req.params.id);
    const output = run('qemu-img', ['snapshot', '-l', '--output=json', instance.diskPath]);
    const snapshots = JSON.parse(output || '[]').map((item: any) => ({
      id: `${instance.id}:${item.name}`,
      name: item.name,
      sourceVm: instance.name,
      sizeGb: instance.diskGb,
      created: item['date-sec'] ? new Date(Number(item['date-sec']) * 1000).toISOString() : '—',
      encryption: 'Host filesystem',
      status: 'Available',
    }));
    res.json(snapshots);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Snapshot listing failed' });
  }
});

app.post('/v1/instances/:id/snapshots', (req, res) => {
  try {
    const instance = readInstance(req.params.id);
    if (pidFor(instance)) return res.status(409).json({ error: 'Stop the instance before creating an internal qcow2 snapshot' });
    const name = String(req.body?.name || '').trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) return res.status(400).json({ error: 'Invalid snapshot name' });
    run('qemu-img', ['snapshot', '-c', name, instance.diskPath]);
    res.status(201).json({ success: true, id: `${instance.id}:${name}` });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Snapshot creation failed' });
  }
});

app.post('/v1/instances/:id/snapshots/:name/rollback', (req, res) => {
  try {
    const instance = readInstance(req.params.id);
    if (pidFor(instance)) return res.status(409).json({ error: 'Stop the instance before rolling back a snapshot' });
    const name = String(req.params.name || '');
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) return res.status(400).json({ error: 'Invalid snapshot name' });
    run('qemu-img', ['snapshot', '-a', name, instance.diskPath]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Snapshot rollback failed' });
  }
});

app.get('/v1/networks', (_req, res) => {
  res.json(listJson<NovaNetwork>(networksDir).map((network) => ({
    ...network,
    allocations: network.allocations || [],
    firewallRules: network.firewallRules || [],
  })));
});

app.get('/v1/networks/:id', (req, res) => {
  try {
    res.json(readNetwork(req.params.id));
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : 'Network not found' });
  }
});

app.post('/v1/networks/:id/allocations', (req, res) => {
  try {
    const network = readNetwork(req.params.id);
    const ownerType = String(req.body?.ownerType || 'manual');
    if (!['vm', 'container', 'manual'].includes(ownerType)) {
      return res.status(400).json({ error: 'ownerType must be vm, container or manual' });
    }
    const ownerId = String(req.body?.ownerId || crypto.randomUUID()).trim();
    const label = String(req.body?.label || '').trim().slice(0, 80);
    const requested = String(req.body?.ip || '').trim() || undefined;
    const mac = String(req.body?.mac || '').trim() || undefined;
    const allocation = allocateForOwner(
      network, ownerType as IpAllocation['ownerType'], ownerId, label, requested, mac);
    res.status(201).json({ networkId: network.id, cidr: network.cidr, ...allocation });
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : 'IP allocation failed' });
  }
});

app.delete('/v1/networks/:id/allocations/:ip', (req, res) => {
  try {
    const network = readNetwork(req.params.id);
    if (!releaseAllocation(network, req.params.ip)) {
      return res.status(404).json({ error: 'That address is not allocated in this network' });
    }
    res.status(204).end();
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : 'Network not found' });
  }
});

app.put('/v1/networks/:id/firewall', (req, res) => {
  try {
    const network = readNetwork(req.params.id);
    const input = Array.isArray(req.body?.rules) ? req.body.rules : null;
    if (!input) return res.status(400).json({ error: 'Send { rules: [...] }' });
    if (input.length > 100) return res.status(400).json({ error: 'At most 100 firewall rules per network' });
    const rules = input.map((rule: any, index: number) =>
      validateFirewallRule(rule, `rule-${index + 1}`));
    const ids = new Set(rules.map((rule) => rule.id));
    if (ids.size !== rules.length) return res.status(400).json({ error: 'Firewall rule ids must be unique' });
    network.firewallRules = rules;
    network.firewallApplied = applyFirewall(network);
    saveNetwork(network);
    res.json({
      networkId: network.id, bridge: network.bridge, mode: network.mode,
      rules: network.firewallRules, firewallApplied: network.firewallApplied,
    });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Firewall update failed' });
  }
});

app.put('/v1/networks/:id/dhcp', (req, res) => {
  try {
    const network = readNetwork(req.params.id);
    network.dhcp = { ...validateDhcpConfig(req.body || {}, network.dhcp) };
    saveNetwork(network);
    const applied = refreshDhcp(network);
    res.json({ networkId: network.id, bridge: network.bridge, mode: network.mode, dhcp: network.dhcp, dhcpApplied: applied });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'DHCP update failed' });
  }
});

app.get('/v1/floating-ips', (_req, res) => res.json(listFloating()));

app.post('/v1/floating-ips', (req, res) => {
  try {
    const pool = parseFloatingPool(String(req.body?.poolCidr || ''));
    const requested = String(req.body?.ip || '').trim() || undefined;
    const address = allocateFloatingIp(pool.cidr, listFloating().map((item) => item.address), requested);
    const item: FloatingIp = {
      id: crypto.randomUUID(), address, poolCidr: pool.cidr,
      label: String(req.body?.label || '').trim().slice(0, 80),
      status: 'allocated',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    saveFloating(item);
    res.status(201).json(item);
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : 'Floating IP allocation failed' });
  }
});

app.post('/v1/floating-ips/:id/associate', (req, res) => {
  try {
    const item = readJson<FloatingIp>(floatingFile(req.params.id));
    const network = readNetwork(String(req.body?.networkId || ''));
    const fixedIp = String(req.body?.fixedIp || '').trim();
    if (!(network.allocations || []).some((alloc) => alloc.ip === fixedIp)) {
      return res.status(409).json({ error: `${fixedIp} is not an allocated address in network ${network.name}; allocate it first` });
    }
    const clash = listFloating().find((other) => other.id !== item.id
      && other.status === 'associated' && other.networkId === network.id && other.fixedIp === fixedIp);
    if (clash) {
      return res.status(409).json({ error: `${fixedIp} already has floating IP ${clash.address}; disassociate it first` });
    }
    item.status = 'associated';
    item.networkId = network.id;
    item.fixedIp = fixedIp;
    saveFloating(item);
    applyFloating();
    res.json(readJson<FloatingIp>(floatingFile(item.id)));
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : 'Floating IP association failed' });
  }
});

app.post('/v1/floating-ips/:id/disassociate', (req, res) => {
  try {
    const item = readJson<FloatingIp>(floatingFile(req.params.id));
    item.status = 'allocated';
    item.networkId = undefined;
    item.fixedIp = undefined;
    item.applied = undefined;
    saveFloating(item);
    applyFloating();
    res.json(item);
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : 'Floating IP not found' });
  }
});

app.delete('/v1/floating-ips/:id', (req, res) => {
  try {
    const target = floatingFile(req.params.id);
    const item = readJson<FloatingIp>(target);
    if (item.status === 'associated') {
      return res.status(409).json({ error: 'Disassociate the floating IP before releasing it' });
    }
    fs.unlinkSync(target);
    res.status(204).end();
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : 'Floating IP not found' });
  }
});

app.get('/v1/load-balancers', (_req, res) => {
  res.json(listLoadBalancers().map(loadBalancerView));
});

app.post('/v1/load-balancers', async (req, res) => {
  try {
    const config = validateLoadBalancer(req.body);
    const network = readNetwork(String(req.body?.networkId || ''));
    for (const target of config.targets) {
      if (!(network.allocations || []).some((alloc) => alloc.ip === target.ip)) {
        return res.status(409).json({
          error: `${target.ip} is not an allocated address in network ${network.name}; allocate it first`,
        });
      }
    }
    const clash = listLoadBalancers().find((other) => other.networkId === network.id
      && other.listenerPort === config.listenerPort && other.enabled && config.enabled);
    if (clash) {
      return res.status(409).json({
        error: `Load balancer ${clash.name} already listens on ${network.gateway}:${config.listenerPort}`,
      });
    }
    const item: NovaLoadBalancer = {
      ...config,
      id: crypto.randomUUID(),
      networkId: network.id,
      listenAddress: network.gateway,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    saveLoadBalancer(item);
    await applyLoadBalancer(item);
    res.status(201).json(loadBalancerView(readJson<NovaLoadBalancer>(loadBalancerFile(item.id))));
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : 'Load balancer creation failed' });
  }
});

app.put('/v1/load-balancers/:id', async (req, res) => {
  try {
    const current = readJson<NovaLoadBalancer>(loadBalancerFile(req.params.id));
    const config = validateLoadBalancer({
      name: req.body?.name ?? current.name,
      listenerPort: req.body?.listenerPort ?? current.listenerPort,
      targets: req.body?.targets ?? current.targets,
      healthCheck: req.body?.healthCheck ?? current.healthCheck,
      enabled: req.body?.enabled ?? current.enabled,
      algorithm: req.body?.algorithm ?? current.algorithm,
    });
    const network = readNetwork(current.networkId);
    for (const target of config.targets) {
      if (!(network.allocations || []).some((alloc) => alloc.ip === target.ip)) {
        return res.status(409).json({
          error: `${target.ip} is not an allocated address in network ${network.name}; allocate it first`,
        });
      }
    }
    const clash = listLoadBalancers().find((other) => other.id !== current.id
      && other.networkId === network.id
      && other.listenerPort === config.listenerPort && other.enabled && config.enabled);
    if (clash) {
      return res.status(409).json({
        error: `Load balancer ${clash.name} already listens on ${network.gateway}:${config.listenerPort}`,
      });
    }
    const item: NovaLoadBalancer = { ...current, ...config };
    saveLoadBalancer(item);
    await applyLoadBalancer(item);
    res.json(loadBalancerView(readJson<NovaLoadBalancer>(loadBalancerFile(item.id))));
  } catch (error) {
    res.status(409).json({ error: error instanceof Error ? error.message : 'Load balancer update failed' });
  }
});

app.delete('/v1/load-balancers/:id', async (req, res) => {
  try {
    const target = loadBalancerFile(req.params.id);
    readJson<NovaLoadBalancer>(target);
    await stopLoadBalancer(req.params.id);
    fs.unlinkSync(target);
    res.status(204).end();
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : 'Load balancer not found' });
  }
});

app.post('/v1/networks', (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const cidr = String(req.body?.cidr || '').trim();
    const nat = req.body?.nat !== false;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) return res.status(400).json({ error: 'A valid network name is required' });
    const parsedCidr = parseCidr(cidr);
    if (parsedCidr.normalized) {
      return res.status(400).json({ error: `CIDR has host bits set; use the network address ${parsedCidr.cidr}` });
    }
    const parsed = { prefix: parsedCidr.prefix, network: parsedCidr.network, gateway: parsedCidr.gateway };
    const existingNetworks = listJson<NovaNetwork>(networksDir);
    if (existingNetworks.some((item) => item.name === name)) {
      return res.status(409).json({ error: 'A network with that name already exists' });
    }
    const overlapping = existingNetworks.find((item) => {
      try { return cidrsOverlap(item.cidr, parsedCidr.cidr); } catch { return item.cidr === cidr; }
    });
    if (overlapping) {
      return res.status(409).json({ error: `CIDR ${parsedCidr.cidr} overlaps existing network ${overlapping.name} (${overlapping.cidr})` });
    }

    const id = crypto.randomUUID();
    const candidateBridge = `nvb${id.replace(/-/g, '').slice(0, 10)}`;
    let bridge = 'user';
    let mode: 'bridge' | 'user' = 'user';

    if (commandExists('ip')) {
      const create = spawnSync('ip', ['link', 'add', 'name', candidateBridge, 'type', 'bridge'], { stdio: 'ignore' });
      if (create.status === 0) {
        try {
          run('ip', ['addr', 'add', `${parsed.gateway}/${parsed.prefix}`, 'dev', candidateBridge]);
          run('ip', ['link', 'set', candidateBridge, 'up']);
          if (nat) ensureNatRule(cidr);
          bridge = candidateBridge;
          mode = 'bridge';
        } catch {
          spawnSync('ip', ['link', 'del', candidateBridge], { stdio: 'ignore' });
        }
      }
    }

    const network: NovaNetwork = {
      id, name, cidr: parsedCidr.cidr, gateway: parsed.gateway, bridge, mode, nat,
      allocations: [],
      firewallRules: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    saveJson(jsonFile(networksDir, id), network);
    res.status(201).json(network);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Network creation failed' });
  }
});

app.delete('/v1/networks/:id', (req, res) => {
  try {
    const target = jsonFile(networksDir, req.params.id);
    const network = readJson<NovaNetwork>(target);
    const inUse = listInstances().some((instance) => instance.bridge === network.bridge)
      || listJson<NovaContainer>(containersDir).some((container) => container.bridge === network.bridge);
    if (inUse) return res.status(409).json({ error: 'Network is attached to one or more running or configured instances' });
    if ((network.allocations || []).length) {
      return res.status(409).json({ error: 'Network still has IP allocations; release them before deleting it' });
    }
    if (listLoadBalancers().some((item) => item.networkId === network.id)) {
      return res.status(409).json({ error: 'Network still has load balancers; delete them before deleting it' });
    }
    if (listFloating().some((item) => item.status === 'associated' && item.networkId === network.id)) {
      return res.status(409).json({ error: 'Network still has associated floating IPs; disassociate them before deleting it' });
    }
    stopDhcp(network);
    if (commandExists('nft') && network.bridge !== 'user') {
      spawnSync('nft', ['delete', 'table', 'inet', `nova_fw_${network.bridge.replace(/[^A-Za-z0-9_]/g, '_')}`], { stdio: 'ignore' });
    }
    if (network.mode === 'bridge' && network.bridge !== 'user') {
      spawnSync('ip', ['link', 'del', network.bridge], { stdio: 'ignore' });
    }
    fs.unlinkSync(target);
    res.status(204).end();
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Network deletion failed' });
  }
});

app.get('/v1/volumes', (_req, res) => {
  res.json(listJson<NovaVolume>(volumesDir).map((volume) => ({
    ...volume,
    exists: fs.existsSync(volume.path),
  })));
});

app.post('/v1/volumes', (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const sizeGb = Number(req.body?.sizeGb || 20);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) return res.status(400).json({ error: 'A valid volume name is required' });
    if (!Number.isFinite(sizeGb) || sizeGb < 1 || sizeGb > 65536) return res.status(400).json({ error: 'Volume size must be between 1 and 65536 GiB' });
    if (listJson<NovaVolume>(volumesDir).some((item) => item.name === name)) return res.status(409).json({ error: 'A volume with that name already exists' });
    const id = crypto.randomUUID();
    const volumePath = path.join(disksDir, `volume-${id}.qcow2`);
    run('qemu-img', ['create', '-f', 'qcow2', volumePath, `${sizeGb}G`]);
    const volume: NovaVolume = {
      id, name, sizeGb, path: volumePath, format: 'qcow2', status: 'Available', attachedTo: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    saveJson(jsonFile(volumesDir, id), volume);
    res.status(201).json(volume);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Volume creation failed' });
  }
});

app.patch('/v1/volumes/:id', (req, res) => {
  try {
    const target = jsonFile(volumesDir, req.params.id);
    const volume = readJson<NovaVolume>(target);
    const sizeGb = Number(req.body?.sizeGb || volume.sizeGb);
    if (!Number.isFinite(sizeGb) || sizeGb < volume.sizeGb) return res.status(400).json({ error: 'Volumes can only be expanded' });
    if (sizeGb > volume.sizeGb) {
      run('qemu-img', ['resize', volume.path, `${sizeGb}G`]);
      volume.sizeGb = sizeGb;
      volume.updatedAt = new Date().toISOString();
      saveJson(target, volume);
    }
    res.json(volume);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Volume resize failed' });
  }
});

app.delete('/v1/volumes/:id', (req, res) => {
  try {
    const target = jsonFile(volumesDir, req.params.id);
    const volume = readJson<NovaVolume>(target);
    if (volume.attachedTo) return res.status(409).json({ error: 'Detach the volume before deleting it' });
    try { fs.unlinkSync(volume.path); } catch {}
    fs.unlinkSync(target);
    res.status(204).end();
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Volume deletion failed' });
  }
});

app.post('/v1/volumes/:id/attach', (req, res) => {
  try {
    const volume = readJson<NovaVolume>(jsonFile(volumesDir, req.params.id));
    const vmId = String(req.body?.vmId || '').trim();
    const instance = readInstance(vmId);
    const verdict = evaluateVolumeAttach({
      volumeAttachedTo: volume.attachedTo,
      vmId: instance.id,
      vmRunning: Boolean(pidFor(instance)),
      alreadyAttachedIds: instance.attachedVolumeIds || [],
      volumeId: volume.id,
    });
    if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error });
    instance.attachedVolumeIds = [...new Set([...(instance.attachedVolumeIds || []), volume.id])];
    saveInstance(instance);
    volume.attachedTo = instance.id;
    volume.status = 'In-Use';
    volume.updatedAt = new Date().toISOString();
    saveJson(jsonFile(volumesDir, volume.id), volume);
    res.json({ volume, vm: currentState(instance) });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Volume attach failed' });
  }
});

app.post('/v1/volumes/:id/detach', (req, res) => {
  try {
    const volume = readJson<NovaVolume>(jsonFile(volumesDir, req.params.id));
    if (!volume.attachedTo) return res.json({ volume, detached: false });
    const instance = readInstance(volume.attachedTo);
    if (pidFor(instance)) {
      return res.status(409).json({ error: 'Stop the VM before detaching volumes (hot-plug is not built yet)' });
    }
    instance.attachedVolumeIds = (instance.attachedVolumeIds || []).filter((id) => id !== volume.id);
    saveInstance(instance);
    volume.attachedTo = null;
    volume.status = 'Available';
    volume.updatedAt = new Date().toISOString();
    saveJson(jsonFile(volumesDir, volume.id), volume);
    res.json({ volume, detached: true, vm: currentState(instance) });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Volume detach failed' });
  }
});

function applicationFile(id: string) {
  return jsonFile(appsDir, id);
}

function applicationStatus(appState: NovaApplication): NovaApplication {
  const status = spawnSync('systemctl', ['is-active', '--quiet', appState.unit], { stdio: 'ignore' }).status === 0
    ? 'Running'
    : spawnSync('systemctl', ['is-failed', '--quiet', appState.unit], { stdio: 'ignore' }).status === 0
      ? 'Failed'
      : 'Stopped';
  return { ...appState, status };
}

function parseEnvText(value: unknown) {
  const result: Record<string, string> = {};
  for (const line of String(value || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const split = trimmed.indexOf('=');
    if (split < 1) continue;
    const key = trimmed.slice(0, split).trim();
    const val = trimmed.slice(split + 1);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) result[key] = val;
  }
  return result;
}

function nextApplicationPort() {
  const used = new Set(listJson<NovaApplication>(appsDir).map((item) => Number(item.port)));
  for (let port = 31000; port <= 31999; port += 1) if (!used.has(port)) return port;
  throw new Error('No Nova application ports are available');
}

function deployApplication(input: any, existing?: NovaApplication) {
  const name = String(input?.name || existing?.name || '').trim();
  const repoUrl = String(input?.repoUrl || existing?.repoUrl || '').trim();
  const branch = String(input?.branch || existing?.branch || 'main').trim();
  const buildCommand = String(input?.buildCommand || existing?.buildCommand || 'npm run build').trim();
  const startCommand = String(input?.startCommand || existing?.startCommand || 'npm start').trim();
  const outputDir = String(input?.outputDir || existing?.outputDir || 'dist').trim();
  const domain = String(input?.domain || existing?.domain || '').trim();
  const env = input?.env && typeof input.env === 'object' ? input.env : (existing?.env || parseEnvText(input?.envVars));

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) throw new Error('A valid application name is required');
  if (!/^https?:\/\//i.test(repoUrl) && !/^git@/i.test(repoUrl)) throw new Error('A valid Git repository URL is required');
  if (!commandExists('git')) throw new Error('Git is not installed on this Nova host');

  const id = existing?.id || crypto.randomUUID();
  const workDir = existing?.workDir || path.join(appSourcesDir, id);
  const unit = existing?.unit || `nova-app-${id.replace(/-/g, '').slice(0, 16)}.service`;
  const appPort = existing?.port || nextApplicationPort();

  if (!existing) {
    run('git', ['clone', '--depth', '1', '--branch', branch, repoUrl, workDir], 120000);
  } else {
    run('git', ['-C', workDir, 'fetch', '--depth', '1', 'origin', branch], 120000);
    run('git', ['-C', workDir, 'reset', '--hard', `origin/${branch}`], 30000);
  }

  if (fs.existsSync(path.join(workDir, 'package.json'))) {
    if (commandExists('npm')) run('npm', ['install'], 180000);
    else throw new Error('npm is required for this application');
  }

  if (buildCommand && buildCommand !== 'none') {
    const built = spawnSync('/bin/bash', ['-lc', buildCommand], {
      cwd: workDir,
      env: { ...process.env, ...env, PORT: String(appPort) },
      encoding: 'utf8',
      timeout: 300000,
    });
    if (built.error) throw built.error;
    if (built.status !== 0) throw new Error((built.stderr || built.stdout || 'Application build failed').trim());
  }

  spawnSync('systemctl', ['stop', unit], { stdio: 'ignore' });
  spawnSync('systemctl', ['reset-failed', unit], { stdio: 'ignore' });

  const envArgs = Object.entries({ ...env, PORT: String(appPort) })
    .flatMap(([key, value]) => ['--setenv', `${key}=${value}`]);
  const result = spawnSync('systemd-run', [
    '--unit', unit.replace(/\.service$/, ''),
    '--property', `WorkingDirectory=${workDir}`,
    '--property', 'Restart=always',
    '--property', 'RestartSec=3',
    ...envArgs,
    '/bin/bash', '-lc', startCommand,
  ], { encoding: 'utf8', timeout: 30000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'Unable to start application').trim());

  const state: NovaApplication = {
    id, name, sourceType: 'git', repoUrl, branch, buildCommand, startCommand, outputDir,
    env, port: appPort, domain, workDir, unit, status: 'Running',
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  saveJson(applicationFile(id), state);
  return applicationStatus(state);
}

app.get('/v1/apps', (_req, res) => {
  res.json(listJson<NovaApplication>(appsDir).map(applicationStatus));
});

app.post('/v1/apps', (req, res) => {
  try {
    if (String(req.body?.sourceType || 'git') !== 'git') {
      return res.status(400).json({ error: 'Nova application runtime currently supports Git deployments on this host' });
    }
    const appState = deployApplication(req.body);
    res.status(201).json(appState);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Application deployment failed' });
  }
});

app.post('/v1/apps/:id/redeploy', (req, res) => {
  try {
    const current = readJson<NovaApplication>(applicationFile(req.params.id));
    res.json(deployApplication(req.body || {}, current));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Application redeploy failed' });
  }
});

app.post('/v1/apps/:id/action', (req, res) => {
  try {
    const current = readJson<NovaApplication>(applicationFile(req.params.id));
    const action = String(req.body?.action || '');
    if (!['start', 'stop', 'restart'].includes(action)) return res.status(400).json({ error: 'Unsupported application action' });
    run('systemctl', [action, current.unit], 30000);
    res.json(applicationStatus(current));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Application action failed' });
  }
});

app.get('/v1/apps/:id/logs', (req, res) => {
  try {
    const current = readJson<NovaApplication>(applicationFile(req.params.id));
    const output = spawnSync('journalctl', ['-u', current.unit, '-n', '200', '--no-pager', '-o', 'cat'], { encoding: 'utf8', timeout: 30000 });
    res.json({ logs: (output.stdout || output.stderr || '').split(/\r?\n/).filter(Boolean) });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unable to read application logs' });
  }
});

app.listen(port, bind, () => {
  console.log(`Nova Agent listening on ${bind}:${port}`);
  void restoreLoadBalancers();
});
