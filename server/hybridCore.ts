// NovaCloud hybrid identity / management core logic.
//
// Pure, dependency-free (node:crypto only) so it is unit-testable without a
// database and reusable by the HTTP layer in hybridRoutes.ts. This module
// implements the deterministic parts of the Microsoft-hybrid parity scope:
// directory group expansion, Group Policy style precedence + RSoP, device
// collection rules, compliance evaluation, OIDC token primitives (PKCE,
// RS256 JWT), claims mapping, hybrid sync conflict/idempotency handling,
// update-ring promotion, provisioning matching and the Terms gate.
//
// Honesty rule: nothing here invents data. Unreported devices are "unknown",
// unregistered devices do not provision, and protocol servers that are not
// built (SAML signing, SMTP/IMAP, SMB, Veeam API) are reported as such by
// the HTTP layer rather than simulated here.
import crypto from 'node:crypto';

// ---------------------------------------------------------------------------
// Terms & Conditions (versioned; acceptance is recorded per user/tenant)
// ---------------------------------------------------------------------------

export const TERMS_VERSION = '1.0';

export const TERMS_BODY = [
  'Cyverax Nova Terms and License Conditions (version 1.0)',
  '',
  '1. Proprietary software. Cyverax Nova and the Nova stack are proprietary',
  'software of Cyverax. No open-source license is granted. Use is permitted',
  'only under a valid Cyverax license and only by authorized users.',
  '',
  '2. Authorized use only. You may use the software only for your own',
  'authorized internal or licensed client operations, within the scope,',
  'endpoint counts, tenants and term your license grants.',
  '',
  '3. Prohibited abuse and misuse. You must not: access systems, tenants,',
  'data or accounts you are not authorized for; circumvent, disable or',
  'tamper with licensing, device/endpoint limits, trials, enforcement,',
  'authentication, audit or security controls; copy, redistribute, resell,',
  'sublicense or host the software for third parties without written',
  'authorization; use the software for unlawful activity; or interfere',
  'with the software, its update, identity or security services.',
  '',
  '4. Suspension and termination. Cyverax may suspend or terminate access,',
  'licenses and trials for breach of these conditions, abuse, non-payment',
  'or risk to the service or other customers. Data preservation and export',
  'follow the applicable license/order terms.',
  '',
  '5. Legal remedies. Abusing licenses or misusing the products may bring',
  'legal repercussions. Cyverax reserves and may pursue all available',
  'legal remedies against any person or organization that breaches these',
  'conditions, in addition to suspension or termination.',
  '',
  '6. No warranty. The software is provided as-is to the extent permitted',
  'by law and the applicable license; liability is limited as stated in',
  'the LICENSE and any signed agreement.',
  '',
  'By accepting, the accepting administrator confirms authority to bind',
  'their organization/tenant to these conditions.',
].join('\n');

export interface TermsAcceptance {
  userId: string;
  version: string;
  tenantId?: string | null;
}

export function termsAccepted(
  acceptances: TermsAcceptance[],
  userId: string,
  currentVersion: string = TERMS_VERSION,
): boolean {
  return acceptances.some((a) => a.userId === userId && a.version === currentVersion);
}

// ---------------------------------------------------------------------------
// Tenant isolation guard (used by every tenant-scoped read/write)
// ---------------------------------------------------------------------------

export function assertTenantAccess(
  entityTenantId: string | null | undefined,
  requestedTenantId: string | null | undefined,
): boolean {
  if (!requestedTenantId) return true; // global-admin scope, no tenant filter asked
  if (!entityTenantId) return false; // tenant-scoped request must not see global rows
  return entityTenantId === requestedTenantId;
}

// ---------------------------------------------------------------------------
// Directory groups: nested membership, cycle rejection, transitive expansion
// ---------------------------------------------------------------------------

export interface GroupMemberEdge {
  groupId: string;
  memberType: 'user' | 'group' | 'device';
  memberId: string;
}

/** Would adding memberGroupId inside groupId create a nesting cycle? */
export function wouldCreateGroupCycle(
  edges: GroupMemberEdge[],
  groupId: string,
  memberGroupId: string,
): boolean {
  if (groupId === memberGroupId) return true;
  const seen = new Set<string>();
  const stack = [memberGroupId];
  while (stack.length) {
    const current = stack.pop() as string;
    if (current === groupId) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const e of edges) {
      if (e.groupId === current && e.memberType === 'group') stack.push(e.memberId);
    }
  }
  return false;
}

