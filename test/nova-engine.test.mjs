import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, NovaCache, NOVA_ENGINE_VERSION } from '../vendor/nova-engine/dist/index.js';

test('engine pin is 0.2.1', () => {
  assert.equal(NOVA_ENGINE_VERSION, '0.2.1');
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
