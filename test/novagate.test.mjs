import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  berInteger, berOctetString, berParse, berSequence, berSet, berTlv,
  buildHorizonHome, buildSamlAssertion, decideApply, dnToDomain,
  domainToBaseDn, graphNeighbors, graphShortestPath, kerberosAes256Key,
  kerberosSalt, ldapFilterFromBer, ldapFilterMatches, parseDn,
  samlIdpMetadata, sanitizeReplicationPayload, selfSignedCertDer,
  signReplicationPayload, signSamlResponse, validateGraphInstanceCreate,
  validateKerberosPrincipal, verifyReplicationPayload, verifySamlAssertion,
} from '../server/novagateCore.ts';
import { generateRsaKeyPair } from '../server/hybridCore.ts';

const { publicKeyPem, privateKeyPem } = generateRsaKeyPair();
const certDer = selfSignedCertDer(
  publicKeyPem, privateKeyPem, 'NovaGate', 'aabbccdd00112233',
  new Date('2026-01-01T00:00:00Z'), new Date('2029-01-01T00:00:00Z'));

test('self-signed SAML signing certificate parses and carries the key', () => {
  const cert = new crypto.X509Certificate(certDer);
  assert.match(cert.subject, /CN=NovaGate/);
  assert.match(cert.issuer, /CN=NovaGate/);
  assert.equal(cert.verify(cert.publicKey), true);
  assert.equal(
    cert.publicKey.export({ type: 'spki', format: 'pem' }),
    crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'pem' }));
});

test('SAML assertion signing verifies; tampering, wrong key and expiry fail', () => {
  const signed = signSamlResponse({
    issuer: 'https://nova.example/saml', audience: 'urn:sp:example',
    recipient: 'https://sp.example/acs', nameId: 'gustavo@example.com',
    attributes: { email: ['gustavo@example.com'], groups: ['Admins', 'Ops'] },
    now: new Date('2026-12-29T00:00:00Z'),
  }, privateKeyPem, certDer.toString('base64'));

  const ok = verifySamlAssertion(signed.assertionXml, publicKeyPem, new Date('2026-12-29T00:01:00Z'));
  assert.equal(ok.valid, true, ok.reason);
  assert.equal(ok.nameId, 'gustavo@example.com');
  assert.equal(ok.audience, 'urn:sp:example');
  assert.match(signed.responseXml, /samlp:Response/);
  assert.match(signed.assertionXml, /<ds:SignatureValue>/);

  const tampered = signed.assertionXml.replace('gustavo@example.com', 'attacker@example.com');
  assert.equal(verifySamlAssertion(tampered, publicKeyPem, new Date('2026-12-29T00:01:00Z')).valid, false);

  const other = generateRsaKeyPair();
  assert.equal(verifySamlAssertion(signed.assertionXml, other.publicKeyPem, new Date('2026-12-29T00:01:00Z')).valid, false);

  const expired = verifySamlAssertion(signed.assertionXml, publicKeyPem, new Date('2026-12-29T01:00:00Z'));
  assert.equal(expired.valid, false);
  assert.match(expired.reason, /expired/);
});

test('unsigned assertion is exclusive-C14N shaped (no ds namespace, sorted attrs)', () => {
  const { xml } = buildSamlAssertion({
    issuer: 'https://nova.example/saml', audience: 'urn:sp', recipient: 'https://sp/acs',
    nameId: 'a@b.c', now: new Date('2026-12-29T00:00:00Z'),
  });
  assert.ok(!xml.includes('xmlns:ds'));
  assert.ok(!xml.includes('/>'));
  assert.ok(xml.startsWith('<saml:Assertion xmlns:saml='));
});

test('IdP metadata carries entity, SSO endpoints and signing cert', () => {
  const md = samlIdpMetadata('https://nova.example/saml', 'https://nova.example/saml/sso', certDer.toString('base64'));
  assert.match(md, /entityID="https:\/\/nova\.example\/saml"/);
  assert.match(md, /HTTP-POST/);
  assert.ok(md.includes(certDer.toString('base64')));
});

