import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCheckFileInfo, buildEditorUrl, evaluateWopiLock, evaluateWopiPut,
  mintWopiToken, parseWopiDiscovery, verifyWopiToken, wopiEditorConfig,
  wopiSigningKey, wopiSupportsDocument,
} from '../server/wopiHost.ts';

const KEY = wopiSigningKey({ SESSION_SECRET: 'test-session-secret' });
const NOW = Date.parse('2026-12-29T16:00:00Z');

test('wopi token: mint/verify roundtrip, doc binding, expiry, tamper', () => {
  const { token, expiresAt } = mintWopiToken(KEY,
    { doc: 'doc-1', sub: 'user-1', name: 'Gustavo', role: 'write' }, NOW, 60_000);
  assert.equal(expiresAt, NOW + 60_000);
  const ok = verifyWopiToken(KEY, token, 'doc-1', NOW + 1000);
  assert.equal(ok.ok, true);
  assert.equal(ok.claims.role, 'write');
  assert.equal(verifyWopiToken(KEY, token, 'doc-2', NOW).ok, false);
  assert.equal(verifyWopiToken(KEY, token, 'doc-1', NOW + 61_000).ok, false);
  const [body, sig] = token.split('.');
  const forged = `${body}.${sig.slice(0, -2)}aa`;
  assert.equal(verifyWopiToken(KEY, forged, 'doc-1', NOW).ok, false);
  assert.equal(verifyWopiToken(wopiSigningKey({ SESSION_SECRET: 'other' }), token, 'doc-1', NOW).ok, false);
  assert.equal(verifyWopiToken(KEY, 'garbage', 'doc-1', NOW).ok, false);
});

test('wopi lock state machine: lock/refresh/unlock/relock/conflict/expiry', () => {
  const lock = evaluateWopiLock({ current: null, op: 'LOCK', lockId: 'L1', holder: 'u1', nowMs: NOW });
  assert.equal(lock.ok, true);
  assert.equal(lock.next.lockId, 'L1');
  const current = lock.next;
  // Same id re-lock refreshes; different id conflicts with current id.
  assert.equal(evaluateWopiLock({ current, op: 'LOCK', lockId: 'L1', holder: 'u1', nowMs: NOW }).ok, true);
  const conflict = evaluateWopiLock({ current, op: 'LOCK', lockId: 'L2', holder: 'u2', nowMs: NOW });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.lockId, 'L1');
  // Unlock-and-relock with the old id succeeds.
  const relock = evaluateWopiLock({ current, op: 'LOCK', lockId: 'L2', oldLockId: 'L1', holder: 'u2', nowMs: NOW });
  assert.equal(relock.ok, true);
  assert.equal(relock.next.lockId, 'L2');
  // Refresh/unlock require the matching id.
  assert.equal(evaluateWopiLock({ current, op: 'REFRESH_LOCK', lockId: 'nope', holder: 'u1', nowMs: NOW }).status, 409);
  assert.equal(evaluateWopiLock({ current, op: 'REFRESH_LOCK', lockId: 'L1', holder: 'u1', nowMs: NOW }).ok, true);
  assert.equal(evaluateWopiLock({ current, op: 'UNLOCK', lockId: 'nope', holder: 'u1', nowMs: NOW }).status, 409);
  const unlock = evaluateWopiLock({ current, op: 'UNLOCK', lockId: 'L1', holder: 'u1', nowMs: NOW });
  assert.equal(unlock.ok, true);
  assert.equal(unlock.next, null);
  assert.equal(evaluateWopiLock({ current: null, op: 'GET_LOCK', lockId: '', holder: 'u1', nowMs: NOW }).lockId, '');
  assert.equal(evaluateWopiLock({ current, op: 'GET_LOCK', lockId: '', holder: 'u1', nowMs: NOW }).lockId, 'L1');
  // Expired lock is no lock.
  const expired = { lockId: 'old', holder: 'u9', expiresAt: NOW - 1 };
  assert.equal(evaluateWopiLock({ current: expired, op: 'LOCK', lockId: 'L3', holder: 'u1', nowMs: NOW }).ok, true);
  assert.equal(evaluateWopiLock({ current, op: 'LOCK', lockId: '', holder: 'u1', nowMs: NOW }).status, 400);
});

