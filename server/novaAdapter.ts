// Nova Engine adapter — the single place NovaCloud touches the shared
// Cyverax Nova core engine (@cyverax/nova-engine 0.2.2, vendored under
// vendor/nova-engine/ at pin 7744e91; see vendor/nova-engine/VENDOR.md).
// Proprietary, not open source. Nexus Workspace / NovaNexus is excluded
// from Nova Engine by the owner's direction and does not integrate it.
//
// Adopted hot paths:
// 1. Login throttling: POST /api/auth/login token bucket, burst of 10 per
//    IP+account, refilling one token per 90 seconds (account lockout in
//    server.ts is the second brake).
// 2. Write rate limiting: mutating /api requests burst of 120 per
//    user-or-IP, refilling 2/second; reads and login/logout untouched.
// 3. NovaCache for the cluster summary (5s TTL, single-flight): the
//    dashboard polls it and each miss runs five PostgreSQL queries plus an
//    agent inventory sync. Invalidated after every inventory sync.
// 4. NovaCache for session-user lookups (15s TTL): requireAuth re-checks
//    that the account still exists, is active, and what its role is,
//    without a database query on every request. Invalidated on IAM edits.
// 5. BoundedPipeline for outbound mail relay passes: concurrency 1,
//    one queued follow-up, further passes rejected honestly instead of
//    racing the same due queue items and double-delivering.
import type { NextFunction, Request, Response } from 'express';
// @ts-ignore -- vendored compiled engine; types ship beside it in dist/
import { RateLimiter, NovaCache, BoundedPipeline, QueueFullError, NOVA_ENGINE_VERSION } from '../vendor/nova-engine/dist/index.js';

export const loginLimiter = new RateLimiter({
  capacity: 10,
  refillPerSecond: 10 / 900,
  maxKeys: 50_000,
});

let loginAllowed = 0;
let loginRejected = 0;

export function loginRateLimit(req: Request, res: Response, next: NextFunction) {
  const email = String((req.body as any)?.email || '').trim().toLowerCase();
  // req.ip honors the app's `trust proxy` setting.
  const key = `${req.ip || 'unknown'}|${email}`;
  if (!loginLimiter.allow(key)) {
    loginRejected++;
    const retryAfterSeconds = Math.max(1, Math.ceil(loginLimiter.retryAfterMs(key) / 1000));
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({ error: 'Too many login attempts; retry later' });
  }
  loginAllowed++;
  return next();
}

export const writeLimiter = new RateLimiter({
  capacity: 120,
  refillPerSecond: 2,
  maxKeys: 50_000,
});
let writesAllowed = 0;
let writesRejected = 0;

export function writeRateLimit(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.path === '/api/auth/login' || req.path === '/api/auth/logout') return next();
  const userId = (req as any).session?.userId;
  const key = userId ? `user:${userId}` : `ip:${req.ip || 'unknown'}`;
  if (!writeLimiter.allow(key)) {
    writesRejected++;
    const retryAfterSeconds = Math.max(1, Math.ceil(writeLimiter.retryAfterMs(key) / 1000));
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({ error: 'Too many requests; retry later' });
  }
  writesAllowed++;
  return next();
}

// Cluster summary cache: 5s TTL, single-flight via getOrLoad.
export const clusterCache: any = new NovaCache({ name: 'novacloud-cluster-summary', maxEntries: 4, defaultTtlMs: 5000 });
export function cachedClusterSummary<T>(loader: () => Promise<T>): Promise<T> {
  return clusterCache.getOrLoad('summary', loader, 5000);
}
export function peekClusterSummary<T>(): T | undefined {
  return clusterCache.get('summary') as T | undefined;
}
export function invalidateClusterCache(): void {
  clusterCache.invalidate('summary');
}

// Session-user cache: 15s TTL; IAM role/active edits invalidate the entry.
export interface SessionUser {
  id: string; email: string; role: string;
  tenantId: string | null;
  mustChangePassword: boolean;
  totpEnabled: boolean;
  emailVerified: boolean;
  passwordChangedAt: string | null;
}
export const sessionUserCache: any = new NovaCache({ name: 'novacloud-session-users', maxEntries: 10000, defaultTtlMs: 15000 });
export function cachedSessionUser(userId: string, loader: () => Promise<SessionUser | null>): Promise<SessionUser | null> {
  return sessionUserCache.getOrLoad(userId, loader, 15000);
}
export function invalidateSessionUser(userId: string): void {
  sessionUserCache.invalidate(userId);
}


// Outbound mail relay passes through a bounded pipeline. runRelayOnce
// reads due queue items without claiming them, so overlapping passes
// (60s timer + manual POST /api/novamail/relay/run) could deliver the
// same message twice. Concurrency 1 serializes passes; capacity 1 lets
// one follow-up pass queue (it picks up mail queued meanwhile); any
// further pass is rejected as busy, never silently overlapped.
interface RelayJob { pass: () => Promise<unknown>; result?: unknown }
export const relayPipeline: any = new BoundedPipeline({
  name: 'novacloud-mail-relay',
  concurrency: 1,
  capacity: 1,
  backpressure: 'reject',
  handler: async (job: RelayJob) => { job.result = await job.pass(); },
});
export async function runRelayPass<T>(pass: () => Promise<T>):
  Promise<{ skipped: false; result: T } | { skipped: true; reason: 'relay_pass_busy' }> {
  const job: RelayJob = { pass: pass as () => Promise<unknown> };
  try {
    await relayPipeline.submit(job);
  } catch (error) {
    if (error instanceof QueueFullError) return { skipped: true, reason: 'relay_pass_busy' };
    throw error;
  }
  return { skipped: false, result: job.result as T };
}

// Real counters from the running limiters/caches for /api/health.
export function novaEngineStats() {
  return {
    name: '@cyverax/nova-engine',
    version: NOVA_ENGINE_VERSION,
    loginLimiter: {
      allowed: loginAllowed,
      rejected: loginRejected,
      trackedKeys: loginLimiter.size,
      capacity: 10,
      refillPerSecond: 10 / 900,
    },
    writeLimiter: {
      allowed: writesAllowed,
      rejected: writesRejected,
      trackedKeys: writeLimiter.size,
      capacity: 120,
      refillPerSecond: 2,
    },
    clusterCache: clusterCache.stats(),
    sessionUserCache: sessionUserCache.stats(),
    relayPipeline: relayPipeline.snapshot(),
  };
}
