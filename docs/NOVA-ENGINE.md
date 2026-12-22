# Nova Engine in NovaCloud

NovaCloud's server runs on the shared Cyverax Nova core engine,
`@cyverax/nova-engine@0.2.0`, vendored under `vendor/nova-engine/` (see
`VENDOR.md` there). All engine wiring goes through one adapter,
`server/novaAdapter.ts`. Nexus Workspace / NovaNexus is excluded from Nova
Engine and does not integrate it. UI design is unchanged.

## What is integrated

- **Login throttling**: `POST /api/auth/login` previously had no rate limit.
  It now goes through the engine `RateLimiter` (token bucket): burst of 10
  attempts per IP+account, then one token per 90 seconds; excess returns
  HTTP 429 with `Retry-After`. IP comes from Express `req.ip`, honoring the
  app's existing `trust proxy` setting (Cloudflare Tunnel / reverse proxy
  deployments keep working; LAN first-run is unaffected).
- **Real stats**: `GET /api/health` includes `novaEngine` with the engine
  version and live limiter counters (allowed/rejected/trackedKeys).

## Not yet adopted (next, in order)

- `NovaCache` for cluster/host summary reads, `BoundedPipeline` for job
  dispatch, `NovaScheduler` for sync/backup schedules — one hot path at a
  time, benchmarked, per the engine rollout plan.
- Native Rust/C/Go components: no Node binding exists yet; the measured
  native wins (cache get, redaction) apply when those paths are adopted
  with a real binding, not by vendoring unused native code.

## Verify

```sh
node --test test/nova-engine.test.mjs
npm run lint   # tsc --noEmit
npm run build
```
