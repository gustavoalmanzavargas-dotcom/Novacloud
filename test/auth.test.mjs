import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authMailState, authTokenHash, base32Decode, base32Encode, canAccessTenant,
  decryptTotpSecret, encryptTotpSecret, externalOidcConfig, newAuthToken,
  newTotpSecret, passwordPolicyErrors, publicErrorMessage, safeReturnTo,
  tenantScope, totpCodeAt, totpEnrollmentUri, verifyTotp,
} from '../server/authCore.ts';

test('password policy: minimum length and bcrypt 72-byte ceiling', () => {
  assert.equal(passwordPolicyErrors('short').length, 1);
  assert.deepEqual(passwordPolicyErrors('a-long-enough-password'), []);
  assert.equal(passwordPolicyErrors('x'.repeat(73)).length, 1);
  // Multi-byte characters count as bytes, matching bcrypt truncation.
  assert.equal(passwordPolicyErrors('é'.repeat(37)).length, 1);
  assert.equal(passwordPolicyErrors(undefined).length, 1);
});

test('auth tokens are random and stored only as hashes', () => {
  const a = newAuthToken();
  const b = newAuthToken();
  assert.notEqual(a.token, b.token);
  assert.equal(a.tokenHash, authTokenHash(a.token));
  assert.notEqual(a.tokenHash, a.token);
  assert.match(a.tokenHash, /^[0-9a-f]{64}$/);
});

test('TOTP matches RFC 6238 vectors and rejects replay', () => {
  // RFC 6238 SHA-1 test secret "12345678901234567890" in base32.
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(base32Decode(secret).toString(), '12345678901234567890');
  // T=59s -> counter 1 -> 94287082 (8 digits) -> 287082 (6 digits).
  assert.equal(totpCodeAt(secret, 1), '287082');
  const ok = verifyTotp(secret, '287082', 59_000);
  assert.deepEqual(ok, { ok: true, counter: 1 });
  // Same code again with the stored counter is a replay.
  assert.equal(verifyTotp(secret, '287082', 59_000, 1).ok, false);
  assert.equal(verifyTotp(secret, '000000', 59_000).ok, false);
  assert.equal(verifyTotp(secret, 'not-a-code', 59_000).ok, false);
  assert.match(totpEnrollmentUri(secret, 'a@b.c'), /^otpauth:\/\/totp\//);
  assert.equal(newTotpSecret().length, 32);
});

test('TOTP secret encryption round-trips and rejects plaintext/tampering', () => {
  const secret = newTotpSecret();
  const stored = encryptTotpSecret(secret, 'session-secret');
  assert.match(stored, /^enc:v1:/);
  assert.equal(decryptTotpSecret(stored, 'session-secret'), secret);
  assert.equal(decryptTotpSecret(stored, 'wrong-secret'), null);
  assert.equal(decryptTotpSecret(secret, 'session-secret'), null);
});

test('safeReturnTo only resumes same-site federation paths', () => {
  assert.equal(safeReturnTo('/oauth2/authorize?client_id=x'), '/oauth2/authorize?client_id=x');
  assert.equal(safeReturnTo('/saml/sso?sp=urn:x'), '/saml/sso?sp=urn:x');
  assert.equal(safeReturnTo('/horizon'), '/horizon');
  assert.equal(safeReturnTo('https://evil.example/phish'), null);
  assert.equal(safeReturnTo('//evil.example/phish'), null);
  assert.equal(safeReturnTo('/api/iam/users'), null);
  assert.equal(safeReturnTo('/horizon\\@evil.example'), null);
  assert.equal(safeReturnTo(''), null);
  assert.equal(safeReturnTo(undefined), null);
});

test('tenant scope pins tenant-bound non-admins, admins stay global', () => {
  const tenantUser = { role: 'operator', tenantId: 't1' };
  assert.deepEqual(tenantScope(tenantUser, null), { mode: 'tenant', tenantId: 't1' });
  assert.deepEqual(tenantScope(tenantUser, 't1'), { mode: 'tenant', tenantId: 't1' });
  assert.equal(tenantScope(tenantUser, 't2').mode, 'deny');
  assert.equal(canAccessTenant(tenantUser, 't2'), false);
  assert.equal(canAccessTenant(tenantUser, null), false);
  const admin = { role: 'admin', tenantId: null };
  assert.deepEqual(tenantScope(admin, null), { mode: 'all', tenantId: null });
  assert.equal(canAccessTenant(admin, 't2'), true);
  const legacy = { role: 'viewer', tenantId: null };
  assert.deepEqual(tenantScope(legacy, null), { mode: 'all', tenantId: null });
});

test('external OIDC and auth mail are configured-only, honestly', () => {
  assert.equal(externalOidcConfig({}), null);
  assert.equal(externalOidcConfig({
    NOVA_EXTERNAL_OIDC_ISSUER: 'https://accounts.google.com',
    NOVA_EXTERNAL_OIDC_CLIENT_ID: 'id',
  }), null); // no secret -> no button
  const google = externalOidcConfig({
    NOVA_EXTERNAL_OIDC_ISSUER: 'https://accounts.google.com/',
    NOVA_EXTERNAL_OIDC_CLIENT_ID: 'id',
    NOVA_EXTERNAL_OIDC_CLIENT_SECRET: 'secret',
  });
  assert.equal(google.label, 'Google');
  assert.equal(google.issuer, 'https://accounts.google.com');
  assert.equal(externalOidcConfig({
    NOVA_EXTERNAL_OIDC_ISSUER: 'http://idp.example.com',
    NOVA_EXTERNAL_OIDC_CLIENT_ID: 'id',
    NOVA_EXTERNAL_OIDC_CLIENT_SECRET: 'secret',
  }), null); // plaintext off-box refused
  assert.equal(authMailState({}), 'not-configured');
  assert.equal(authMailState({ NOVA_AUTH_MAIL_FROM: 'nova@example.com' }), 'queued-relay-off');
  assert.equal(authMailState({ NOVA_AUTH_MAIL_FROM: 'nova@example.com', NOVAMAIL_RELAY: '1' }), 'configured');
});

test('public errors are readable for 4xx, generic for 5xx', () => {
  assert.equal(publicErrorMessage(400, new Error('Name is required')), 'Name is required');
  const leaked = publicErrorMessage(500, new Error('relation "users" does not exist'));
  assert.doesNotMatch(leaked, /relation/);
});