export interface ExpandedMembership {
  userIds: string[];
  deviceIds: string[];
  groupIds: string[]; // every group reached, including the root
}

/** Transitive members of a group; cycle-safe even if bad data slipped in. */
export function expandGroupMembers(edges: GroupMemberEdge[], rootGroupId: string): ExpandedMembership {
  const users = new Set<string>();
  const devices = new Set<string>();
  const groups = new Set<string>();
  const stack = [rootGroupId];
  while (stack.length) {
    const current = stack.pop() as string;
    if (groups.has(current)) continue;
    groups.add(current);
    for (const e of edges) {
      if (e.groupId !== current) continue;
      if (e.memberType === 'user') users.add(e.memberId);
      else if (e.memberType === 'device') devices.add(e.memberId);
      else stack.push(e.memberId);
    }
  }
  return { userIds: [...users], deviceIds: [...devices], groupIds: [...groups] };
}

/** All groups a principal belongs to, directly or through nesting (reverse). */
export function groupsForPrincipal(
  edges: GroupMemberEdge[],
  memberType: 'user' | 'device',
  memberId: string,
): string[] {
  const direct = edges
    .filter((e) => e.memberType === memberType && e.memberId === memberId)
    .map((e) => e.groupId);
  const result = new Set<string>(direct);
  const stack = [...direct];
  while (stack.length) {
    const current = stack.pop() as string;
    for (const e of edges) {
      if (e.memberType === 'group' && e.memberId === current && !result.has(e.groupId)) {
        result.add(e.groupId);
        stack.push(e.groupId);
      }
    }
  }
  return [...result];
}

// ---------------------------------------------------------------------------
// Group Policy equivalent: typed setting catalog, links, precedence, RSoP
// ---------------------------------------------------------------------------

export interface PolicySettingDef {
  platforms: string[];
  valueType: 'boolean' | 'number' | 'string' | 'string[]' | 'object';
  applyMethod: string;
  verifyMethod: string;
  description: string;
}

export const POLICY_CATALOG: Record<string, PolicySettingDef> = {
  'password.minLength': { platforms: ['windows', 'linux', 'macos'], valueType: 'number', applyMethod: 'agent-local-account-policy', verifyMethod: 'agent-report', description: 'Minimum password length' },
  'password.lockoutThreshold': { platforms: ['windows', 'linux', 'macos'], valueType: 'number', applyMethod: 'agent-local-account-policy', verifyMethod: 'agent-report', description: 'Failed logons before lockout' },
  'auth.requireMfa': { platforms: ['cloud', 'windows', 'linux', 'macos'], valueType: 'boolean', applyMethod: 'nova-identity', verifyMethod: 'identity-report', description: 'Require MFA at sign-in' },
  'firewall.enabled': { platforms: ['windows', 'linux', 'macos'], valueType: 'boolean', applyMethod: 'agent-firewall', verifyMethod: 'agent-report', description: 'Host firewall on/off' },
  'disk.encryptionRequired': { platforms: ['windows', 'linux', 'macos'], valueType: 'boolean', applyMethod: 'agent-check', verifyMethod: 'agent-report', description: 'Require disk encryption (BitLocker/FileVault/LUKS)' },
  'screen.lockTimeoutSeconds': { platforms: ['windows', 'linux', 'macos'], valueType: 'number', applyMethod: 'agent-session-policy', verifyMethod: 'agent-report', description: 'Idle screen-lock timeout' },
  'removableMedia.blockWrite': { platforms: ['windows', 'linux', 'macos'], valueType: 'boolean', applyMethod: 'agent-device-control', verifyMethod: 'agent-report', description: 'Block removable-media writes' },
  'software.allowList': { platforms: ['windows', 'linux', 'macos'], valueType: 'string[]', applyMethod: 'agent-app-control', verifyMethod: 'agent-report', description: 'Allowed software list' },
  'software.blockList': { platforms: ['windows', 'linux', 'macos'], valueType: 'string[]', applyMethod: 'agent-app-control', verifyMethod: 'agent-report', description: 'Blocked software list' },
  'update.ring': { platforms: ['windows', 'linux', 'macos'], valueType: 'string', applyMethod: 'nova-update', verifyMethod: 'update-report', description: 'Update ring (pilot|broad|critical)' },
  'update.channel': { platforms: ['windows', 'linux', 'macos'], valueType: 'string', applyMethod: 'nova-update', verifyMethod: 'update-report', description: 'Update channel' },
  'telemetry.level': { platforms: ['windows', 'linux', 'macos'], valueType: 'string', applyMethod: 'agent-config', verifyMethod: 'agent-report', description: 'Telemetry level' },
  'windows.registry': { platforms: ['windows'], valueType: 'object', applyMethod: 'windows-agent-registry', verifyMethod: 'agent-report', description: 'Custom registry values (Windows agent)' },
  'linux.sysctl': { platforms: ['linux'], valueType: 'object', applyMethod: 'linux-agent-sysctl', verifyMethod: 'agent-report', description: 'Custom sysctl values (Linux agent)' },
  'linux.configFile': { platforms: ['linux'], valueType: 'object', applyMethod: 'linux-agent-config', verifyMethod: 'agent-report', description: 'Managed config file values (Linux agent)' },
};

