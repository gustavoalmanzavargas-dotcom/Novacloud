// NovaGate + graph service + Nova Horizon HTTP/LDAP layer.
//
// NovaGate is the identity authority inside NovaCloud (infrastructure
// layer): SAML 2.0 IdP with enveloped assertion signing, an LDAP directory
// server (simple bind/search/add/modify/delete over the real directory),
// Kerberos principal registry + KDC wire protocol (AS/TGS, opt-in port,
// aes256 only — interop limits in the status API), RSAT-style directory
// operations journaled for both-ways replication
// between NovaCloud instances / on-prem sites, and the managed graph
// database service that provisions Horus's graph instance.
//
// Nova Horizon is the separate suite entrance running ON NovaCloud; its
// home API composes real stack-service status and counts only — an
// unconfigured app says so, nothing is invented. Oracle stays Horus-only.
import crypto from 'node:crypto';
import net from 'node:net';
import bcrypt from 'bcryptjs';
import type { Express, NextFunction, Request, Response } from 'express';
import { generateRsaKeyPair, groupsForPrincipal, randomToken, sha256Hex, type GroupMemberEdge } from './hybridCore';
import {
  berBoolean, berEnum, berInteger, berOctetString, berParse, berSequence, berSet,
  berStringValue, berTlv, buildHorizonHome, decideApply, domainToBaseDn,
  escapeDnValue, graphNeighbors, graphShortestPath, kerberosAes256Key,
  ldapFilterFromBer, ldapFilterMatches, parseDn, samlIdpMetadata,
  sanitizeReplicationPayload, selfSignedCertDer, signReplicationPayload,
  signSamlResponse, validateGraphInstanceCreate, validateKerberosPrincipal,
  verifyReplicationPayload, verifySamlAssertion, xmlEscapeAttr,
  type BerNode, type DirectoryChange, type DirectoryEntityType, type DirectoryOp,
} from './novagateCore';
import { canAccessTenant, publicErrorMessage } from './authCore';
import { startKdcServer, type KdcPrincipal, type KdcServerHandle, type KdcStore } from './kerberosKdc';

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown;

export interface NovaGateDeps {
  pool: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
  requireAuth: Handler;
  requireAdmin: Handler;
}

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>): Handler =>
  (req, res) => Promise.resolve(fn(req, res)).catch((error: any) => {
    if (res.headersSent) return;
    const status = error?.code === '23505' ? 409 : error?.code === '23503' ? 400 : 500;
    if (status >= 500) console.error('novagate route failed', error);
    const message = status === 409
      ? 'That already exists or conflicts with an existing record'
      : status === 400
        ? 'That references a record that does not exist'
        : publicErrorMessage(status, error);
    res.status(status).json({ error: message });
  });

function actorId(req: Request): string {
  return String((req as any).session?.userId || (req as any).novaUser?.id || 'system');
}

const INSTANCE_ID = process.env.NOVAGATE_INSTANCE_ID || 'novacloud-local';
const LDAP_DUMMY_HASH = bcrypt.hashSync('novagate-timing-equalizer', 12);
const HORIZON_VERSION = '0.1.0';