test('wopi PutFile gate: locked mismatch and unlocked non-empty conflict', () => {
  const current = { lockId: 'L1', holder: 'u1', expiresAt: NOW + 60_000 };
  assert.equal(evaluateWopiPut({ current, lockId: 'L1', sizeBytes: 10, nowMs: NOW }).ok, true);
  const mismatch = evaluateWopiPut({ current, lockId: 'L2', sizeBytes: 10, nowMs: NOW });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.lockId, 'L1');
  assert.equal(evaluateWopiPut({ current: null, lockId: '', sizeBytes: 10, nowMs: NOW }).status, 409);
  assert.equal(evaluateWopiPut({ current: null, lockId: '', sizeBytes: 0, nowMs: NOW }).ok, true);
});

test('CheckFileInfo reflects role, version, sha256', () => {
  const info = buildCheckFileInfo({
    documentId: 'doc-1', path: 'Reports/Q4 Plan.docx', sizeBytes: 1234,
    version: 7, sha256Hex: 'a'.repeat(64), updatedAt: '2026-12-29T15:00:00Z',
    ownerId: 'owner-1',
    claims: { doc: 'doc-1', sub: 'u1', name: 'Gustavo', role: 'read', iat: NOW, exp: NOW + 1, jti: 'x' },
  });
  assert.equal(info.BaseFileName, 'Q4 Plan.docx');
  assert.equal(info.Size, 1234);
  assert.equal(info.Version, '7');
  assert.equal(info.UserCanWrite, false);
  assert.equal(info.ReadOnly, true);
  assert.equal(info.SupportsLocks, true);
  assert.equal(info.SHA256, Buffer.from('a'.repeat(64), 'hex').toString('base64'));
  assert.equal(info.LastModifiedTime, '2026-12-29T15:00:00.000Z');
});

test('editor URL template + discovery parsing; unconfigured stays honest', () => {
  const src = 'https://nova.example.com/wopi/files/doc-1';
  assert.equal(
    buildEditorUrl('https://office.example.com/browser/abc/cool.html', src),
    `https://office.example.com/browser/abc/cool.html?WOPISrc=${encodeURIComponent(src)}`);
  assert.equal(
    buildEditorUrl('https://office.example.com/edit?src={src}', src),
    `https://office.example.com/edit?src=${encodeURIComponent(src)}`);
  assert.equal(buildEditorUrl('', src), null);
  assert.equal(buildEditorUrl('javascript:alert(1)', src), null);
  assert.equal(buildEditorUrl('https://user:pass@office.example.com/', src), null);

  const xml = `<?xml version="1.0"?>
  <wopi-discovery><net-zone name="external-https">
    <app name="Word"><action name="view" ext="docx" urlsrc="https://office.example.com/view?"/>
    <action name="edit" ext="docx" urlsrc="https://office.example.com/browser/xyz/cool.html?&lt;wopisrc=WOPI_SOURCE&amp;&gt;"/></app>
    <app name="Calc"><action name="edit" ext="xlsx" urlsrc="https://office.example.com/browser/xyz/cool.html?"/></app>
  </net-zone></wopi-discovery>`;
  assert.equal(parseWopiDiscovery(xml, 'docx'), 'https://office.example.com/browser/xyz/cool.html');
  assert.equal(parseWopiDiscovery(xml, '.xlsx'), 'https://office.example.com/browser/xyz/cool.html');
  assert.equal(parseWopiDiscovery(xml, 'exe'), null);

  assert.equal(wopiEditorConfig({}).configured, false);
  assert.equal(wopiEditorConfig({ NOVA_WOPI_EDITOR_URL: 'https://office.example.com/cool.html' }).mode, 'template');
  assert.equal(wopiEditorConfig({ NOVA_WOPI_DISCOVERY_URL: 'https://office.example.com/hosting/discovery' }).mode, 'discovery');
  assert.equal(wopiEditorConfig({ NOVA_WOPI_EDITOR_URL: 'not a url' }).configured, false);
  assert.equal(wopiSupportsDocument('a/b/Plan.DOCX'), true);
  assert.equal(wopiSupportsDocument('a/b/archive.zip'), false);
});