export function validatePolicySettings(settings: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const [key, value] of Object.entries(settings)) {
    const def = POLICY_CATALOG[key];
    if (!def) {
      errors.push(`Unknown policy setting: ${key}`);
      continue;
    }
    const ok =
      def.valueType === 'string[]'
        ? Array.isArray(value) && value.every((v) => typeof v === 'string')
        : def.valueType === 'object'
          ? typeof value === 'object' && value !== null && !Array.isArray(value)
          : typeof value === def.valueType;
    if (!ok) errors.push(`Policy setting ${key} must be ${def.valueType}`);
  }
  return errors;
}

export interface AttributePredicate {
  attr: string;
  op: 'eq' | 'neq' | 'in' | 'contains';
  value: unknown;
}

export function predicateMatches(pred: AttributePredicate, attributes: Record<string, unknown>): boolean {
  const actual = attributes[pred.attr];
  switch (pred.op) {
    case 'eq': return actual === pred.value;
    case 'neq': return actual !== pred.value;
    case 'in': return Array.isArray(pred.value) && pred.value.includes(actual);
    case 'contains':
      return Array.isArray(actual)
        ? actual.includes(pred.value)
        : typeof actual === 'string' && typeof pred.value === 'string' && actual.includes(pred.value);
    default: return false;
  }
}

export type PolicyTargetType = 'tenant' | 'domain' | 'ou' | 'group' | 'device_collection';

export interface PolicyLinkInput {
  policyId: string;
  policyName?: string;
  settings: Record<string, unknown>;
  targetType: PolicyTargetType;
  targetId: string;
  linkOrder: number;
  enforced: boolean;
  enabled: boolean;
  securityGroupId?: string | null;
  filter?: AttributePredicate[];
}

export interface PolicyContext {
  tenantId?: string | null;
  domainId?: string | null;
  /** OU ids from deepest (device/user OU) to shallowest (root). */
  ouChain?: string[];
  groupIds?: string[];
  collectionIds?: string[];
  attributes?: Record<string, unknown>;
}

export interface EffectivePolicy {
  settings: Record<string, unknown>;
  sources: Record<string, { policyId: string; policyName?: string; targetType: PolicyTargetType; targetId: string; linkOrder: number; enforced: boolean }>;
  appliedPolicyIds: string[];
}

/**
 * Deterministic GPO-style precedence:
 *  - disabled links and links whose target/filter/security-group do not
 *    match the context are skipped;
 *  - enforced links beat non-enforced links;
 *  - within a class, closer target wins:
 *    device_collection/group > OU (deep to shallow) > domain > tenant;
 *  - link_order breaks ties inside the same target class (lower wins).
 */
export function resolveEffectivePolicy(links: PolicyLinkInput[], ctx: PolicyContext): EffectivePolicy {
  const ouChain = ctx.ouChain || [];
  const groupIds = new Set(ctx.groupIds || []);
  const collectionIds = new Set(ctx.collectionIds || []);
  const attributes = ctx.attributes || {};

  const closeness = (link: PolicyLinkInput): number | null => {
    switch (link.targetType) {
      case 'tenant': return link.targetId === ctx.tenantId ? 0 : null;
      case 'domain': return link.targetId === ctx.domainId ? 10 : null;
      case 'ou': {
        const idx = ouChain.indexOf(link.targetId);
        // Deepest OU (idx 0) is closest; rank above domain, below group.
        return idx === -1 ? null : 20 + (ouChain.length - idx);
      }
      case 'group': return groupIds.has(link.targetId) ? 100 : null;
      case 'device_collection': return collectionIds.has(link.targetId) ? 100 : null;
      default: return null;
    }
  };

  const applicable = links
    .filter((l) => l.enabled)
    .filter((l) => !l.securityGroupId || groupIds.has(l.securityGroupId))
    .filter((l) => (l.filter || []).every((p) => predicateMatches(p, attributes)))
    .map((l) => ({ link: l, rank: closeness(l) }))
    .filter((x): x is { link: PolicyLinkInput; rank: number } => x.rank !== null);

  // Apply weakest first so the winner overwrites: non-enforced before
  // enforced, lower closeness first, higher link_order first.
  applicable.sort((a, b) => {
    if (a.link.enforced !== b.link.enforced) return a.link.enforced ? 1 : -1;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return b.link.linkOrder - a.link.linkOrder;
  });

  const settings: Record<string, unknown> = {};
  const sources: EffectivePolicy['sources'] = {};
  const applied: string[] = [];
  for (const { link } of applicable) {
    applied.push(link.policyId);
    for (const [key, value] of Object.entries(link.settings)) {
      settings[key] = value;
      sources[key] = {
        policyId: link.policyId,
        policyName: link.policyName,
        targetType: link.targetType,
        targetId: link.targetId,
        linkOrder: link.linkOrder,
        enforced: link.enforced,
      };
    }
  }
  return { settings, sources, appliedPolicyIds: applied };
}