test('LDAP BER roundtrip and filter evaluation', () => {
  const msg = berSequence(berInteger(7), berTlv(0x63, Buffer.concat([
    berOctetString('dc=example,dc=com'), berTlv(0x0a, Buffer.from([2])),
  ])));
  const parsed = berParse(msg);
  assert.equal(parsed.node.children[0].value[0], 7);
  assert.equal(parsed.node.children[1].tag, 0x63);
  assert.equal(berParse(msg.subarray(0, 3)), null); // incomplete -> wait for more

  // (&(objectClass=user)(|(mail=g*@example.com)(department=IT)))
  const eq = (attr, value) => berTlv(0xa3, Buffer.concat([berOctetString(attr), berOctetString(value)]));
  const present = (attr) => berTlv(0x87, Buffer.from(attr));
  const substring = berTlv(0xa4, Buffer.concat([
    berOctetString('mail'),
    berSequence(berTlv(0x80, Buffer.from('g')), berTlv(0x82, Buffer.from('@example.com'))),
  ]));
  const filter = ldapFilterFromBer(berParse(berTlv(0xa0, Buffer.concat([
    eq('objectClass', 'user'),
    berTlv(0xa1, Buffer.concat([substring, eq('department', 'IT')])),
    berTlv(0xa2, present('disabledAccount')),
  ]))).node);
  assert.equal(ldapFilterMatches(filter, {
    objectclass: ['top', 'user'], mail: ['gustavo@example.com'],
  }), true);
  assert.equal(ldapFilterMatches(filter, {
    objectclass: ['user'], mail: ['other@example.com'], department: ['IT'],
  }), true);
  assert.equal(ldapFilterMatches(filter, {
    objectclass: ['group'], mail: ['gustavo@example.com'],
  }), false);
  assert.equal(ldapFilterMatches(filter, {
    objectclass: ['user'], mail: ['gustavo@example.com'], disabledaccount: ['TRUE'],
  }), false);
});

test('DN parsing and domain conversion', () => {
  assert.deepEqual(parseDn('cn=gustavo\\, admin,ou=Users,dc=cyverax,dc=com')[0],
    { type: 'cn', value: 'gustavo, admin' });
  assert.equal(dnToDomain('ou=Users,dc=Cyverax,dc=COM'), 'cyverax.com');
  assert.equal(domainToBaseDn('cyverax.com'), 'dc=cyverax,dc=com');
});

test('Kerberos RFC 3962 key derivation is deterministic and salt-sensitive', () => {
  assert.equal(kerberosSalt('cyverax.com', 'gustavo'), 'CYVERAX.COMgustavo');
  assert.equal(kerberosSalt('CYVERAX.COM', 'host/server.cyverax.com'), 'CYVERAX.COMhostserver.cyverax.com');
  const a = kerberosAes256Key('correct horse battery', 'CYVERAX.COM', 'gustavo');
  const b = kerberosAes256Key('correct horse battery', 'CYVERAX.COM', 'gustavo');
  const c = kerberosAes256Key('correct horse battery', 'CYVERAX.COM', 'someoneelse');
  assert.equal(a.length, 32);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.deepEqual(validateKerberosPrincipal('host/server.cyverax.com@CYVERAX.COM'), []);
  assert.ok(validateKerberosPrincipal('bad principal!').length > 0);
});

test('replication decisions: apply, duplicate, stale, conflict', () => {
  const change = (over) => ({
    changeId: 'c1', origin: 'peer-a', entityType: 'user', entityId: 'u1',
    op: 'update', baseVersion: 2, version: 3, payload: {}, actor: 'admin',
    createdAt: '2026-12-29T00:00:00Z', ...over,
  });
  assert.equal(decideApply(change(), 2, new Set()), 'apply');
  assert.equal(decideApply(change(), 2, new Set(['c1'])), 'duplicate');
  assert.equal(decideApply(change(), 5, new Set()), 'stale');
  assert.equal(decideApply(change({ baseVersion: 1 }), 2, new Set()), 'conflict');
  assert.equal(decideApply(change(), null, new Set()), 'conflict');
  assert.equal(decideApply(change({ op: 'create', baseVersion: 0, version: 1 }), null, new Set()), 'apply');
  assert.equal(decideApply(change({ op: 'create', baseVersion: 0, version: 1 }), 1, new Set()), 'duplicate');
});

