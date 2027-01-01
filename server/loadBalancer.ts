// NovaCloud internal TCP load balancer runtime — the real proxy behind
// the load-balancer records the Nova Agent stores. Listens on one
// address (the tenant bridge gateway), proxies each TCP connection
// round-robin (default), least-connections, source-IP hash
// (sticky per client address), or weighted round-robin (smooth,
// per-target weight) to a target that is not
// known-unhealthy, not draining and under its maxConnections cap
// (pending connects reserve their slot at pick time), retries the
// next target when a connect fails (or times out at the health-check
// timeout, so a blackholed target cannot stall the client) before
// any client bytes move, and runs TCP health checks on the
// configured interval/thresholds. close() terminates live proxied
// connections so reconfiguring/removing a balancer never hangs.
// Optional idleTimeoutSeconds terminates a proxied connection
// after that many seconds with no bytes in either direction
// (0/absent = disabled, the old behaviour).
// Pure Node net; no fake success — start() rejects when the listen
// address cannot be bound, and the agent reports applied:false.
// Proprietary, not open source.

import net from 'net';
import {
  pickLeastConnectionsTarget,
  pickLoadBalancerTarget,
  pickSourceIpHashTarget,
  pickWeightedRoundRobinTarget,
  type LoadBalancerAlgorithm,
  type LoadBalancerConfig,
  type LoadBalancerTargetHealth,
} from './infraCore.ts';

