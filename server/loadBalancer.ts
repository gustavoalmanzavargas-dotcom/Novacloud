// NovaCloud internal TCP load balancer runtime — the real proxy behind
// the load-balancer records the Nova Agent stores. Listens on one
// address (the tenant bridge gateway), proxies each TCP connection
// round-robin to a target that is not known-unhealthy, retries the
// next target when a connect fails before any client bytes move, and
// runs TCP health checks on the configured interval/thresholds.
// Pure Node net; no fake success — start() rejects when the listen
// address cannot be bound, and the agent reports applied:false.
// Proprietary, not open source.

import net from 'net';
import {
  pickLoadBalancerTarget,
  type LoadBalancerConfig,
  type LoadBalancerTargetHealth,
} from './infraCore.ts';

export interface LoadBalancerTargetState {
  ip: string;
  port: number;
  health: LoadBalancerTargetHealth;
  consecutiveSuccesses: number;
  consecutiveFailures: number;
  connections: number;
  connectFailures: number;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface RunningLoadBalancer {
  listenAddress: string;
  listenerPort: number;
  targets: LoadBalancerTargetState[];
  totalConnections: number;
  refusedNoHealthyTarget: number;
  startedAt: string;
  /** Run one health-check pass now (also runs on the interval). */
  checkHealthNow: () => Promise<void>;
  close: () => Promise<void>;
}

function probeTarget(ip: string, port: number, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port });
    let settled = false;
    const done = (error: string | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(error);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(null));
    socket.once('timeout', () => done(`health check timed out after ${timeoutMs}ms`));
    socket.once('error', (error) => done(error.message));
  });
}

/**
 * Start proxying. Resolves only once the listener is actually bound;
 * rejects with the bind error otherwise (address not on this host,
 * port in use, privileged port without rights) so callers never
 * report a load balancer that is not listening.
 */
export function startLoadBalancer(
  config: LoadBalancerConfig,
  listenAddress: string,
): Promise<RunningLoadBalancer> {
  const targets: LoadBalancerTargetState[] = config.targets.map((target) => ({
    ip: target.ip,
    port: target.port,
    health: 'unknown',
    consecutiveSuccesses: 0,
    consecutiveFailures: 0,
    connections: 0,
    connectFailures: 0,
    lastCheckedAt: null,
    lastError: null,
  }));
  let cursor = 0;
  let totalConnections = 0;
  let refusedNoHealthyTarget = 0;
  let healthTimer: NodeJS.Timeout | null = null;
  let closed = false;

  const checkHealthNow = async (): Promise<void> => {
    await Promise.all(targets.map(async (target) => {
      const error = await probeTarget(
        target.ip, target.port, config.healthCheck.timeoutSeconds * 1000);
      target.lastCheckedAt = new Date().toISOString();
      if (error === null) {
        target.consecutiveSuccesses += 1;
        target.consecutiveFailures = 0;
        target.lastError = null;
        if (target.consecutiveSuccesses >= config.healthCheck.healthyThreshold) {
          target.health = 'healthy';
        }
      } else {
        target.consecutiveFailures += 1;
        target.consecutiveSuccesses = 0;
        target.lastError = error;
        if (target.consecutiveFailures >= config.healthCheck.unhealthyThreshold) {
          target.health = 'unhealthy';
        }
      }
    }));
  };

  const server = net.createServer((client) => {
    client.pause();
    const tried = new Set<number>();
    const attempt = (): void => {
      const health = targets.map((target, index) => (
        tried.has(index) ? 'unhealthy' as const : target.health));
      const pick = pickLoadBalancerTarget(health, cursor);
      if (!pick) {
        refusedNoHealthyTarget += 1;
        client.destroy();
        return;
      }
      cursor = pick.nextCursor;
      tried.add(pick.index);
      const target = targets[pick.index];
      const upstream = net.connect({ host: target.ip, port: target.port });
      let connected = false;
      upstream.once('connect', () => {
        connected = true;
        target.connections += 1;
        totalConnections += 1;
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
      });
      upstream.once('error', () => {
        if (connected) {
          client.destroy();
          return;
        }
        // Connect failed before any client bytes moved: count it
        // toward health and retry the next target.
        target.connectFailures += 1;
        target.consecutiveFailures += 1;
        target.consecutiveSuccesses = 0;
        if (target.consecutiveFailures >= config.healthCheck.unhealthyThreshold) {
          target.health = 'unhealthy';
        }
        attempt();
      });
      client.once('error', () => upstream.destroy());
      client.once('close', () => upstream.destroy());
    };
    attempt();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listenerPort, listenAddress, () => {
      server.removeListener('error', reject);
      server.on('error', () => { /* listener errors after bind: keep serving */ });
      void checkHealthNow();
      healthTimer = setInterval(() => { void checkHealthNow(); },
        config.healthCheck.intervalSeconds * 1000);
      healthTimer.unref();
      resolve({
        listenAddress,
        listenerPort: config.listenerPort,
        targets,
        get totalConnections() { return totalConnections; },
        get refusedNoHealthyTarget() { return refusedNoHealthyTarget; },
        startedAt: new Date().toISOString(),
        checkHealthNow,
        close: () => new Promise<void>((done) => {
          if (closed) return done();
          closed = true;
          if (healthTimer) clearInterval(healthTimer);
          server.close(() => done());
        }),
      });
    });
  });
}