// ---------------------------------------------------------------------------
// SCCM equivalent: collections, compliance baselines
// ---------------------------------------------------------------------------

export interface CollectionRule {
  match: 'all' | 'any';
  predicates: AttributePredicate[];
}

export function deviceMatchesCollection(rule: CollectionRule | null | undefined, device: Record<string, unknown>): boolean {
  if (!rule || !rule.predicates?.length) return false;
  return rule.match === 'any'
    ? rule.predicates.some((p) => predicateMatches(p, device))
    : rule.predicates.every((p) => predicateMatches(p, device));
}

export interface BaselineItem {
  settingKey: string;
  expected: unknown;
}

export interface ComplianceResult {
  state: 'compliant' | 'noncompliant' | 'unknown';
  items: { settingKey: string; expected: unknown; actual: unknown; state: 'compliant' | 'noncompliant' | 'unknown' }[];
}

/** Never-reported settings are "unknown" — never green by default. */
export function evaluateCompliance(
  items: BaselineItem[],
  reported: Record<string, unknown> | null | undefined,
): ComplianceResult {
  const evaluated = items.map((item) => {
    if (!reported || !(item.settingKey in reported)) {
      return { settingKey: item.settingKey, expected: item.expected, actual: null, state: 'unknown' as const };
    }
    const actual = reported[item.settingKey];
    const ok = JSON.stringify(actual) === JSON.stringify(item.expected);
    return { settingKey: item.settingKey, expected: item.expected, actual, state: ok ? ('compliant' as const) : ('noncompliant' as const) };
  });
  const state = evaluated.some((i) => i.state === 'noncompliant')
    ? 'noncompliant'
    : evaluated.length && evaluated.every((i) => i.state === 'compliant')
      ? 'compliant'
      : 'unknown';
  return { state, items: evaluated };
}

// ---------------------------------------------------------------------------
// OIDC / federation primitives (AD FS equivalent core)
// ---------------------------------------------------------------------------

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function pkceChallengeS256(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export function pkceVerify(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false;
  const computed = Buffer.from(pkceChallengeS256(verifier));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function signJwtRs256(
  payload: Record<string, unknown>,
  privateKeyPem: string,
  kid: string,
): string {
  const header = base64urlJson({ alg: 'RS256', typ: 'JWT', kid });
  const body = base64urlJson(payload);
  const signingInput = `${header}.${body}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKeyPem);
  return `${signingInput}.${signature.toString('base64url')}`;
}

export function verifyJwtRs256(
  token: string,
  publicKeyPem: string,
): { valid: boolean; payload?: Record<string, unknown>; error?: string } {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { valid: false, error: 'malformed token' };
  const [headerB64, bodyB64, sigB64] = parts;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, error: 'malformed token' };
  }
  if (header.alg !== 'RS256') return { valid: false, error: 'unexpected alg' };
  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerB64}.${bodyB64}`),
    publicKeyPem,
    Buffer.from(sigB64, 'base64url'),
  );
  if (!ok) return { valid: false, error: 'bad signature' };
  if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) {
    return { valid: false, error: 'expired' };
  }
  return { valid: true, payload };
}

export function generateRsaKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}

export function jwkFromPublicKey(publicKeyPem: string, kid: string): Record<string, unknown> {
  const jwk = crypto.createPublicKey(publicKeyPem).export({ format: 'jwk' }) as Record<string, unknown>;
  return { ...jwk, kid, use: 'sig', alg: 'RS256' };
}

