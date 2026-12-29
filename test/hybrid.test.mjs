import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TERMS_BODY, TERMS_VERSION, IdempotencyStore, assertTenantAccess,
  detectSyncConflicts, deviceMatchesCollection, evaluateCompliance,
  expandGroupMembers, generateRsaKeyPair, groupsForPrincipal,
  jwkFromPublicKey, mapClaims, matchProvisioningRegistration, pkceChallengeS256,
  pkceVerify, resolveEffectivePolicy, ringPromotionGate, signJwtRs256,
  downloadFilename, evaluateDocumentWrite, evaluateSharingLink,
  normalizeDocumentPath, siteRoleAllows, termsAccepted,
  validatePolicySettings, validateTaskSequence,
  verifyJwtRs256, wouldCreateGroupCycle,
} from '../server/hybridCore.ts';

const edges = [
  { groupId: 'all-staff', memberType: 'group', memberId: 'engineering' },
  { groupId: 'engineering', memberType: 'user', memberId: 'u1' },
  { groupId: 'engineering', memberType: 'device', memberId: 'd1' },
  { groupId: 'all-staff', memberType: 'user', memberId: 'u2' },
];

test('nested groups expand transitively and cycles are rejected', () => {
  const expanded = expandGroupMembers(edges, 'all-staff');
  assert.deepEqual(expanded.userIds.sort(), ['u1', 'u2']);
  assert.deepEqual(expanded.deviceIds, ['d1']);
  assert.equal(wouldCreateGroupCycle(edges, 'engineering', 'all-staff'), true);
  assert.equal(wouldCreateGroupCycle(edges, 'engineering', 'engineering'), true);
  assert.equal(wouldCreateGroupCycle(edges, 'all-staff', 'sales'), false);
  assert.deepEqual(groupsForPrincipal(edges, 'user', 'u1').sort(), ['all-staff', 'engineering']);
});

test('tenant isolation guard', () => {
  assert.equal(assertTenantAccess('t1', 't1'), true);
  assert.equal(assertTenantAccess('t1', 't2'), false);
  assert.equal(assertTenantAccess(null, 't2'), false);
  assert.equal(assertTenantAccess('t1', null), true);
});

test('policy catalog validation rejects unknown keys and wrong types', () => {
  assert.deepEqual(validatePolicySettings({ 'firewall.enabled': true, 'update.ring': 'pilot' }), []);
  assert.match(validatePolicySettings({ 'nope.key': 1 })[0], /Unknown/);
  assert.match(validatePolicySettings({ 'firewall.enabled': 'yes' })[0], /boolean/);
});

const link = (over) => ({
  policyId: 'p', settings: {}, targetType: 'tenant', targetId: 't1',
  linkOrder: 1, enforced: false, enabled: true, ...over,
});

test('RSoP precedence: closer target wins, enforced beats closer, link order breaks ties', () => {
  const ctx = { tenantId: 't1', domainId: 'dom1', ouChain: ['ou-deep', 'ou-root'], groupIds: ['g1'], collectionIds: [], attributes: { os: 'windows' } };
  const links = [
    link({ policyId: 'tenant', settings: { 'screen.lockTimeoutSeconds': 900, 'firewall.enabled': false } }),
    link({ policyId: 'ou-root', targetType: 'ou', targetId: 'ou-root', settings: { 'screen.lockTimeoutSeconds': 600 } }),
    link({ policyId: 'ou-deep', targetType: 'ou', targetId: 'ou-deep', settings: { 'screen.lockTimeoutSeconds': 300 } }),
    link({ policyId: 'group', targetType: 'group', targetId: 'g1', settings: { 'screen.lockTimeoutSeconds': 120 } }),
    link({ policyId: 'enforced-tenant', enforced: true, settings: { 'firewall.enabled': true } }),
    link({ policyId: 'disabled', targetType: 'group', targetId: 'g1', enabled: false, settings: { 'screen.lockTimeoutSeconds': 1 } }),
    link({ policyId: 'other-tenant', targetId: 't2', settings: { 'screen.lockTimeoutSeconds': 2 } }),
    link({ policyId: 'filtered-out', targetType: 'group', targetId: 'g1', filter: [{ attr: 'os', op: 'eq', value: 'linux' }], settings: { 'telemetry.level': 'full' } }),
    link({ policyId: 'security-filtered', targetType: 'group', targetId: 'g1', securityGroupId: 'g-other', settings: { 'telemetry.level': 'basic' } }),
  ];
  const eff = resolveEffectivePolicy(links, ctx);
  assert.equal(eff.settings['screen.lockTimeoutSeconds'], 120);
  assert.equal(eff.sources['screen.lockTimeoutSeconds'].policyId, 'group');
  assert.equal(eff.settings['firewall.enabled'], true); // enforced wins
  assert.equal(eff.sources['firewall.enabled'].policyId, 'enforced-tenant');
  assert.equal(eff.settings['telemetry.level'], undefined);

  const tie = resolveEffectivePolicy([
    link({ policyId: 'order2', targetType: 'group', targetId: 'g1', linkOrder: 2, settings: { 'update.ring': 'broad' } }),
    link({ policyId: 'order1', targetType: 'group', targetId: 'g1', linkOrder: 1, settings: { 'update.ring': 'pilot' } }),
  ], ctx);
  assert.equal(tie.settings['update.ring'], 'pilot'); // lower link_order wins
});

