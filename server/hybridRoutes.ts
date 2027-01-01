// NovaCloud hybrid identity/management HTTP layer.
//
// Registers directory (AD DS equivalent), policy (GPO equivalent + RSoP),
// OIDC federation (AD FS equivalent core), SCCM/WSUS/MDT-Autopilot control
// planes, hybrid sync, NovaMail/SharePoint-equivalent administration,
// backup/LightNas verification status, managed SQL (PostgreSQL-first),
// stack-service registry (Horus SIEM/EDR, Nexus Workspace, NexusRMM,
// NovaMDM, LightNas, ReForge) and Terms acceptance.
//
// Honest limits enforced here, not hidden: SAML assertion signing, SMTP/
// IMAP/POP3/CalDAV protocol servers, SMB serving and Veeam native API are
// NOT built in this slice; their status endpoints say so plainly. Catalogs
// and results are populated only by real admin entry or agent reports.
import crypto from 'node:crypto';
import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  POLICY_CATALOG, TERMS_BODY, TERMS_VERSION,
  detectSyncConflicts, deviceMatchesCollection, evaluateCompliance,
  expandGroupMembers, generateRsaKeyPair, groupsForPrincipal,
  jwkFromPublicKey, mapClaims, matchProvisioningRegistration, pkceVerify,
  randomToken, resolveEffectivePolicy, ringPromotionGate, sha256Hex,
  downloadFilename, evaluateDocumentWrite, evaluateSharingLink,
  normalizeDocumentPath, signJwtRs256, siteRoleAllows,
  managedSqlBackupChecksum, sqlFirewallAllows, sqlLoginRoleName,
  validateManagedSqlCreate, validateManagedSqlPatch, validatePolicySettings,
  validateSqlObjectName, validateSqlPrivileges, validateTaskSequence,
  verifyJwtRs256, wouldCreateGroupCycle,
  type GroupMemberEdge, type PolicyLinkInput,
} from './hybridCore';
import { canAccessTenant, publicErrorMessage, tenantScope } from './authCore';
import {
  WOPI_EDITABLE_EXTENSIONS, buildCheckFileInfo, buildEditorUrl,
  documentExtension, evaluateWopiLock, evaluateWopiPut, mintWopiToken,
  parseWopiDiscovery, verifyWopiToken, wopiEditorConfig, wopiSigningKey,
  wopiSupportsDocument,
} from './wopiHost';

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown;