/**
 * AD FS claims-rules equivalent: per-client mapping stored as data.
 * mapping = { rename: {old: new}, include: [claim...] } — include, when
 * present, is an allowlist applied before renaming.
 */
export function mapClaims(
  claims: Record<string, unknown>,
  mapping: { rename?: Record<string, string>; include?: string[] } | null | undefined,
): Record<string, unknown> {
  if (!mapping) return { ...claims };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(claims)) {
    if (mapping.include && !mapping.include.includes(key)) continue;
    out[mapping.rename?.[key] || key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hybrid sync: idempotency + per-attribute conflict detection
// ---------------------------------------------------------------------------

/** Bounded idempotency store; eviction never re-admits a spent key silently
 *  inside the bound — callers persist keys in sync_queue for durability. */
export class IdempotencyStore {
  seen = new Map<string, number>();
  maxEntries: number;
  constructor(maxEntries = 10000) {
    this.maxEntries = maxEntries;
  }
  /** Returns true the first time a key is presented, false on replay. */
  claim(key: string): boolean {
    if (this.seen.has(key)) return false;
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value as string;
      this.seen.delete(oldest);
    }
    this.seen.set(key, Date.now());
    return true;
  }
  get size(): number {
    return this.seen.size;
  }
}

export interface SyncConflict {
  attribute: string;
  base: unknown;
  local: unknown;
  remote: unknown;
}

/**
 * True conflict = same attribute changed on both sides since the base
 * version, to different values. One-sided changes merge cleanly.
 */
export function detectSyncConflicts(
  base: Record<string, unknown>,
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
): { merged: Record<string, unknown>; conflicts: SyncConflict[] } {
  const merged: Record<string, unknown> = { ...base };
  const conflicts: SyncConflict[] = [];
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  for (const key of keys) {
    const b = base[key];
    const l = local[key];
    const r = remote[key];
    const localChanged = JSON.stringify(l) !== JSON.stringify(b);
    const remoteChanged = JSON.stringify(r) !== JSON.stringify(b);
    if (localChanged && remoteChanged && JSON.stringify(l) !== JSON.stringify(r)) {
      conflicts.push({ attribute: key, base: b ?? null, local: l ?? null, remote: r ?? null });
      merged[key] = b; // keep base until an admin resolves — never silent overwrite
    } else if (localChanged) {
      merged[key] = l;
    } else if (remoteChanged) {
      merged[key] = r;
    }
  }
  return { merged, conflicts };
}

// ---------------------------------------------------------------------------
// WSUS equivalent: update-ring promotion gate from real results
// ---------------------------------------------------------------------------

export function ringPromotionGate(
  results: { state: string }[],
  maxFailureRate = 0.1,
): { promote: boolean; total: number; failed: number; failureRate: number; reason: string } {
  const finished = results.filter((r) => r.state === 'installed' || r.state === 'failed');
  const failed = finished.filter((r) => r.state === 'failed').length;
  if (!finished.length) {
    return { promote: false, total: 0, failed: 0, failureRate: 0, reason: 'No finished pilot results yet; not promoting on no data.' };
  }
  const failureRate = failed / finished.length;
  return {
    promote: failureRate <= maxFailureRate,
    total: finished.length,
    failed,
    failureRate,
    reason: failureRate <= maxFailureRate
      ? 'Pilot failure rate within threshold.'
      : 'Pilot failure rate above threshold; promotion held.',
  };
}

// ---------------------------------------------------------------------------
// MDT / Autopilot equivalent: provisioning match + task-sequence validation
// ---------------------------------------------------------------------------

export interface DeviceRegistration {
  id: string;
  serial?: string | null;
  hardwareHash?: string | null;
  status: string;
}

/** Exact serial or hardware-hash match only; unregistered never provisions. */
export function matchProvisioningRegistration<T extends DeviceRegistration>(
  registrations: T[],
  serial: string | null | undefined,
  hardwareHash: string | null | undefined,
): T | null {
  if (!serial && !hardwareHash) return null;
  return (
    registrations.find(
      (r) =>
        r.status !== 'retired' &&
        ((serial && r.serial && r.serial.toLowerCase() === serial.toLowerCase()) ||
          (hardwareHash && r.hardwareHash && r.hardwareHash === hardwareHash)),
    ) || null
  );
}

export const TASK_SEQUENCE_STEP_TYPES = [
  'partition', 'apply_image', 'inject_drivers', 'join_directory',
  'install_package', 'apply_policy', 'run_script', 'reboot',
  'enroll_agent', 'verify',
] as const;

export function validateTaskSequence(steps: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(steps) || !steps.length) return ['Task sequence needs at least one step'];
  steps.forEach((step, i) => {
    const s = step as Record<string, unknown>;
    if (!TASK_SEQUENCE_STEP_TYPES.includes(s?.type as never)) {
      errors.push(`Step ${i + 1}: unknown type ${String(s?.type)}`);
      return;
    }
    if (s.type === 'run_script' && !s.scriptHash) {
      errors.push(`Step ${i + 1}: run_script must be hash-pinned (scriptHash required)`);
    }
    if (s.type === 'apply_image' && !s.imageId) {
      errors.push(`Step ${i + 1}: apply_image needs imageId (ReForge gold image)`);
    }
    if (s.type === 'enroll_agent' && !['rmm', 'mdm', 'horus'].includes(String(s.agent))) {
      errors.push(`Step ${i + 1}: enroll_agent agent must be rmm|mdm|horus`);
    }
  });
  return errors;
}

