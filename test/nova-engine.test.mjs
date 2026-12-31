import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, NovaCache, NOVA_ENGINE_VERSION } from '../vendor/nova-engine/dist/index.js';

test('engine pin is 0.2.2', () => {
  assert.equal(NOVA_ENGINE_VERSION, '0.2.2');
});

test('rate limiter allows burst then rejects with retry-after', () => {
  const rl = new RateLimiter({ capacity: 3, refillPerSecond: 0.001, maxKeys: 100 });
  assert.equal(rl.allow('k'), true);
  assert.equal(rl.allow('k'), true);
  assert.equal(rl.allow('k'), true);
  assert.equal(rl.allow('k'), false);
  assert.ok(rl.retryAfterMs('k') > 0);
  assert.equal(rl.allow('other'), true); // per-key isolation
  assert.equal(rl.size, 2);
});

test('cache is single-flight, TTL-bound, and invalidatable', async () => {
  const cache = new NovaCache({ name: 'test', maxEntries: 4, defaultTtlMs: 50 });
  let loads = 0;
  const loader = async () => { loads++; await new Promise((r) => setTimeout(r, 10)); return { loads }; };
  const [a, b] = await Promise.all([
    cache.getOrLoad('summary', loader, 50),
    cache.getOrLoad('summary', loader, 50),
  ]);
  assert.equal(loads, 1); // concurrent misses load once
  assert.deepEqual(a, b);
  assert.deepEqual(cache.get('summary'), { loads: 1 });
  cache.invalidate('summary');
  assert.equal(cache.get('summary'), undefined);
  await cache.getOrLoad('summary', loader, 20);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cache.get('summary'), undefined); // expired, not stale-forever
  const stats = cache.stats();
  assert.ok(stats.hits >= 1 && stats.misses >= 1);
});

test('rate limiter eviction is fail-closed: fresh-key flood cannot reset a spent quota (0.2.2)', () => {
  const rl = new RateLimiter({ capacity: 1, refillPerSecond: 0.001, maxKeys: 2 });
  assert.equal(rl.allow('victim'), true);  // victim spends their only token
  assert.equal(rl.allow('other'), true);   // map now full (2/2), both depleted
  assert.equal(rl.allow('flood-1'), false); // new key denied, no depleted bucket evicted
  assert.equal(rl.allow('flood-2'), false);
  assert.equal(rl.size, 2);                 // bound holds
  assert.equal(rl.allow('victim'), false);  // victim quota NOT reset by the flood
});

test('relay passes serialize through BoundedPipeline; overlap is busy, never raced', async () => {
  const { runRelayPass, novaEngineStats } = await import('../server/novaAdapter.ts');
  let release;
  const gate = new Promise((r) => { release = r; });
  const order = [];
  const first = runRelayPass(async () => { order.push('first-start'); await gate; order.push('first-end'); return { attempted: 1 }; });
  const second = runRelayPass(async () => { order.push('second'); return { attempted: 2 }; });
  const third = await runRelayPass(async () => ({ attempted: 3 }));
  assert.deepEqual(third, { skipped: true, reason: 'relay_pass_busy' });
  release();
  assert.deepEqual(await first, { skipped: false, result: { attempted: 1 } });
  assert.deepEqual(await second, { skipped: false, result: { attempted: 2 } });
  assert.deepEqual(order, ['first-start', 'first-end', 'second']);
  const stats = novaEngineStats().relayPipeline;
  assert.equal(stats.completed, 2);
  assert.equal(stats.rejected, 1);
});