export interface HybridDeps {
  pool: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
  requireAuth: Handler;
  requireAdmin: Handler;
}

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>): Handler =>
  (req, res) => Promise.resolve(fn(req, res)).catch((error: any) => {
    if (res.headersSent) return;
    const status = error?.code === '23505' ? 409 : error?.code === '23503' ? 400 : 500;
    if (status >= 500) console.error('hybrid route failed', error);
    // Readable for expected conflicts, generic for internals (no DB detail).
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

// Generic tenant-scoped CRUD over whitelisted columns. Body keys are the
// snake_case column names; anything not whitelisted is dropped.
interface EntityDef { table: string; columns: string[]; tenantColumn?: string }
const ENTITIES: Record<string, EntityDef> = {
  tenants: { table: 'tenants', columns: ['name', 'slug', 'status'] },
  domains: { table: 'domains', columns: ['tenant_id', 'fqdn', 'is_primary', 'verified_at'], tenantColumn: 'tenant_id' },
  'organizational-units': { table: 'organizational_units', columns: ['tenant_id', 'parent_id', 'name', 'path'], tenantColumn: 'tenant_id' },
  groups: { table: 'directory_groups', columns: ['tenant_id', 'name', 'type', 'scope', 'ou_id', 'source', 'external_id', 'description'], tenantColumn: 'tenant_id' },
  devices: { table: 'devices', columns: ['tenant_id', 'hostname', 'ou_id', 'os', 'os_version', 'serial', 'join_type', 'owner_user_id', 'compliance_state', 'source', 'external_id', 'attributes', 'last_seen_at'], tenantColumn: 'tenant_id' },
  'service-accounts': { table: 'service_accounts', columns: ['tenant_id', 'name', 'description', 'active'], tenantColumn: 'tenant_id' },
  roles: { table: 'directory_roles', columns: ['tenant_id', 'name', 'permissions', 'is_builtin'], tenantColumn: 'tenant_id' },
  'role-assignments': { table: 'role_assignments', columns: ['role_id', 'principal_type', 'principal_id', 'scope_type', 'scope_id'] },
  policies: { table: 'policies', columns: ['tenant_id', 'name', 'description', 'version', 'status'], tenantColumn: 'tenant_id' },
  'policy-links': { table: 'policy_links', columns: ['policy_id', 'target_type', 'target_id', 'link_order', 'enforced', 'enabled', 'security_group_id', 'filter'] },
  'oidc-clients': { table: 'oidc_clients', columns: ['tenant_id', 'name', 'redirect_uris', 'grant_types', 'scopes', 'is_first_party', 'stack_service_kind', 'claims_mapping'], tenantColumn: 'tenant_id' },
  'saml-service-providers': { table: 'saml_service_providers', columns: ['tenant_id', 'entity_id', 'name', 'acs_url', 'name_id_format', 'claims_mapping', 'status'], tenantColumn: 'tenant_id' },
  'device-collections': { table: 'device_collections', columns: ['tenant_id', 'name', 'rule'], tenantColumn: 'tenant_id' },
  packages: { table: 'packages', columns: ['tenant_id', 'name', 'version', 'platform', 'source', 'source_ref', 'install_command', 'uninstall_command', 'detection_rule', 'sha256'], tenantColumn: 'tenant_id' },
  deployments: { table: 'deployments', columns: ['tenant_id', 'package_id', 'collection_id', 'action', 'schedule_at', 'deadline_at', 'maintenance_window', 'status'], tenantColumn: 'tenant_id' },
  'compliance-baselines': { table: 'compliance_baselines', columns: ['tenant_id', 'name'], tenantColumn: 'tenant_id' },
  'hybrid-sites': { table: 'hybrid_sites', columns: ['tenant_id', 'name', 'type'], tenantColumn: 'tenant_id' },
  'sync-agents': { table: 'sync_agents', columns: ['site_id', 'name', 'version', 'status'] },
  'sync-conflicts': { table: 'sync_conflicts', columns: ['tenant_id', 'entity_type', 'entity_id', 'attribute', 'status'], tenantColumn: 'tenant_id' },
  'provisioning-profiles': { table: 'provisioning_profiles', columns: ['tenant_id', 'name', 'join_type', 'ou_id', 'policy_ids', 'package_ids', 'naming_template', 'locale', 'timezone', 'keyboard', 'skip_oobe_steps', 'admin_account_mode'], tenantColumn: 'tenant_id' },
  'device-registrations': { table: 'device_registrations', columns: ['tenant_id', 'serial', 'hardware_hash', 'macs', 'profile_id', 'assigned_user_id', 'status', 'source'], tenantColumn: 'tenant_id' },
  'task-sequences': { table: 'task_sequences', columns: ['tenant_id', 'name', 'version', 'mode', 'steps'], tenantColumn: 'tenant_id' },
  'update-catalog': { table: 'update_catalog', columns: ['tenant_id', 'external_id', 'title', 'product', 'classification', 'severity', 'release_date', 'supersedes', 'reboot_required', 'source'], tenantColumn: 'tenant_id' },
  'update-approvals': { table: 'update_approvals', columns: ['update_id', 'collection_id', 'ring', 'action', 'deadline_at', 'auto_approve_rule'] },
  'mail-domains': { table: 'mail_domains', columns: ['tenant_id', 'domain', 'dkim_selector', 'spf_status', 'dmarc_status'], tenantColumn: 'tenant_id' },
  mailboxes: { table: 'mailboxes', columns: ['tenant_id', 'user_id', 'address', 'type', 'quota_mb', 'retention_days', 'legal_hold', 'location'], tenantColumn: 'tenant_id' },
  'mail-aliases': { table: 'mail_aliases', columns: ['mailbox_id', 'alias'] },
  'distribution-lists': { table: 'distribution_lists', columns: ['tenant_id', 'address', 'name'], tenantColumn: 'tenant_id' },
  'nova-sites': { table: 'nova_sites', columns: ['tenant_id', 'name', 'slug', 'template', 'owner_user_id'], tenantColumn: 'tenant_id' },
  'site-libraries': { table: 'site_libraries', columns: ['site_id', 'name', 'versioning', 'checkout_required'] },
  // site-documents is NOT generic CRUD: documents exist only via real blob
  // upload (see Sites data plane below), never metadata-only rows.
  'site-lists': { table: 'site_lists', columns: ['site_id', 'name', 'schema'] },
  'site-list-items': { table: 'site_list_items', columns: ['list_id', 'values'] },
  'backup-targets': { table: 'backup_targets', columns: ['tenant_id', 'name', 'type', 'endpoint', 'immutable'], tenantColumn: 'tenant_id' },
  'backup-jobs': { table: 'backup_jobs', columns: ['tenant_id', 'name', 'source_type', 'source_ref', 'target_id', 'schedule', 'retention', 'encryption', 'verify_after_backup'], tenantColumn: 'tenant_id' },
  'backup-runs': { table: 'backup_runs', columns: ['job_id', 'status', 'size_bytes', 'checksum', 'detail', 'finished_at'] },
  'stack-services': { table: 'stack_services', columns: ['tenant_id', 'kind', 'name', 'base_url', 'health_path', 'oidc_client_id'], tenantColumn: 'tenant_id' },
};

function pickColumns(def: EntityDef, body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of def.columns) if (body?.[col] !== undefined) out[col] = body[col];
  return out;
}

export function registerHybridRoutes(app: Express, deps: HybridDeps): void {
  const { pool, requireAuth, requireAdmin } = deps;
  const q = (text: string, params?: unknown[]) => pool.query(text, params);

  const audit = async (req: Request, action: string, resource: string) => {
    await q(
      `INSERT INTO activity_events (actor, action, resource, status, source_ip)
       VALUES ($1, $2, $3, 'SUCCESS', $4)`,
      [actorId(req), action, resource, req.ip || null],
    ).catch(() => undefined);
  };

  // Seed current Terms version (idempotent).
  q(`INSERT INTO terms_versions (version, body) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING`,
    [TERMS_VERSION, TERMS_BODY]).catch(() => undefined);

  // ---------------------------------------------------------------- Terms
  app.get('/api/terms/current', requireAuth, wrap(async (_req, res) => {
    const r = await q('SELECT version, body, effective_at FROM terms_versions ORDER BY effective_at DESC LIMIT 1');
    res.json(r.rows[0] || { version: TERMS_VERSION, body: TERMS_BODY });
  }));

  app.get('/api/terms/status', requireAuth, wrap(async (req, res) => {
    const r = await q(
      'SELECT version, tenant_id, accepted_at FROM terms_acceptances WHERE user_id = $1 ORDER BY accepted_at DESC',
      [actorId(req)],
    );
    res.json({
      currentVersion: TERMS_VERSION,
      accepted: r.rows.some((row) => row.version === TERMS_VERSION),
      acceptances: r.rows,
    });
  }));

  app.post('/api/terms/accept', requireAuth, wrap(async (req, res) => {
    const version = String(req.body?.version || TERMS_VERSION);
    if (version !== TERMS_VERSION) return res.status(400).json({ error: `Current terms version is ${TERMS_VERSION}` });
    const tenantId = req.body?.tenant_id || null;
    // ON CONFLICT against the unique indexes: two concurrent accepts of the
    // same version record one acceptance, not two.
    const inserted = await q(
      `INSERT INTO terms_acceptances (tenant_id, user_id, version, ip) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING RETURNING id`,
      [tenantId, actorId(req), version, req.ip || null],
    );
    if (inserted.rows[0]) await audit(req, 'terms.accept', version);
    res.json({ accepted: true, version });
  }));

  // ------------------------------------------------------------- Overview
  app.get('/api/hybrid/overview', requireAuth, wrap(async (req, res) => {
    const actorTenant = (req as any).novaUser?.tenantId;
    if (actorTenant && (req as any).novaUser?.role !== 'admin') {
      const scoped = await q(`
        SELECT
          (SELECT COUNT(*)::int FROM directory_groups WHERE tenant_id = $1) AS groups,
          (SELECT COUNT(*)::int FROM devices WHERE tenant_id = $1) AS devices,
          (SELECT COUNT(*)::int FROM policies WHERE tenant_id = $1) AS policies,
          (SELECT COUNT(*)::int FROM oidc_clients WHERE tenant_id = $1) AS oidc_clients,
          (SELECT COUNT(*)::int FROM mailboxes WHERE tenant_id = $1) AS mailboxes,
          (SELECT COUNT(*)::int FROM nova_sites WHERE tenant_id = $1) AS sites,
          (SELECT COUNT(*)::int FROM backup_jobs WHERE tenant_id = $1) AS backup_jobs,
          (SELECT COUNT(*)::int FROM stack_services WHERE tenant_id = $1) AS stack_services`,
        [actorTenant]);
      return res.json({ counts: { ...scoped.rows[0], tenants: 1 }, scope: 'tenant' });
    }
    const counts = await q(`
      SELECT
        (SELECT COUNT(*)::int FROM tenants) AS tenants,
        (SELECT COUNT(*)::int FROM directory_groups) AS groups,
        (SELECT COUNT(*)::int FROM devices) AS devices,
        (SELECT COUNT(*)::int FROM policies) AS policies,
        (SELECT COUNT(*)::int FROM oidc_clients) AS oidc_clients,
        (SELECT COUNT(*)::int FROM device_collections) AS collections,
        (SELECT COUNT(*)::int FROM deployments) AS deployments,
        (SELECT COUNT(*)::int FROM sync_agents) AS sync_agents,
        (SELECT COUNT(*)::int FROM sync_conflicts WHERE status = 'open') AS open_conflicts,
        (SELECT COUNT(*)::int FROM device_registrations) AS registrations,
        (SELECT COUNT(*)::int FROM update_catalog) AS updates,
        (SELECT COUNT(*)::int FROM mailboxes) AS mailboxes,
        (SELECT COUNT(*)::int FROM nova_sites) AS sites,
        (SELECT COUNT(*)::int FROM backup_jobs) AS backup_jobs,
        (SELECT COUNT(*)::int FROM managed_sql_instances) AS sql_instances,
        (SELECT COUNT(*)::int FROM stack_services) AS stack_services`);
    res.json({
      counts: counts.rows[0],
      // Honest parity: control plane vs protocol/data plane, no equivalence claims.
      parity: [
        { row: 'AD DS -> Entra ID (directory)', state: 'partial', detail: 'Tenants/domains/OUs/users/groups/devices/roles + UPN login, NovaGate LDAP server (simple bind/search/add/modify/delete, journaled), RSAT-style ops + both-ways replication journal, Kerberos KDC AS/TGS wire protocol built, opt-in port (real krb5/Windows interop still to prove). No conditional-access depth or B2B yet.' },
        { row: 'GPO -> Intune (policy)', state: 'partial', detail: 'Typed catalog, links, enforced/precedence, RSoP, agent result reporting. Apply depends on NexusRMM/NovaMDM/Nova agent reporting from real devices.' },
        { row: 'AD FS -> federation', state: 'partial', detail: 'OIDC provider (code+PKCE, refresh rotation/reuse detection, JWKS, claims mapping) + NovaGate SAML 2.0 IdP (enveloped XMLDSig RSA-SHA256 assertion signing, IdP metadata, SP registry ACS). Per-SP interop still to prove; AuthnRequest signatures not verified yet.' },
        { row: 'SCCM -> Configuration Manager', state: 'partial', detail: 'Collections/packages/deployments/inventory/baselines control plane; execution via NexusRMM/NovaMDM adapters when configured, results from agent reports only.' },
        { row: 'MDT -> Autopilot', state: 'partial', detail: 'Registrations/profiles/task sequences + exact-match provisioning; imaging via ReForge. No zero-touch real-device proof yet.' },
        { row: 'WSUS -> Nova Update', state: 'partial', detail: 'Catalog from agent reports only, approvals/rings/promotion gate, compliance reporting. No WSUS protocol compatibility.' },
        { row: 'Exchange -> NovaMail', state: 'partial', detail: 'Domains/mailboxes/aliases/lists/quotas/legal-hold administration + real SMTP receive/submission, IMAP mailbox access and MX relay queue (opt-in ports, STARTTLS + DKIM signing when operator cert/key configured). CalDAV/CardDAV not built.' },
        { row: 'SharePoint -> Nova Sites', state: 'partial', detail: 'Sites/members/libraries with real blob upload/download, versioning, check-out/check-in, restore, soft-delete and resolvable/revocable sharing links (membership-enforced). WOPI host built (CheckFileInfo/GetFile/PutFile/Lock over Sites blobs; co-editing needs an operator-configured Collabora/OnlyOffice editor, interop not yet proven on a deployed editor), no SPFx/API compatibility, no sync client yet.' },
        { row: 'File/OneDrive + Backup -> LightNas', state: 'unverified', detail: 'Backup targets/jobs/runs + stack registry/health. LightNas SMB shares, own backup engine and Veeam interop are unverified until tested on a real LightNas; standard SMB/NFS/S3 target model only.' },
        { row: 'SQL -> managed SQL', state: 'partial', detail: 'PostgreSQL-first: real instance/database schemas, real login roles scoped to their instance, validated firewall CIDRs with default-deny check, snapshot backups with restore-test/restore, metrics. Single-node (no HA), no T-SQL/Azure SQL compatibility; MySQL/MariaDB/SQL Server not provisioned; pg_hba/host firewall still govern direct network access.' },
        { row: 'SIEM/EDR -> Horus', state: 'integration', detail: 'Stack registry, first-party OIDC client registration, real health probe. Security data stays in Horus; nothing placeholder here.' },
        { row: 'Skype -> Teams (Nexus Workspace)', state: 'integration', detail: 'Stack registry + OIDC SSO registration + health probe; chat/video stays in Nexus Workspace.' },
        { row: 'Hybrid on-prem + cloud', state: 'partial', detail: 'Sites/sync agents with enrollment codes, idempotent queue, tombstone-capable operations, conflict queue. Unproven until an on-prem sync agent runs against it.' },
      ],
    });
  }));

  app.get('/api/hybrid/policy-catalog', requireAuth, (_req, res) => {
    res.json(POLICY_CATALOG);
  });

  // ------------------------------------------------------- Group membership
  const loadEdges = async (): Promise<GroupMemberEdge[]> => {
    const r = await q('SELECT group_id, member_type, member_id FROM group_members');
    return r.rows.map((row) => ({ groupId: row.group_id, memberType: row.member_type, memberId: row.member_id }));
  };

  app.post('/api/hybrid/groups/:id/members', requireAdmin, wrap(async (req, res) => {
    const memberType = String(req.body?.member_type || '');
    const memberId = String(req.body?.member_id || '');
    if (!['user', 'group', 'device'].includes(memberType) || !memberId) {
      return res.status(400).json({ error: 'member_type (user|group|device) and member_id are required' });
    }
    if (memberType === 'group' && wouldCreateGroupCycle(await loadEdges(), req.params.id, memberId)) {
      return res.status(409).json({ error: 'That nesting would create a group cycle' });
    }
    await q(
      `INSERT INTO group_members (group_id, member_type, member_id) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [req.params.id, memberType, memberId],
    );
    await audit(req, 'directory.group.member.add', req.params.id);
    res.status(201).json({ group_id: req.params.id, member_type: memberType, member_id: memberId });
  }));

  app.delete('/api/hybrid/groups/:id/members', requireAdmin, wrap(async (req, res) => {
    await q('DELETE FROM group_members WHERE group_id = $1 AND member_type = $2 AND member_id = $3',
      [req.params.id, String(req.body?.member_type || ''), String(req.body?.member_id || '')]);
    res.status(204).end();
  }));

  app.get('/api/hybrid/groups/:id/effective-members', requireAuth, wrap(async (req, res) => {
    res.json(expandGroupMembers(await loadEdges(), req.params.id));
  }));

  // ------------------------------------------------- Effective policy (RSoP)
  app.get('/api/hybrid/policy/effective', requireAuth, wrap(async (req, res) => {
    const tenantId = String(req.query.tenantId || '');
    const userId = req.query.userId ? String(req.query.userId) : null;
    const deviceId = req.query.deviceId ? String(req.query.deviceId) : null;
    if (!tenantId) return res.status(400).json({ error: 'tenantId is required' });

    const edges = await loadEdges();
    const groupIds = new Set<string>();
    if (userId) groupsForPrincipal(edges, 'user', userId).forEach((g) => groupIds.add(g));
    if (deviceId) groupsForPrincipal(edges, 'device', deviceId).forEach((g) => groupIds.add(g));

    let ouChain: string[] = [];
    const attributes: Record<string, unknown> = {};
    const ouChainFor = async (ouId: string | null) => {
      const chain: string[] = [];
      let current = ouId;
      while (current && chain.length < 32) {
        chain.push(current);
        const r = await q('SELECT parent_id FROM organizational_units WHERE id = $1', [current]);
        current = r.rows[0]?.parent_id || null;
      }
      return chain;
    };
    if (deviceId) {
      const d = await q('SELECT * FROM devices WHERE id = $1 AND tenant_id = $2', [deviceId, tenantId]);
      if (!d.rows[0]) return res.status(404).json({ error: 'Device not found in tenant' });
      ouChain = await ouChainFor(d.rows[0].ou_id);
      Object.assign(attributes, d.rows[0].attributes || {}, {
        os: d.rows[0].os, join_type: d.rows[0].join_type, hostname: d.rows[0].hostname,
      });
    }
    if (userId) {
      const u = await q('SELECT ou_id, department, job_title FROM users WHERE id = $1', [userId]);
      if (u.rows[0]) {
        if (!ouChain.length) ouChain = await ouChainFor(u.rows[0].ou_id);
        attributes.department = u.rows[0].department;
        attributes.job_title = u.rows[0].job_title;
      }
    }
    const domain = await q(
      'SELECT id FROM domains WHERE tenant_id = $1 ORDER BY is_primary DESC LIMIT 1', [tenantId]);
    const collections = deviceId
      ? (await q('SELECT collection_id FROM collection_members WHERE device_id = $1', [deviceId]))
          .rows.map((r) => r.collection_id)
      : [];

    const linkRows = await q(
      `SELECT l.*, p.name AS policy_name FROM policy_links l
         JOIN policies p ON p.id = l.policy_id
        WHERE p.tenant_id = $1 AND p.status = 'published'`, [tenantId]);
    const links: PolicyLinkInput[] = [];
    for (const row of linkRows.rows) {
      const settings = await q('SELECT setting_key, value FROM policy_settings WHERE policy_id = $1', [row.policy_id]);
      links.push({
        policyId: row.policy_id,
        policyName: row.policy_name,
        settings: Object.fromEntries(settings.rows.map((s) => [s.setting_key, s.value])),
        targetType: row.target_type,
        targetId: row.target_id,
        linkOrder: row.link_order,
        enforced: row.enforced,
        enabled: row.enabled,
        securityGroupId: row.security_group_id,
        filter: row.filter || [],
      });
    }
    const effective = resolveEffectivePolicy(links, {
      tenantId,
      domainId: domain.rows[0]?.id || null,
      ouChain,
      groupIds: [...groupIds],
      collectionIds: collections,
      attributes,
    });
    res.json({ tenantId, userId, deviceId, ...effective });
  }));

  app.get('/api/hybrid/policies/:id/settings', requireAuth, wrap(async (req, res) => {
    const r = await q('SELECT setting_key, value FROM policy_settings WHERE policy_id = $1', [req.params.id]);
    res.json(Object.fromEntries(r.rows.map((row) => [row.setting_key, row.value])));
  }));

  app.put('/api/hybrid/policies/:id/settings', requireAdmin, wrap(async (req, res) => {
    const settings = (req.body?.settings || {}) as Record<string, unknown>;
    const errors = validatePolicySettings(settings);
    if (errors.length) return res.status(400).json({ error: errors.join('; ') });
    await q('DELETE FROM policy_settings WHERE policy_id = $1', [req.params.id]);
    for (const [key, value] of Object.entries(settings)) {
      await q('INSERT INTO policy_settings (policy_id, setting_key, value) VALUES ($1, $2, $3)',
        [req.params.id, key, JSON.stringify(value)]);
    }
    await q('UPDATE policies SET version = version + 1, updated_at = NOW() WHERE id = $1', [req.params.id]);
    await audit(req, 'policy.settings.update', req.params.id);
    res.json({ policy_id: req.params.id, settings });
  }));

  // ------------------------------------------- Agent/RMM/MDM report ingestion
  app.post('/api/hybrid/devices/:id/policy-results', requireAuth, wrap(async (req, res) => {
    const status = String(req.body?.status || '');
    if (!['applied', 'failed', 'not-applicable'].includes(status)) {
      return res.status(400).json({ error: 'status must be applied|failed|not-applicable' });
    }
    const reported = (req.body?.reported_settings || {}) as Record<string, unknown>;
    const r = await q(
      `INSERT INTO policy_results (device_id, policy_id, policy_version, settings_hash, reported_settings, status, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [req.params.id, req.body?.policy_id || null, req.body?.policy_version || null,
       sha256Hex(JSON.stringify(reported)), JSON.stringify(reported), status, req.body?.detail || null],
    );
    await q('UPDATE devices SET last_seen_at = NOW(), updated_at = NOW() WHERE id = $1', [req.params.id]);
    res.status(201).json(r.rows[0]);
  }));

  app.post('/api/hybrid/devices/:id/inventory', requireAuth, wrap(async (req, res) => {
    const r = await q(
      `INSERT INTO inventory_snapshots (device_id, source, hardware, software)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.id, String(req.body?.source || 'manual'),
       JSON.stringify(req.body?.hardware || {}), JSON.stringify(req.body?.software || {})],
    );
    await q('UPDATE devices SET last_seen_at = NOW(), updated_at = NOW() WHERE id = $1', [req.params.id]);
    res.status(201).json(r.rows[0]);
  }));

  app.post('/api/hybrid/deployments/:id/results', requireAuth, wrap(async (req, res) => {
    const status = String(req.body?.status || '');
    if (!['pending', 'installing', 'installed', 'failed', 'not-applicable'].includes(status)) {
      return res.status(400).json({ error: 'Invalid deployment result status' });
    }
    const r = await q(
      `INSERT INTO deployment_results (deployment_id, device_id, status, detail)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (deployment_id, device_id)
       DO UPDATE SET status = EXCLUDED.status, detail = EXCLUDED.detail, reported_at = NOW()
       RETURNING *`,
      [req.params.id, req.body?.device_id, status, req.body?.detail || null],
    );
    res.status(201).json(r.rows[0]);
  }));

  // Device update scan report: catalog rows are created ONLY from these
  // real agent reports (or explicit admin entry) — never invented.
  app.post('/api/hybrid/devices/:id/updates/report', requireAuth, wrap(async (req, res) => {
    const device = await q('SELECT tenant_id FROM devices WHERE id = $1', [req.params.id]);
    if (!device.rows[0]) return res.status(404).json({ error: 'Device not found' });
    const updates = Array.isArray(req.body?.updates) ? req.body.updates : [];
    let recorded = 0;
    for (const u of updates) {
      if (!u?.external_id || !u?.title) continue;
      const cat = await q(
        `INSERT INTO update_catalog (tenant_id, external_id, title, product, classification, severity, reboot_required, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'agent-report')
         ON CONFLICT (tenant_id, external_id) DO UPDATE SET title = EXCLUDED.title
         RETURNING id`,
        [device.rows[0].tenant_id, String(u.external_id), String(u.title), u.product || null,
         ['security', 'critical', 'feature', 'driver', 'definition'].includes(u.classification) ? u.classification : 'security',
         u.severity || null, Boolean(u.reboot_required)],
      );
      const state = ['needed', 'approved', 'installing', 'installed', 'failed', 'declined'].includes(u.state) ? u.state : 'needed';
      await q(
        `INSERT INTO device_updates (device_id, update_id, state, error_code, reported_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (device_id, update_id)
         DO UPDATE SET state = EXCLUDED.state, error_code = EXCLUDED.error_code, reported_at = NOW()`,
        [req.params.id, cat.rows[0].id, state, u.error_code || null],
      );
      recorded += 1;
    }
    await q('UPDATE devices SET last_seen_at = NOW(), updated_at = NOW() WHERE id = $1', [req.params.id]);
    res.json({ recorded });
  }));

  app.get('/api/hybrid/updates/compliance', requireAuth, wrap(async (req, res) => {
    const tenantId = String(req.query.tenantId || '');
    const r = await q(
      `SELECT du.state, COUNT(*)::int AS count FROM device_updates du
         JOIN devices d ON d.id = du.device_id
        WHERE ($1 = '' OR d.tenant_id::text = $1) GROUP BY du.state`, [tenantId]);
    const stale = await q(
      `SELECT COUNT(*)::int AS count FROM devices
        WHERE ($1 = '' OR tenant_id::text = $1)
          AND (last_seen_at IS NULL OR last_seen_at < NOW() - INTERVAL '14 days')`, [tenantId]);
    res.json({
      byState: Object.fromEntries(r.rows.map((row) => [row.state, row.count])),
      staleDevices14d: stale.rows[0].count,
      note: 'Devices that never reported are stale/unknown, never counted compliant.',
    });
  }));

  app.get('/api/hybrid/updates/ring-gate', requireAuth, wrap(async (req, res) => {
    const collectionId = String(req.query.collectionId || '');
    if (!collectionId) return res.status(400).json({ error: 'collectionId is required' });
    const r = await q(
      `SELECT du.state FROM device_updates du
         JOIN collection_members cm ON cm.device_id = du.device_id
        WHERE cm.collection_id = $1`, [collectionId]);
    res.json(ringPromotionGate(r.rows, Number(req.query.maxFailureRate || 0.1)));
  }));

  app.post('/api/hybrid/device-collections/:id/recompute', requireAdmin, wrap(async (req, res) => {
    const col = await q('SELECT * FROM device_collections WHERE id = $1', [req.params.id]);
    if (!col.rows[0]) return res.status(404).json({ error: 'Collection not found' });
    const devices = await q('SELECT * FROM devices WHERE tenant_id = $1', [col.rows[0].tenant_id]);
    await q(`DELETE FROM collection_members WHERE collection_id = $1 AND source = 'dynamic'`, [req.params.id]);
    let members = 0;
    for (const d of devices.rows) {
      const attrs = { ...(d.attributes || {}), os: d.os, os_version: d.os_version, join_type: d.join_type, hostname: d.hostname, compliance_state: d.compliance_state };
      if (deviceMatchesCollection(col.rows[0].rule, attrs)) {
        await q(
          `INSERT INTO collection_members (collection_id, device_id, source) VALUES ($1, $2, 'dynamic')
           ON CONFLICT DO NOTHING`, [req.params.id, d.id]);
        members += 1;
      }
    }
    res.json({ collection_id: req.params.id, dynamicMembers: members });
  }));

  app.get('/api/hybrid/devices/:id/compliance', requireAuth, wrap(async (req, res) => {
    const baselineId = String(req.query.baselineId || '');
    if (!baselineId) return res.status(400).json({ error: 'baselineId is required' });
    const items = await q('SELECT setting_key, expected FROM baseline_items WHERE baseline_id = $1', [baselineId]);
    const latest = await q(
      'SELECT reported_settings, reported_at FROM policy_results WHERE device_id = $1 ORDER BY reported_at DESC LIMIT 1',
      [req.params.id]);
    const result = evaluateCompliance(
      items.rows.map((r) => ({ settingKey: r.setting_key, expected: r.expected })),
      latest.rows[0]?.reported_settings || null,
    );
    await q('UPDATE devices SET compliance_state = $2, updated_at = NOW() WHERE id = $1',
      [req.params.id, result.state]);
    res.json({ deviceId: req.params.id, baselineId, lastReportAt: latest.rows[0]?.reported_at || null, ...result });
  }));

  app.post('/api/hybrid/compliance-baselines/:id/items', requireAdmin, wrap(async (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    for (const item of items) {
      if (!POLICY_CATALOG[item?.setting_key]) {
        return res.status(400).json({ error: `Unknown setting_key: ${item?.setting_key}` });
      }
      await q(
        `INSERT INTO baseline_items (baseline_id, setting_key, expected) VALUES ($1, $2, $3)
         ON CONFLICT (baseline_id, setting_key) DO UPDATE SET expected = EXCLUDED.expected`,
        [req.params.id, item.setting_key, JSON.stringify(item.expected)],
      );
    }
    res.json({ baseline_id: req.params.id, items: items.length });
  }));

  // ------------------------------------------------------------- Provisioning
  app.post('/api/hybrid/provisioning/match', requireAuth, wrap(async (req, res) => {
    const tenantId = String(req.body?.tenant_id || '');
    const regs = await q(
      `SELECT r.*, p.name AS profile_name, p.join_type, p.naming_template
         FROM device_registrations r
         LEFT JOIN provisioning_profiles p ON p.id = r.profile_id
        WHERE ($1 = '' OR r.tenant_id::text = $1)`, [tenantId]);
    const match = matchProvisioningRegistration(
      regs.rows.map((r) => ({ ...r, hardwareHash: r.hardware_hash })),
      req.body?.serial || null,
      req.body?.hardware_hash || null,
    );
    if (!match) {
      return res.status(404).json({ error: 'Device is not registered for provisioning; not auto-provisioning.' });
    }
    res.json({ registration: match });
  }));

  app.post('/api/hybrid/provisioning/runs', requireAuth, wrap(async (req, res) => {
    const r = await q(
      `INSERT INTO provisioning_runs (registration_id, sequence_id) VALUES ($1, $2) RETURNING *`,
      [req.body?.registration_id, req.body?.sequence_id || null]);
    await q(`UPDATE device_registrations SET status = 'provisioning' WHERE id = $1`, [req.body?.registration_id]);
    res.status(201).json(r.rows[0]);
  }));

  app.post('/api/hybrid/provisioning/runs/:id/report', requireAuth, wrap(async (req, res) => {
    const status = ['running', 'succeeded', 'failed'].includes(req.body?.status) ? req.body.status : 'running';
    const r = await q(
      `UPDATE provisioning_runs
          SET status = $2, current_step = $3, step_results = $4, error = $5,
              finished_at = CASE WHEN $2 IN ('succeeded','failed') THEN NOW() ELSE finished_at END
        WHERE id = $1 RETURNING *`,
      [req.params.id, status, Number(req.body?.current_step || 0),
       JSON.stringify(req.body?.step_results || []), req.body?.error || null]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Provisioning run not found' });
    if (status !== 'running') {
      await q('UPDATE device_registrations SET status = $2 WHERE id = $1',
        [r.rows[0].registration_id, status === 'succeeded' ? 'provisioned' : 'failed']);
    }
    res.json(r.rows[0]);
  }));

  // --------------------------------------------------------------- Hybrid sync
  app.post('/api/hybrid/sync/enroll', wrap(async (req, res) => {
    const agentId = String(req.body?.agent_id || '');
    const code = String(req.body?.enrollment_code || '');
    const agent = await q('SELECT * FROM sync_agents WHERE id = $1', [agentId]);
    const row = agent.rows[0];
    if (!row || !row.enrollment_code_hash || row.enrollment_code_hash !== sha256Hex(code)
        || (row.enrollment_expires_at && new Date(row.enrollment_expires_at) < new Date())) {
      return res.status(401).json({ error: 'Invalid or expired enrollment code' });
    }
    const agentKey = randomToken(32);
    await q(
      `UPDATE sync_agents SET key_hash = $2, enrollment_code_hash = NULL,
              status = 'online', last_seen_at = NOW() WHERE id = $1`,
      [agentId, sha256Hex(agentKey)]);
    res.json({ agent_id: agentId, agent_key: agentKey, note: 'Store this key now; it is shown once.' });
  }));

  const requireSyncAgent = async (req: Request, res: Response): Promise<any | null> => {
    const agentId = String(req.header('x-sync-agent-id') || '');
    const key = String(req.header('x-sync-agent-key') || '');
    const agent = await q('SELECT * FROM sync_agents WHERE id = $1', [agentId]);
    const row = agent.rows[0];
    if (!row || row.status === 'revoked' || !row.key_hash || row.key_hash !== sha256Hex(key)) {
      res.status(401).json({ error: 'Sync agent authentication failed' });
      return null;
    }
    await q(`UPDATE sync_agents SET status = 'online', last_seen_at = NOW() WHERE id = $1`, [agentId]);
    return row;
  };

  app.post('/api/hybrid/sync/push', wrap(async (req, res) => {
    const agent = await requireSyncAgent(req, res);
    if (!agent) return;
    const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const results: unknown[] = [];
    for (const m of messages) {
      if (!m?.idempotency_key || !m?.entity_type) {
        results.push({ error: 'idempotency_key and entity_type are required' });
        continue;
      }
      const inserted = await q(
        `INSERT INTO sync_queue (agent_id, direction, entity_type, entity_id, operation, payload, entity_version, idempotency_key, status)
         VALUES ($1, 'inbound', $2, $3, $4, $5, $6, $7, 'acked')
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [agent.id, String(m.entity_type), m.entity_id || null,
         ['upsert', 'delete', 'command', 'report'].includes(m.operation) ? m.operation : 'report',
         JSON.stringify(m.payload || {}), Number(m.entity_version || 1), String(m.idempotency_key)]);
      if (!inserted.rows[0]) {
        results.push({ idempotency_key: m.idempotency_key, duplicate: true });
        continue;
      }
      // Per-attribute conflict detection when the agent sends base/local/remote.
      let conflicts = 0;
      if (m.payload?.base && m.payload?.local && m.payload?.remote) {
        const found = detectSyncConflicts(m.payload.base, m.payload.local, m.payload.remote);
        for (const c of found.conflicts) {
          await q(
            `INSERT INTO sync_conflicts (entity_type, entity_id, attribute, base_value, local_value, remote_value)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [String(m.entity_type), String(m.entity_id || ''), c.attribute,
             JSON.stringify(c.base), JSON.stringify(c.local), JSON.stringify(c.remote)]);
          conflicts += 1;
        }
      }
      results.push({ idempotency_key: m.idempotency_key, accepted: true, conflicts });
    }
    res.json({ results });
  }));

  app.get('/api/hybrid/sync/pull', wrap(async (req, res) => {
    const agent = await requireSyncAgent(req, res);
    if (!agent) return;
    const r = await q(
      `SELECT * FROM sync_queue WHERE agent_id = $1 AND direction = 'outbound' AND status = 'queued'
        ORDER BY created_at ASC LIMIT 200`, [agent.id]);
    res.json({ messages: r.rows });
  }));

  app.post('/api/hybrid/sync/ack', wrap(async (req, res) => {
    const agent = await requireSyncAgent(req, res);
    if (!agent) return;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (ids.length) {
      await q(
        `UPDATE sync_queue SET status = 'acked', acked_at = NOW()
          WHERE agent_id = $1 AND id = ANY($2::uuid[])`, [agent.id, ids]);
    }
    res.json({ acked: ids.length });
  }));

  app.get('/api/hybrid/sync/status', requireAuth, wrap(async (_req, res) => {
    const r = await q(
      `SELECT status, COUNT(*)::int AS count, MIN(created_at) AS oldest
         FROM sync_queue WHERE status = 'queued' GROUP BY status`);
    const agents = await q('SELECT id, name, status, last_seen_at, version FROM sync_agents ORDER BY created_at');
    res.json({ queued: r.rows, agents: agents.rows });
  }));

  // ------------------------------------------------------------ Stack services
  app.post('/api/hybrid/stack-services/:id/health-check', requireAdmin, wrap(async (req, res) => {
    const svc = await q('SELECT * FROM stack_services WHERE id = $1', [req.params.id]);
    const row = svc.rows[0];
    if (!row) return res.status(404).json({ error: 'Stack service not found' });
    if (!row.base_url) {
      const updated = await q(
        `UPDATE stack_services SET status = 'not-configured', last_health_at = NOW(),
                health_detail = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [row.id, JSON.stringify({ error: 'No base_url configured' })]);
      return res.json(updated.rows[0]);
    }
    let url: URL;
    try {
      url = new URL(row.health_path || '/api/health', row.base_url);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol');
    } catch {
      return res.status(400).json({ error: 'base_url must be a valid http(s) URL' });
    }
    let status = 'offline';
    let detail: Record<string, unknown> = {};
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      const text = (await response.text()).slice(0, 2000);
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch { /* non-JSON health body */ }
      status = response.ok ? 'online' : 'degraded';
      detail = { httpStatus: response.status, body: parsed ?? text };
    } catch (error) {
      detail = { error: error instanceof Error ? error.message : 'unreachable' };
    }
    const capabilities = (detail.body as any)?.capabilities;
    const updated = await q(
      `UPDATE stack_services SET status = $2, last_health_at = NOW(), health_detail = $3,
              capabilities = CASE WHEN $4::jsonb IS NULL THEN capabilities ELSE $4::jsonb END,
              updated_at = NOW() WHERE id = $1 RETURNING *`,
      [row.id, status, JSON.stringify(detail), capabilities ? JSON.stringify(capabilities) : null]);
    res.json(updated.rows[0]);
  }));

  // LightNas SMB / backup / Veeam verification: only what the service itself
  // reports in its health payload counts; everything else is "unverified".
  app.get('/api/hybrid/lightnas/verify', requireAuth, wrap(async (_req, res) => {
    const r = await q(
      `SELECT * FROM stack_services WHERE kind = 'lightnas' ORDER BY created_at DESC LIMIT 1`);
    const row = r.rows[0];
    if (!row || !row.base_url) {
      return res.json({
        configured: false, smb: 'unverified', backupEngine: 'unverified',
        veeam: 'unverified', nfs: 'unverified', s3: 'unverified',
        note: 'No LightNas stack service configured. SMB/backup/Veeam state is unverified, not assumed.',
      });
    }
    const caps = row.capabilities || {};
    const pick = (key: string) => (caps[key] === true ? 'reported-present' : caps[key] === false ? 'reported-absent' : 'unverified');
    res.json({
      configured: true, status: row.status, lastHealthAt: row.last_health_at,
      smb: pick('smb'), backupEngine: pick('backup'), veeam: pick('veeam'),
      nfs: pick('nfs'), s3: pick('s3'),
      note: 'Values come only from the LightNas health payload; "unverified" means it did not report that capability. Veeam native API integration is not claimed; standard SMB/NFS/S3 repository targets are the supported model.',
    });
  }));

  app.get('/api/hybrid/mail/status', requireAuth, wrap(async (_req, res) => {
    const counts = await q(`
      SELECT (SELECT COUNT(*)::int FROM mail_domains) AS domains,
             (SELECT COUNT(*)::int FROM mailboxes) AS mailboxes,
             (SELECT COUNT(*)::int FROM distribution_lists) AS lists`);
    const messages = await q(
      `SELECT (SELECT COUNT(*)::int FROM mail_messages) AS messages,
              (SELECT COUNT(*)::int FROM mail_outbound_queue WHERE status = 'queued') AS queued`)
      .catch(() => ({ rows: [{ messages: 0, queued: 0 }] }));
    res.json({
      ...counts.rows[0],
      ...messages.rows[0],
      protocols: {
        smtpReceive: 'built-opt-in (NOVAMAIL_SMTP_PORT)',
        smtpSubmission: 'built-opt-in (NOVAMAIL_SUBMISSION_PORT, AUTH + sender ownership)',
        imap: 'built-opt-in (NOVAMAIL_IMAP_PORT)',
        outboundRelay: 'built-opt-in (NOVAMAIL_RELAY=1, MX delivery from queue)',
        pop3: 'built-opt-in (NOVAMAIL_POP3_PORT, POP3S NOVAMAIL_POP3S_PORT)',
        caldav: 'not-built', carddav: 'not-built',
        activesync: 'not-claimed', mapi: 'not-claimed', ews: 'not-claimed',
      },
      statusUrl: '/api/novamail/status',
      note: 'NovaMail administration (domains/mailboxes/aliases/lists/quotas/legal hold) and the SMTP/IMAP/POP3 data plane are real; listeners are opt-in by env port; STARTTLS/DKIM when operator cert/key configured (live state in the status API). Live listener state: GET /api/novamail/status. No Exchange equivalence is claimed.',
    });
  }));

  app.get('/api/hybrid/saml/status', requireAuth, wrap(async (_req, res) => {
    const r = await q('SELECT COUNT(*)::int AS count FROM saml_service_providers');
    res.json({
      registeredServiceProviders: r.rows[0].count,
      sso: 'built',
      metadataUrl: '/saml/metadata',
      ssoUrl: '/saml/sso',
      note: 'NovaGate SAML 2.0 IdP: enveloped XMLDSig RSA-SHA256 assertion signing (exclusive C14N), IdP metadata, POST binding to the registered ACS. Interop proven against NovaGate\'s own verifier; test each real SP before production reliance. AuthnRequest signatures are not verified yet.',
    });
  }));

  // -------------------------------------------------------------- Managed SQL
  // PostgreSQL-first data plane: an instance is a real schema, a database is
  // a real sub-schema, a login is a real PostgreSQL role granted only on its
  // own instance's schemas, and a backup is a real snapshot schema. Firewall
  // rules are validated allow-list CIDRs with a default-deny decision
  // endpoint; direct network access to PostgreSQL itself is still governed
  // by pg_hba.conf / the host firewall, which NovaCloud does not rewrite —
  // the API says so instead of claiming enforcement it does not perform.
  const sqlIdent = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;
  const isNovaSqlSchema = (schema: string): boolean => /^nova_sql_[a-z0-9_]+$/.test(schema);

  const getSqlInstance = async (id: string): Promise<any | null> => {
    const r = await q('SELECT * FROM managed_sql_instances WHERE id = $1', [id]);
    return r.rows[0] || null;
  };

  const listSchemaTables = async (schema: string): Promise<Array<{ name: string; rowCount: number }>> => {
    const r = await q('SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename', [schema]);
    const tables: Array<{ name: string; rowCount: number }> = [];
    for (const row of r.rows) {
      const counted = await q(`SELECT COUNT(*)::bigint AS n FROM ${sqlIdent(schema)}.${sqlIdent(String(row.tablename))}`);
      tables.push({ name: String(row.tablename), rowCount: Number(counted.rows[0].n) });
    }
    return tables;
  };

  const copySchemaTables = async (
    fromSchema: string, toSchema: string,
  ): Promise<Array<{ name: string; rowCount: number }>> => {
    const tables = await listSchemaTables(fromSchema);
    for (const table of tables) {
      await q(`CREATE TABLE ${sqlIdent(toSchema)}.${sqlIdent(table.name)} AS SELECT * FROM ${sqlIdent(fromSchema)}.${sqlIdent(table.name)}`);
    }
    return listSchemaTables(toSchema);
  };


  // DROP ROLE refuses while the role holds grants/default privileges, so
  // revoke everything NovaCloud granted first. Objects the login itself
  // created still block the drop (reported honestly by callers) — deleting
  // a login must never silently delete its tables.
  const dropSqlLoginRole = async (role: string, schemas: string[]): Promise<void> => {
    for (const schema of schemas.filter(isNovaSqlSchema)) {
      await q(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${sqlIdent(schema)} REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM ${sqlIdent(role)}`).catch(() => undefined);
      await q(`REVOKE ALL ON ALL TABLES IN SCHEMA ${sqlIdent(schema)} FROM ${sqlIdent(role)}`).catch(() => undefined);
      await q(`REVOKE ALL ON SCHEMA ${sqlIdent(schema)} FROM ${sqlIdent(role)}`).catch(() => undefined);
    }
    const dbName = await q('SELECT current_database() AS name').catch(() => null);
    if (dbName?.rows[0]?.name) {
      await q(`REVOKE CONNECT ON DATABASE ${sqlIdent(String(dbName.rows[0].name))} FROM ${sqlIdent(role)}`).catch(() => undefined);
    }
    await q(`DROP ROLE IF EXISTS ${sqlIdent(role)}`);
  };

  app.get('/api/hybrid/managed-sql', requireAuth, wrap(async (_req, res) => {
    const r = await q('SELECT * FROM managed_sql_instances ORDER BY created_at DESC');
    res.json(r.rows);
  }));

  app.post('/api/hybrid/managed-sql', requireAdmin, wrap(async (req, res) => {
    const engine = String(req.body?.engine || 'postgresql');
    if (engine !== 'postgresql') {
      return res.status(501).json({
        error: `Managed ${engine} provisioning is not built yet. PostgreSQL is the supported engine; SQL Server would need a licensed image supplied by the operator. No T-SQL/Azure SQL compatibility is claimed.`,
      });
    }
    const errors = validateManagedSqlCreate(req.body || {});
    if (errors.length) return res.status(400).json({ error: errors.join('; '), errors });
    const name = String(req.body.name).trim();
    const id = crypto.randomUUID();
    const schema = `nova_sql_${id.replace(/-/g, '').slice(0, 24)}`;
    // Endpoint reflects the database NovaCloud is actually connected to.
    let endpoint = '127.0.0.1';
    let port = 5432;
    try {
      const url = new URL(String(process.env.DATABASE_URL || ''));
      if (url.hostname) endpoint = url.hostname;
      if (url.port) port = Number(url.port);
    } catch { /* no DATABASE_URL: local default, as documented */ }
    await q(`CREATE SCHEMA ${sqlIdent(schema)}`);
    try {
      const version = await q('SHOW server_version');
      const r = await q(
        `INSERT INTO managed_sql_instances
           (id, tenant_id, name, engine, version, size_tier, storage_gb, status, endpoint, port, schema_name, ha_mode, backup_policy, firewall_rules)
         VALUES ($1, $2, $3, 'postgresql', $4, $5, $6, 'running', $7, $8, $9, 'single', $10, $11)
         RETURNING *`,
        [id, req.body?.tenant_id || null, name, String(version.rows[0]?.server_version || ''),
         String(req.body?.size_tier || 'single'), Number(req.body?.storage_gb ?? 20), endpoint, port, schema,
         JSON.stringify(req.body?.backup_policy || { snapshots: 'manual' }),
         JSON.stringify(req.body?.firewall_rules || [])]);
      await audit(req, 'managed-sql.create', id);
      res.status(201).json({
        ...r.rows[0],
        note: 'Single-node PostgreSQL schema on this NovaCloud database. HA is single (no replica) unless a standby is separately provisioned and failover-tested. Firewall rules default-deny via the firewall-check decision; pg_hba.conf/host firewall still govern direct PostgreSQL network access.',
      });
    } catch (error) {
      await q(`DROP SCHEMA IF EXISTS ${sqlIdent(schema)} CASCADE`).catch(() => undefined);
      throw error;
    }
  }));

  app.patch('/api/hybrid/managed-sql/:id', requireAdmin, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const errors = validateManagedSqlPatch(req.body || {});
    if (errors.length) return res.status(400).json({ error: errors.join('; '), errors });
    const sets: string[] = [];
    const params: unknown[] = [req.params.id];
    const add = (column: string, value: unknown) => { params.push(value); sets.push(`${column} = $${params.length}`); };
    if (req.body.storage_gb !== undefined) add('storage_gb', Number(req.body.storage_gb));
    if (req.body.size_tier !== undefined) add('size_tier', String(req.body.size_tier));
    if (req.body.firewall_rules !== undefined) add('firewall_rules', JSON.stringify(req.body.firewall_rules));
    if (req.body.backup_policy !== undefined) add('backup_policy', JSON.stringify(req.body.backup_policy));
    const r = await q(
      `UPDATE managed_sql_instances SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
    await audit(req, 'managed-sql.update', req.params.id);
    res.json(r.rows[0]);
  }));

  app.delete('/api/hybrid/managed-sql/:id', requireAdmin, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    if (String(req.query.confirm || '') !== String(inst.name)) {
      return res.status(400).json({ error: 'Deleting an instance drops its schemas and logins. Repeat with ?confirm=<instance name>.' });
    }
    const warnings: string[] = [];
    const schemas = await q(
      `SELECT schema_name FROM managed_sql_databases WHERE instance_id = $1
       UNION SELECT schema_name FROM managed_sql_backups WHERE instance_id = $1`, [req.params.id]);
    const instanceSchemas = [String(inst.schema_name), ...schemas.rows.map((row) => String(row.schema_name))];
    const logins = await q('SELECT role_name FROM managed_sql_logins WHERE instance_id = $1', [req.params.id]);
    for (const login of logins.rows) {
      if (login.role_name) {
        await dropSqlLoginRole(String(login.role_name), instanceSchemas)
          .catch((e: any) => warnings.push(`login role ${login.role_name}: ${e.message}`));
      }
    }
    for (const row of [...schemas.rows, { schema_name: inst.schema_name }]) {
      const schema = String(row.schema_name || '');
      if (isNovaSqlSchema(schema)) await q(`DROP SCHEMA IF EXISTS ${sqlIdent(schema)} CASCADE`);
    }
    await q('DELETE FROM managed_sql_instances WHERE id = $1', [req.params.id]);
    await audit(req, 'managed-sql.delete', req.params.id);
    res.json({ deleted: true, warnings });
  }));

  app.get('/api/hybrid/managed-sql/:id/metrics', requireAuth, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const schema = String(inst.schema_name || '');
    const size = await q(
      `SELECT COALESCE(SUM(pg_total_relation_size(quote_ident(schemaname) || '.' || quote_ident(tablename))), 0)::bigint AS bytes,
              COUNT(*)::int AS tables
         FROM pg_tables WHERE schemaname = $1`, [schema]);
    const conns = await q(
      `SELECT COUNT(*)::int AS connections FROM pg_stat_activity WHERE datname = current_database()`);
    const counts = await q(
      `SELECT (SELECT COUNT(*)::int FROM managed_sql_databases WHERE instance_id = $1) AS databases,
              (SELECT COUNT(*)::int FROM managed_sql_logins WHERE instance_id = $1) AS logins,
              (SELECT COUNT(*)::int FROM managed_sql_backups WHERE instance_id = $1) AS backups`,
      [req.params.id]);
    const storageBytes = Number(size.rows[0].bytes);
    const storageLimitBytes = Number(inst.storage_gb) * 1024 * 1024 * 1024;
    res.json({
      instanceId: req.params.id, schema,
      storageBytes, tables: size.rows[0].tables,
      storageLimitBytes, overStorageLimit: storageBytes > storageLimitBytes,
      databaseConnections: conns.rows[0].connections,
      databases: counts.rows[0].databases, logins: counts.rows[0].logins,
      backups: counts.rows[0].backups,
      firewallRules: Array.isArray(inst.firewall_rules) ? inst.firewall_rules.length : 0,
      haMode: inst.ha_mode,
    });
  }));

  app.post('/api/hybrid/managed-sql/:id/firewall-check', requireAuth, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const decision = sqlFirewallAllows(inst.firewall_rules, req.body?.ip);
    res.json({
      ...decision,
      note: 'Decision for gateways/agents. Direct PostgreSQL network access is governed by pg_hba.conf and the host firewall; NovaCloud does not rewrite either.',
    });
  }));

  // Databases: real sub-schemas beside the instance schema.
  app.get('/api/hybrid/managed-sql/:id/databases', requireAuth, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const r = await q(
      'SELECT id, instance_id, name, schema_name, created_at FROM managed_sql_databases WHERE instance_id = $1 ORDER BY created_at',
      [req.params.id]);
    res.json(r.rows);
  }));

  app.post('/api/hybrid/managed-sql/:id/databases', requireAdmin, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const errors = validateSqlObjectName('database', req.body?.name);
    if (errors.length) return res.status(400).json({ error: errors.join('; '), errors });
    const existingDb = await q(
      'SELECT id FROM managed_sql_databases WHERE instance_id = $1 AND name = $2',
      [req.params.id, req.body.name]);
    if (existingDb.rows[0]) return res.status(409).json({ error: `Database "${req.body.name}" already exists on this instance` });
    const schema = `${inst.schema_name}_${req.body.name}`.slice(0, 63);
    await q(`CREATE SCHEMA ${sqlIdent(schema)}`);
    try {
      const r = await q(
        `INSERT INTO managed_sql_databases (instance_id, name, schema_name)
         VALUES ($1, $2, $3) RETURNING id, instance_id, name, schema_name, created_at`,
        [req.params.id, req.body.name, schema]);
      await audit(req, 'managed-sql.database.create', r.rows[0].id);
      res.status(201).json(r.rows[0]);
    } catch (error) {
      await q(`DROP SCHEMA IF EXISTS ${sqlIdent(schema)} CASCADE`).catch(() => undefined);
      throw error;
    }
  }));

  app.delete('/api/hybrid/managed-sql/:id/databases/:databaseId', requireAdmin, wrap(async (req, res) => {
    const r = await q(
      'SELECT * FROM managed_sql_databases WHERE id = $1 AND instance_id = $2',
      [req.params.databaseId, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Database not found' });
    if (String(req.query.confirm || '') !== String(r.rows[0].name)) {
      return res.status(400).json({ error: 'Deleting a database drops its schema and data. Repeat with ?confirm=<database name>.' });
    }
    const schema = String(r.rows[0].schema_name || '');
    if (isNovaSqlSchema(schema)) await q(`DROP SCHEMA IF EXISTS ${sqlIdent(schema)} CASCADE`);
    await q('DELETE FROM managed_sql_databases WHERE id = $1', [req.params.databaseId]);
    await audit(req, 'managed-sql.database.delete', req.params.databaseId);
    res.json({ deleted: true });
  }));

  // Logins: real PostgreSQL roles, granted only on their instance's schemas.
  app.get('/api/hybrid/managed-sql/:id/logins', requireAuth, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const r = await q(
      'SELECT id, instance_id, username, role_name, privileges, created_at FROM managed_sql_logins WHERE instance_id = $1 ORDER BY created_at',
      [req.params.id]);
    res.json(r.rows);
  }));

  app.post('/api/hybrid/managed-sql/:id/logins', requireAdmin, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const errors = [
      ...validateSqlObjectName('login', req.body?.username),
      ...validateSqlPrivileges(req.body?.privileges),
    ];
    if (errors.length) return res.status(400).json({ error: errors.join('; '), errors });
    const username = String(req.body.username);
    const existingLogin = await q(
      'SELECT id FROM managed_sql_logins WHERE instance_id = $1 AND username = $2',
      [req.params.id, username]);
    if (existingLogin.rows[0]) return res.status(409).json({ error: `Login "${username}" already exists on this instance` });
    const privileges: string[] = req.body?.privileges || ['connect', 'read'];
    const role = sqlLoginRoleName(String(inst.schema_name), username);
    const password = randomToken(24);
    const dbSchemas = await q(
      'SELECT schema_name FROM managed_sql_databases WHERE instance_id = $1', [req.params.id]);
    const schemas = [String(inst.schema_name), ...dbSchemas.rows.map((row) => String(row.schema_name))]
      .filter(isNovaSqlSchema);
    try {
      await q(`CREATE ROLE ${sqlIdent(role)} LOGIN PASSWORD '${password.replace(/'/g, "''")}'`);
    } catch (error: any) {
      return res.status(501).json({
        error: `Could not create a real PostgreSQL login role (${error.message}). The NovaCloud database user needs CREATEROLE for managed-SQL logins; no registry-only login was created.`,
      });
    }
    try {
      const dbName = await q('SELECT current_database() AS name');
      await q(`GRANT CONNECT ON DATABASE ${sqlIdent(String(dbName.rows[0].name))} TO ${sqlIdent(role)}`);
      for (const schema of schemas) {
        await q(`GRANT USAGE${privileges.includes('write') ? ', CREATE' : ''} ON SCHEMA ${sqlIdent(schema)} TO ${sqlIdent(role)}`);
        if (privileges.includes('read') || privileges.includes('write')) {
          await q(`GRANT SELECT ON ALL TABLES IN SCHEMA ${sqlIdent(schema)} TO ${sqlIdent(role)}`);
          await q(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${sqlIdent(schema)} GRANT SELECT ON TABLES TO ${sqlIdent(role)}`);
        }
        if (privileges.includes('write')) {
          await q(`GRANT INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${sqlIdent(schema)} TO ${sqlIdent(role)}`);
          await q(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${sqlIdent(schema)} GRANT INSERT, UPDATE, DELETE ON TABLES TO ${sqlIdent(role)}`);
        }
      }
      const r = await q(
        `INSERT INTO managed_sql_logins (instance_id, username, password_hash, privileges, role_name)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, instance_id, username, role_name, privileges, created_at`,
        [req.params.id, username, sha256Hex(password), privileges, role]);
      await audit(req, 'managed-sql.login.create', r.rows[0].id);
      res.status(201).json({
        ...r.rows[0], password,
        note: 'Password shown once. This is a real PostgreSQL role granted only on this instance\'s schemas; connect with role_name as the user and the instance schema as search_path.',
      });
    } catch (error) {
      await q(`DROP ROLE IF EXISTS ${sqlIdent(role)}`).catch(() => undefined);
      throw error;
    }
  }));

  app.delete('/api/hybrid/managed-sql/:id/logins/:loginId', requireAdmin, wrap(async (req, res) => {
    const r = await q(
      'SELECT * FROM managed_sql_logins WHERE id = $1 AND instance_id = $2',
      [req.params.loginId, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Login not found' });
    const role = String(r.rows[0].role_name || '');
    if (role) {
      try {
        const inst = await getSqlInstance(req.params.id);
        const dbSchemas = await q(
          'SELECT schema_name FROM managed_sql_databases WHERE instance_id = $1', [req.params.id]);
        await dropSqlLoginRole(role, [
          String(inst?.schema_name || ''),
          ...dbSchemas.rows.map((row) => String(row.schema_name)),
        ]);
      } catch (error: any) {
        return res.status(409).json({
          error: `PostgreSQL refused to drop role ${role} (${error.message}). It likely owns objects; reassign or drop them first. The login registry row was kept.`,
        });
      }
    }
    await q('DELETE FROM managed_sql_logins WHERE id = $1', [req.params.loginId]);
    await audit(req, 'managed-sql.login.delete', req.params.loginId);
    res.json({ deleted: true });
  }));

  // Backups: real snapshot schemas (table data copied; indexes, constraints,
  // views and sequences are not — stated in every response).
  app.get('/api/hybrid/managed-sql/:id/backups', requireAuth, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const r = await q(
      'SELECT * FROM managed_sql_backups WHERE instance_id = $1 ORDER BY created_at DESC', [req.params.id]);
    res.json(r.rows);
  }));

  app.post('/api/hybrid/managed-sql/:id/backups', requireAdmin, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    const backupId = crypto.randomUUID();
    const schema = `nova_sql_bak_${backupId.replace(/-/g, '').slice(0, 24)}`;
    await q(`CREATE SCHEMA ${sqlIdent(schema)}`);
    try {
      const copied = await copySchemaTables(String(inst.schema_name), schema);
      const rowCount = copied.reduce((sum, t) => sum + t.rowCount, 0);
      const r = await q(
        `INSERT INTO managed_sql_backups (id, instance_id, schema_name, status, table_count, row_count, checksum, detail)
         VALUES ($1, $2, $3, 'succeeded', $4, $5, $6, $7) RETURNING *`,
        [backupId, req.params.id, schema, copied.length, rowCount,
         managedSqlBackupChecksum(copied),
         'Snapshot schema: table data copied; indexes/constraints/views/sequences not copied. Checksum covers table inventory + row counts, not row content.']);
      await audit(req, 'managed-sql.backup.create', backupId);
      res.status(201).json({ ...r.rows[0], tables: copied });
    } catch (error) {
      await q(`DROP SCHEMA IF EXISTS ${sqlIdent(schema)} CASCADE`).catch(() => undefined);
      throw error;
    }
  }));

  app.post('/api/hybrid/managed-sql/:id/backups/:backupId/restore-test', requireAdmin, wrap(async (req, res) => {
    const r = await q(
      'SELECT * FROM managed_sql_backups WHERE id = $1 AND instance_id = $2',
      [req.params.backupId, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Backup not found' });
    const backup = r.rows[0];
    const probe = `nova_sql_probe_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    await q(`CREATE SCHEMA ${sqlIdent(probe)}`);
    try {
      const restored = await copySchemaTables(String(backup.schema_name), probe);
      const checksum = managedSqlBackupChecksum(restored);
      const ok = checksum === backup.checksum;
      if (ok) {
        await q(
          `UPDATE managed_sql_backups SET status = 'restore-tested', restore_tested_at = NOW() WHERE id = $1`,
          [req.params.backupId]);
      }
      await audit(req, 'managed-sql.backup.restore-test', req.params.backupId);
      res.json({
        restoreTested: ok, checksum, expectedChecksum: backup.checksum, tables: restored,
        note: ok
          ? 'Backup restored into a throwaway schema and its table inventory + row counts match the backup checksum. Probe schema dropped.'
          : 'Restored inventory does not match the backup checksum; backup is NOT marked restore-tested.',
      });
    } finally {
      await q(`DROP SCHEMA IF EXISTS ${sqlIdent(probe)} CASCADE`).catch(() => undefined);
    }
  }));

  app.post('/api/hybrid/managed-sql/:id/backups/:backupId/restore', requireAdmin, wrap(async (req, res) => {
    const inst = await getSqlInstance(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Instance not found' });
    if (String(req.body?.confirm || '') !== String(inst.name)) {
      return res.status(400).json({ error: 'Restore replaces the instance schema tables with the backup. Send {confirm: "<instance name>"}.' });
    }
    const r = await q(
      'SELECT * FROM managed_sql_backups WHERE id = $1 AND instance_id = $2',
      [req.params.backupId, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Backup not found' });
    const backup = r.rows[0];
    const current = await listSchemaTables(String(inst.schema_name));
    for (const table of current) {
      await q(`DROP TABLE IF EXISTS ${sqlIdent(String(inst.schema_name))}.${sqlIdent(table.name)} CASCADE`);
    }
    const restored = await copySchemaTables(String(backup.schema_name), String(inst.schema_name));
    const checksum = managedSqlBackupChecksum(restored);
    await q(
      `UPDATE managed_sql_backups SET status = 'restored', restored_at = NOW() WHERE id = $1`,
      [req.params.backupId]);
    await audit(req, 'managed-sql.backup.restore', req.params.backupId);
    res.json({
      restored: true, checksum, matchesBackup: checksum === backup.checksum, tables: restored,
      note: 'Instance schema tables replaced from the snapshot (data only; indexes/constraints/views/sequences were not in the snapshot).',
    });
  }));

  // ------------------------------------------------- Secrets issued exactly once
  app.post('/api/hybrid/service-accounts/:id/api-keys', requireAdmin, wrap(async (req, res) => {
    const key = `nova_${randomToken(32)}`;
    const r = await q(
      `INSERT INTO api_keys (service_account_id, key_hash, scopes, expires_at)
       VALUES ($1, $2, $3, $4) RETURNING id, scopes, expires_at, created_at`,
      [req.params.id, sha256Hex(key), req.body?.scopes || [], req.body?.expires_at || null]);
    await audit(req, 'api-key.create', req.params.id);
    res.status(201).json({ ...r.rows[0], api_key: key, note: 'Shown once; only its hash is stored.' });
  }));

  app.post('/api/hybrid/sharing-links', requireAdmin, wrap(async (req, res) => {
    const targetTables: Record<string, string> = {
      site: 'nova_sites', library: 'site_libraries', document: 'site_documents', list: 'site_lists',
    };
    const table = targetTables[String(req.body?.object_type || '')];
    if (!table || !req.body?.object_id) {
      return res.status(400).json({ error: 'object_type (site|library|document|list) and object_id are required' });
    }
    const target = await q(`SELECT id FROM ${table} WHERE id = $1`, [req.body.object_id]);
    if (!target.rows[0]) return res.status(404).json({ error: 'Sharing target not found' });
    const token = randomToken(32);
    const r = await q(
      `INSERT INTO sharing_links (object_type, object_id, token_hash, access, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, object_type, object_id, access, expires_at`,
      [String(req.body?.object_type || ''), req.body?.object_id,
       sha256Hex(token), req.body?.access === 'edit' ? 'edit' : 'view',
       req.body?.expires_at || null, actorId(req)]);
    res.status(201).json({ ...r.rows[0], token, note: 'Shown once; only its hash is stored.' });
  }));

  // ------------------------------------------------------------------- OIDC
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

  async function signingKey(): Promise<{ kid: string; publicKeyPem: string; privateKeyPem: string }> {
    const existing = await q(
      'SELECT * FROM oidc_signing_keys WHERE retired_at IS NULL ORDER BY created_at DESC LIMIT 1');
    if (existing.rows[0]) {
      return {
        kid: existing.rows[0].kid,
        publicKeyPem: existing.rows[0].public_key_pem,
        privateKeyPem: decryptPrivateKey(existing.rows[0].private_key_encrypted),
      };
    }
    const { publicKeyPem, privateKeyPem } = generateRsaKeyPair();
    const kid = crypto.randomUUID();
    await q(
      'INSERT INTO oidc_signing_keys (kid, public_key_pem, private_key_encrypted) VALUES ($1, $2, $3)',
      [kid, publicKeyPem, encryptPrivateKey(privateKeyPem)]);
    return { kid, publicKeyPem, privateKeyPem };
  }

  const issuerFor = (req: Request): string =>
    String(process.env.NOVA_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

  app.get('/.well-known/openid-configuration', wrap(async (req, res) => {
    const issuer = issuerFor(req);
    res.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth2/authorize`,
      token_endpoint: `${issuer}/oauth2/token`,
      userinfo_endpoint: `${issuer}/oauth2/userinfo`,
      jwks_uri: `${issuer}/oauth2/jwks`,
      end_session_endpoint: `${issuer}/oauth2/end-session`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
      code_challenge_methods_supported: ['S256'],
      id_token_signing_alg_values_supported: ['RS256'],
      scopes_supported: ['openid', 'profile', 'email', 'groups', 'roles'],
      subject_types_supported: ['public'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    });
  }));

  app.get('/oauth2/jwks', wrap(async (_req, res) => {
    await signingKey(); // ensure a key exists for verifiers
    const keys = await q('SELECT kid, public_key_pem FROM oidc_signing_keys ORDER BY created_at DESC');
    res.json({ keys: keys.rows.map((k) => jwkFromPublicKey(k.public_key_pem, k.kid)) });
  }));

  app.get('/oauth2/authorize', wrap(async (req, res) => {
    const userId = (req as any).session?.userId;
    if (!userId) return res.redirect(302, `/?returnTo=${encodeURIComponent(req.originalUrl)}`);
    const clientId = String(req.query.client_id || '');
    const redirectUri = String(req.query.redirect_uri || '');
    const client = await q('SELECT * FROM oidc_clients WHERE client_id = $1', [clientId]);
    const row = client.rows[0];
    if (!row) return res.status(400).json({ error: 'invalid_client' });
    // The session alone is not enough: account must still be active, not
    // owing a password change, and inside the client's tenant.
    const actor = await q(
      `SELECT role, tenant_id, must_change_password FROM users
       WHERE id = $1 AND active = TRUE`, [userId]);
    const actorRow = actor.rows[0];
    if (!actorRow) return res.redirect(302, `/?returnTo=${encodeURIComponent(req.originalUrl)}`);
    if (actorRow.must_change_password) {
      return res.status(403).json({ error: 'Change your temporary password before single sign-on' });
    }
    if (row.tenant_id && !canAccessTenant(
      { role: actorRow.role, tenantId: actorRow.tenant_id ? String(actorRow.tenant_id) : null },
      String(row.tenant_id))) {
      return res.status(403).json({ error: 'This application belongs to another tenant' });
    }
    const requestedScopes = String(req.query.scope || 'openid').split(/\s+/).filter(Boolean);
    const allowedScopes: string[] = Array.isArray(row.scopes) && row.scopes.length
      ? row.scopes : ['openid', 'profile', 'email', 'groups', 'roles'];
    if (!requestedScopes.includes('openid')
        || requestedScopes.some((scope) => !allowedScopes.includes(scope))) {
      return res.status(400).json({ error: 'invalid_scope' });
    }
    if (Array.isArray(row.grant_types) && row.grant_types.length
        && !row.grant_types.includes('authorization_code')) {
      return res.status(400).json({ error: 'unauthorized_client' });
    }
    if (!row.redirect_uris.includes(redirectUri)) {
      return res.status(400).json({ error: 'invalid_redirect_uri' });
    }
    if (String(req.query.response_type || '') !== 'code') {
      return res.status(400).json({ error: 'unsupported_response_type' });
    }
    const challenge = req.query.code_challenge ? String(req.query.code_challenge) : null;
    if (!row.client_secret_hash && !challenge) {
      return res.status(400).json({ error: 'PKCE code_challenge is required for public clients' });
    }
    if (challenge && String(req.query.code_challenge_method || 'S256') !== 'S256') {
      return res.status(400).json({ error: 'Only S256 code_challenge_method is supported' });
    }
    const code = randomToken(32);
    await q(
      `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, scope, nonce, code_challenge, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + INTERVAL '60 seconds')`,
      [sha256Hex(code), clientId, userId, redirectUri,
       String(req.query.scope || 'openid'), req.query.nonce ? String(req.query.nonce) : null, challenge]);
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (req.query.state) target.searchParams.set('state', String(req.query.state));
    res.redirect(302, target.toString());
  }));

  async function claimsForUser(userId: string, tenantId: string | null): Promise<Record<string, unknown>> {
    const user = await q(
      `SELECT id, email, display_name, role, upn, tenant_id, department, job_title, email_verified_at
       FROM users WHERE id = $1 AND active = TRUE`,
      [userId]);
    const row = user.rows[0];
    if (!row) return {};
    const edges = await loadEdges();
    const groupIds = groupsForPrincipal(edges, 'user', userId);
    const groupNames = groupIds.length
      ? (await q('SELECT name FROM directory_groups WHERE id = ANY($1::uuid[])', [groupIds])).rows.map((r) => r.name)
      : [];
    return {
      sub: row.id,
      email: row.email,
      email_verified: Boolean(row.email_verified_at),
      name: row.display_name,
      upn: row.upn || row.email,
      tenant_id: row.tenant_id || tenantId,
      department: row.department,
      job_title: row.job_title,
      groups: groupNames,
      roles: [row.role],
    };
  }

  async function issueTokens(
    req: Request, client: any, userId: string, scope: string, nonce: string | null,
    familyId: string = crypto.randomUUID(),
  ): Promise<Record<string, unknown>> {
    const { kid, privateKeyPem } = await signingKey();
    const issuer = issuerFor(req);
    const now = Math.floor(Date.now() / 1000);
    const claims = mapClaims(await claimsForUser(userId, client.tenant_id), client.claims_mapping);
    const idToken = signJwtRs256(
      { iss: issuer, aud: client.client_id, iat: now, exp: now + 3600, nonce: nonce || undefined, ...claims },
      privateKeyPem, kid);
    const accessToken = signJwtRs256(
      { iss: issuer, aud: client.client_id, sub: userId, scope, iat: now, exp: now + 900, token_use: 'access' },
      privateKeyPem, kid);
    const refreshToken = randomToken(32);
    await q(
      `INSERT INTO oauth_refresh_tokens (token_hash, family_id, client_id, user_id, scope, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '30 days')`,
      [sha256Hex(refreshToken), familyId, client.client_id, userId, scope]);
    return {
      access_token: accessToken, id_token: idToken, refresh_token: refreshToken,
      token_type: 'Bearer', expires_in: 900, scope,
    };
  }

  const clientFromRequest = async (req: Request): Promise<any | null> => {
    let clientId = String(req.body?.client_id || '');
    let secret = String(req.body?.client_secret || '');
    const basic = String(req.header('authorization') || '');
    if (basic.startsWith('Basic ')) {
      const [id, sec] = Buffer.from(basic.slice(6), 'base64').toString('utf8').split(':');
      clientId = decodeURIComponent(id || '');
      secret = decodeURIComponent(sec || '');
    }
    const client = await q('SELECT * FROM oidc_clients WHERE client_id = $1', [clientId]);
    const row = client.rows[0];
    if (!row) return null;
    if (row.client_secret_hash) {
      const expected = Buffer.from(String(row.client_secret_hash));
      const given = Buffer.from(sha256Hex(secret));
      if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    }
    return row;
  };

  app.post('/oauth2/token', wrap(async (req, res) => {
    const grant = String(req.body?.grant_type || '');
    const client = await clientFromRequest(req);
    if (!client) return res.status(401).json({ error: 'invalid_client' });
    if (Array.isArray(client.grant_types) && client.grant_types.length
        && !client.grant_types.includes(grant)) {
      return res.status(400).json({ error: 'unauthorized_client' });
    }

    if (grant === 'authorization_code') {
      const codeHash = sha256Hex(String(req.body?.code || ''));
      const found = await q('SELECT * FROM oauth_codes WHERE code_hash = $1', [codeHash]);
      const row = found.rows[0];
      if (!row || row.client_id !== client.client_id || row.used_at
          || new Date(row.expires_at) < new Date()
          || row.redirect_uri !== String(req.body?.redirect_uri || '')) {
        return res.status(400).json({ error: 'invalid_grant' });
      }
      if (row.code_challenge && !pkceVerify(String(req.body?.code_verifier || ''), row.code_challenge)) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }
      // Atomic single-use claim: concurrent exchanges of one code, one wins.
      const claimed = await q(
        `UPDATE oauth_codes SET used_at = NOW()
         WHERE code_hash = $1 AND used_at IS NULL RETURNING code_hash`, [codeHash]);
      if (!claimed.rows[0]) return res.status(400).json({ error: 'invalid_grant' });
      return res.json(await issueTokens(req, client, row.user_id, row.scope, row.nonce));
    }

    if (grant === 'refresh_token') {
      const tokenHash = sha256Hex(String(req.body?.refresh_token || ''));
      const found = await q('SELECT * FROM oauth_refresh_tokens WHERE token_hash = $1', [tokenHash]);
      const row = found.rows[0];
      if (!row || row.client_id !== client.client_id) {
        return res.status(400).json({ error: 'invalid_grant' });
      }
      if (row.revoked_at) {
        // Reuse of a rotated token: revoke the whole family.
        await q('UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE family_id = $1 AND revoked_at IS NULL',
          [row.family_id]);
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token reuse detected; family revoked' });
      }
      if (new Date(row.expires_at) < new Date()) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token expired' });
      }
      // Atomic rotation claim: two users/devices racing one refresh token
      // cannot both mint a successor; the loser is treated as reuse.
      const claimed = await q(
        `UPDATE oauth_refresh_tokens SET revoked_at = NOW()
         WHERE token_hash = $1 AND revoked_at IS NULL RETURNING token_hash`, [tokenHash]);
      if (!claimed.rows[0]) {
        await q('UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE family_id = $1 AND revoked_at IS NULL',
          [row.family_id]);
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token reuse detected; family revoked' });
      }
      return res.json(await issueTokens(req, client, row.user_id, row.scope, null, row.family_id));
    }

    if (grant === 'client_credentials') {
      if (!client.client_secret_hash) {
        return res.status(400).json({ error: 'client_credentials requires a confidential client' });
      }
      const { kid, privateKeyPem } = await signingKey();
      const now = Math.floor(Date.now() / 1000);
      const accessToken = signJwtRs256(
        { iss: issuerFor(req), aud: client.client_id, sub: client.client_id,
          scope: String(req.body?.scope || ''), iat: now, exp: now + 900, token_use: 'access' },
        privateKeyPem, kid);
      return res.json({ access_token: accessToken, token_type: 'Bearer', expires_in: 900 });
    }

    res.status(400).json({ error: 'unsupported_grant_type' });
  }));

  app.get('/oauth2/userinfo', wrap(async (req, res) => {
    const bearer = String(req.header('authorization') || '').replace(/^Bearer\s+/i, '');
    const keys = await q('SELECT public_key_pem FROM oidc_signing_keys ORDER BY created_at DESC');
    let payload: Record<string, unknown> | undefined;
    for (const k of keys.rows) {
      const verified = verifyJwtRs256(bearer, k.public_key_pem);
      if (verified.valid) { payload = verified.payload; break; }
    }
    // An ID token is not an access token (auth/session/token separation).
    if (!payload || payload.token_use !== 'access') {
      return res.status(401).json({ error: 'invalid_token' });
    }
    const client = await q('SELECT * FROM oidc_clients WHERE client_id = $1', [String(payload.aud || '')]);
    const claims = mapClaims(
      await claimsForUser(String(payload.sub), client.rows[0]?.tenant_id || null),
      client.rows[0]?.claims_mapping);
    if (!claims.sub) return res.status(401).json({ error: 'invalid_token' });
    res.json(claims);
  }));

  app.post('/oauth2/end-session', (req, res) => {
    (req as any).session?.destroy(() => res.status(204).end());
  });

  // ------------------------------------------- Nova Sites document data plane
  // Real blob storage (content-addressed, deduped by sha256 in PostgreSQL),
  // versioning, check-out/check-in, restore, soft-delete/recycle and
  // resolvable sharing links. Membership (owner/member/visitor, direct or
  // via directory groups) is enforced; NovaCloud admins administer all sites.
  // WOPI host below; no SPFx/API compatibility or sync client is claimed.
  const maxUploadBytes = Number(process.env.NOVA_SITES_MAX_UPLOAD_BYTES || 25 * 1024 * 1024);
  const rawUpload = express.raw({ type: () => true, limit: maxUploadBytes });

  const siteRoleFor = async (req: Request, siteId: string): Promise<'owner' | 'member' | 'visitor' | null> => {
    if ((req as any).novaUser?.role === 'admin') return 'owner';
    const userId = actorId(req);
    const site = await q('SELECT owner_user_id FROM nova_sites WHERE id = $1', [siteId]);
    if (site.rows[0]?.owner_user_id === userId) return 'owner';
    const groupIds = groupsForPrincipal(await loadEdges(), 'user', userId);
    const r = await q(
      `SELECT role FROM site_members WHERE site_id = $1
         AND ((principal_type = 'user' AND principal_id = $2)
           OR (principal_type = 'group' AND principal_id = ANY($3::uuid[])))`,
      [siteId, userId, groupIds.length ? groupIds : ['00000000-0000-0000-0000-000000000000']]);
    const rank = { visitor: 1, member: 2, owner: 3 } as const;
    let best: 'owner' | 'member' | 'visitor' | null = null;
    for (const row of r.rows) if (!best || rank[row.role as keyof typeof rank] > rank[best]) best = row.role;
    return best;
  };

  const loadLibrary = async (id: string) => (await q(
    `SELECT l.*, s.tenant_id FROM site_libraries l JOIN nova_sites s ON s.id = l.site_id WHERE l.id = $1`, [id])).rows[0];
  const loadDocument = async (id: string) => (await q(
    `SELECT d.*, l.site_id, l.versioning, l.checkout_required
       FROM site_documents d JOIN site_libraries l ON l.id = d.library_id WHERE d.id = $1`, [id])).rows[0];

  async function storeDocumentVersion(args: {
    library: any; path: string; content: Buffer; contentType: string;
    actor: string | null; comment?: string | null;
  }): Promise<{ document: any; version: number; created: boolean } | { error: string; status: number }> {
    const sha = crypto.createHash('sha256').update(args.content).digest('hex');
    const existing = (await q(
      'SELECT * FROM site_documents WHERE library_id = $1 AND path = $2',
      [args.library.id, args.path])).rows[0];
    const gate = evaluateDocumentWrite({
      exists: Boolean(existing), checkoutRequired: Boolean(args.library.checkout_required),
      checkedOutBy: existing?.checked_out_by || null, actorId: args.actor,
    });
    if (!gate.ok) return { error: gate.reason!, status: 409 };
    await q(
      `INSERT INTO site_document_blobs (sha256, content, size_bytes) VALUES ($1, $2, $3)
       ON CONFLICT (sha256) DO NOTHING`,
      [sha, args.content, args.content.length]);
    let doc: any; let version: number; const created = !existing;
    if (!existing) {
      doc = (await q(
        `INSERT INTO site_documents (library_id, path, current_version, size_bytes, sha256, content_type)
         VALUES ($1, $2, 1, $3, $4, $5) RETURNING *`,
        [args.library.id, args.path, args.content.length, sha, args.contentType])).rows[0];
      version = 1;
    } else if (args.library.versioning) {
      doc = (await q(
        `UPDATE site_documents SET current_version = current_version + 1, size_bytes = $2,
           sha256 = $3, content_type = $4, deleted_at = NULL, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [existing.id, args.content.length, sha, args.contentType])).rows[0];
      version = doc.current_version;
    } else {
      doc = (await q(
        `UPDATE site_documents SET size_bytes = $2, sha256 = $3, content_type = $4,
           deleted_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [existing.id, args.content.length, sha, args.contentType])).rows[0];
      version = doc.current_version;
    }
    await q(
      `INSERT INTO site_document_versions (document_id, version, author_user_id, comment, blob_ref, sha256, size_bytes)
       VALUES ($1, $2, $3, $4, $5, $5, $6)
       ON CONFLICT (document_id, version) DO UPDATE
         SET author_user_id = EXCLUDED.author_user_id, comment = EXCLUDED.comment,
             blob_ref = EXCLUDED.blob_ref, sha256 = EXCLUDED.sha256, size_bytes = EXCLUDED.size_bytes`,
      [doc.id, version, args.actor, args.comment || null, sha, args.content.length]);
    return { document: doc, version, created };
  }

  const sendDocumentBytes = async (res: Response, doc: any, versionWanted: number | null) => {
    const version = versionWanted || doc.current_version;
    const v = (await q(
      'SELECT * FROM site_document_versions WHERE document_id = $1 AND version = $2',
      [doc.id, version])).rows[0];
    if (!v) return res.status(404).json({ error: `Version ${version} not found` });
    const blob = v.blob_ref
      ? (await q('SELECT content FROM site_document_blobs WHERE sha256 = $1', [v.blob_ref])).rows[0]
      : null;
    if (!blob) {
      return res.status(404).json({
        error: 'No stored content for this version (metadata-only record from before blob storage). Upload the file to create a downloadable version.',
      });
    }
    const content: Buffer = Buffer.isBuffer(blob.content) ? blob.content : Buffer.from(blob.content);
    res.setHeader('Content-Type', doc.content_type || 'application/octet-stream');
    res.setHeader('Content-Length', String(content.length));
    res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename(doc.path)}"`);
    if (v.sha256) res.setHeader('X-Content-Sha256', v.sha256);
    res.setHeader('X-Document-Version', String(version));
    return res.send(content);
  };

  // Site membership administration (owner or NovaCloud admin).
  app.get('/api/hybrid/nova-sites/:id/members', requireAuth, wrap(async (req, res) => {
    if (!siteRoleAllows(await siteRoleFor(req, req.params.id), 'read')) {
      return res.status(404).json({ error: 'Site not found' });
    }
    const r = await q('SELECT * FROM site_members WHERE site_id = $1 ORDER BY role, principal_type', [req.params.id]);
    res.json(r.rows);
  }));
  app.post('/api/hybrid/nova-sites/:id/members', requireAuth, wrap(async (req, res) => {
    if (!siteRoleAllows(await siteRoleFor(req, req.params.id), 'administer')) {
      return res.status(403).json({ error: 'Site owner or administrator access required' });
    }
    const principalType = String(req.body?.principal_type || '');
    const role = String(req.body?.role || 'member');
    if (!['user', 'group'].includes(principalType) || !req.body?.principal_id
        || !['owner', 'member', 'visitor'].includes(role)) {
      return res.status(400).json({ error: 'principal_type (user|group), principal_id and role (owner|member|visitor) are required' });
    }
    const r = await q(
      `INSERT INTO site_members (site_id, principal_type, principal_id, role) VALUES ($1, $2, $3, $4)
       ON CONFLICT (site_id, principal_type, principal_id) DO UPDATE SET role = EXCLUDED.role RETURNING *`,
      [req.params.id, principalType, req.body.principal_id, role]);
    await audit(req, 'sites.member.upsert', req.params.id);
    res.status(201).json(r.rows[0]);
  }));
  app.delete('/api/hybrid/nova-sites/:id/members', requireAuth, wrap(async (req, res) => {
    if (!siteRoleAllows(await siteRoleFor(req, req.params.id), 'administer')) {
      return res.status(403).json({ error: 'Site owner or administrator access required' });
    }
    await q('DELETE FROM site_members WHERE site_id = $1 AND principal_type = $2 AND principal_id = $3',
      [req.params.id, String(req.body?.principal_type || ''), String(req.body?.principal_id || '')]);
    res.status(204).end();
  }));

  app.get('/api/hybrid/site-libraries/:id/documents', requireAuth, wrap(async (req, res) => {
    const library = await loadLibrary(req.params.id);
    if (!library || !siteRoleAllows(await siteRoleFor(req, library.site_id), 'read')) {
      return res.status(404).json({ error: 'Library not found' });
    }
    const includeDeleted = req.query.includeDeleted === 'true';
    const r = await q(
      `SELECT * FROM site_documents WHERE library_id = $1 ${includeDeleted ? '' : 'AND deleted_at IS NULL'}
       ORDER BY path LIMIT 1000`, [req.params.id]);
    res.json(r.rows);
  }));

  app.put('/api/hybrid/site-libraries/:id/documents', requireAuth, rawUpload, wrap(async (req, res) => {
    const library = await loadLibrary(req.params.id);
    if (!library) return res.status(404).json({ error: 'Library not found' });
    if (!siteRoleAllows(await siteRoleFor(req, library.site_id), 'write')) {
      return res.status(403).json({ error: 'Site member or owner access required to upload' });
    }
    const path = normalizeDocumentPath(req.query.path);
    if (!path) return res.status(400).json({ error: 'A safe library-relative ?path= is required (no .., absolute paths or control characters)' });
    const content: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await storeDocumentVersion({
      library, path, content,
      contentType: String(req.header('content-type') || 'application/octet-stream').split(';')[0],
      actor: actorId(req), comment: req.query.comment ? String(req.query.comment) : null,
    });
    if ('error' in result) return res.status(result.status).json({ error: result.error });
    await audit(req, 'sites.document.upload', result.document.id);
    res.status(result.created ? 201 : 200).json({ ...result.document, version: result.version });
  }));

  app.get('/api/hybrid/site-documents/:id', requireAuth, wrap(async (req, res) => {
    const doc = await loadDocument(req.params.id);
    if (!doc || !siteRoleAllows(await siteRoleFor(req, doc.site_id), 'read')) {
      return res.status(404).json({ error: 'Document not found' });
    }
    const versions = await q(
      `SELECT version, author_user_id, comment, sha256, size_bytes, created_at
         FROM site_document_versions WHERE document_id = $1 ORDER BY version DESC`, [doc.id]);
    res.json({ ...doc, versions: versions.rows });
  }));

  app.get('/api/hybrid/site-documents/:id/download', requireAuth, wrap(async (req, res) => {
    const doc = await loadDocument(req.params.id);
    if (!doc || doc.deleted_at || !siteRoleAllows(await siteRoleFor(req, doc.site_id), 'read')) {
      return res.status(404).json({ error: 'Document not found' });
    }
    await sendDocumentBytes(res, doc, req.query.version ? Number(req.query.version) : null);
  }));

  app.post('/api/hybrid/site-documents/:id/checkout', requireAuth, wrap(async (req, res) => {
    const doc = await loadDocument(req.params.id);
    if (!doc || doc.deleted_at) return res.status(404).json({ error: 'Document not found' });
    if (!siteRoleAllows(await siteRoleFor(req, doc.site_id), 'write')) {
      return res.status(403).json({ error: 'Site member or owner access required' });
    }
    if (doc.checked_out_by && doc.checked_out_by !== actorId(req)) {
      return res.status(409).json({ error: 'Document is already checked out by another user' });
    }
    const r = await q(
      `UPDATE site_documents SET checked_out_by = $2, checked_out_at = NOW(), updated_at = NOW()
       WHERE id = $1 RETURNING *`, [doc.id, actorId(req)]);
    await audit(req, 'sites.document.checkout', doc.id);
    res.json(r.rows[0]);
  }));

  const releaseCheckout = async (req: Request, res: Response, discard: boolean) => {
    const doc = await loadDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const isAdmin = (req as any).novaUser?.role === 'admin';
    if (doc.checked_out_by && doc.checked_out_by !== actorId(req) && !isAdmin) {
      return res.status(409).json({ error: 'Only the user who checked this document out (or an administrator) can release it' });
    }
    const r = await q(
      `UPDATE site_documents SET checked_out_by = NULL, checked_out_at = NULL, updated_at = NOW()
       WHERE id = $1 RETURNING *`, [doc.id]);
    await audit(req, discard ? 'sites.document.discard-checkout' : 'sites.document.checkin', doc.id);
    return res.json(r.rows[0]);
  };
  app.post('/api/hybrid/site-documents/:id/checkin', requireAuth, wrap((req, res) => releaseCheckout(req, res, false)));
  app.post('/api/hybrid/site-documents/:id/discard-checkout', requireAuth, wrap((req, res) => releaseCheckout(req, res, true)));

  app.post('/api/hybrid/site-documents/:id/restore-version', requireAuth, wrap(async (req, res) => {
    const doc = await loadDocument(req.params.id);
    if (!doc || doc.deleted_at) return res.status(404).json({ error: 'Document not found' });
    if (!siteRoleAllows(await siteRoleFor(req, doc.site_id), 'write')) {
      return res.status(403).json({ error: 'Site member or owner access required' });
    }
    const gate = evaluateDocumentWrite({
      exists: true, checkoutRequired: Boolean(doc.checkout_required),
      checkedOutBy: doc.checked_out_by || null, actorId: actorId(req),
    });
    if (!gate.ok) return res.status(409).json({ error: gate.reason });
    const source = (await q(
      'SELECT * FROM site_document_versions WHERE document_id = $1 AND version = $2',
      [doc.id, Number(req.body?.version)])).rows[0];
    if (!source?.blob_ref) return res.status(404).json({ error: 'That version has no stored content to restore' });
    const updated = (await q(
      `UPDATE site_documents SET current_version = current_version + 1, size_bytes = $2,
         sha256 = $3, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [doc.id, source.size_bytes, source.sha256])).rows[0];
    await q(
      `INSERT INTO site_document_versions (document_id, version, author_user_id, comment, blob_ref, sha256, size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [doc.id, updated.current_version, actorId(req),
       `Restored from version ${source.version}`, source.blob_ref, source.sha256, source.size_bytes]);
    await audit(req, 'sites.document.restore-version', doc.id);
    res.json({ ...updated, restoredFromVersion: source.version });
  }));

  app.post('/api/hybrid/site-documents/:id/delete', requireAuth, wrap(async (req, res) => {
    const doc = await loadDocument(req.params.id);
    if (!doc || doc.deleted_at) return res.status(404).json({ error: 'Document not found' });
    if (!siteRoleAllows(await siteRoleFor(req, doc.site_id), 'write')) {
      return res.status(403).json({ error: 'Site member or owner access required' });
    }
    if (doc.checked_out_by && doc.checked_out_by !== actorId(req)) {
      return res.status(409).json({ error: 'Document is checked out by another user' });
    }
    const r = await q(
      `UPDATE site_documents SET deleted_at = NOW(), checked_out_by = NULL, checked_out_at = NULL,
         updated_at = NOW() WHERE id = $1 RETURNING *`, [doc.id]);
    await audit(req, 'sites.document.delete', doc.id);
    res.json({ ...r.rows[0], note: 'Soft-deleted (recycle bin). Restore with POST /restore; content and versions are preserved.' });
  }));

  app.post('/api/hybrid/site-documents/:id/restore', requireAuth, wrap(async (req, res) => {
    const doc = await loadDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (!siteRoleAllows(await siteRoleFor(req, doc.site_id), 'write')) {
      return res.status(403).json({ error: 'Site member or owner access required' });
    }
    const r = await q(
      'UPDATE site_documents SET deleted_at = NULL, updated_at = NOW() WHERE id = $1 RETURNING *', [doc.id]);
    await audit(req, 'sites.document.restore', doc.id);
    res.json(r.rows[0]);
  }));

  // Sharing-link resolution (anonymous, token is the credential; only its
  // hash is stored). Revoked/expired links answer 410, view links cannot edit.
  app.delete('/api/hybrid/sharing-links/:id', requireAdmin, wrap(async (req, res) => {
    const r = await q(
      'UPDATE sharing_links SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL RETURNING id, revoked_at',
      [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Active sharing link not found' });
    await audit(req, 'sites.sharing-link.revoke', req.params.id);
    res.json(r.rows[0]);
  }));

  const resolveSharingLink = async (token: string, need: 'view' | 'edit') => {
    const link = (await q('SELECT * FROM sharing_links WHERE token_hash = $1', [sha256Hex(token)])).rows[0];
    const verdict = evaluateSharingLink(
      link ? { access: link.access, expiresAt: link.expires_at, revokedAt: link.revoked_at } : null, need);
    return { link, verdict };
  };
  const touchSharingLink = (id: string) => q(
    'UPDATE sharing_links SET access_count = access_count + 1, last_accessed_at = NOW() WHERE id = $1', [id])
    .catch(() => undefined);

  app.get('/api/shared/:token', wrap(async (req, res) => {
    const { link, verdict } = await resolveSharingLink(req.params.token, 'view');
    if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.reason });
    await touchSharingLink(link.id);
    if (link.object_type === 'document') {
      const doc = await loadDocument(link.object_id);
      if (!doc || doc.deleted_at) return res.status(404).json({ error: 'Shared document no longer exists' });
      return res.json({
        objectType: 'document', access: link.access, expiresAt: link.expires_at,
        document: { id: doc.id, path: doc.path, currentVersion: doc.current_version,
          sizeBytes: Number(doc.size_bytes), sha256: doc.sha256, contentType: doc.content_type,
          checkedOut: Boolean(doc.checked_out_by) },
        downloadUrl: `/api/shared/${req.params.token}/download`,
      });
    }
    const tables: Record<string, string> = { site: 'nova_sites', library: 'site_libraries', list: 'site_lists' };
    const row = (await q(`SELECT id, name FROM ${tables[link.object_type]} WHERE id = $1`, [link.object_id])).rows[0];
    if (!row) return res.status(404).json({ error: 'Shared object no longer exists' });
    return res.json({ objectType: link.object_type, access: link.access, expiresAt: link.expires_at, object: row,
      note: 'Download/edit through sharing links is supported for documents; sites/libraries/lists resolve to metadata.' });
  }));

  app.get('/api/shared/:token/download', wrap(async (req, res) => {
    const { link, verdict } = await resolveSharingLink(req.params.token, 'view');
    if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.reason });
    if (link.object_type !== 'document') return res.status(400).json({ error: 'Only document sharing links can be downloaded' });
    const doc = await loadDocument(link.object_id);
    if (!doc || doc.deleted_at) return res.status(404).json({ error: 'Shared document no longer exists' });
    await touchSharingLink(link.id);
    await sendDocumentBytes(res, doc, null);
  }));

  app.put('/api/shared/:token/content', rawUpload, wrap(async (req, res) => {
    const { link, verdict } = await resolveSharingLink(req.params.token, 'edit');
    if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.reason });
    if (link.object_type !== 'document') return res.status(400).json({ error: 'Only document sharing links can be edited' });
    const doc = await loadDocument(link.object_id);
    if (!doc || doc.deleted_at) return res.status(404).json({ error: 'Shared document no longer exists' });
    const library = await loadLibrary(doc.library_id);
    const content: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await storeDocumentVersion({
      library, path: doc.path, content,
      contentType: String(req.header('content-type') || doc.content_type || 'application/octet-stream').split(';')[0],
      actor: null, comment: 'Edited via sharing link',
    });
    if ('error' in result) return res.status(result.status).json({ error: result.error });
    await touchSharingLink(link.id);
    res.json({ ...result.document, version: result.version });
  }));

  // ------------------------------------------- Nova Sites WOPI host
  // Real WOPI host for Nova Sites documents: an external editor
  // (Collabora/OnlyOffice) opens the file where it lives via
  // CheckFileInfo/GetFile/PutFile/Lock with a short-lived token minted
  // for one signed-in user + one document (membership enforced at mint
  // time, role baked into the token). PutFile writes a real new Sites
  // version through storeDocumentVersion. No editor is bundled: without
  // NOVA_WOPI_EDITOR_URL / NOVA_WOPI_DISCOVERY_URL, sessions report
  // configured:false and invent no editor URL. See docs/WOPI.md.
  const wopiKey = wopiSigningKey(process.env);
  let wopiDiscoveryCache: { at: number; xml: string } | null = null;
  q(`CREATE TABLE IF NOT EXISTS wopi_locks (
       document_id UUID PRIMARY KEY REFERENCES site_documents(id) ON DELETE CASCADE,
       lock_id TEXT NOT NULL, holder TEXT NOT NULL,
       expires_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    .catch(() => undefined);

  const wopiPublicBase = (req: Request) =>
    String(process.env.NOVA_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

  async function wopiEditorUrlFor(req: Request, docPath: string, wopiSrc: string): Promise<string | null> {
    const cfg = wopiEditorConfig(process.env);
    if (cfg.mode === 'template') return buildEditorUrl(cfg.template, wopiSrc);
    if (cfg.mode === 'discovery') {
      try {
        if (!wopiDiscoveryCache || Date.now() - wopiDiscoveryCache.at > 10 * 60 * 1000) {
          const res = await fetch(cfg.discoveryUrl, { signal: AbortSignal.timeout(5000) });
          if (!res.ok) return null;
          wopiDiscoveryCache = { at: Date.now(), xml: await res.text() };
        }
        const actionUrl = parseWopiDiscovery(wopiDiscoveryCache.xml, documentExtension(docPath));
        return actionUrl ? buildEditorUrl(actionUrl, wopiSrc) : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  const loadWopiLock = async (documentId: string) => {
    const row = (await q(
      'SELECT lock_id, holder, expires_at FROM wopi_locks WHERE document_id = $1',
      [documentId]).catch(() => ({ rows: [] as any[] }))).rows[0];
    if (!row) return null;
    return {
      lockId: String(row.lock_id), holder: String(row.holder),
      expiresAt: new Date(row.expires_at).getTime(),
    };
  };

  const persistWopiLock = async (documentId: string, next: { lockId: string; holder: string; expiresAt: number } | null) => {
    if (next === null) {
      await q('DELETE FROM wopi_locks WHERE document_id = $1', [documentId]);
    } else {
      await q(
        `INSERT INTO wopi_locks (document_id, lock_id, holder, expires_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (document_id) DO UPDATE
           SET lock_id = EXCLUDED.lock_id, holder = EXCLUDED.holder,
               expires_at = EXCLUDED.expires_at, updated_at = NOW()`,
        [documentId, next.lockId, next.holder, new Date(next.expiresAt).toISOString()]);
    }
  };

  const wopiAudit = (actor: string, action: string, resource: string, req: Request) =>
    q(`INSERT INTO activity_events (actor, action, resource, status, source_ip)
       VALUES ($1, $2, $3, 'SUCCESS', $4)`, [actor, action, resource, req.ip || null])
      .catch(() => undefined);

  /** Authenticate a WOPI editor call. Sends the error itself. */
  async function authWopi(req: Request, res: Response) {
    const token = String(req.query.access_token
      || String(req.header('authorization') || '').replace(/^Bearer\s+/i, ''));
    const verdict = verifyWopiToken(wopiKey, token, req.params.id);
    if (verdict.ok === false) {
      res.status(401).json({ error: verdict.reason });
      return null;
    }
    const doc = await loadDocument(req.params.id);
    if (!doc || doc.deleted_at) {
      res.status(404).json({ error: 'Document not found' });
      return null;
    }
    return { claims: verdict.claims, doc };
  }

  app.get('/api/hybrid/wopi/status', requireAuth, wrap(async (_req, res) => {
    const cfg = wopiEditorConfig(process.env);
    const locks = await q(
      'SELECT COUNT(*)::int AS active FROM wopi_locks WHERE expires_at > NOW()')
      .catch(() => ({ rows: [{ active: 0 }] }));
    res.json({
      host: 'built',
      editorConfigured: cfg.configured,
      editorMode: cfg.mode,
      activeLocks: locks.rows[0].active,
      supportedExtensions: [...WOPI_EDITABLE_EXTENSIONS].sort(),
      note: cfg.configured
        ? 'WOPI host is live for Nova Sites documents; the configured external editor does the co-editing. Interop is proven against the WOPI contract tests in this repo, not yet against a deployed Collabora/OnlyOffice on your instance.'
        : 'WOPI host is built but no editor is configured: set NOVA_WOPI_EDITOR_URL (launch template) or NOVA_WOPI_DISCOVERY_URL (editor discovery XML) to enable co-editing. No editor is bundled or simulated.',
    });
  }));

  app.post('/api/hybrid/site-documents/:id/wopi-session', requireAuth, wrap(async (req, res) => {
    const doc = await loadDocument(req.params.id);
    if (!doc || doc.deleted_at) return res.status(404).json({ error: 'Document not found' });
    const role = await siteRoleFor(req, doc.site_id);
    if (!siteRoleAllows(role, 'read')) return res.status(404).json({ error: 'Document not found' });
    if (!wopiSupportsDocument(doc.path)) {
      return res.status(415).json({
        error: `WOPI editors cannot open .${documentExtension(doc.path) || '(no extension)'} files; download it instead.`,
      });
    }
    const canWrite = siteRoleAllows(role, 'write');
    const user = (req as any).novaUser || {};
    const { token, expiresAt } = mintWopiToken(wopiKey, {
      doc: doc.id, sub: actorId(req),
      name: String(user.displayName || user.display_name || user.email || actorId(req)),
      role: canWrite ? 'write' : 'read',
    });
    const wopiSrc = `${wopiPublicBase(req)}/wopi/files/${doc.id}`;
    const editorUrl = await wopiEditorUrlFor(req, doc.path, wopiSrc);
    await audit(req, 'sites.document.wopi-session', doc.id);
    res.json({
      configured: Boolean(editorUrl),
      editorUrl,
      wopiSrc,
      accessToken: token,
      accessTokenTtl: expiresAt,
      canWrite,
      note: editorUrl
        ? 'Open editorUrl with access_token appended by the editor launch form (POST access_token), per WOPI.'
        : 'No WOPI editor configured on this instance (NOVA_WOPI_EDITOR_URL / NOVA_WOPI_DISCOVERY_URL). The host endpoints are live; co-editing needs an external Collabora/OnlyOffice.',
    });
  }));

  // CheckFileInfo
  app.get('/wopi/files/:id', wrap(async (req, res) => {
    const auth = await authWopi(req, res);
    if (!auth) return;
    const site = (await q('SELECT owner_user_id FROM nova_sites WHERE id = $1',
      [auth.doc.site_id])).rows[0];
    res.json(buildCheckFileInfo({
      documentId: auth.doc.id, path: auth.doc.path,
      sizeBytes: Number(auth.doc.size_bytes), version: auth.doc.current_version,
      sha256Hex: auth.doc.sha256, updatedAt: auth.doc.updated_at,
      ownerId: String(site?.owner_user_id || auth.claims.sub), claims: auth.claims,
    }));
  }));

  // GetFile
  app.get('/wopi/files/:id/contents', wrap(async (req, res) => {
    const auth = await authWopi(req, res);
    if (!auth) return;
    const v = (await q(
      'SELECT blob_ref FROM site_document_versions WHERE document_id = $1 AND version = $2',
      [auth.doc.id, auth.doc.current_version])).rows[0];
    const blob = v?.blob_ref
      ? (await q('SELECT content FROM site_document_blobs WHERE sha256 = $1', [v.blob_ref])).rows[0]
      : null;
    if (!blob) return res.status(404).json({ error: 'No stored content for this document' });
    const content: Buffer = Buffer.isBuffer(blob.content) ? blob.content : Buffer.from(blob.content);
    res.setHeader('Content-Type', auth.doc.content_type || 'application/octet-stream');
    res.setHeader('Content-Length', String(content.length));
    res.setHeader('X-WOPI-ItemVersion', String(auth.doc.current_version));
    return res.send(content);
  }));

  // PutFile
  app.post('/wopi/files/:id/contents', rawUpload, wrap(async (req, res) => {
    const auth = await authWopi(req, res);
    if (!auth) return;
    if (auth.claims.role !== 'write') {
      return res.status(403).json({ error: 'This WOPI session is read-only' });
    }
    const gate = evaluateWopiPut({
      current: await loadWopiLock(auth.doc.id),
      lockId: String(req.header('x-wopi-lock') || ''),
      sizeBytes: Number(auth.doc.size_bytes),
    });
    if (!gate.ok) {
      res.setHeader('X-WOPI-Lock', gate.lockId);
      res.setHeader('X-WOPI-LockFailureReason', gate.reason || 'Lock conflict');
      return res.status(gate.status).json({ error: gate.reason });
    }
    const library = await loadLibrary(auth.doc.library_id);
    const content: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await storeDocumentVersion({
      library, path: auth.doc.path, content,
      contentType: auth.doc.content_type || 'application/octet-stream',
      actor: auth.claims.sub, comment: 'Edited via WOPI editor',
    });
    if ('error' in result) {
      res.setHeader('X-WOPI-LockFailureReason', result.error);
      return res.status(result.status).json({ error: result.error });
    }
    await wopiAudit(auth.claims.sub, 'sites.document.wopi-put', auth.doc.id, req);
    res.setHeader('X-WOPI-ItemVersion', String(result.version));
    return res.json({ LastModifiedTime: new Date().toISOString(), Version: String(result.version) });
  }));

  // Lock operations (X-WOPI-Override)
  app.post('/wopi/files/:id', wrap(async (req, res) => {
    const auth = await authWopi(req, res);
    if (!auth) return;
    const override = String(req.header('x-wopi-override') || '').toUpperCase();
    if (override === 'PUT_RELATIVE') {
      return res.status(501).json({ error: 'PutRelativeFile is not supported (UserCanNotWriteRelative)' });
    }
    if (!['LOCK', 'UNLOCK', 'REFRESH_LOCK', 'GET_LOCK'].includes(override)) {
      return res.status(400).json({ error: `Unsupported X-WOPI-Override: ${override || '(missing)'}` });
    }
    if (override !== 'GET_LOCK' && auth.claims.role !== 'write') {
      return res.status(403).json({ error: 'This WOPI session is read-only' });
    }
    const verdict = evaluateWopiLock({
      current: await loadWopiLock(auth.doc.id),
      op: override as 'LOCK' | 'UNLOCK' | 'REFRESH_LOCK' | 'GET_LOCK',
      lockId: String(req.header('x-wopi-lock') || ''),
      oldLockId: String(req.header('x-wopi-oldlock') || '') || undefined,
      holder: auth.claims.sub,
    });
    if (verdict.ok && verdict.next !== undefined) {
      await persistWopiLock(auth.doc.id, verdict.next);
    }
    res.setHeader('X-WOPI-Lock', verdict.lockId);
    if (!verdict.ok) {
      res.setHeader('X-WOPI-LockFailureReason', verdict.reason || 'Lock conflict');
      return res.status(verdict.status).json({ error: verdict.reason });
    }
    return res.status(200).end();
  }));

  // ---------------------------------------------------------- Generic CRUD
  app.get('/api/hybrid/:entity', requireAuth, wrap(async (req, res) => {
    const def = ENTITIES[req.params.entity];
    if (!def) return res.status(404).json({ error: 'Unknown entity' });
    // Tenant isolation comes from the signed-in account, never from a
    // caller-supplied tenantId alone: a tenant-bound non-admin is pinned
    // to their tenant and denied another tenant's rows.
    const actor = {
      role: String((req as any).novaUser?.role || ''),
      tenantId: (req as any).novaUser?.tenantId ? String((req as any).novaUser.tenantId) : null,
    };
    const requested = req.query.tenantId ? String(req.query.tenantId) : null;
    const scope = def.tenantColumn ? tenantScope(actor, requested) : { mode: 'all' as const, tenantId: null };
    if (scope.mode === 'deny') return res.json([]);
    const rows = def.tenantColumn && scope.mode === 'tenant'
      ? await q(`SELECT * FROM ${def.table} WHERE ${def.tenantColumn} = $1 ORDER BY created_at DESC LIMIT 500`, [scope.tenantId])
      : await q(`SELECT * FROM ${def.table} ORDER BY created_at DESC LIMIT 500`);
    // Never leak stored secret hashes.
    res.json(rows.rows.map(({ client_secret_hash, key_hash, enrollment_code_hash, token_hash, password_hash, ...rest }: any) => rest));
  }));

  app.post('/api/hybrid/:entity', requireAdmin, wrap(async (req, res) => {
    const def = ENTITIES[req.params.entity];
    if (!def) return res.status(404).json({ error: 'Unknown entity' });
    const values = pickColumns(def, req.body || {});
    const extra: Record<string, unknown> = {};

    if (req.params.entity === 'tenants') {
      const accepted = await q(
        'SELECT id FROM terms_acceptances WHERE user_id = $1 AND version = $2',
        [actorId(req), TERMS_VERSION]);
      if (!accepted.rows[0]) {
        return res.status(403).json({
          error: `Terms version ${TERMS_VERSION} must be accepted before creating a tenant (POST /api/terms/accept).`,
        });
      }
    }
    if (req.params.entity === 'task-sequences') {
      const errors = validateTaskSequence(values.steps);
      if (errors.length) return res.status(400).json({ error: errors.join('; ') });
    }
    if (req.params.entity === 'oidc-clients') {
      values.client_id = String(req.body?.client_id || `nova-${randomToken(12)}`);
      if (req.body?.confidential !== false) {
        const secret = randomToken(32);
        values.client_secret_hash = sha256Hex(secret);
        extra.client_secret = secret;
      }
      extra.client_id = values.client_id;
    }
    if (req.params.entity === 'sync-agents') {
      const code = randomToken(18);
      values.enrollment_code_hash = sha256Hex(code);
      values.enrollment_expires_at = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
      extra.enrollment_code = code;
    }
    if (req.params.entity === 'domains' && !values.verification_token) {
      values.verification_token = `nova-verify-${randomToken(12)}`;
      extra.verification_token = values.verification_token;
      extra.verification_note = 'Publish this as a DNS TXT record, then mark verified_at. NovaCloud does not claim verification it has not checked.';
    }

    const columns = Object.keys(values);
    if (!columns.length) return res.status(400).json({ error: 'No valid fields supplied' });
    const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
    const inserted = await q(
      `INSERT INTO ${def.table} (${columns.join(', ')}) VALUES (${placeholders}) RETURNING *`,
      columns.map((c) => {
        const v = values[c];
        return v !== null && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v;
      }));
    const { client_secret_hash, key_hash, enrollment_code_hash, token_hash, password_hash, ...row } = inserted.rows[0];
    await audit(req, `hybrid.${req.params.entity}.create`, String(row.id || ''));
    res.status(201).json({ ...row, ...extra });
  }));

  app.get('/api/hybrid/:entity/:id', requireAuth, wrap(async (req, res) => {
    const def = ENTITIES[req.params.entity];
    if (!def) return res.status(404).json({ error: 'Unknown entity' });
    const r = await q(`SELECT * FROM ${def.table} WHERE id = $1`, [req.params.id]);
    const row = r.rows[0];
    const actor = {
      role: String((req as any).novaUser?.role || ''),
      tenantId: (req as any).novaUser?.tenantId ? String((req as any).novaUser.tenantId) : null,
    };
    if (!row || (def.tenantColumn && !canAccessTenant(
      actor, row[def.tenantColumn] ? String(row[def.tenantColumn]) : null))) {
      return res.status(404).json({ error: 'Not found' });
    }
    const { client_secret_hash, key_hash, enrollment_code_hash, token_hash, password_hash, ...safe } = row;
    res.json(safe);
  }));

  app.patch('/api/hybrid/:entity/:id', requireAdmin, wrap(async (req, res) => {
    const def = ENTITIES[req.params.entity];
    if (!def) return res.status(404).json({ error: 'Unknown entity' });
    const values = pickColumns(def, req.body || {});
    const columns = Object.keys(values);
    if (!columns.length) return res.status(400).json({ error: 'No valid fields supplied' });
    const assignments = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
    const r = await q(
      `UPDATE ${def.table} SET ${assignments} WHERE id = $1 RETURNING *`,
      [req.params.id, ...columns.map((c) => {
        const v = values[c];
        return v !== null && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v;
      })]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Not found' });
    const { client_secret_hash, key_hash, enrollment_code_hash, token_hash, password_hash, ...safe } = r.rows[0];
    await audit(req, `hybrid.${req.params.entity}.update`, req.params.id);
    res.json(safe);
  }));

  app.delete('/api/hybrid/:entity/:id', requireAdmin, wrap(async (req, res) => {
    const def = ENTITIES[req.params.entity];
    if (!def) return res.status(404).json({ error: 'Unknown entity' });
    await q(`DELETE FROM ${def.table} WHERE id = $1`, [req.params.id]);
    await audit(req, `hybrid.${req.params.entity}.delete`, req.params.id);
    res.status(204).end();
  }));
}