// ---------------------------------------------------------------------------
// Nova Sites document data plane (SharePoint-equivalent libraries)
// ---------------------------------------------------------------------------

/** Normalize a library-relative document path, or return null if unsafe. */
export function normalizeDocumentPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const path = raw.trim().replace(/\\/g, '/');
  if (!path || path.length > 1024 || path.startsWith('/') || /[\u0000-\u001f\u007f]/.test(path)) return null;
  const parts = path.split('/').filter((p) => p !== '' && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) return null;
  return parts.join('/');
}

export type SiteRole = 'owner' | 'member' | 'visitor';
export function siteRoleAllows(role: SiteRole | null, action: 'read' | 'write' | 'administer'): boolean {
  if (!role) return false;
  if (action === 'read') return true;
  if (action === 'write') return role === 'owner' || role === 'member';
  return role === 'owner';
}

export interface DocumentWriteState {
  exists: boolean;
  checkoutRequired: boolean;
  checkedOutBy: string | null;
  actorId: string | null; // null = anonymous sharing-link edit
}
/** Checkout gate: another holder always blocks; checkout-required libraries
 *  require the actor to hold the checkout before overwriting. */
export function evaluateDocumentWrite(s: DocumentWriteState): { ok: boolean; reason?: string } {
  if (!s.exists) return { ok: true };
  if (s.checkedOutBy && s.checkedOutBy !== s.actorId) {
    return { ok: false, reason: 'Document is checked out by another user' };
  }
  if (s.checkoutRequired && s.checkedOutBy !== s.actorId) {
    return { ok: false, reason: 'This library requires check-out before editing' };
  }
  return { ok: true };
}

export interface SharingLinkState {
  access: 'view' | 'edit';
  expiresAt: string | Date | null;
  revokedAt: string | Date | null;
}
export function evaluateSharingLink(
  link: SharingLinkState | null, need: 'view' | 'edit', now = new Date(),
): { ok: boolean; status: number; reason?: string } {
  if (!link) return { ok: false, status: 404, reason: 'Sharing link not found' };
  if (link.revokedAt) return { ok: false, status: 410, reason: 'Sharing link has been revoked' };
  if (link.expiresAt && new Date(link.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, status: 410, reason: 'Sharing link has expired' };
  }
  if (need === 'edit' && link.access !== 'edit') {
    return { ok: false, status: 403, reason: 'Sharing link is view-only' };
  }
  return { ok: true, status: 200 };
}