test('collection dynamic rules and compliance never green by default', () => {
  const rule = { match: 'all', predicates: [{ attr: 'os', op: 'eq', value: 'windows' }, { attr: 'join_type', op: 'in', value: ['hybrid', 'cloud'] }] };
  assert.equal(deviceMatchesCollection(rule, { os: 'windows', join_type: 'hybrid' }), true);
  assert.equal(deviceMatchesCollection(rule, { os: 'linux', join_type: 'hybrid' }), false);
  assert.equal(deviceMatchesCollection(null, { os: 'windows' }), false);

  const items = [{ settingKey: 'firewall.enabled', expected: true }];
  assert.equal(evaluateCompliance(items, null).state, 'unknown');
  assert.equal(evaluateCompliance(items, {}).state, 'unknown');
  assert.equal(evaluateCompliance(items, { 'firewall.enabled': true }).state, 'compliant');
  assert.equal(evaluateCompliance(items, { 'firewall.enabled': false }).state, 'noncompliant');
});

test('OIDC primitives: PKCE S256 and RS256 JWT sign/verify/JWK', () => {
  const verifier = 'a'.repeat(64);
  assert.equal(pkceVerify(verifier, pkceChallengeS256(verifier)), true);
  assert.equal(pkceVerify('wrong-verifier', pkceChallengeS256(verifier)), false);

  const { publicKeyPem, privateKeyPem } = generateRsaKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const token = signJwtRs256({ sub: 'u1', exp: now + 60 }, privateKeyPem, 'kid-1');
  const verified = verifyJwtRs256(token, publicKeyPem);
  assert.equal(verified.valid, true);
  assert.equal(verified.payload.sub, 'u1');
  const expired = signJwtRs256({ sub: 'u1', exp: now - 1 }, privateKeyPem, 'kid-1');
  assert.equal(verifyJwtRs256(expired, publicKeyPem).valid, false);
  const tampered = token.slice(0, -2) + 'xx';
  assert.equal(verifyJwtRs256(tampered, publicKeyPem).valid, false);
  const jwk = jwkFromPublicKey(publicKeyPem, 'kid-1');
  assert.equal(jwk.kty, 'RSA');
  assert.equal(jwk.kid, 'kid-1');
});

test('claims mapping renames and allowlists (AD FS claims-rules equivalent)', () => {
  const claims = { sub: 'u1', email: 'a@b.c', groups: ['Eng'], secret: 'x' };
  assert.deepEqual(mapClaims(claims, null), claims);
  assert.deepEqual(
    mapClaims(claims, { include: ['sub', 'email', 'groups'], rename: { groups: 'memberOf' } }),
    { sub: 'u1', email: 'a@b.c', memberOf: ['Eng'] },
  );
});

test('hybrid sync: idempotency replay and per-attribute conflicts keep base', () => {
  const store = new IdempotencyStore(3);
  assert.equal(store.claim('k1'), true);
  assert.equal(store.claim('k1'), false);

  const { merged, conflicts } = detectSyncConflicts(
    { name: 'PC1', dept: 'IT', owner: 'u1' },
    { name: 'PC1-renamed', dept: 'IT', owner: 'u2' },
    { name: 'PC1-other', dept: 'Ops', owner: 'u1' },
  );
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].attribute, 'name');
  assert.equal(merged.name, 'PC1'); // base kept until admin resolves
  assert.equal(merged.dept, 'Ops'); // one-sided remote change merges
  assert.equal(merged.owner, 'u2'); // one-sided local change merges
});

test('update ring gate refuses to promote on no data or high failure', () => {
  assert.equal(ringPromotionGate([]).promote, false);
  assert.equal(ringPromotionGate([{ state: 'needed' }]).promote, false);
  assert.equal(ringPromotionGate([{ state: 'installed' }, { state: 'installed' }]).promote, true);
  assert.equal(ringPromotionGate([{ state: 'installed' }, { state: 'failed' }], 0.1).promote, false);
});