test('replication payload signing and field sanitization', () => {
  const body = JSON.stringify({ changes: [] });
  const sig = signReplicationPayload('peer-secret', body);
  assert.equal(verifyReplicationPayload('peer-secret', body, sig), true);
  assert.equal(verifyReplicationPayload('wrong', body, sig), false);
  assert.equal(verifyReplicationPayload('peer-secret', body + ' ', sig), false);
  const clean = sanitizeReplicationPayload('user', {
    email: 'a@b.c', password: 'plaintext-never', password_hash: '$2a$hash', role: 'admin',
  });
  assert.deepEqual(clean, { email: 'a@b.c', password_hash: '$2a$hash' });
});

test('graph traversal and shortest path over real adjacency', () => {
  const edges = [
    { from: 'user:1', to: 'host:1', type: 'LOGGED_ON' },
    { from: 'host:1', to: 'host:2', type: 'CONNECTS' },
    { from: 'host:2', to: 'dc:1', type: 'CONNECTS' },
    { from: 'user:1', to: 'group:admins', type: 'MEMBER_OF' },
    { from: 'group:admins', to: 'dc:1', type: 'ADMIN_OF' },
  ];
  const reached = graphNeighbors(edges, 'user:1', 2);
  assert.deepEqual(reached.map((n) => n.nodeId).sort(),
    ['dc:1', 'group:admins', 'host:1', 'host:2', 'user:1']);
  assert.deepEqual(graphShortestPath(edges, 'user:1', 'dc:1'),
    ['user:1', 'group:admins', 'dc:1']);
  assert.equal(graphShortestPath(edges, 'dc:1', 'user:1'), null);
  assert.deepEqual(graphShortestPath(edges, 'dc:1', 'user:1', false),
    ['dc:1', 'group:admins', 'user:1']);
  assert.deepEqual(validateGraphInstanceCreate({ name: 'horus-graph', purpose: 'horus', mode: 'hybrid' }), []);
  assert.ok(validateGraphInstanceCreate({ name: '', purpose: 'nope' }).length >= 2);
});

test('Horizon home never invents app status or counts', () => {
  const home = buildHorizonHome({
    user: { id: 'u1', email: 'g@example.com', displayName: 'Gustavo', role: 'admin' },
    workspaceName: null,
    stackServices: [
      { kind: 'horus', name: 'Eye of Horus', base_url: 'https://horus.local:3000', status: 'online', last_health_at: null },
      { kind: 'nexusrmm', name: 'NexusRMM', base_url: null, status: 'offline', last_health_at: null },
    ],
    counts: {
      mailboxes: 0, sites: 2, devices: 3, groups: 4, openConflicts: 1,
      backupJobs: 0, sqlInstances: 1, graphInstances: 1, tenants: 1,
    },
    termsAccepted: false, replicationPeers: 0, ldapListening: false,
  });
  const tile = (kind) => home.tiles.find((t) => t.kind === kind);
  assert.equal(tile('horus').status, 'online');
  assert.equal(tile('horus').launchable, true);
  assert.equal(tile('nexusrmm').status, 'offline');
  assert.equal(tile('horussupport').status, 'not-configured');
  assert.equal(tile('horussupport').detail, 'Not configured');
  assert.equal(tile('novamail').detail, '0 mailboxes administered');
  assert.equal(tile('sites').detail, '2 sites');
  assert.ok(home.needsAttention.some((n) => /sync conflict/.test(n.title)));
  assert.ok(home.needsAttention.some((n) => /NexusRMM is offline/.test(n.title)));
  assert.ok(home.needsAttention.some((n) => /Terms/.test(n.title)));
  assert.equal(home.tagline, 'Endless solutions. Endless support.');
  assert.ok(!JSON.stringify(home).includes('Oracle'));
});
