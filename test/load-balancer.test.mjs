import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { validateLoadBalancer } from '../server/infraCore.ts';
import { startLoadBalancer } from '../server/loadBalancer.ts';

function backend(name) {
  const server = net.createServer((socket) => {
    socket.on('data', () => socket.end(name));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function request(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write('ping'));
    let data = '';
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
    socket.setTimeout(5000, () => reject(new Error('request timed out')));
  });
}

test('load balancer: round-robin across real backends, health tracked', async () => {
  const a = await backend('a');
  const b = await backend('b');
  const config = validateLoadBalancer({
    name: 'web', listenerPort: 18080,
    targets: [
      { ip: '127.0.0.1', port: a.port },
      { ip: '127.0.0.1', port: b.port },
    ],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  // Ephemeral listener: bind port 0 through a config override is not
  // allowed by validation (1-65535), so grab a free port first.
  const probe = await backend('probe');
  config.listenerPort = probe.port;
  await new Promise((resolve) => probe.server.close(resolve));

  const lb = await startLoadBalancer(config, '127.0.0.1');
  try {
    await lb.checkHealthNow();
    assert.deepEqual(lb.targets.map((t) => t.health), ['healthy', 'healthy']);
    const answers = [
      await request(config.listenerPort),
      await request(config.listenerPort),
      await request(config.listenerPort),
      await request(config.listenerPort),
    ];
    assert.deepEqual(answers, ['a', 'b', 'a', 'b']);
    assert.equal(lb.totalConnections, 4);
    assert.deepEqual(lb.targets.map((t) => t.connections), [2, 2]);
  } finally {
    await lb.close();
    a.server.close();
    b.server.close();
  }
});

test('load balancer: dead target marked unhealthy and skipped', async () => {
  const alive = await backend('alive');
  const dead = await backend('dead');
  const deadPort = dead.port;
  await new Promise((resolve) => dead.server.close(resolve));
  const probe = await backend('probe');
  const listenerPort = probe.port;
  await new Promise((resolve) => probe.server.close(resolve));

  const config = validateLoadBalancer({
    name: 'web', listenerPort,
    targets: [
      { ip: '127.0.0.1', port: deadPort },
      { ip: '127.0.0.1', port: alive.port },
    ],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  const lb = await startLoadBalancer(config, '127.0.0.1');
  try {
    await lb.checkHealthNow();
    assert.equal(lb.targets[0].health, 'unhealthy');
    assert.ok(lb.targets[0].lastError);
    assert.equal(lb.targets[1].health, 'healthy');
    assert.equal(await request(listenerPort), 'alive');
    assert.equal(await request(listenerPort), 'alive');
    assert.equal(lb.targets[0].connections, 0);
  } finally {
    await lb.close();
    alive.server.close();
  }
});

test('load balancer: bind failure rejects instead of faking success', async () => {
  const config = validateLoadBalancer({
    name: 'web', listenerPort: 18081,
    targets: [{ ip: '127.0.0.1', port: 9 }],
  });
  // 192.0.2.1 (TEST-NET) is not an address on this host.
  await assert.rejects(startLoadBalancer(config, '192.0.2.1'));
});

test('load balancer: least-connections avoids the busy target, active counts live', async () => {
  // Backend a holds its first data connection open; b answers at once.
  let releaseA;
  const held = new Promise((resolve) => { releaseA = resolve; });
  let aHeld = false;
  const aServer = net.createServer((socket) => {
    socket.on('data', async () => {
      if (!aHeld) { aHeld = true; await held; }
      socket.end('a');
    });
  });
  await new Promise((resolve) => aServer.listen(0, '127.0.0.1', resolve));
  const b = await backend('b');
  const probe = await backend('probe');
  const listenerPort = probe.port;
  await new Promise((resolve) => probe.server.close(resolve));

  const config = validateLoadBalancer({
    name: 'web', listenerPort, algorithm: 'least_connections',
    targets: [
      { ip: '127.0.0.1', port: aServer.address().port },
      { ip: '127.0.0.1', port: b.port },
    ],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  const lb = await startLoadBalancer(config, '127.0.0.1');
  try {
    assert.equal(lb.algorithm, 'least_connections');
    await lb.checkHealthNow();
    const first = request(listenerPort); // lands on a and is held
    for (let i = 0; i < 100 && lb.targets[0].activeConnections !== 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(lb.targets[0].activeConnections, 1);
    // a is busy (1 active), b idle: both next requests go to b, where
    // round-robin would have sent the third back to a.
    assert.equal(await request(listenerPort), 'b');
    assert.equal(await request(listenerPort), 'b');
    releaseA();
    assert.equal(await first, 'a');
    for (let i = 0; i < 100
      && lb.targets.some((t) => t.activeConnections !== 0); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(lb.targets.map((t) => t.activeConnections), [0, 0]);
    assert.deepEqual(lb.targets.map((t) => t.connections), [1, 2]);
  } finally {
    releaseA();
    await lb.close();
    aServer.close();
    b.server.close();
  }
});

test('load balancer: source-ip hash pins one client to one target', async () => {
  const a = await backend('a');
  const b = await backend('b');
  const probe = await backend('probe');
  const listenerPort = probe.port;
  await new Promise((resolve) => probe.server.close(resolve));
  const config = validateLoadBalancer({
    name: 'web', listenerPort, algorithm: 'source_ip_hash',
    targets: [
      { ip: '127.0.0.1', port: a.port },
      { ip: '127.0.0.1', port: b.port },
    ],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  const lb = await startLoadBalancer(config, '127.0.0.1');
  try {
    assert.equal(lb.algorithm, 'source_ip_hash');
    await lb.checkHealthNow();
    // Every request in this test comes from 127.0.0.1, so all four
    // land on the same backend — round-robin would alternate a/b.
    const answers = [];
    for (let i = 0; i < 4; i += 1) answers.push(await request(listenerPort));
    assert.ok(answers.every((x) => x === answers[0]), answers.join(','));
    const counts = lb.targets.map((x) => x.connections).sort();
    assert.deepEqual(counts, [0, 4]);
  } finally {
    await lb.close();
    a.server.close();
    b.server.close();
  }
});

test('load balancer: weighted round-robin live 3:1 distribution', async () => {
  const a = await backend('a');
  const b = await backend('b');
  const probe = await backend('probe');
  const listenerPort = probe.port;
  await new Promise((resolve) => probe.server.close(resolve));
  const config = validateLoadBalancer({
    name: 'web', listenerPort, algorithm: 'weighted_round_robin',
    targets: [
      { ip: '127.0.0.1', port: a.port, weight: 3 },
      { ip: '127.0.0.1', port: b.port, weight: 1 },
    ],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  const lb = await startLoadBalancer(config, '127.0.0.1');
  try {
    assert.equal(lb.algorithm, 'weighted_round_robin');
    assert.deepEqual(lb.targets.map((t) => t.weight), [3, 1]);
    await lb.checkHealthNow();
    const answers = [];
    for (let i = 0; i < 8; i += 1) answers.push(await request(listenerPort));
    assert.deepEqual(answers, ['a', 'a', 'b', 'a', 'a', 'a', 'b', 'a']);
    assert.deepEqual(lb.targets.map((t) => t.connections), [6, 2]);
  } finally {
    await lb.close();
    a.server.close();
    b.server.close();
  }
});

test('load balancer: draining target skipped, maxConnections cap held, refusals honest', async () => {
  let releaseA;
  const held = new Promise((resolve) => { releaseA = resolve; });
  let aHeld = false;
  const aServer = net.createServer((socket) => {
    socket.on('data', async () => {
      if (!aHeld) { aHeld = true; await held; }
      socket.end('a');
    });
  });
  await new Promise((resolve) => aServer.listen(0, '127.0.0.1', resolve));
  const b = await backend('b');
  const c = await backend('c');
  const probe = await backend('probe');
  const listenerPort = probe.port;
  await new Promise((resolve) => probe.server.close(resolve));

  const config = validateLoadBalancer({
    name: 'web', listenerPort,
    targets: [
      { ip: '127.0.0.1', port: aServer.address().port, maxConnections: 1 },
      { ip: '127.0.0.1', port: b.port },
      { ip: '127.0.0.1', port: c.port, draining: true },
    ],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  const lb = await startLoadBalancer(config, '127.0.0.1');
  try {
    assert.deepEqual(lb.targets.map((t) => [t.maxConnections, t.draining]),
      [[1, false], [0, false], [0, true]]);
    await lb.checkHealthNow();
    const first = request(listenerPort); // a, held (cap 1 reached)
    for (let i = 0; i < 100 && lb.targets[0].activeConnections !== 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(lb.targets[0].activeConnections, 1);
    assert.equal(lb.targets[0].pendingConnections, 0);
    // a at cap, c draining: both next requests go to b.
    assert.equal(await request(listenerPort), 'b');
    assert.equal(await request(listenerPort), 'b');
    assert.equal(lb.targets[2].connections, 0, 'draining target got no new connections');
    releaseA();
    assert.equal(await first, 'a');
  } finally {
    releaseA();
    await lb.close();
    aServer.close(); b.server.close(); c.server.close();
  }

  // Every target draining: connection refused, counted as
  // no-eligible (not no-healthy — the target is healthy).
  const probe2 = await backend('probe2');
  const listener2 = probe2.port;
  await new Promise((resolve) => probe2.server.close(resolve));
  const only = await backend('only');
  const config2 = validateLoadBalancer({
    name: 'web2', listenerPort: listener2,
    targets: [{ ip: '127.0.0.1', port: only.port, draining: true }],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  const lb2 = await startLoadBalancer(config2, '127.0.0.1');
  try {
    await lb2.checkHealthNow();
    assert.equal(lb2.targets[0].health, 'healthy');
    await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: listener2 },
        () => socket.write('ping'));
      socket.on('data', () => resolve());
      socket.on('error', () => resolve());
      socket.on('close', () => resolve());
      socket.setTimeout(3000, () => { socket.destroy(); resolve(); });
    });
    assert.equal(lb2.refusedNoEligibleTarget, 1);
    assert.equal(lb2.refusedNoHealthyTarget, 0);
    assert.equal(lb2.targets[0].connections, 0);
  } finally {
    await lb2.close();
    only.server.close();
  }
});

test('load balancer: close terminates live proxied connections', async () => {
  // Backend that accepts and holds the connection open.
  const held = net.createServer((socket) => { socket.on('data', () => {}); });
  await new Promise((r) => held.listen(0, '127.0.0.1', r));
  const probe = await backend('probe');
  const listenerPort = probe.port;
  await new Promise((r) => probe.server.close(r));
  const config = validateLoadBalancer({
    name: 'web', listenerPort,
    targets: [{ ip: '127.0.0.1', port: held.address().port }],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  const lb = await startLoadBalancer(config, '127.0.0.1');
  const client = net.connect({ host: '127.0.0.1', port: listenerPort },
    () => client.write('ping'));
  client.on('error', () => {});
  try {
    for (let i = 0; i < 40 && lb.targets[0].activeConnections !== 1; i++)
      await new Promise((r) => setTimeout(r, 50));
    assert.equal(lb.targets[0].activeConnections, 1);
    const closed = await Promise.race([
      lb.close().then(() => true),
      new Promise((r) => setTimeout(() => r(false), 2000)),
    ]);
    assert.equal(closed, true, 'close() must not hang on a live connection');
    await Promise.race([
      new Promise((r) => client.once('close', r)),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
    assert.equal(client.destroyed, true);
  } finally {
    client.destroy();
    await lb.close();
    held.close();
  }
});

test('load balancer: blackholed target connect times out and fails over', async () => {
  const alive = await backend('alive');
  const probe = await backend('probe');
  const listenerPort = probe.port;
  await new Promise((r) => probe.server.close(r));
  const config = validateLoadBalancer({
    name: 'web', listenerPort,
    targets: [
      // Unroutable: SYNs get no answer (or an immediate route error);
      // either way the client must reach the alive target promptly.
      { ip: '10.255.255.1', port: 65000 },
      { ip: '127.0.0.1', port: alive.port },
    ],
    // Threshold 5 keeps the blackhole eligible after one failed
    // health probe, so the connect path itself is exercised.
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 1, unhealthyThreshold: 5, healthyThreshold: 1 },
  });
  const lb = await startLoadBalancer(config, '127.0.0.1');
  try {
    const started = Date.now();
    assert.equal(await request(listenerPort), 'alive');
    assert.ok(Date.now() - started < 4000,
      'failover must happen at the connect timeout, not the OS TCP timeout');
    assert.ok(lb.targets[0].connectFailures >= 1);
    assert.equal(lb.targets[1].connections, 1);
  } finally {
    await lb.close();
    alive.server.close();
  }
});

test('load balancer: idle timeout terminates silent connection, activity resets it', async () => {
  const held = net.createServer((socket) => {
    socket.on('data', (d) => socket.write(d)); // echo, stay open
  });
  await new Promise((r) => held.listen(0, '127.0.0.1', r));
  const probe = await backend('probe');
  const listenerPort = probe.port;
  await new Promise((r) => probe.server.close(r));
  assert.throws(() => validateLoadBalancer({
    name: 'web', listenerPort, idleTimeoutSeconds: 86401,
    targets: [{ ip: '127.0.0.1', port: held.address().port }],
  }), /idleTimeoutSeconds/);
  const config = validateLoadBalancer({
    name: 'web', listenerPort, idleTimeoutSeconds: 1,
    targets: [{ ip: '127.0.0.1', port: held.address().port }],
    healthCheck: { intervalSeconds: 60, timeoutSeconds: 2, unhealthyThreshold: 1, healthyThreshold: 1 },
  });
  assert.equal(config.idleTimeoutSeconds, 1);
  const lb = await startLoadBalancer(config, '127.0.0.1');
  const client = net.connect({ host: '127.0.0.1', port: listenerPort });
  client.on('error', () => {});
  try {
    await new Promise((r) => client.once('connect', r));
    // Activity at 600ms resets the 1s idle clock: still open at 1.4s.
    await new Promise((r) => setTimeout(r, 600));
    client.write('ping');
    await new Promise((r) => client.once('data', r));
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(client.destroyed, false, 'activity must reset the idle clock');
    assert.equal(lb.idleTimeouts, 0);
    // Silence now: terminated within the next idle window.
    await Promise.race([
      new Promise((r) => client.once('close', r)),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
    assert.equal(client.destroyed, true, 'silent connection must be terminated');
    assert.equal(lb.idleTimeouts, 1);
  } finally {
    client.destroy();
    await lb.close();
    held.close();
  }
});
