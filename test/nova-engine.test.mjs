import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, NOVA_ENGINE_VERSION } from '../vendor/nova-engine/dist/index.js';

test('engine pin is 0.2.0', () => {
  assert.equal(NOVA_ENGINE_VERSION, '0.2.0');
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
