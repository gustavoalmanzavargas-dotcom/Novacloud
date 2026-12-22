// Nova Engine adapter — the single place NovaCloud touches the shared
// Cyverax Nova core engine (@cyverax/nova-engine 0.2.0, vendored under
// vendor/nova-engine/; see vendor/nova-engine/VENDOR.md).
// Nexus Workspace / NovaNexus is excluded from Nova Engine by the owner's
// direction and does not integrate this package.
//
// First hot path adopted: login throttling. POST /api/auth/login previously
// had no rate limit at all (bcrypt cost was the only brake). The engine
// token bucket allows a burst of 10 attempts per IP+account, then refills
// one token per 90 seconds. Keying by IP+account (not account alone) keeps
// an attacker from locking a victim out from elsewhere; keying by account
// too keeps a shared NAT/proxy IP from pooling everyone's budget.
import type { NextFunction, Request, Response } from 'express';
// @ts-ignore -- vendored compiled engine; types ship beside it in dist/
import { RateLimiter, NOVA_ENGINE_VERSION } from '../vendor/nova-engine/dist/index.js';

export const loginLimiter = new RateLimiter({
  capacity: 10,
  refillPerSecond: 10 / 900,
  maxKeys: 50_000,
});

let loginAllowed = 0;
let loginRejected = 0;

export function loginRateLimit(req: Request, res: Response, next: NextFunction) {
  const email = String((req.body as any)?.email || '').trim().toLowerCase();
  // req.ip honors the app's existing `trust proxy` setting.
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

// Real counters from the running limiter for /api/health. No fabricated numbers.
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
  };
}
