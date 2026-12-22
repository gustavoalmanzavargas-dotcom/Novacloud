# Nova Engine in NovaCloud

NovaCloud's server runs on the shared Cyverax Nova core engine,
`@cyverax/nova-engine@0.2.1`, vendored under `vendor/nova-engine/` at pin
`118513c78254c791bcc30b3cf8202bf8012fe17f` (see `VENDOR.md` there).
Proprietary, not open source. All engine wiring goes through one adapter,
`server/novaAdapter.ts`. Nexus Workspace / NovaNexus is excluded from Nova
Engine and does not integrate it. UI design is unchanged.

## What is integrated

- **Login throttling**: `POST /api/auth/login` token bucket, burst of 10
  attempts per IP+account, then one token per 90 seconds; HTTP 429 with
  `Retry-After`. Behind it, account+IP lockout: 5 failures lock for
  15 minutes. Unknown accounts compare against a dummy bcrypt hash.
- **Write rate limiting**: mutating `/api` requests burst of 120 per
  user-or-IP, refilling 2/second. Reads and login/logout are untouched.
- **Cluster summary cache**: `NovaCache`, 5s TTL, single-flight. A fresh
  hit skips the agent inventory sync and the five summary queries;
  inventory sync invalidates the entry. Bounded staleness: 5 seconds.
- **Session-user cache**: `NovaCache`, 15s TTL. `requireAuth` re-checks
  the account is still active and reads its current role on every
  request without a database query each time; IAM role/active edits
  invalidate immediately. The `viewer` role is read-only API-wide.
- **Real stats**: `GET /api/health` includes `novaEngine` with the engine
  version and live limiter/cache counters.
- Sessions regenerate on login; the session cookie is httpOnly,
  SameSite=Lax, and Secure automatically on HTTPS (own domain /
  Cloudflare Tunnel) while staying usable on LAN HTTP
  (`COOKIE_SECURE=true|false` forces it). `TRUST_PROXY=0` for a direct
  install with no proxy; default trusts one hop (Nginx/Tunnel).

## Not yet adopted (next, in order)

- `BoundedPipeline` for job dispatch, `NovaScheduler` for sync/backup
  schedules — one hot path at a time, benchmarked.
- Native Rust/C/Go components: no Node binding exists yet; the measured
  native wins apply when those paths are adopted with a real binding.

## Verify

```sh
npm test
npm run lint   # tsc --noEmit
npm run build
```
