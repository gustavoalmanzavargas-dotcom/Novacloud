import test from 'node:test';
import assert from 'node:assert/strict';
import { horizonRedirectTarget } from '../server/horizonShim.ts';

test('unset or invalid config falls through (null), never invents a destination', () => {
  assert.equal(horizonRedirectTarget(undefined, '/horizon'), null);
  assert.equal(horizonRedirectTarget('', '/horizon'), null);
  assert.equal(horizonRedirectTarget('not a url', '/horizon'), null);
  assert.equal(horizonRedirectTarget('ftp://horizon.example.com', '/horizon'), null);
  assert.equal(horizonRedirectTarget('https://user:pass@horizon.example.com', '/horizon'), null);
});

test('configured instance: root, subpath and query carry over', () => {
  assert.equal(horizonRedirectTarget('https://horizon.example.com', '/horizon'),
    'https://horizon.example.com/');
  assert.equal(horizonRedirectTarget('https://horizon.example.com/', '/horizon/settings', '?tab=about'),
    'https://horizon.example.com/settings?tab=about');
  assert.equal(horizonRedirectTarget('http://192.168.0.50:3001/base/', '/horizon/people'),
    'http://192.168.0.50:3001/base/people');
});

test('only /horizon paths redirect; traversal is rejected', () => {
  assert.equal(horizonRedirectTarget('https://h.example.com', '/api/horizon/home'), null);
  assert.equal(horizonRedirectTarget('https://h.example.com', '/horizonfoo'), null);
  assert.equal(horizonRedirectTarget('https://h.example.com', '/horizon/../admin'), null);
  assert.equal(horizonRedirectTarget('https://h.example.com', '/horizon/%2e%2e/admin'), null);
});