/** Safe attachment filename from a document path (header-injection proof). */
export function downloadFilename(path: string): string {
  const base = path.split('/').pop() || 'document';
  const clean = base.replace(/["\r\n\\]/g, '_').trim();
  return clean || 'document';
}

// ---------------------------------------------------------------------------
// Managed SQL (PostgreSQL-first; no T-SQL/Azure SQL equivalence claim)
// ---------------------------------------------------------------------------

export interface SqlFirewallRule { name: string; cidr: string }

function parseIpv4(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseIpv6(ip: string): bigint | null {
  if (ip.includes('%')) return null; // zone ids are not firewall identities
  let rest = ip;
  // Embedded IPv4 tail, e.g. ::ffff:192.0.2.1
  if (rest.includes('.')) {
    const idx = rest.lastIndexOf(':');
    if (idx < 0) return null;
    const v4 = parseIpv4(rest.slice(idx + 1));
    if (v4 === null) return null;
    rest = `${rest.slice(0, idx + 1)}${Number((v4 >> 16n) & 0xffffn).toString(16)}:${Number(v4 & 0xffffn).toString(16)}`;
  }
  const halves = rest.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const groups: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (left === null || right === null) return null;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  return value;
}

/** Parse an IPv4/IPv6 address to {version, value}, or null if invalid. */
export function parseIpAddress(ip: unknown): { version: 4 | 6; value: bigint } | null {
  if (typeof ip !== 'string') return null;
  const trimmed = ip.trim();
  if (trimmed.includes(':')) {
    const value = parseIpv6(trimmed);
    return value === null ? null : { version: 6, value };
  }
  const value = parseIpv4(trimmed);
  return value === null ? null : { version: 4, value };
}

function parseCidr(cidr: unknown): { version: 4 | 6; network: bigint; prefix: number; bits: number } | null {
  if (typeof cidr !== 'string') return null;
  const parts = cidr.trim().split('/');
  if (parts.length !== 2) return null;
  const addr = parseIpAddress(parts[0]);
  if (!addr || !/^(0|[1-9]\d{0,2})$/.test(parts[1])) return null;
  const prefix = Number(parts[1]);
  const bits = addr.version === 4 ? 32 : 128;
  if (prefix > bits) return null;
  const hostBits = BigInt(bits - prefix);
  const network = hostBits === 0n ? addr.value : (addr.value >> hostBits) << hostBits;
  return { version: addr.version, network, prefix, bits };
}

/** Firewall rules are allow-list CIDRs, Azure-SQL style. Anything else is
 *  rejected at write time instead of being stored and silently ignored. */
export function validateSqlFirewallRules(rules: unknown): string[] {
  if (rules === undefined || rules === null) return [];
  if (!Array.isArray(rules)) return ['firewall_rules must be an array of {name, cidr} rules'];
  if (rules.length > 100) return ['firewall_rules is limited to 100 rules'];
  const errors: string[] = [];
  const names = new Set<string>();
  rules.forEach((rule, i) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      errors.push(`firewall_rules[${i}] must be an object {name, cidr}`);
      return;
    }
    const keys = Object.keys(rule as Record<string, unknown>);
    const unknown = keys.filter((k) => k !== 'name' && k !== 'cidr');
    if (unknown.length) errors.push(`firewall_rules[${i}] has unknown field(s): ${unknown.join(', ')}`);
    const name = (rule as SqlFirewallRule).name;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 64) {
      errors.push(`firewall_rules[${i}].name must be 1-64 characters`);
    } else if (names.has(name.trim().toLowerCase())) {
      errors.push(`firewall_rules[${i}].name "${name.trim()}" is duplicated`);
    } else {
      names.add(name.trim().toLowerCase());
    }
    if (!parseCidr((rule as SqlFirewallRule).cidr)) {
      errors.push(`firewall_rules[${i}].cidr must be a valid IPv4 or IPv6 CIDR (e.g. 203.0.113.0/24)`);
    }
  });
  return errors;
}

export interface SqlFirewallDecision { allowed: boolean; matchedRule: string | null; reason: string }

/** Default-deny decision: no rules means no external access, never open. */
export function sqlFirewallAllows(rules: unknown, ip: unknown): SqlFirewallDecision {
  const addr = parseIpAddress(ip);
  if (!addr) return { allowed: false, matchedRule: null, reason: 'Invalid IP address' };
  const list = Array.isArray(rules) ? rules : [];
  if (!list.length) {
    return { allowed: false, matchedRule: null, reason: 'No firewall rules configured (default deny)' };
  }
  for (const rule of list) {
    const parsed = parseCidr((rule as SqlFirewallRule)?.cidr);
    if (!parsed || parsed.version !== addr.version) continue;
    const hostBits = BigInt(parsed.bits - parsed.prefix);
    const network = hostBits === 0n ? addr.value : (addr.value >> hostBits) << hostBits;
    if (network === parsed.network) {
      const name = String((rule as SqlFirewallRule)?.name || '');
      return { allowed: true, matchedRule: name || null, reason: `Allowed by rule "${name}"` };
    }
  }
  return { allowed: false, matchedRule: null, reason: 'No firewall rule matches this address (default deny)' };
}

/** Backup policy is validated, not stored as free-form JSON. Scheduling is
 *  manual/daily/weekly intent; the snapshot itself is taken on demand (or by
 *  an operator scheduler calling the backup endpoint) — no fake schedule. */