export interface LoadBalancerTargetState {
  ip: string;
  port: number;
  weight: number;
  maxConnections: number;
  draining: boolean;
  health: LoadBalancerTargetHealth;
  consecutiveSuccesses: number;
  consecutiveFailures: number;
  connections: number;
  /** Live proxied connections right now (runtime only). */
  activeConnections: number;
  /** Connects in flight, slot reserved at pick time (runtime only). */
  pendingConnections: number;
  connectFailures: number;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface RunningLoadBalancer {
  listenAddress: string;
  listenerPort: number;
  algorithm: LoadBalancerAlgorithm;
  targets: LoadBalancerTargetState[];
  totalConnections: number;
  refusedNoHealthyTarget: number;
  /** Refused because every non-unhealthy target was draining/at cap. */
  refusedNoEligibleTarget: number;
  /** Proxied connections terminated by the idle timeout. */
  idleTimeouts: number;
  idleTimeoutSeconds: number;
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
    // Records stored before weights existed have no field: weight 1.
    weight: Number.isInteger(target.weight) && target.weight >= 1 && target.weight <= 100
      ? target.weight : 1,
    maxConnections: Number.isInteger(target.maxConnections)
      && target.maxConnections >= 0 && target.maxConnections <= 10000
      ? target.maxConnections : 0,
    draining: target.draining === true,
    health: 'unknown',
    consecutiveSuccesses: 0,
    consecutiveFailures: 0,
    connections: 0,
    activeConnections: 0,
    pendingConnections: 0,
    connectFailures: 0,
    lastCheckedAt: null,
    lastError: null,
  }));
  let cursor = 0;
  let currentWeights: number[] = targets.map(() => 0);
  let totalConnections = 0;
  let refusedNoHealthyTarget = 0;
  let refusedNoEligibleTarget = 0;
  let idleTimeouts = 0;
  const idleTimeoutSeconds = Number.isInteger(config.idleTimeoutSeconds)
    && config.idleTimeoutSeconds > 0 && config.idleTimeoutSeconds <= 86400
    ? config.idleTimeoutSeconds : 0;
  let healthTimer: NodeJS.Timeout | null = null;
  let closed = false;
  const liveClients = new Set<net.Socket>();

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
    liveClients.add(client);
    client.once('close', () => liveClients.delete(client));
    client.pause();
    const tried = new Set<number>();
    const attempt = (): void => {
      // Eligible = not tried, not known-unhealthy, not draining, and
      // under its connection cap counting pending connects (slot is
      // reserved at pick time, so a burst cannot overshoot the cap
      // or pile onto one least-connections target before connects land).
      const health = targets.map((target, index) => (
        tried.has(index) || target.draining
        || (target.maxConnections > 0
          && target.activeConnections + target.pendingConnections >= target.maxConnections)
          ? 'unhealthy' as const : target.health));
      // Records stored before algorithms existed have no field:
      // they were round-robin, and stay round-robin.
      const weighted = config.algorithm === 'weighted_round_robin'
        ? pickWeightedRoundRobinTarget(
          health, targets.map((target) => target.weight), currentWeights)
        : null;
      if (weighted) currentWeights = weighted.nextCurrentWeights;
      const pick = weighted
        ?? (config.algorithm === 'least_connections'
          ? pickLeastConnectionsTarget(
            health,
            targets.map((target) => target.activeConnections + target.pendingConnections),
            cursor)
          : config.algorithm === 'source_ip_hash'
            ? pickSourceIpHashTarget(health, client.remoteAddress || '')
            : pickLoadBalancerTarget(health, cursor));
      if (!pick) {
        // Honest split: all known-unhealthy/tried vs some healthy but
        // draining or at their connection cap.
        if (targets.some((target, index) => !tried.has(index)
          && target.health !== 'unhealthy')) refusedNoEligibleTarget += 1;
        else refusedNoHealthyTarget += 1;
        client.destroy();
        return;
      }
      cursor = pick.nextCursor;
      tried.add(pick.index);
      const target = targets[pick.index];
      target.pendingConnections += 1;
      const upstream = net.connect({ host: target.ip, port: target.port });
      // Connect deadline: a target that silently drops SYNs would
      // otherwise stall this client until the OS TCP timeout
      // (minutes) instead of failing over to the next target.
      upstream.setTimeout(config.healthCheck.timeoutSeconds * 1000, () => {
        upstream.destroy(new Error(
          `connect timed out after ${config.healthCheck.timeoutSeconds}s`));
      });
      let connected = false;
      let countedActive = false;
      let countedPending = true;
      const releasePending = () => {
        if (!countedPending) return;
        countedPending = false;
        target.pendingConnections = Math.max(0, target.pendingConnections - 1);
      };
      const releaseActive = () => {
        releasePending();
        if (!countedActive) return;
        countedActive = false;
        target.activeConnections = Math.max(0, target.activeConnections - 1);
      };
      upstream.once('connect', () => {
        upstream.setTimeout(0);
        connected = true;
        releasePending();
        countedActive = true;
        target.connections += 1;
        target.activeConnections += 1;
        totalConnections += 1;
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
        if (idleTimeoutSeconds > 0) {
          let idleTimer: NodeJS.Timeout | null = null;
          const armIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              idleTimeouts += 1;
              client.destroy();
              upstream.destroy();
            }, idleTimeoutSeconds * 1000);
            idleTimer.unref();
          };
          armIdle();
          client.on('data', armIdle);
          upstream.on('data', armIdle);
          const clearIdle = () => { if (idleTimer) clearTimeout(idleTimer); };
          client.once('close', clearIdle);
          upstream.once('close', clearIdle);
        }
      });
      upstream.once('close', releaseActive);
      upstream.once('error', () => {
        if (connected) {
          client.destroy();
          return;
        }
        // Connect failed before any client bytes moved: count it
        // toward health and retry the next target.
        releasePending();
        target.connectFailures += 1;
        target.consecutiveFailures += 1;
        target.consecutiveSuccesses = 0;
        if (target.consecutiveFailures >= config.healthCheck.unhealthyThreshold) {
          target.health = 'unhealthy';
        }
        attempt();
      });
      client.once('error', () => { releaseActive(); upstream.destroy(); });
      client.once('close', () => { releaseActive(); upstream.destroy(); });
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
        algorithm: config.algorithm === 'least_connections'
          || config.algorithm === 'source_ip_hash'
          || config.algorithm === 'weighted_round_robin'
          ? config.algorithm : 'round_robin',
        targets,
        get totalConnections() { return totalConnections; },
        get refusedNoHealthyTarget() { return refusedNoHealthyTarget; },
        get refusedNoEligibleTarget() { return refusedNoEligibleTarget; },
        get idleTimeouts() { return idleTimeouts; },
        idleTimeoutSeconds,
        startedAt: new Date().toISOString(),
        checkHealthNow,
        close: () => new Promise<void>((done) => {
          if (closed) return done();
          closed = true;
          if (healthTimer) clearInterval(healthTimer);
          // server.close() alone waits forever on idle proxied
          // connections; terminate them so removal/reconfigure
          // completes and the listener port is actually freed.
          for (const client of liveClients) client.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}