export function registerNovaGateRoutes(app: Express, deps: NovaGateDeps): { ldap: LdapServerHandle; kdc: KdcServerHandle } {
  const { pool, requireAuth, requireAdmin } = deps;
  const q = (text: string, params?: unknown[]) => pool.query(text, params);

  const audit = async (req: Request, action: string, resource: string) => {
    await q(
      `INSERT INTO activity_events (actor, action, resource, status, source_ip)
       VALUES ($1, $2, $3, 'SUCCESS', $4)`,
      [actorId(req), action, resource, req.ip || null],
    ).catch(() => undefined);
  };

  // ---------------------------------------------------------- signing key
  // Shares the OIDC signing-key table: one NovaGate identity key signs both
  // OIDC tokens and SAML assertions, private key AES-GCM encrypted at rest.
  const encryptPrivateKey = (pem: string): string => {
    const key = crypto.createHash('sha256').update(String(process.env.SESSION_SECRET || '')).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(pem, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
  };
  const decryptPrivateKey = (stored: string): string => {
    const [iv, tag, data] = stored.split('.').map((p) => Buffer.from(p, 'base64url'));
    const key = crypto.createHash('sha256').update(String(process.env.SESSION_SECRET || '')).digest();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  };

  async function signingKey() {
    const existing = await q(
      'SELECT * FROM oidc_signing_keys WHERE retired_at IS NULL ORDER BY created_at DESC LIMIT 1');
    if (existing.rows[0]) {
      const row = existing.rows[0];
      return {
        kid: row.kid, publicKeyPem: row.public_key_pem,
        privateKeyPem: decryptPrivateKey(row.private_key_encrypted),
        createdAt: new Date(row.created_at),
      };
    }
    const { publicKeyPem, privateKeyPem } = generateRsaKeyPair();
    const kid = crypto.randomUUID();
    const inserted = await q(
      'INSERT INTO oidc_signing_keys (kid, public_key_pem, private_key_encrypted) VALUES ($1, $2, $3) RETURNING created_at',
      [kid, publicKeyPem, encryptPrivateKey(privateKeyPem)]);
    return { kid, publicKeyPem, privateKeyPem, createdAt: new Date(inserted.rows[0].created_at) };
  }

  async function signingCertificate() {
    const key = await signingKey();
    // Deterministic validity/serial from the key row so metadata consumers
    // pinning the certificate see stable bytes across requests.
    const notBefore = new Date(key.createdAt.getTime() - 24 * 3600 * 1000);
    const notAfter = new Date(key.createdAt.getTime() + 3 * 365 * 24 * 3600 * 1000);
    const serial = crypto.createHash('sha256').update(key.kid).digest('hex').slice(0, 32);
    const der = selfSignedCertDer(key.publicKeyPem, key.privateKeyPem, 'NovaGate', serial, notBefore, notAfter);
    return { ...key, certDer: der, certBase64: der.toString('base64') };
  }

  const issuerFor = (req: Request): string =>
    String(process.env.NOVA_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

  const loadEdges = async (): Promise<GroupMemberEdge[]> => {
    const r = await q('SELECT group_id, member_type, member_id FROM group_members');
    return r.rows.map((row) => ({ groupId: row.group_id, memberType: row.member_type, memberId: row.member_id }));
  };

  // ------------------------------------------------- replication journal
  async function currentVersion(entityType: string, entityId: string): Promise<number | null> {
    const r = await q(
      'SELECT version FROM directory_entity_versions WHERE entity_type = $1 AND entity_id = $2',
      [entityType, entityId]);
    return r.rows[0] ? Number(r.rows[0].version) : null;
  }

  async function recordChange(
    entityType: DirectoryEntityType, entityId: string, op: DirectoryOp,
    payload: Record<string, unknown>, actor: string, origin = INSTANCE_ID,
    preset?: { changeId: string; baseVersion: number; version: number },
  ): Promise<DirectoryChange> {
    const baseVersion = preset?.baseVersion ?? (await currentVersion(entityType, entityId)) ?? 0;
    const version = preset?.version ?? baseVersion + 1;
    const change: DirectoryChange = {
      changeId: preset?.changeId || crypto.randomUUID(),
      origin, entityType, entityId, op, baseVersion, version,
      payload: sanitizeReplicationPayload(entityType, payload),
      actor, createdAt: new Date().toISOString(),
    };
    await q(
      `INSERT INTO directory_changes (change_id, origin, entity_type, entity_id, op, base_version, version, payload, actor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (change_id) DO NOTHING`,
      [change.changeId, origin, entityType, entityId, op, baseVersion, version, change.payload, actor]);
    await q(
      `INSERT INTO directory_entity_versions (entity_type, entity_id, version, origin, tombstone)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (entity_type, entity_id)
       DO UPDATE SET version = EXCLUDED.version, origin = EXCLUDED.origin,
                     tombstone = EXCLUDED.tombstone, updated_at = NOW()`,
      [entityType, entityId, version, origin, op === 'delete']);
    return change;
  }

  const existsIn = async (table: string, id: unknown): Promise<boolean> => {
    if (!id || typeof id !== 'string') return false;
    const r = await q(`SELECT 1 FROM ${table} WHERE id = $1`, [id]).catch(() => ({ rows: [] }));
    return r.rows.length > 0;
  };

  /** Apply one journaled change to the local directory (peer or replay). */
  async function applyChange(change: DirectoryChange): Promise<void> {
    const p = sanitizeReplicationPayload(change.entityType, change.payload || {});
    const tenantId = (await existsIn('tenants', p.tenant_id)) ? p.tenant_id : null;
    const ouId = (await existsIn('organizational_units', p.ou_id)) ? p.ou_id : null;
    if (change.entityType === 'user') {
      if (change.op === 'delete') {
        await q('UPDATE users SET active = FALSE WHERE id = $1', [change.entityId]);
        return;
      }
      if (change.op === 'password-reset') {
        if (typeof p.password_hash === 'string') {
          await q('UPDATE users SET password_hash = $1, password_changed_at = NOW(), must_change_password = $2 WHERE id = $3',
            [p.password_hash, Boolean(p.must_change_password), change.entityId]);
        }
        return;
      }
      const email = String(p.email || p.upn || `${change.entityId}@replicated.invalid`);
      await q(
        `INSERT INTO users (id, email, display_name, password_hash, role, active, tenant_id, upn, ou_id, department, job_title, source, must_change_password)
         VALUES ($1,$2,$3,$4,'viewer',$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (id) DO UPDATE SET
           email = EXCLUDED.email, display_name = EXCLUDED.display_name,
           password_hash = COALESCE($13, users.password_hash),
           active = EXCLUDED.active, tenant_id = EXCLUDED.tenant_id, upn = EXCLUDED.upn,
           ou_id = EXCLUDED.ou_id, department = EXCLUDED.department,
           job_title = EXCLUDED.job_title, must_change_password = EXCLUDED.must_change_password`,
        [change.entityId, email, String(p.display_name || email),
         typeof p.password_hash === 'string' ? p.password_hash : await bcrypt.hash(randomToken(24), 12),
         p.active !== false, tenantId, p.upn || null, ouId,
         p.department || null, p.job_title || null,
         ['cloud', 'onprem', 'federated'].includes(String(p.source)) ? p.source : 'onprem',
         Boolean(p.must_change_password),
         typeof p.password_hash === 'string' ? p.password_hash : null]);
      return;
    }
    if (change.entityType === 'group') {
      if (change.op === 'delete') { await q('DELETE FROM directory_groups WHERE id = $1', [change.entityId]); return; }
      if (!tenantId) return; // group without its tenant cannot land; conflict queue holds the change
      await q(
        `INSERT INTO directory_groups (id, tenant_id, name, type, scope, ou_id, source, description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, type = EXCLUDED.type,
           scope = EXCLUDED.scope, ou_id = EXCLUDED.ou_id, description = EXCLUDED.description`,
        [change.entityId, tenantId, String(p.name || 'group'),
         p.type === 'distribution' ? 'distribution' : 'security',
         ['global', 'universal', 'domain_local'].includes(String(p.scope)) ? p.scope : 'global',
         ouId, ['cloud', 'onprem', 'federated'].includes(String(p.source)) ? p.source : 'onprem',
         p.description || null]);
      return;
    }
    if (change.entityType === 'ou') {
      if (change.op === 'delete') { await q('DELETE FROM organizational_units WHERE id = $1', [change.entityId]); return; }
      if (!tenantId) return;
      const parentId = (await existsIn('organizational_units', p.parent_id)) ? p.parent_id : null;
      await q(
        `INSERT INTO organizational_units (id, tenant_id, parent_id, name, path)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET parent_id = EXCLUDED.parent_id, name = EXCLUDED.name, path = EXCLUDED.path`,
        [change.entityId, tenantId, parentId, String(p.name || 'OU'), String(p.path || p.name || '')]);
      return;
    }
    if (change.entityType === 'policy') {
      if (change.op === 'delete') { await q('DELETE FROM policies WHERE id = $1', [change.entityId]); return; }
      if (change.op === 'policy-refresh') {
        await q(
          `INSERT INTO policy_refresh_queue (tenant_id, requested_by, source) VALUES ($1,$2,'replication')`,
          [tenantId, change.actor]);
        return;
      }
      if (!tenantId) return;
      await q(
        `INSERT INTO policies (id, tenant_id, name, description, version, status)
         VALUES ($1,$2,$3,$4,$5,'published')
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
           version = EXCLUDED.version, updated_at = NOW()`,
        [change.entityId, tenantId, String(p.name || 'Policy'), p.description || null, change.version]);
      const settings = (p.settings && typeof p.settings === 'object') ? p.settings as Record<string, unknown> : null;
      if (settings) {
        await q('DELETE FROM policy_settings WHERE policy_id = $1', [change.entityId]);
        for (const [key, value] of Object.entries(settings)) {
          await q('INSERT INTO policy_settings (policy_id, setting_key, value) VALUES ($1,$2,$3)',
            [change.entityId, key, JSON.stringify(value)]);
        }
      }
      return;
    }
    if (change.entityType === 'device') {
      if (change.op === 'delete') { await q('DELETE FROM devices WHERE id = $1', [change.entityId]); return; }
      if (!tenantId) return;
      await q(
        `INSERT INTO devices (id, tenant_id, hostname, ou_id, os, os_version, serial, join_type, source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'sync')
         ON CONFLICT (id) DO UPDATE SET hostname = EXCLUDED.hostname, ou_id = EXCLUDED.ou_id,
           os = EXCLUDED.os, os_version = EXCLUDED.os_version, serial = EXCLUDED.serial`,
        [change.entityId, tenantId, String(p.hostname || 'device'), ouId,
         p.os || null, p.os_version || null, p.serial || null,
         ['cloud', 'onprem', 'hybrid'].includes(String(p.join_type)) ? p.join_type : 'hybrid']);
    }
  }

  async function ingestChanges(changes: DirectoryChange[], sourceLabel: string) {
    const results: Array<{ changeId: string; decision: string }> = [];
    for (const change of changes) {
      if (!change?.changeId || !change.entityType || !change.entityId || !change.op) {
        results.push({ changeId: String(change?.changeId || 'unknown'), decision: 'rejected-malformed' });
        continue;
      }
      const seen = await q('SELECT 1 FROM directory_changes WHERE change_id = $1', [change.changeId]);
      const decision = decideApply(
        change, await currentVersion(change.entityType, change.entityId),
        new Set(seen.rows.length ? [change.changeId] : []));
      if (decision === 'apply') {
        await applyChange(change);
        await recordChange(change.entityType, change.entityId, change.op, change.payload || {},
          change.actor || sourceLabel, change.origin || sourceLabel,
          { changeId: change.changeId, baseVersion: change.baseVersion, version: change.version });
      } else if (decision === 'conflict') {
        await q(
          `INSERT INTO sync_conflicts (tenant_id, entity_type, entity_id, attribute, base_value, local_value, remote_value)
           VALUES (NULL,$1,$2,'*',$3,$4,$5)`,
          [change.entityType, change.entityId,
           JSON.stringify({ baseVersion: change.baseVersion }),
           JSON.stringify({ version: await currentVersion(change.entityType, change.entityId) }),
           JSON.stringify({ version: change.version, origin: change.origin, payload: change.payload })],
        ).catch(() => undefined);
      }
      results.push({ changeId: change.changeId, decision });
    }
    return results;
  }

  // ---------------------------------------------------------------- status
  const ldap = startLdapServer({ q, recordChange, auditActor: 'ldap' });

  // Kerberos KDC (AS/TGS wire protocol, opt-in NOVAGATE_KDC_PORT) over
  // the principal registry: keys decrypt with the same at-rest scheme
  // they were stored with; krbtgt/<REALM> is generated on first use.
  const kdc: KdcServerHandle = { listening: false, port: null, close: () => undefined };
  let kdcRealm = (process.env.NOVAGATE_REALM || process.env.NOVAGATE_DOMAIN || '').toUpperCase();
  const principalFromRow = (row: any): KdcPrincipal => ({
    principal: row.principal, realm: row.realm,
    key: Buffer.from(decryptPrivateKey(row.key_encrypted), 'base64'),
    kvno: row.kvno, enabled: row.enabled !== false,
  });
  const kdcStore: KdcStore = {
    async getPrincipal(realm, principal) {
      const r = await q(
        'SELECT * FROM kerberos_principals WHERE realm = $1 AND principal = $2',
        [realm, principal]).catch(() => ({ rows: [] }));
      return r.rows[0] ? principalFromRow(r.rows[0]) : null;
    },
    async ensureKrbtgt(realm) {
      const name = `krbtgt/${realm}`;
      const existing = await this.getPrincipal(realm, name);
      if (existing) return existing;
      const key = crypto.randomBytes(32);
      await q(
        `INSERT INTO kerberos_principals (principal, realm, key_encrypted)
         VALUES ($1, $2, $3) ON CONFLICT (realm, principal) DO NOTHING`,
        [name, realm, encryptPrivateKey(key.toString('base64'))]);
      const created = await this.getPrincipal(realm, name);
      if (!created) throw new Error('krbtgt principal could not be provisioned');
      return created;
    },
  };
  if (process.env.NOVAGATE_KDC_PORT && process.env.NOVAGATE_KDC_PORT !== '0') {
    directoryDomain().then((domain) => {
      kdcRealm = kdcRealm || domain.toUpperCase();
      Object.assign(kdc, startKdcServer(kdcStore, kdcRealm));
    }).catch((error) => console.error('NovaGate KDC failed to start:', error?.message || error));
  }

  app.get('/api/novagate/status', requireAuth, wrap(async (req, res) => {
    const [sps, peers, changes, principals, graphs, refresh] = await Promise.all([
      q('SELECT COUNT(*)::int AS n FROM saml_service_providers'),
      q('SELECT COUNT(*)::int AS n FROM replication_peers'),
      q('SELECT COUNT(*)::int AS n, COALESCE(MAX(seq),0)::bigint AS max_seq FROM directory_changes'),
      q('SELECT COUNT(*)::int AS n FROM kerberos_principals'),
      q('SELECT COUNT(*)::int AS n FROM graph_instances'),
      q(`SELECT COUNT(*)::int AS n FROM policy_refresh_queue WHERE status = 'queued'`),
    ]);
    res.json({
      instanceId: INSTANCE_ID,
      saml: {
        state: 'built', registeredServiceProviders: sps.rows[0].n,
        metadataUrl: `${issuerFor(req)}/saml/metadata`,
        ssoUrl: `${issuerFor(req)}/saml/sso`,
        signing: 'enveloped XMLDSig, RSA-SHA256, exclusive C14N; assertion signed, 5-minute validity',
        limit: 'Interop is proven against NovaGate\'s own verifier; test against each SP (Entra/AWS/etc.) before relying on it. AuthnRequest signatures are not verified yet; ACS is taken from the SP registry, never from the request.',
      },
      oidc: { state: 'built', discoveryUrl: `${issuerFor(req)}/.well-known/openid-configuration` },
      ldap: {
        state: ldap.listening ? 'listening' : 'not-enabled',
        port: ldap.port,
        baseDn: domainToBaseDn(await directoryDomain()),
        bind: 'simple bind (UPN/email + password), search/add/modify/delete for admins',
        limit: ldap.listening
          ? 'Plain LDAP (no TLS) — run it on a private network or behind an LDAPS-terminating proxy; SASL/Kerberos bind not built.'
          : 'Set NOVAGATE_LDAP_PORT (389 as root, or e.g. 3389) to enable. Plain LDAP only; use a private network or LDAPS proxy.',
      },
      kerberos: {
        state: kdc.listening ? 'kdc-listening' : 'kdc-not-enabled',
        principals: principals.rows[0].n,
        port: kdc.port,
        realm: kdcRealm || null,
        etype: 'aes256-cts-hmac-sha1-96 (18) only; PA-ENC-TIMESTAMP preauthentication required',
        limit: kdc.listening
          ? 'KDC answers AS-REQ/TGS-REQ (UDP+TCP) for registered principals; krbtgt key auto-provisioned encrypted at rest. No PAC/authorization data, cross-realm, FAST, PKINIT or ticket renewal. Interop is proven against NovaGate\'s own wire codec + RFC 3962 vectors — test a real MIT krb5/Windows client against this instance before production reliance.'
          : 'Set NOVAGATE_KDC_PORT (88 as root, or e.g. 8888) to enable the KDC (AS/TGS, UDP+TCP). Principal keys are RFC 3962 AES256, stored encrypted.',
      },
      replication: {
        state: 'built', peers: peers.rows[0].n,
        journalChanges: changes.rows[0].n, journalMaxSeq: Number(changes.rows[0].max_seq),
        queuedPolicyRefreshes: refresh.rows[0].n,
        limit: 'Both-ways journal sync between NovaCloud instances / on-prem NovaGate peers (HMAC-signed, idempotent, version-checked, conflicts queued). Native AD DS replication protocol compatibility is not claimed; RSAT tools that speak LDAP can bind/search/modify, ADUC-specific RPC is not implemented.',
      },
      graphService: { state: 'built', instances: graphs.rows[0].n },
    });
  }));

  async function directoryDomain(): Promise<string> {
    if (process.env.NOVAGATE_DOMAIN) return process.env.NOVAGATE_DOMAIN.toLowerCase();
    const r = await q('SELECT fqdn FROM domains ORDER BY is_primary DESC, created_at LIMIT 1').catch(() => ({ rows: [] }));
    return String(r.rows[0]?.fqdn || 'novacloud.local').toLowerCase();
  }

  // ------------------------------------------------------------------ SAML
  app.get('/saml/metadata', wrap(async (req, res) => {
    const { certBase64 } = await signingCertificate();
    const issuer = issuerFor(req);
    res.type('application/samlmetadata+xml')
      .send(samlIdpMetadata(`${issuer}/saml`, `${issuer}/saml/sso`, certBase64));
  }));

  async function samlSso(req: Request, res: Response) {
    const userId = (req as any).session?.userId;
    if (!userId) return res.redirect(302, `/?returnTo=${encodeURIComponent(req.originalUrl)}`);
    let spEntityId = String(req.query.sp || req.body?.sp || '').slice(0, 512);
    let relayState = String(req.query.RelayState || req.body?.RelayState || '').slice(0, 512);
    const samlRequest = String(req.body?.SAMLRequest || req.query.SAMLRequest || '');
    let inResponseTo: string | undefined;
    if (samlRequest) {
      try {
        const xml = Buffer.from(samlRequest, 'base64').toString('utf8').slice(0, 65536);
        if (!spEntityId) {
          spEntityId = xml.match(/<saml2?:Issuer[^>]*>([^<]+)</)?.[1]
            || xml.match(/<Issuer[^>]*>([^<]+)</)?.[1] || '';
        }
        inResponseTo = xml.match(/<saml2?p?:AuthnRequest[^>]*\sID="([^"]+)"/)?.[1]
          || xml.match(/<AuthnRequest[^>]*\sID="([^"]+)"/)?.[1];
      } catch { /* fall through to registry lookup failure below */ }
    }
    if (!spEntityId) return res.status(400).json({ error: 'sp (registered SP entityID) is required' });
    const sp = await q(
      `SELECT * FROM saml_service_providers WHERE entity_id = $1 AND status = 'registered'`, [spEntityId]);
    const row = sp.rows[0];
    if (!row) return res.status(404).json({ error: 'Service provider not registered in NovaGate' });
    if (!row.acs_url || !/^https?:\/\//.test(row.acs_url)) {
      return res.status(409).json({ error: 'Service provider has no valid ACS URL registered' });
    }
    const user = await q(
      `SELECT id, email, display_name, role, upn, tenant_id, department, job_title,
              must_change_password, email_verified_at
       FROM users WHERE id = $1 AND active = TRUE`,
      [userId]);
    const u = user.rows[0];
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    if (u.must_change_password) {
      return res.status(403).json({ error: 'Change your temporary password before single sign-on' });
    }
    if (row.tenant_id && !canAccessTenant(
      { role: u.role, tenantId: u.tenant_id ? String(u.tenant_id) : null },
      String(row.tenant_id))) {
      return res.status(403).json({ error: 'This application belongs to another tenant' });
    }
    const groupIds = groupsForPrincipal(await loadEdges(), 'user', String(u.id));
    const groupNames = groupIds.length
      ? (await q('SELECT name FROM directory_groups WHERE id = ANY($1::uuid[])', [groupIds])).rows.map((r) => r.name)
      : [];
    const rawAttrs: Record<string, string[]> = {
      email: [u.email], email_verified: [String(Boolean(u.email_verified_at))],
      name: [u.display_name], upn: [u.upn || u.email],
      groups: groupNames, roles: [u.role],
      ...(u.department ? { department: [u.department] } : {}),
      ...(u.job_title ? { title: [u.job_title] } : {}),
    };
    const mapping = (row.claims_mapping && typeof row.claims_mapping === 'object') ? row.claims_mapping : {};
    const attributes: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(rawAttrs)) attributes[String(mapping[k] || k)] = v;
    const format = String(row.name_id_format || '');
    const nameId = format.endsWith(':persistent') ? String(u.id)
      : format.endsWith(':emailAddress') ? u.email : (u.upn || u.email);
    const issuer = issuerFor(req);
    const { certBase64, privateKeyPem } = await signingCertificate();
    const signed = signSamlResponse({
      issuer: `${issuer}/saml`, audience: row.entity_id, recipient: row.acs_url,
      nameId, nameIdFormat: format || undefined, attributes, inResponseTo,
      sessionIndex: crypto.createHash('sha256').update(String(userId)).digest('hex').slice(0, 32),
    }, privateKeyPem, certBase64);
    await audit(req, 'novagate.saml.sso', row.entity_id);
    const form =
      `<!doctype html><html><body onload="document.forms[0].submit()">` +
      `<form method="post" action="${xmlEscapeAttr(row.acs_url)}">` +
      `<input type="hidden" name="SAMLResponse" value="${Buffer.from(signed.responseXml, 'utf8').toString('base64')}"/>` +
      (relayState ? `<input type="hidden" name="RelayState" value="${xmlEscapeAttr(relayState)}"/>` : '') +
      `<noscript><button type="submit">Continue</button></noscript></form></body></html>`;
    res.type('text/html').send(form);
  }
  app.get('/saml/sso', wrap(samlSso));
  app.post('/saml/sso', wrap(samlSso));

  // Admin self-test: sign an assertion for the caller and verify it back.
  app.post('/api/novagate/saml/test-assertion', requireAdmin, wrap(async (req, res) => {
    const audience = String(req.body?.audience || 'urn:novagate:test-sp');
    const recipient = String(req.body?.recipient || 'https://example.invalid/acs');
    const user = await q('SELECT id, email, display_name, role FROM users WHERE id = $1', [actorId(req)]);
    const u = user.rows[0];
    if (!u) return res.status(404).json({ error: 'Caller not found' });
    const { certBase64, privateKeyPem, publicKeyPem } = await signingCertificate();
    const signed = signSamlResponse({
      issuer: `${issuerFor(req)}/saml`, audience, recipient,
      nameId: u.email, attributes: { email: [u.email], name: [u.display_name], roles: [u.role] },
    }, privateKeyPem, certBase64);
    const verification = verifySamlAssertion(signed.assertionXml, publicKeyPem);
    res.json({
      assertionId: signed.assertionId, verification,
      samlResponseBase64: Buffer.from(signed.responseXml, 'utf8').toString('base64'),
      note: 'Self-test against NovaGate\'s own verifier. Prove interop against each real SP before production reliance.',
    });
  }));

  // ------------------------------------------------- RSAT-style operations
  // Same result from laptop (API/LDAP) or cloud console: every write is
  // journaled and replicates both ways. Passwords travel only as bcrypt
  // hashes inside HMAC-signed peer payloads, never plaintext.
  app.post('/api/novagate/rsat/users', requireAdmin, wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const displayName = String(req.body?.display_name || '').trim();
    const password = String(req.body?.password || '');
    if (!/^[^@\s]+@[^@\s]+$/.test(email) || !displayName || password.length < 10) {
      return res.status(400).json({ error: 'email, display_name and a password of at least 10 characters are required' });
    }
    const id = crypto.randomUUID();
    const passwordHash = await bcrypt.hash(password, 12);
    const tenantId = (await existsIn('tenants', req.body?.tenant_id)) ? req.body.tenant_id : null;
    const ouId = (await existsIn('organizational_units', req.body?.ou_id)) ? req.body.ou_id : null;
    await q(
      `INSERT INTO users (id, email, display_name, password_hash, role, tenant_id, upn, ou_id, department, job_title, source, must_change_password)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'cloud',$11)`,
      [id, email, displayName, passwordHash,
       ['admin', 'operator', 'viewer'].includes(req.body?.role) ? req.body.role : 'viewer',
       tenantId, req.body?.upn || email, ouId,
       req.body?.department || null, req.body?.job_title || null,
       req.body?.must_change_password !== false]);
    const change = await recordChange('user', id, 'create', {
      email, display_name: displayName, upn: req.body?.upn || email, tenant_id: tenantId,
      ou_id: ouId, department: req.body?.department || null, job_title: req.body?.job_title || null,
      active: true, source: 'cloud', password_hash: passwordHash,
      must_change_password: req.body?.must_change_password !== false,
    }, actorId(req));
    await audit(req, 'novagate.rsat.user.create', email);
    res.status(201).json({ id, email, display_name: displayName, changeId: change.changeId, version: change.version });
  }));

  app.patch('/api/novagate/rsat/users/:id', requireAdmin, wrap(async (req, res) => {
    const fields: Record<string, unknown> = {};
    for (const key of ['display_name', 'department', 'job_title', 'upn', 'active']) {
      if (req.body?.[key] !== undefined) fields[key] = req.body[key];
    }
    if (req.body?.ou_id !== undefined) {
      fields.ou_id = (await existsIn('organizational_units', req.body.ou_id)) ? req.body.ou_id : null;
    }
    if (!Object.keys(fields).length) return res.status(400).json({ error: 'No updatable fields supplied' });
    const sets = Object.keys(fields).map((k, i) => `${k} = $${i + 2}`).join(', ');
    const updated = await q(`UPDATE users SET ${sets} WHERE id = $1 RETURNING id, email, display_name, upn, department, job_title, active, tenant_id, ou_id`,
      [req.params.id, ...Object.values(fields)]);
    if (!updated.rows[0]) return res.status(404).json({ error: 'User not found' });
    const change = await recordChange('user', req.params.id, 'update', { ...updated.rows[0] }, actorId(req));
    await audit(req, 'novagate.rsat.user.update', updated.rows[0].email);
    res.json({ ...updated.rows[0], changeId: change.changeId, version: change.version });
  }));

  app.post('/api/novagate/rsat/users/:id/reset-password', requireAdmin, wrap(async (req, res) => {
    const password = String(req.body?.password || '');
    if (password.length < 10) return res.status(400).json({ error: 'Password must be at least 10 characters' });
    const passwordHash = await bcrypt.hash(password, 12);
    const updated = await q(
      `UPDATE users SET password_hash = $1, password_changed_at = NOW(), must_change_password = $2
       WHERE id = $3 RETURNING id, email`,
      [passwordHash, req.body?.must_change_password !== false, req.params.id]);
    if (!updated.rows[0]) return res.status(404).json({ error: 'User not found' });
    const change = await recordChange('user', req.params.id, 'password-reset', {
      password_hash: passwordHash, must_change_password: req.body?.must_change_password !== false,
    }, actorId(req));
    await audit(req, 'novagate.rsat.user.password-reset', updated.rows[0].email);
    res.json({ id: req.params.id, reset: true, changeId: change.changeId, version: change.version,
      note: 'New password replicates to peers as a bcrypt hash inside the signed journal; plaintext never leaves this instance.' });
  }));

  app.delete('/api/novagate/rsat/users/:id', requireAdmin, wrap(async (req, res) => {
    const updated = await q('UPDATE users SET active = FALSE WHERE id = $1 RETURNING id, email', [req.params.id]);
    if (!updated.rows[0]) return res.status(404).json({ error: 'User not found' });
    const change = await recordChange('user', req.params.id, 'delete', { active: false }, actorId(req));
    await audit(req, 'novagate.rsat.user.delete', updated.rows[0].email);
    res.json({ id: req.params.id, disabled: true, tombstone: true, changeId: change.changeId, version: change.version });
  }));

  app.post('/api/novagate/rsat/policies', requireAdmin, wrap(async (req, res) => {
    const tenantId = req.body?.tenant_id;
    if (!(await existsIn('tenants', tenantId))) return res.status(400).json({ error: 'tenant_id of an existing tenant is required' });
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });
    const id = crypto.randomUUID();
    await q(`INSERT INTO policies (id, tenant_id, name, description, version, status) VALUES ($1,$2,$3,$4,1,'published')`,
      [id, tenantId, name, req.body?.description || null]);
    const settings = (req.body?.settings && typeof req.body.settings === 'object') ? req.body.settings : {};
    for (const [key, value] of Object.entries(settings)) {
      await q('INSERT INTO policy_settings (policy_id, setting_key, value) VALUES ($1,$2,$3)',
        [id, key, JSON.stringify(value)]);
    }
    const change = await recordChange('policy', id, 'create', {
      name, description: req.body?.description || null, tenant_id: tenantId, settings,
    }, actorId(req));
    await audit(req, 'novagate.rsat.policy.create', name);
    res.status(201).json({ id, name, changeId: change.changeId, version: change.version });
  }));

  // gpupdate /force equivalent: queue a forced refresh; devices/agents pick
  // it up and report results through the existing policy-results endpoint.
  app.post('/api/novagate/rsat/gpupdate', requireAdmin, wrap(async (req, res) => {
    const tenantId = (await existsIn('tenants', req.body?.tenant_id)) ? req.body.tenant_id : null;
    const deviceId = (await existsIn('devices', req.body?.device_id)) ? req.body.device_id : null;
    if (req.body?.device_id && !deviceId) return res.status(404).json({ error: 'Device not found' });
    const inserted = await q(
      `INSERT INTO policy_refresh_queue (device_id, tenant_id, requested_by, source)
       VALUES ($1,$2,$3,'rsat') RETURNING id, status, created_at`,
      [deviceId, tenantId, actorId(req)]);
    const change = await recordChange('policy', deviceId || tenantId || 'all', 'policy-refresh',
      { tenant_id: tenantId }, actorId(req));
    await audit(req, 'novagate.rsat.gpupdate', deviceId || tenantId || 'all');
    res.status(202).json({
      ...inserted.rows[0], scope: deviceId ? 'device' : tenantId ? 'tenant' : 'all',
      changeId: change.changeId,
      note: 'Queued, not applied: devices apply on next agent check-in and report through policy-results. Never-reported stays unknown.',
    });
  }));

  app.get('/api/novagate/rsat/changes', requireAuth, wrap(async (req, res) => {
    const since = Math.max(0, Number(req.query.since || 0));
    const r = await q(
      `SELECT seq, change_id, origin, entity_type, entity_id, op, base_version, version, actor, created_at
       FROM directory_changes WHERE seq > $1 ORDER BY seq LIMIT 500`, [since]);
    res.json({ since, changes: r.rows, note: 'Payloads are peer-only (they can carry password hashes); this view is metadata.' });
  }));

  // ---------------------------------------------------------- replication
  app.post('/api/novagate/replication/peers', requireAdmin, wrap(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });
    const baseUrl = req.body?.base_url ? String(req.body.base_url).replace(/\/$/, '') : null;
    if (baseUrl && !/^https?:\/\//.test(baseUrl)) return res.status(400).json({ error: 'base_url must be http(s)' });
    const secret = randomToken(32);
    const inserted = await q(
      `INSERT INTO replication_peers (name, base_url, secret_hash, direction) VALUES ($1,$2,$3,$4)
       RETURNING id, name, base_url, direction, status, created_at`,
      [name, baseUrl, sha256Hex(secret),
       ['both', 'pull-only', 'push-only'].includes(req.body?.direction) ? req.body.direction : 'both']);
    await audit(req, 'novagate.replication.peer.create', name);
    res.status(201).json({ ...inserted.rows[0], secret,
      note: 'Shown once. Configure the same secret on the peer; payloads are HMAC-SHA256 signed with it. Only its hash is stored here.' });
  }));

  app.get('/api/novagate/replication/peers', requireAuth, wrap(async (_req, res) => {
    const r = await q(
      `SELECT id, name, base_url, direction, status, last_sync_at, last_pulled_seq, last_pushed_seq, created_at
       FROM replication_peers ORDER BY created_at`);
    res.json(r.rows);
  }));

  async function peerFromRequest(req: Request, signedBody: string): Promise<any | null> {
    const name = String(req.header('x-novagate-peer') || '');
    const signature = String(req.header('x-novagate-signature') || '');
    const secret = String(req.header('x-novagate-secret') || '');
    if (!name || !signature || !secret) return null;
    const r = await q(`SELECT * FROM replication_peers WHERE name = $1 AND status != 'disabled'`, [name]);
    const peer = r.rows[0];
    if (!peer || peer.secret_hash !== sha256Hex(secret)) return null;
    if (!verifyReplicationPayload(secret, signedBody, signature)) return null;
    return peer;
  }

  app.post('/api/novagate/replication/push', wrap(async (req, res) => {
    const peer = await peerFromRequest(req, JSON.stringify(req.body || {}));
    if (!peer) return res.status(401).json({ error: 'Peer authentication failed' });
    const changes = Array.isArray(req.body?.changes) ? req.body.changes : [];
    if (changes.length > 500) return res.status(400).json({ error: 'At most 500 changes per push' });
    const results = await ingestChanges(changes, peer.name);
    await q(`UPDATE replication_peers SET status = 'online', last_sync_at = NOW() WHERE id = $1`, [peer.id]);
    res.json({ peer: peer.name, results });
  }));

  app.get('/api/novagate/replication/pull', wrap(async (req, res) => {
    const since = Math.max(0, Number(req.query.since || 0));
    const timestamp = String(req.header('x-novagate-timestamp') || '');
    if (!timestamp || Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) {
      return res.status(401).json({ error: 'Peer timestamp missing or outside 5-minute window' });
    }
    const peer = await peerFromRequest(req, `pull:${since}:${timestamp}`);
    if (!peer) return res.status(401).json({ error: 'Peer authentication failed' });
    const r = await q(
      `SELECT seq, change_id, origin, entity_type, entity_id, op, base_version, version, payload, actor, created_at
       FROM directory_changes WHERE seq > $1 AND origin != $2 ORDER BY seq LIMIT 500`,
      [since, peer.name]);
    await q(`UPDATE replication_peers SET status = 'online', last_sync_at = NOW() WHERE id = $1`, [peer.id]);
    res.json({
      peer: peer.name, since,
      changes: r.rows.map((row) => ({
        seq: Number(row.seq), changeId: row.change_id, origin: row.origin,
        entityType: row.entity_type, entityId: row.entity_id, op: row.op,
        baseVersion: row.base_version, version: row.version, payload: row.payload,
        actor: row.actor, createdAt: row.created_at,
      })),
    });
  }));

  // Admin-triggered both-ways sync with a peer that has a base_url + secret
  // supplied for this call (the secret is never stored in plaintext).
  app.post('/api/novagate/replication/peers/:id/sync-now', requireAdmin, wrap(async (req, res) => {
    const secret = String(req.body?.secret || '');
    const r = await q('SELECT * FROM replication_peers WHERE id = $1', [req.params.id]);
    const peer = r.rows[0];
    if (!peer) return res.status(404).json({ error: 'Peer not found' });
    if (!peer.base_url) return res.status(409).json({ error: 'Peer has no base_url; it must push/pull to this instance instead' });
    if (!secret || peer.secret_hash !== sha256Hex(secret)) {
      return res.status(400).json({ error: 'secret must match the one issued for this peer (it is not stored in plaintext)' });
    }
    const headers = (signedBody: string, extra: Record<string, string> = {}) => ({
      'content-type': 'application/json',
      'x-novagate-peer': INSTANCE_ID,
      'x-novagate-secret': secret,
      'x-novagate-signature': signReplicationPayload(secret, signedBody),
      ...extra,
    });
    // Pull peer changes since our watermark, apply locally.
    const since = Number(peer.last_pulled_seq || 0);
    const timestamp = String(Date.now());
    const pullRes = await fetch(`${peer.base_url}/api/novagate/replication/pull?since=${since}`, {
      headers: headers(`pull:${since}:${timestamp}`, { 'x-novagate-timestamp': timestamp }),
    });
    if (!pullRes.ok) return res.status(502).json({ error: `Peer pull failed: HTTP ${pullRes.status}` });
    const pulled = await pullRes.json() as any;
    const pullResults = await ingestChanges(pulled.changes || [], peer.name);
    const maxPulled = (pulled.changes || []).reduce((m: number, c: any) => Math.max(m, Number(c.seq || 0)), since);
    // Push our journal since the peer watermark.
    const local = await q(
      `SELECT seq, change_id, origin, entity_type, entity_id, op, base_version, version, payload, actor, created_at
       FROM directory_changes WHERE seq > $1 AND origin = $2 ORDER BY seq LIMIT 500`,
      [Number(peer.last_pushed_seq || 0), INSTANCE_ID]);
    const pushBody = JSON.stringify({
      changes: local.rows.map((row) => ({
        changeId: row.change_id, origin: row.origin, entityType: row.entity_type,
        entityId: row.entity_id, op: row.op, baseVersion: row.base_version,
        version: row.version, payload: row.payload, actor: row.actor, createdAt: row.created_at,
      })),
    });
    const pushRes = await fetch(`${peer.base_url}/api/novagate/replication/push`, {
      method: 'POST', headers: headers(pushBody), body: pushBody,
    });
    if (!pushRes.ok) return res.status(502).json({ error: `Peer push failed: HTTP ${pushRes.status}`, pullResults });
    const pushed = await pushRes.json() as any;
    const maxPushed = local.rows.reduce((m: number, row: any) => Math.max(m, Number(row.seq)), Number(peer.last_pushed_seq || 0));
    await q(
      `UPDATE replication_peers SET status = 'online', last_sync_at = NOW(),
         last_pulled_seq = $1, last_pushed_seq = $2 WHERE id = $3`,
      [maxPulled, maxPushed, peer.id]);
    await audit(req, 'novagate.replication.sync-now', peer.name);
    res.json({ peer: peer.name, pulled: pullResults, pushed: pushed.results || [] });
  }));

  // ------------------------------------------------------------- Kerberos
  app.post('/api/novagate/kerberos/principals', requireAdmin, wrap(async (req, res) => {
    const principal = String(req.body?.principal || '').trim();
    const realm = String(req.body?.realm || (await directoryDomain())).toUpperCase();
    const password = String(req.body?.password || '');
    const errors = validateKerberosPrincipal(principal);
    if (password.length < 10) errors.push('password must be at least 10 characters');
    if (errors.length) return res.status(400).json({ error: errors.join('; '), errors });
    const key = kerberosAes256Key(password, realm, principal);
    const userId = (await existsIn('users', req.body?.user_id)) ? req.body.user_id : null;
    const tenantId = (await existsIn('tenants', req.body?.tenant_id)) ? req.body.tenant_id : null;
    const inserted = await q(
      `INSERT INTO kerberos_principals (tenant_id, principal, realm, user_id, key_encrypted)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (realm, principal) DO UPDATE SET key_encrypted = EXCLUDED.key_encrypted,
         kvno = kerberos_principals.kvno + 1, updated_at = NOW()
       RETURNING id, principal, realm, kvno, enabled, created_at`,
      [tenantId, principal.split('@')[0], realm, userId, encryptPrivateKey(key.toString('base64'))]);
    await audit(req, 'novagate.kerberos.principal.upsert', `${principal}@${realm}`);
    res.status(201).json({ ...inserted.rows[0], enctype: 'aes256-cts-hmac-sha1-96',
      note: 'Key derived per RFC 3962 and stored encrypted. With NOVAGATE_KDC_PORT set, this principal can authenticate through the NovaGate KDC (aes256, preauthentication required).' });
  }));

  app.get('/api/novagate/kerberos/principals', requireAuth, wrap(async (_req, res) => {
    const r = await q(
      `SELECT id, tenant_id, principal, realm, user_id, kvno, enabled, created_at, updated_at
       FROM kerberos_principals ORDER BY realm, principal`);
    res.json(r.rows);
  }));

  // -------------------------------------------------------- graph service
  async function graphInstanceOr404(req: Request, res: Response): Promise<any | null> {
    const r = await q('SELECT * FROM graph_instances WHERE id = $1', [req.params.id]);
    const instance = r.rows[0];
    if (!instance) { res.status(404).json({ error: 'Graph instance not found' }); return null; }
    const apiKey = String(req.header('x-graph-key') || '');
    if (apiKey && instance.api_key_hash === sha256Hex(apiKey)) return instance;
    if ((req as any).novaUser || (req as any).session?.userId) return instance;
    res.status(401).json({ error: 'Authentication required (session or x-graph-key)' });
    return null;
  }
  const graphAuth: Handler = async (req, res, next) => {
    if (req.header('x-graph-key')) return next();
    return requireAuth(req, res, next);
  };

  app.post('/api/novacloud/graph-instances', requireAdmin, wrap(async (req, res) => {
    const errors = validateGraphInstanceCreate(req.body || {});
    if (errors.length) return res.status(400).json({ error: errors.join('; '), errors });
    const tenantId = (await existsIn('tenants', req.body?.tenant_id)) ? req.body.tenant_id : null;
    const apiKey = randomToken(32);
    const inserted = await q(
      `INSERT INTO graph_instances (tenant_id, name, purpose, mode, api_key_hash)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, tenant_id, name, purpose, mode, status, created_at`,
      [tenantId, String(req.body.name).trim(), req.body?.purpose || 'general',
       req.body?.mode || 'standalone', sha256Hex(apiKey)]);
    await audit(req, 'novacloud.graph.create', String(req.body.name));
    res.status(201).json({ ...inserted.rows[0], apiKey,
      note: 'API key shown once; Horus (or any client) sends it as x-graph-key. Only its hash is stored.' });
  }));

  // One-call Horus provisioning: idempotent per tenant+name.
  app.post('/api/novacloud/graph-instances/provision-horus', requireAdmin, wrap(async (req, res) => {
    const tenantId = (await existsIn('tenants', req.body?.tenant_id)) ? req.body.tenant_id : null;
    const name = String(req.body?.name || 'horus-graph').trim();
    const existing = await q(
      `SELECT id, tenant_id, name, purpose, mode, status, created_at FROM graph_instances
       WHERE name = $1 AND tenant_id IS NOT DISTINCT FROM $2`, [name, tenantId]);
    if (existing.rows[0]) {
      return res.json({ ...existing.rows[0], alreadyProvisioned: true,
        note: 'Existing Horus graph instance returned; rotate its API key by recreating or via admin tooling if the original was lost.' });
    }
    const apiKey = randomToken(32);
    const inserted = await q(
      `INSERT INTO graph_instances (tenant_id, name, purpose, mode, api_key_hash)
       VALUES ($1,$2,'horus',$3,$4) RETURNING id, tenant_id, name, purpose, mode, status, created_at`,
      [tenantId, name, req.body?.mode === 'hybrid' ? 'hybrid' : 'standalone', sha256Hex(apiKey)]);
    await audit(req, 'novacloud.graph.provision-horus', name);
    res.status(201).json({ ...inserted.rows[0], apiKey, alreadyProvisioned: false,
      note: 'API key shown once; configure it in Horus as its graph service key (x-graph-key).' });
  }));

  app.get('/api/novacloud/graph-instances', requireAuth, wrap(async (_req, res) => {
    const r = await q(
      `SELECT g.id, g.tenant_id, g.name, g.purpose, g.mode, g.status, g.created_at,
              (SELECT COUNT(*)::int FROM graph_nodes n WHERE n.instance_id = g.id) AS nodes,
              (SELECT COUNT(*)::int FROM graph_edges e WHERE e.instance_id = g.id) AS edges
       FROM graph_instances g ORDER BY g.created_at DESC`);
    res.json(r.rows);
  }));

  app.delete('/api/novacloud/graph-instances/:id', requireAdmin, wrap(async (req, res) => {
    if (String(req.query.confirm || '') !== 'delete') {
      return res.status(400).json({ error: 'Pass ?confirm=delete to drop the instance and all its nodes/edges' });
    }
    const deleted = await q('DELETE FROM graph_instances WHERE id = $1 RETURNING name', [req.params.id]);
    if (!deleted.rows[0]) return res.status(404).json({ error: 'Graph instance not found' });
    await audit(req, 'novacloud.graph.delete', deleted.rows[0].name);
    res.status(204).end();
  }));

  app.put('/api/novacloud/graph-instances/:id/nodes/:nodeId', graphAuth, wrap(async (req, res) => {
    const instance = await graphInstanceOr404(req, res);
    if (!instance) return;
    const labels = Array.isArray(req.body?.labels) ? req.body.labels.map(String).slice(0, 16) : [];
    const properties = (req.body?.properties && typeof req.body.properties === 'object') ? req.body.properties : {};
    const upserted = await q(
      `INSERT INTO graph_nodes (instance_id, node_id, labels, properties) VALUES ($1,$2,$3,$4)
       ON CONFLICT (instance_id, node_id) DO UPDATE SET labels = EXCLUDED.labels,
         properties = EXCLUDED.properties, updated_at = NOW()
       RETURNING node_id, labels, properties, created_at, updated_at`,
      [instance.id, req.params.nodeId, labels, properties]);
    res.json(upserted.rows[0]);
  }));

  app.get('/api/novacloud/graph-instances/:id/nodes', graphAuth, wrap(async (req, res) => {
    const instance = await graphInstanceOr404(req, res);
    if (!instance) return;
    const label = req.query.label ? String(req.query.label) : null;
    const r = label
      ? await q(`SELECT node_id, labels, properties FROM graph_nodes
                 WHERE instance_id = $1 AND $2 = ANY(labels) ORDER BY node_id LIMIT 1000`, [instance.id, label])
      : await q(`SELECT node_id, labels, properties FROM graph_nodes
                 WHERE instance_id = $1 ORDER BY node_id LIMIT 1000`, [instance.id]);
    res.json(r.rows);
  }));

  app.delete('/api/novacloud/graph-instances/:id/nodes/:nodeId', graphAuth, wrap(async (req, res) => {
    const instance = await graphInstanceOr404(req, res);
    if (!instance) return;
    await q('DELETE FROM graph_edges WHERE instance_id = $1 AND (from_node = $2 OR to_node = $2)',
      [instance.id, req.params.nodeId]);
    const deleted = await q('DELETE FROM graph_nodes WHERE instance_id = $1 AND node_id = $2 RETURNING node_id',
      [instance.id, req.params.nodeId]);
    if (!deleted.rows[0]) return res.status(404).json({ error: 'Node not found' });
    res.status(204).end();
  }));

  app.post('/api/novacloud/graph-instances/:id/edges', graphAuth, wrap(async (req, res) => {
    const instance = await graphInstanceOr404(req, res);
    if (!instance) return;
    const from = String(req.body?.from || '');
    const to = String(req.body?.to || '');
    const type = String(req.body?.type || 'RELATED').slice(0, 64);
    if (!from || !to) return res.status(400).json({ error: 'from and to node ids are required' });
    for (const nodeId of [from, to]) {
      await q(`INSERT INTO graph_nodes (instance_id, node_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [instance.id, nodeId]);
    }
    const properties = (req.body?.properties && typeof req.body.properties === 'object') ? req.body.properties : {};
    const inserted = await q(
      `INSERT INTO graph_edges (instance_id, from_node, to_node, type, properties)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (instance_id, from_node, to_node, type)
       DO UPDATE SET properties = EXCLUDED.properties
       RETURNING id, from_node, to_node, type, properties`,
      [instance.id, from, to, type, properties]);
    res.status(201).json(inserted.rows[0]);
  }));

  app.get('/api/novacloud/graph-instances/:id/edges', graphAuth, wrap(async (req, res) => {
    const instance = await graphInstanceOr404(req, res);
    if (!instance) return;
    const r = await q(
      `SELECT id, from_node, to_node, type, properties FROM graph_edges
       WHERE instance_id = $1 ORDER BY created_at LIMIT 5000`, [instance.id]);
    res.json(r.rows);
  }));

  const loadGraphEdges = async (instanceId: string) => {
    const r = await q('SELECT from_node, to_node, type FROM graph_edges WHERE instance_id = $1 LIMIT 20000', [instanceId]);
    return r.rows.map((row) => ({ from: row.from_node, to: row.to_node, type: row.type }));
  };

  app.get('/api/novacloud/graph-instances/:id/traverse', graphAuth, wrap(async (req, res) => {
    const instance = await graphInstanceOr404(req, res);
    if (!instance) return;
    const from = String(req.query.from || '');
    if (!from) return res.status(400).json({ error: 'from node id is required' });
    const depth = Math.min(10, Math.max(1, Number(req.query.depth || 2)));
    const directed = String(req.query.directed || 'true') !== 'false';
    const reached = graphNeighbors(await loadGraphEdges(instance.id), from, depth, directed);
    const ids = reached.map((n) => n.nodeId);
    const nodes = ids.length
      ? (await q(`SELECT node_id, labels, properties FROM graph_nodes
                  WHERE instance_id = $1 AND node_id = ANY($2::text[])`, [instance.id, ids])).rows
      : [];
    const byId = new Map(nodes.map((n) => [n.node_id, n]));
    res.json({
      from, depth, directed,
      nodes: reached.map((n) => ({ ...n, labels: byId.get(n.nodeId)?.labels || [], properties: byId.get(n.nodeId)?.properties || {} })),
    });
  }));

  app.get('/api/novacloud/graph-instances/:id/path', graphAuth, wrap(async (req, res) => {
    const instance = await graphInstanceOr404(req, res);
    if (!instance) return;
    const from = String(req.query.from || '');
    const to = String(req.query.to || '');
    if (!from || !to) return res.status(400).json({ error: 'from and to node ids are required' });
    const directed = String(req.query.directed || 'true') !== 'false';
    const path = graphShortestPath(await loadGraphEdges(instance.id), from, to, directed);
    res.json({ from, to, directed, path, hops: path ? path.length - 1 : null });
  }));

  // ------------------------------------------------------------ Nova Horizon
  app.get('/api/horizon/home', requireAuth, wrap(async (req, res) => {
    const userId = actorId(req);
    const [user, services, counts, terms, peers] = await Promise.all([
      q(`SELECT u.id, u.email, u.display_name, u.role, t.name AS tenant_name
         FROM users u LEFT JOIN tenants t ON t.id = u.tenant_id WHERE u.id = $1`, [userId]),
      q(`SELECT kind, name, base_url, status, last_health_at FROM stack_services ORDER BY created_at`),
      q(`SELECT
           (SELECT COUNT(*)::int FROM mailboxes) AS mailboxes,
           (SELECT COUNT(*)::int FROM nova_sites) AS sites,
           (SELECT COUNT(*)::int FROM devices) AS devices,
           (SELECT COUNT(*)::int FROM directory_groups) AS groups,
           (SELECT COUNT(*)::int FROM sync_conflicts WHERE status = 'open') AS open_conflicts,
           (SELECT COUNT(*)::int FROM backup_jobs) AS backup_jobs,
           (SELECT COUNT(*)::int FROM managed_sql_instances) AS sql_instances,
           (SELECT COUNT(*)::int FROM graph_instances) AS graph_instances,
           (SELECT COUNT(*)::int FROM tenants) AS tenants`),
      q(`SELECT 1 FROM terms_acceptances WHERE user_id = $1 AND version = (
           SELECT version FROM terms_versions ORDER BY effective_at DESC LIMIT 1)`, [userId]),
      q('SELECT COUNT(*)::int AS n FROM replication_peers'),
    ]);
    const u = user.rows[0];
    if (!u) return res.status(401).json({ error: 'Authentication required' });
    const c = counts.rows[0];
    res.json(buildHorizonHome({
      user: { id: u.id, email: u.email, displayName: u.display_name, role: u.role },
      workspaceName: u.tenant_name || null,
      stackServices: services.rows,
      counts: {
        mailboxes: c.mailboxes, sites: c.sites, devices: c.devices, groups: c.groups,
        openConflicts: c.open_conflicts, backupJobs: c.backup_jobs,
        sqlInstances: c.sql_instances, graphInstances: c.graph_instances, tenants: c.tenants,
      },
      termsAccepted: terms.rows.length > 0,
      replicationPeers: peers.rows[0].n,
      ldapListening: ldap.listening,
    }));
  }));

  app.post('/api/horizon/apps/:kind/launch', requireAuth, wrap(async (req, res) => {
    const kind = String(req.params.kind);
    if (kind === 'novamail' || kind === 'sites') {
      return res.json({ kind, url: '/', builtIn: true,
        note: 'Administered inside NovaCloud until its own app surface is registered as a stack service.' });
    }
    const actorTenant = (req as any).novaUser?.tenantId;
    const r = actorTenant && (req as any).novaUser?.role !== 'admin'
      ? await q(
        `SELECT kind, name, base_url, status, oidc_client_id FROM stack_services
         WHERE kind = $1 AND tenant_id = $2 ORDER BY created_at LIMIT 1`,
        [kind, actorTenant])
      : await q(
        `SELECT kind, name, base_url, status, oidc_client_id FROM stack_services
         WHERE kind = $1 ORDER BY created_at LIMIT 1`, [kind]);
    const svc = r.rows[0];
    if (!svc || !svc.base_url) {
      return res.status(409).json({
        error: `${kind} is not configured yet. Register it as a stack service with its base URL to enable launch + SSO.`,
        configured: false,
      });
    }
    // SSO through NovaGate OIDC when the app has a registered client.
    if (svc.oidc_client_id) {
      const issuer = issuerFor(req);
      const url = new URL(`${issuer}/oauth2/authorize`);
      url.searchParams.set('client_id', svc.oidc_client_id);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('redirect_uri', `${String(svc.base_url).replace(/\/$/, '')}/auth/callback`);
      url.searchParams.set('scope', 'openid profile email groups roles');
      return res.json({ kind, url: url.toString(), sso: 'oidc' });
    }
    res.json({ kind, url: svc.base_url, sso: 'none-registered' });
  }));

  // Version lives here only (Settings > About), never on the dashboard.
  app.get('/api/horizon/about', requireAuth, wrap(async (_req, res) => {
    res.json({
      product: 'Nova Horizon', version: HORIZON_VERSION,
      tagline: 'Endless solutions. Endless support.',
      runsOn: 'NovaCloud',
      note: 'Suite entrance for the Nova apps. Infrastructure (VMs, containers, networking, storage, databases, NovaGate identity) is NovaCloud underneath.',
    });
  }));

  return { ldap, kdc };
}

// ---------------------------------------------------------------------------
// LDAP directory server. Plain LDAPv3, simple bind. Writes require an admin
// bind and are journaled like every other directory write, so a change made
// from an LDAP/RSAT-style tool on a laptop replicates the same as one made
// in the cloud console. LDAPS/SASL are not claimed.
// ---------------------------------------------------------------------------
export interface LdapServerHandle {
  listening: boolean;
  port: number | null;
  close: () => void;
}

interface LdapDeps {
  q: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
  recordChange: (
    entityType: DirectoryEntityType, entityId: string, op: DirectoryOp,
    payload: Record<string, unknown>, actor: string,
  ) => Promise<DirectoryChange>;
  auditActor: string;
}

interface DirectoryEntry {
  dn: string;
  kind: 'base' | 'container' | 'user' | 'group' | 'device' | 'ou';
  id?: string;
  tenantId?: string | null;
  attributes: Record<string, string[]>;
}

function ldapResult(messageId: number, appTag: number, code: number, matchedDn = '', diagnostic = ''): Buffer {
  return berSequence(
    berInteger(messageId),
    berTlv(appTag, Buffer.concat([berEnum(code), berOctetString(matchedDn), berOctetString(diagnostic)])),
  );
}

export function startLdapServer(deps: LdapDeps): LdapServerHandle {
  const portEnv = process.env.NOVAGATE_LDAP_PORT;
  const handle: LdapServerHandle = { listening: false, port: null, close: () => undefined };
  if (!portEnv || portEnv === '0') return handle;
  const port = Number(portEnv);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return handle;

  const { q, recordChange } = deps;

  async function baseDn(): Promise<string> {
    if (process.env.NOVAGATE_DOMAIN) return domainToBaseDn(process.env.NOVAGATE_DOMAIN);
    const r = await q('SELECT fqdn FROM domains ORDER BY is_primary DESC, created_at LIMIT 1').catch(() => ({ rows: [] }));
    return domainToBaseDn(String(r.rows[0]?.fqdn || 'novacloud.local'));
  }

  async function loadEntries(): Promise<DirectoryEntry[]> {
    const base = await baseDn();
    const domain = base.split(',').map((p) => p.replace(/^dc=/, '')).join('.');
    const entries: DirectoryEntry[] = [
      { dn: base, kind: 'base', attributes: {
        objectclass: ['top', 'domain'], dc: [domain.split('.')[0]], distinguishedname: [base] } },
      ...['Users', 'Groups', 'Computers'].map((name) => ({
        dn: `ou=${name},${base}`, kind: 'container' as const,
        attributes: { objectclass: ['top', 'organizationalUnit'], ou: [name], distinguishedname: [`ou=${name},${base}`] },
      })),
    ];
    const [users, groups, devices, ous, edges] = await Promise.all([
      q(`SELECT id, email, display_name, role, upn, department, job_title, active, tenant_id FROM users`),
      q(`SELECT id, name, type, description, tenant_id FROM directory_groups`),
      q(`SELECT id, hostname, os, serial, tenant_id FROM devices`),
      q(`SELECT id, name, path, tenant_id FROM organizational_units`),
      q(`SELECT group_id, member_type, member_id FROM group_members`),
    ]);
    const groupName = new Map(groups.rows.map((g) => [g.id, g.name]));
    const userDn = new Map<string, string>();
    for (const u of users.rows) {
      const cn = u.upn || u.email;
      const dn = `cn=${escapeDnValue(cn)},ou=Users,${base}`;
      userDn.set(u.id, dn);
      const memberOf = edges.rows
        .filter((e) => e.member_type === 'user' && e.member_id === u.id)
        .map((e) => `cn=${escapeDnValue(groupName.get(e.group_id) || e.group_id)},ou=Groups,${base}`);
      entries.push({ dn, kind: 'user', id: u.id, tenantId: u.tenant_id, attributes: {
        objectclass: ['top', 'person', 'organizationalPerson', 'user'],
        cn: [cn], mail: [u.email], userprincipalname: [u.upn || u.email],
        displayname: [u.display_name], samaccountname: [String(cn).split('@')[0]],
        ...(u.department ? { department: [u.department] } : {}),
        ...(u.job_title ? { title: [u.job_title] } : {}),
        ...(memberOf.length ? { memberof: memberOf } : {}),
        useraccountcontrol: [u.active ? '512' : '514'],
        entryuuid: [u.id], distinguishedname: [dn],
      } });
    }
    for (const g of groups.rows) {
      const dn = `cn=${escapeDnValue(g.name)},ou=Groups,${base}`;
      const members = edges.rows
        .filter((e) => e.group_id === g.id && e.member_type === 'user' && userDn.has(e.member_id))
        .map((e) => userDn.get(e.member_id) as string);
      entries.push({ dn, kind: 'group', id: g.id, tenantId: g.tenant_id, attributes: {
        objectclass: ['top', 'group'], cn: [g.name],
        ...(g.description ? { description: [g.description] } : {}),
        ...(members.length ? { member: members } : {}),
        entryuuid: [g.id], distinguishedname: [dn],
      } });
    }
    for (const d of devices.rows) {
      const dn = `cn=${escapeDnValue(d.hostname)},ou=Computers,${base}`;
      entries.push({ dn, kind: 'device', id: d.id, tenantId: d.tenant_id, attributes: {
        objectclass: ['top', 'computer'], cn: [d.hostname],
        ...(d.os ? { operatingsystem: [d.os] } : {}),
        ...(d.serial ? { serialnumber: [d.serial] } : {}),
        entryuuid: [d.id], distinguishedname: [dn],
      } });
    }
    for (const ou of ous.rows) {
      const dn = `ou=${escapeDnValue(ou.name)},${base}`;
      entries.push({ dn, kind: 'ou', id: ou.id, tenantId: ou.tenant_id, attributes: {
        objectclass: ['top', 'organizationalUnit'], ou: [ou.name],
        entryuuid: [ou.id], distinguishedname: [dn],
      } });
    }
    return entries;
  }

  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let boundUser: { id: string; email: string; role: string; tenantId: string | null } | null = null;

    const send = (buf: Buffer) => { try { socket.write(buf); } catch { /* closed */ } };

    async function handleMessage(node: BerNode): Promise<void> {
      const messageId = node.children[0] ? Number(node.children[0].value.reduce((n, b) => n * 256 + b, 0)) : 0;
      const op = node.children[1];
      if (!op) return;
      try {
        // BindRequest [APPLICATION 0]
        if (op.tag === 0x60) {
          const dn = berStringValue(op.children[1] || op.children[0]);
          const auth = op.children[2];
          if (!dn && (!auth || auth.value.length === 0)) {
            boundUser = null;
            return send(ldapResult(messageId, 0x61, 0));
          }
          if (!auth || auth.tag !== 0x80) {
            return send(ldapResult(messageId, 0x61, 48, '', 'Only simple bind is supported (SASL/Kerberos bind not built)'));
          }
          const password = berStringValue(auth);
          // An empty password is never a successful simple bind (it would
          // otherwise be an unauthenticated bind wearing a DN).
          if (!password) return send(ldapResult(messageId, 0x61, 49, '', 'Invalid credentials'));
          const rdns = parseDn(dn);
          const identity = rdns.find((r) => ['cn', 'mail', 'uid', 'userprincipalname'].includes(r.type))?.value || dn;
          const r = await q(
            `SELECT id, email, password_hash, role, tenant_id, locked_until FROM users
             WHERE (lower(email) = lower($1) OR lower(upn) = lower($1)) AND active = TRUE`, [identity]);
          const user = r.rows[0];
          if (user?.locked_until && new Date(user.locked_until) > new Date()) {
            return send(ldapResult(messageId, 0x61, 49, '', 'Invalid credentials'));
          }
          // Dummy compare for unknown identities: same timing, same result.
          const ok = await bcrypt.compare(password,
            user?.password_hash || LDAP_DUMMY_HASH);
          if (!user || !ok) {
            if (user) {
              // Same persisted lockout as web login (5 failures / 15 min),
              // so LDAP cannot be used to bypass the login brake.
              await q(
                `UPDATE users SET failed_logins = failed_logins + 1,
                   locked_until = CASE WHEN failed_logins + 1 >= 5
                     THEN NOW() + INTERVAL '15 minutes' ELSE locked_until END
                 WHERE id = $1`, [user.id]).catch(() => undefined);
              await q(
                `UPDATE users SET failed_logins = 0 WHERE id = $1 AND locked_until > NOW()`,
                [user.id]).catch(() => undefined);
            }
            return send(ldapResult(messageId, 0x61, 49, '', 'Invalid credentials'));
          }
          await q('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1',
            [user.id]).catch(() => undefined);
          boundUser = {
            id: user.id, email: user.email, role: user.role,
            tenantId: user.tenant_id ? String(user.tenant_id) : null,
          };
          return send(ldapResult(messageId, 0x61, 0));
        }
        // UnbindRequest [APPLICATION 2]
        if (op.tag === 0x42) { socket.end(); return; }
        // SearchRequest [APPLICATION 3]
        if (op.tag === 0x63) {
          const searchBase = berStringValue(op.children[0]);
          const scope = op.children[1] ? op.children[1].value[0] : 2;
          const filterNode = op.children[6];
          const requestedAttrs = (op.children[7]?.children || []).map((c) => berStringValue(c).toLowerCase());
          const base = await baseDn();
          if (!searchBase) {
            // rootDSE
            const attrs: Record<string, string[]> = {
              namingcontexts: [base], supportedldapversion: ['3'],
              vendorname: ['NovaGate'], vendorversion: ['1'],
              supportedextension: [], objectclass: ['top'],
            };
            send(berSequence(berInteger(messageId), berTlv(0x64, Buffer.concat([
              berOctetString(''),
              berSequence(...Object.entries(attrs).filter(([, v]) => v.length).map(([k, v]) =>
                berSequence(berOctetString(k), berSet(...v.map((x) => berOctetString(x)))))),
            ]))));
            return send(ldapResult(messageId, 0x65, 0));
          }
          if (!boundUser) return send(ldapResult(messageId, 0x65, 48, '', 'Bind required before search'));
          const filter = filterNode ? ldapFilterFromBer(filterNode) : { type: 'present' as const, attr: 'objectclass' };
          const entries = await loadEntries();
          const baseLower = searchBase.toLowerCase();
          for (const entry of entries) {
            // Tenant-bound non-admin binds see only their tenant's entries
            // (plus the base/containers); admins and legacy no-tenant
            // installs keep the full directory view.
            if (boundUser.tenantId && boundUser.role !== 'admin'
                && entry.tenantId !== undefined
                && String(entry.tenantId || '') !== boundUser.tenantId) continue;
            const dnLower = entry.dn.toLowerCase();
            const inScope = scope === 0 ? dnLower === baseLower
              : scope === 1 ? dnLower.endsWith(`,${baseLower}`) && dnLower.split(',').length === baseLower.split(',').length + 1
              : dnLower === baseLower || dnLower.endsWith(`,${baseLower}`);
            if (!inScope) continue;
            if (!ldapFilterMatches(filter, entry.attributes)) continue;
            const attrs = Object.entries(entry.attributes)
              .filter(([k]) => !requestedAttrs.length || requestedAttrs.includes('*') || requestedAttrs.includes(k));
            send(berSequence(berInteger(messageId), berTlv(0x64, Buffer.concat([
              berOctetString(entry.dn),
              berSequence(...attrs.map(([k, v]) =>
                berSequence(berOctetString(k), berSet(...v.map((x) => berOctetString(x)))))),
            ]))));
          }
          return send(ldapResult(messageId, 0x65, 0));
        }
        // Writes below require an admin bind.
        // DelRequest is primitive [APPLICATION 10] = 0x4a; its response is constructed 0x6b.
        const writeTags: Record<number, number> = { 0x68: 0x69, 0x66: 0x67, 0x4a: 0x6b };
        if (op.tag in writeTags) {
          const responseTag = writeTags[op.tag];
          if (!boundUser || boundUser.role !== 'admin') {
            return send(ldapResult(messageId, responseTag, 50, '', 'Admin bind required for directory writes'));
          }
          const base = await baseDn();
          // AddRequest [APPLICATION 8]
          if (op.tag === 0x68) {
            const dn = berStringValue(op.children[0]);
            const attrList = op.children[1]?.children || [];
            const attrs: Record<string, string[]> = {};
            for (const attr of attrList) {
              attrs[berStringValue(attr.children[0]).toLowerCase()] =
                (attr.children[1]?.children || []).map((v) => berStringValue(v));
            }
            const rdns = parseDn(dn);
            const cn = rdns[0]?.value || '';
            if (dn.toLowerCase().includes('ou=users')) {
              const email = attrs.mail?.[0] || (cn.includes('@') ? cn : '');
              const password = attrs.userpassword?.[0] || '';
              if (!email || password.length < 10) {
                return send(ldapResult(messageId, responseTag, 53, '', 'User add requires mail (or UPN cn) and userPassword >= 10 chars'));
              }
              const id = crypto.randomUUID();
              const passwordHash = await bcrypt.hash(password, 12);
              const tenant = await q('SELECT id FROM tenants ORDER BY created_at LIMIT 1');
              await q(
                `INSERT INTO users (id, email, display_name, password_hash, role, tenant_id, upn, department, job_title, source, must_change_password)
                 VALUES ($1,$2,$3,$4,'viewer',$5,$6,$7,$8,'cloud',TRUE)`,
                [id, email.toLowerCase(), attrs.displayname?.[0] || cn, passwordHash,
                 tenant.rows[0]?.id || null, attrs.userprincipalname?.[0] || email,
                 attrs.department?.[0] || null, attrs.title?.[0] || null]);
              await recordChange('user', id, 'create', {
                email: email.toLowerCase(), display_name: attrs.displayname?.[0] || cn,
                upn: attrs.userprincipalname?.[0] || email, tenant_id: tenant.rows[0]?.id || null,
                department: attrs.department?.[0] || null, job_title: attrs.title?.[0] || null,
                active: true, source: 'cloud', password_hash: passwordHash, must_change_password: true,
              }, boundUser.email);
              return send(ldapResult(messageId, responseTag, 0));
            }
            if (dn.toLowerCase().includes('ou=groups')) {
              const tenant = await q('SELECT id FROM tenants ORDER BY created_at LIMIT 1');
              if (!tenant.rows[0]) return send(ldapResult(messageId, responseTag, 53, '', 'No tenant exists yet'));
              const id = crypto.randomUUID();
              await q(
                `INSERT INTO directory_groups (id, tenant_id, name, type, scope, source, description)
                 VALUES ($1,$2,$3,'security','global','cloud',$4)`,
                [id, tenant.rows[0].id, cn, attrs.description?.[0] || null]);
              await recordChange('group', id, 'create', {
                name: cn, type: 'security', scope: 'global', tenant_id: tenant.rows[0].id,
                description: attrs.description?.[0] || null, source: 'cloud',
              }, boundUser.email);
              return send(ldapResult(messageId, responseTag, 0));
            }
            return send(ldapResult(messageId, responseTag, 53, '', `Add under ou=Users,${base} or ou=Groups,${base} only`));
          }
          // ModifyRequest [APPLICATION 6]
          if (op.tag === 0x66) {
            const dn = berStringValue(op.children[0]);
            const entries = await loadEntries();
            const entry = entries.find((e) => e.dn.toLowerCase() === dn.toLowerCase());
            if (!entry?.id) return send(ldapResult(messageId, responseTag, 32, '', 'No such object'));
            const changes = op.children[1]?.children || [];
            for (const change of changes) {
              const operation = change.children[0]?.value[0] ?? 0; // 0 add, 1 delete, 2 replace
              const attrNode = change.children[1];
              const attr = berStringValue(attrNode.children[0]).toLowerCase();
              const values = (attrNode.children[1]?.children || []).map((v) => berStringValue(v));
              if (entry.kind === 'user') {
                const column: Record<string, string> = {
                  displayname: 'display_name', department: 'department', title: 'job_title',
                };
                if (attr === 'userpassword' && values[0]) {
                  if (values[0].length < 10) return send(ldapResult(messageId, responseTag, 53, '', 'userPassword must be at least 10 characters'));
                  const passwordHash = await bcrypt.hash(values[0], 12);
                  await q('UPDATE users SET password_hash = $1, password_changed_at = NOW() WHERE id = $2',
                    [passwordHash, entry.id]);
                  await recordChange('user', entry.id, 'password-reset',
                    { password_hash: passwordHash, must_change_password: false }, boundUser.email);
                } else if (column[attr]) {
                  const value = operation === 1 ? null : values[0] || null;
                  await q(`UPDATE users SET ${column[attr]} = $1 WHERE id = $2`, [value, entry.id]);
                  const row = await q('SELECT email, display_name, upn, department, job_title, active, tenant_id, ou_id FROM users WHERE id = $1', [entry.id]);
                  await recordChange('user', entry.id, 'update', { ...row.rows[0] }, boundUser.email);
                } else {
                  return send(ldapResult(messageId, responseTag, 53, '', `Attribute ${attr} is not writable on users`));
                }
              } else if (entry.kind === 'group' && attr === 'member') {
                for (const memberDn of values) {
                  const member = entries.find((e) => e.dn.toLowerCase() === memberDn.toLowerCase() && e.kind === 'user');
                  if (!member?.id) continue;
                  if (operation === 1) {
                    await q('DELETE FROM group_members WHERE group_id = $1 AND member_type = $2 AND member_id = $3',
                      [entry.id, 'user', member.id]);
                  } else {
                    await q(`INSERT INTO group_members (group_id, member_type, member_id) VALUES ($1,'user',$2)
                             ON CONFLICT DO NOTHING`, [entry.id, member.id]);
                  }
                }
              } else if (entry.kind === 'group' && attr === 'description') {
                await q('UPDATE directory_groups SET description = $1 WHERE id = $2',
                  [operation === 1 ? null : values[0] || null, entry.id]);
                const row = await q('SELECT name, type, scope, description, tenant_id, ou_id, source FROM directory_groups WHERE id = $1', [entry.id]);
                await recordChange('group', entry.id, 'update', { ...row.rows[0] }, boundUser.email);
              } else {
                return send(ldapResult(messageId, responseTag, 53, '', `Modify of ${attr} on ${entry.kind} is not supported`));
              }
            }
            return send(ldapResult(messageId, responseTag, 0));
          }
          // DelRequest [APPLICATION 10] — primitive, value is the DN
          if (op.tag === 0x4a) {
            const dn = berStringValue(op);
            const entries = await loadEntries();
            const entry = entries.find((e) => e.dn.toLowerCase() === dn.toLowerCase());
            if (!entry?.id) return send(ldapResult(messageId, responseTag, 32, '', 'No such object'));
            if (entry.kind === 'user') {
              await q('UPDATE users SET active = FALSE WHERE id = $1', [entry.id]);
              await recordChange('user', entry.id, 'delete', { active: false }, boundUser.email);
            } else if (entry.kind === 'group') {
              await q('DELETE FROM directory_groups WHERE id = $1', [entry.id]);
              await recordChange('group', entry.id, 'delete', {}, boundUser.email);
            } else {
              return send(ldapResult(messageId, responseTag, 53, '', `Delete of ${entry.kind} entries is not supported via LDAP`));
            }
            return send(ldapResult(messageId, responseTag, 0));
          }
        }
        // Abandon / extended / compare: not supported, say so in protocol.
        return send(ldapResult(messageId, 0x61, 2, '', `Unsupported LDAP operation tag 0x${op.tag.toString(16)}`));
      } catch (error) {
        console.error('LDAP operation failed', error); send(ldapResult(messageId, 0x61, 1, '', 'LDAP operation failed'));
      }
    }

    // Serialize per connection: a search pipelined after a bind must see
    // the bound identity, and responses stay in request order.
    let queue: Promise<void> = Promise.resolve();
    socket.setTimeout(120_000, () => socket.destroy());
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      // Bound the reassembly buffer: a peer that never completes a message
      // cannot grow server memory without limit.
      if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
      for (;;) {
        let parsed: { node: BerNode; next: number } | null = null;
        try { parsed = berParse(buffer); } catch { socket.destroy(); return; }
        if (!parsed) break;
        buffer = buffer.subarray(parsed.next);
        const node = parsed.node;
        queue = queue.then(() => handleMessage(node));
      }
    });
    socket.on('error', () => undefined);
  });

  server.on('error', (error) => {
    handle.listening = false;
    console.error(`NovaGate LDAP failed to listen on ${port}:`, error.message);
  });
  server.listen(port, () => {
    handle.listening = true;
    handle.port = port;
    console.log(`NovaGate LDAP listening on port ${port} (plain LDAP; private network or LDAPS proxy recommended)`);
  });
  handle.port = port;
  handle.close = () => server.close();
  return handle;
}