export function validateSqlBackupPolicy(policy: unknown): string[] {
  if (policy === undefined || policy === null) return [];
  if (typeof policy !== 'object' || Array.isArray(policy)) return ['backup_policy must be an object'];
  const errors: string[] = [];
  const p = policy as Record<string, unknown>;
  const unknown = Object.keys(p).filter((k) => k !== 'snapshots' && k !== 'retention_days');
  if (unknown.length) errors.push(`backup_policy has unknown field(s): ${unknown.join(', ')}`);
  if (p.snapshots !== undefined && !['manual', 'daily', 'weekly'].includes(String(p.snapshots))) {
    errors.push('backup_policy.snapshots must be manual, daily or weekly');
  }
  if (p.retention_days !== undefined
    && (!Number.isInteger(p.retention_days) || Number(p.retention_days) < 1 || Number(p.retention_days) > 365)) {
    errors.push('backup_policy.retention_days must be an integer between 1 and 365');
  }
  return errors;
}

export const MANAGED_SQL_SIZE_TIERS = ['single', 'small', 'medium', 'large'] as const;

function validateSqlSizing(body: Record<string, unknown>, partial: boolean): string[] {
  const errors: string[] = [];
  if (!partial || body.storage_gb !== undefined) {
    const storage = body.storage_gb === undefined ? 20 : body.storage_gb;
    if (!Number.isInteger(storage) || Number(storage) < 1 || Number(storage) > 4096) {
      errors.push('storage_gb must be an integer between 1 and 4096');
    }
  }
  if (body.size_tier !== undefined && !(MANAGED_SQL_SIZE_TIERS as readonly string[]).includes(String(body.size_tier))) {
    errors.push(`size_tier must be one of: ${MANAGED_SQL_SIZE_TIERS.join(', ')}`);
  }
  return errors;
}

export function validateManagedSqlCreate(body: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 128) errors.push('name is required (1-128 characters)');
  errors.push(...validateSqlSizing(body || {}, false));
  errors.push(...validateSqlFirewallRules(body?.firewall_rules));
  errors.push(...validateSqlBackupPolicy(body?.backup_policy));
  return errors;
}

export function validateManagedSqlPatch(body: Record<string, unknown>): string[] {
  const patchable = ['storage_gb', 'size_tier', 'firewall_rules', 'backup_policy'];
  if (!body || !patchable.some((k) => body[k] !== undefined)) {
    return [`Nothing to update; patchable fields: ${patchable.join(', ')}`];
  }
  const errors = validateSqlSizing(body, true);
  if (body.firewall_rules !== undefined) errors.push(...validateSqlFirewallRules(body.firewall_rules));
  if (body.backup_policy !== undefined) errors.push(...validateSqlBackupPolicy(body.backup_policy));
  return errors;
}

/** Database/login names become real PostgreSQL identifiers, so they are
 *  restricted to a safe shape instead of being quoted-and-hoped. */
export function validateSqlObjectName(kind: 'database' | 'login', name: unknown): string[] {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,30}$/.test(name)) {
    return [`${kind} name must start with a lowercase letter and contain only lowercase letters, digits and underscores (max 31 characters)`];
  }
  return [];
}

export const MANAGED_SQL_PRIVILEGES = ['connect', 'read', 'write'] as const;

export function validateSqlPrivileges(privileges: unknown): string[] {
  if (privileges === undefined) return [];
  if (!Array.isArray(privileges) || !privileges.length) {
    return [`privileges must be a non-empty array drawn from: ${MANAGED_SQL_PRIVILEGES.join(', ')}`];
  }
  const bad = privileges.filter((p) => !(MANAGED_SQL_PRIVILEGES as readonly string[]).includes(String(p)));
  return bad.length ? [`unknown privilege(s): ${bad.join(', ')} (allowed: ${MANAGED_SQL_PRIVILEGES.join(', ')})`] : [];
}

/** Real PostgreSQL role name for a managed-SQL login, scoped to its instance
 *  schema so logins on different instances can never collide or cross over. */
export function sqlLoginRoleName(instanceSchema: string, username: string): string {
  return `${instanceSchema}_u_${username}`.slice(0, 63);
}

/** Deterministic checksum over a backup's table inventory (name + row
 *  count). It proves the snapshot/restore inventory matches; it is not a
 *  row-content hash and is labelled as such by the HTTP layer. */
export function managedSqlBackupChecksum(tables: Array<{ name: string; rowCount: number }>): string {
  const canonical = [...tables]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => `${t.name}:${t.rowCount}`)
    .join('\n');
  return sha256Hex(canonical);
}