test('provisioning matches only registered devices; task sequences validated', () => {
  const regs = [
    { id: 'r1', serial: 'ABC123', hardwareHash: 'h1', status: 'registered' },
    { id: 'r2', serial: 'OLD', hardwareHash: 'h2', status: 'retired' },
  ];
  assert.equal(matchProvisioningRegistration(regs, 'abc123', null)?.id, 'r1');
  assert.equal(matchProvisioningRegistration(regs, null, 'h1')?.id, 'r1');
  assert.equal(matchProvisioningRegistration(regs, 'OLD', null), null);
  assert.equal(matchProvisioningRegistration(regs, 'UNKNOWN', null), null);
  assert.equal(matchProvisioningRegistration(regs, null, null), null);

  assert.deepEqual(validateTaskSequence([
    { type: 'apply_image', imageId: 'img1' },
    { type: 'join_directory' },
    { type: 'enroll_agent', agent: 'rmm' },
  ]), []);
  assert.match(validateTaskSequence([{ type: 'run_script' }])[0], /hash-pinned/);
  assert.match(validateTaskSequence([{ type: 'bogus' }])[0], /unknown type/);
});

test('terms gate requires current-version acceptance; text covers legal remedies', () => {
  assert.equal(termsAccepted([{ userId: 'u1', version: TERMS_VERSION }], 'u1'), true);
  assert.equal(termsAccepted([{ userId: 'u1', version: '0.9' }], 'u1'), false);
  assert.equal(termsAccepted([], 'u1'), false);
  assert.match(TERMS_BODY, /legal remedies/i);
  assert.match(TERMS_BODY, /circumvent/i);
  assert.match(TERMS_BODY, /suspend or terminate/i);
});

test('sites: document paths are normalized and traversal is rejected', () => {
  assert.equal(normalizeDocumentPath('Reports/Q1 plan.docx'), 'Reports/Q1 plan.docx');
  assert.equal(normalizeDocumentPath('a//./b.txt'), 'a/b.txt');
  assert.equal(normalizeDocumentPath('a\\b.txt'), 'a/b.txt');
  for (const bad of ['../secret', 'a/../../secret', '/etc/passwd', '', '   ', 'a\u0000b', 42, null]) {
    assert.equal(normalizeDocumentPath(bad), null, String(bad));
  }
  assert.equal(downloadFilename('Reports/Q1 \"final\".docx'), 'Q1 _final_.docx');
});

test('sites: membership roles and checkout gate', () => {
  assert.equal(siteRoleAllows('visitor', 'read'), true);
  assert.equal(siteRoleAllows('visitor', 'write'), false);
  assert.equal(siteRoleAllows('member', 'write'), true);
  assert.equal(siteRoleAllows('member', 'administer'), false);
  assert.equal(siteRoleAllows('owner', 'administer'), true);
  assert.equal(siteRoleAllows(null, 'read'), false);
  // New document always allowed; another holder always blocks.
  assert.equal(evaluateDocumentWrite({ exists: false, checkoutRequired: true, checkedOutBy: null, actorId: 'u1' }).ok, true);
  assert.equal(evaluateDocumentWrite({ exists: true, checkoutRequired: false, checkedOutBy: 'u2', actorId: 'u1' }).ok, false);
  assert.equal(evaluateDocumentWrite({ exists: true, checkoutRequired: false, checkedOutBy: 'u2', actorId: null }).ok, false);
  // Checkout-required library: holder may write, non-holder may not.
  assert.equal(evaluateDocumentWrite({ exists: true, checkoutRequired: true, checkedOutBy: 'u1', actorId: 'u1' }).ok, true);
  assert.equal(evaluateDocumentWrite({ exists: true, checkoutRequired: true, checkedOutBy: null, actorId: 'u1' }).ok, false);
  assert.equal(evaluateDocumentWrite({ exists: true, checkoutRequired: false, checkedOutBy: null, actorId: 'u1' }).ok, true);
});

test('sites: sharing links honor revocation, expiry and view-only access', () => {
  const now = new Date('2026-12-28T12:00:00Z');
  assert.equal(evaluateSharingLink(null, 'view', now).status, 404);
  assert.equal(evaluateSharingLink({ access: 'edit', expiresAt: null, revokedAt: now }, 'view', now).status, 410);
  assert.equal(evaluateSharingLink({ access: 'edit', expiresAt: '2026-12-28T11:00:00Z', revokedAt: null }, 'view', now).status, 410);
  assert.equal(evaluateSharingLink({ access: 'view', expiresAt: null, revokedAt: null }, 'edit', now).status, 403);
  assert.equal(evaluateSharingLink({ access: 'view', expiresAt: '2027-01-01T00:00:00Z', revokedAt: null }, 'view', now).ok, true);
  assert.equal(evaluateSharingLink({ access: 'edit', expiresAt: null, revokedAt: null }, 'edit', now).ok, true);
});
