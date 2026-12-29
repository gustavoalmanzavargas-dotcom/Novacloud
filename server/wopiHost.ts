// NovaCloud WOPI host core for Nova Sites documents.
//
// WOPI (Web Application Open Platform Interface) is the protocol an
// external office editor (Collabora Online, OnlyOffice Document Server,
// Microsoft 365 for the web) uses to open and co-edit a file that stays
// stored in Nova Sites: the editor calls CheckFileInfo / GetFile /
// PutFile / Lock on this host with a short-lived access token that
// NovaCloud minted for one user and one document.
//
// This module is the pure protocol core: token mint/verify, the lock
// state machine, CheckFileInfo shaping, editor URL construction and
// WOPI discovery parsing. The HTTP + PostgreSQL wiring lives in
// hybridRoutes.ts over the real Sites blob store. No editor is bundled
// or simulated: without an operator-configured editor
// (NOVA_WOPI_EDITOR_URL template or NOVA_WOPI_DISCOVERY_URL) sessions
// report configured:false and no editor URL is invented.
import crypto from 'node:crypto';

export const WOPI_LOCK_TTL_MS = 30 * 60 * 1000; // WOPI spec lock lifetime
export const WOPI_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

// Extensions mainstream WOPI editors can open. Anything else is refused
// at session time instead of handing the editor a file it cannot read.
export const WOPI_EDITABLE_EXTENSIONS = new Set([
  'docx', 'doc', 'odt', 'rtf', 'txt', 'xlsx', 'xls', 'ods', 'csv',
  'pptx', 'ppt', 'odp', 'pdf',
]);

export function documentExtension(path: string): string {
  const base = String(path || '').split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function wopiSupportsDocument(path: string): boolean {
  return WOPI_EDITABLE_EXTENSIONS.has(documentExtension(path));
}

/** Domain-separated signing key: env override, else derived from the
 *  required SESSION_SECRET so tokens survive restarts with no new
 *  operator secret to manage. */
export function wopiSigningKey(env: Record<string, string | undefined>): Buffer {
  const base = env.NOVA_WOPI_SECRET || env.SESSION_SECRET || '';
  return crypto.createHmac('sha256', base || 'novacloud-wopi-unconfigured')
    .update('novacloud-wopi-access-token-v1').digest();
}

export interface WopiTokenClaims {
  doc: string;
  sub: string;
  name: string;
  role: 'read' | 'write';
  iat: number;
  exp: number;
  jti: string;
}

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

export function mintWopiToken(
  key: Buffer,
  claims: { doc: string; sub: string; name: string; role: 'read' | 'write' },
  nowMs = Date.now(),
  ttlMs = WOPI_TOKEN_TTL_MS,
): { token: string; expiresAt: number } {
  const payload: WopiTokenClaims = {
    ...claims,
    iat: nowMs,
    exp: nowMs + ttlMs,
    jti: crypto.randomBytes(12).toString('base64url'),
  };
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', key).update(body).digest());
  return { token: `${body}.${sig}`, expiresAt: payload.exp };
}

export function verifyWopiToken(
  key: Buffer,
  token: string,
  expectedDoc: string,
  nowMs = Date.now(),
): { ok: true; claims: WopiTokenClaims } | { ok: false; reason: string } {
  const [body, sig, extra] = String(token || '').split('.');
  if (!body || !sig || extra !== undefined) return { ok: false, reason: 'Malformed access token' };
  const expected = b64url(crypto.createHmac('sha256', key).update(body).digest());
  if (sig.length !== expected.length
    || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return { ok: false, reason: 'Invalid access token' };
  }
  let claims: WopiTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'Malformed access token' };
  }
  if (!claims.doc || !claims.sub || !['read', 'write'].includes(claims.role)) {
    return { ok: false, reason: 'Malformed access token' };
  }
  if (claims.doc !== expectedDoc) return { ok: false, reason: 'Access token is for a different document' };
  if (!claims.exp || claims.exp <= nowMs) return { ok: false, reason: 'Access token expired' };
  return { ok: true, claims };
}

// ------------------------------------------------------------------ locks
export interface WopiLockState {
  lockId: string;
  holder: string;
  expiresAt: number;
}

export type WopiLockOp = 'LOCK' | 'UNLOCK' | 'REFRESH_LOCK' | 'GET_LOCK';

export interface WopiLockVerdict {
  ok: boolean;
  status: number;
  /** Lock id to report in X-WOPI-Lock (current lock on conflict). */
  lockId: string;
  /** New state to persist; null clears, undefined leaves unchanged. */
  next?: WopiLockState | null;
  reason?: string;
}

/**
 * WOPI lock state machine. An expired lock is no lock. LOCK with the
 * same id refreshes; LOCK with X-WOPI-OldLock matching the current id
 * is unlock-and-relock; any other mismatch is a 409 carrying the
 * current lock id, per spec.
 */
export function evaluateWopiLock(args: {
  current: WopiLockState | null;
  op: WopiLockOp;
  lockId: string;
  oldLockId?: string;
  holder: string;
  nowMs?: number;
  ttlMs?: number;
}): WopiLockVerdict {
  const now = args.nowMs ?? Date.now();
  const ttl = args.ttlMs ?? WOPI_LOCK_TTL_MS;
  const current = args.current && args.current.expiresAt > now ? args.current : null;
  const conflict = (reason: string): WopiLockVerdict => ({
    ok: false, status: 409, lockId: current?.lockId || '', reason,
  });

  if (args.op === 'GET_LOCK') {
    return { ok: true, status: 200, lockId: current?.lockId || '' };
  }
  if (!args.lockId) {
    return { ok: false, status: 400, lockId: current?.lockId || '', reason: 'X-WOPI-Lock header is required' };
  }
  if (args.op === 'LOCK') {
    if (!current || current.lockId === args.lockId) {
      return {
        ok: true, status: 200, lockId: args.lockId,
        next: { lockId: args.lockId, holder: args.holder, expiresAt: now + ttl },
      };
    }
    if (args.oldLockId && args.oldLockId === current.lockId) {
      return {
        ok: true, status: 200, lockId: args.lockId,
        next: { lockId: args.lockId, holder: args.holder, expiresAt: now + ttl },
      };
    }
    return conflict('Document is locked by another editing session');
  }
  if (args.op === 'REFRESH_LOCK') {
    if (!current) return conflict('Document is not locked');
    if (current.lockId !== args.lockId) return conflict('Lock id does not match the current lock');
    return {
      ok: true, status: 200, lockId: args.lockId,
      next: { lockId: args.lockId, holder: args.holder, expiresAt: now + ttl },
    };
  }
  // UNLOCK
  if (!current) return conflict('Document is not locked');
  if (current.lockId !== args.lockId) return conflict('Lock id does not match the current lock');
  return { ok: true, status: 200, lockId: '', next: null };
}

/** PutFile gate: a locked document accepts writes only with its lock. */
export function evaluateWopiPut(args: {
  current: WopiLockState | null;
  lockId: string;
  sizeBytes: number;
  nowMs?: number;
}): { ok: boolean; status: number; lockId: string; reason?: string } {
  const now = args.nowMs ?? Date.now();
  const current = args.current && args.current.expiresAt > now ? args.current : null;
  if (current && current.lockId !== args.lockId) {
    return { ok: false, status: 409, lockId: current.lockId, reason: 'Document is locked by another editing session' };
  }
  // WOPI: PutFile on an unlocked non-empty file is a conflict; the
  // editor must lock first. An empty file may be written unlocked
  // (initial creation flow).
  if (!current && args.sizeBytes > 0 && !args.lockId) {
    return { ok: false, status: 409, lockId: '', reason: 'Document must be locked before PutFile' };
  }
  return { ok: true, status: 200, lockId: current?.lockId || '' };
}

// ----------------------------------------------------------- CheckFileInfo
export function buildCheckFileInfo(args: {
  documentId: string;
  path: string;
  sizeBytes: number;
  version: number;
  sha256Hex: string | null;
  updatedAt: string | Date | null;
  ownerId: string;
  claims: WopiTokenClaims;
}): Record<string, unknown> {
  const canWrite = args.claims.role === 'write';
  const baseFileName = String(args.path).split('/').pop() || args.path;
  const info: Record<string, unknown> = {
    BaseFileName: baseFileName,
    OwnerId: args.ownerId,
    Size: Number(args.sizeBytes) || 0,
    UserId: args.claims.sub,
    UserFriendlyName: args.claims.name || args.claims.sub,
    Version: String(args.version),
    UserCanWrite: canWrite,
    ReadOnly: !canWrite,
    UserCanNotWriteRelative: true,
    SupportsUpdate: canWrite,
    SupportsLocks: true,
    SupportsGetLock: true,
    SupportsExtendedLockLength: true,
    SupportsRename: false,
    UserCanRename: false,
    SupportsUserInfo: false,
    HostEditUrl: null,
    HostViewUrl: null,
  };
  if (args.sha256Hex && /^[0-9a-f]{64}$/i.test(args.sha256Hex)) {
    info.SHA256 = Buffer.from(args.sha256Hex, 'hex').toString('base64');
  }
  if (args.updatedAt) {
    const d = new Date(args.updatedAt);
    if (!Number.isNaN(d.getTime())) info.LastModifiedTime = d.toISOString();
  }
  return info;
}

// ------------------------------------------------------------ editor URLs
function validHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

/**
 * Build the editor launch URL from an operator template. The template
 * may contain {src} / {WOPISrc} (replaced with the URL-encoded WOPI
 * source); without a placeholder, WOPISrc is appended as a query
 * parameter, which is how Collabora/OnlyOffice launch URLs work.
 * Returns null for a missing/invalid template — never invents one.
 */
export function buildEditorUrl(template: string, wopiSrc: string): string | null {
  const raw = String(template || '').trim();
  if (!raw) return null;
  if (raw.includes('{src}') || raw.includes('{WOPISrc}')) {
    const filled = raw.replaceAll('{src}', encodeURIComponent(wopiSrc))
      .replaceAll('{WOPISrc}', encodeURIComponent(wopiSrc));
    return validHttpUrl(filled) ? filled : null;
  }
  const u = validHttpUrl(raw);
  if (!u) return null;
  u.searchParams.set('WOPISrc', wopiSrc);
  return u.toString();
}

/**
 * Parse a WOPI discovery document (the XML an editor serves at
 * /hosting/discovery) and return the action URL for an extension,
 * preferring edit over view. Placeholder parameters in urlsrc
 * (&lt;name=...&gt;) are stripped; the caller appends WOPISrc.
 */
export function parseWopiDiscovery(xml: string, extension: string): string | null {
  const ext = String(extension || '').toLowerCase().replace(/^\./, '');
  if (!ext) return null;
  const decode = (s: string) => s
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"').replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
  const actions: { name: string; ext: string; urlsrc: string }[] = [];
  const actionRe = /<action\b([^>]*)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = actionRe.exec(String(xml || ''))) !== null) {
    const attrs = m[1];
    const get = (name: string) => {
      const hit = attrs.match(new RegExp(`${name}="([^"]*)"`));
      return hit ? decode(hit[1]) : '';
    };
    actions.push({ name: get('name'), ext: get('ext').toLowerCase(), urlsrc: get('urlsrc') });
  }
  const forExt = actions.filter((a) => a.ext === ext && a.urlsrc);
  const chosen = forExt.find((a) => a.name === 'edit')
    || forExt.find((a) => a.name === 'view')
    || forExt[0];
  if (!chosen) return null;
  const cleaned = chosen.urlsrc.replace(/<[^>]*>/g, '').replace(/[?&]$/, '');
  return validHttpUrl(cleaned) ? cleaned : null;
}

export function wopiEditorConfig(env: Record<string, string | undefined>): {
  configured: boolean;
  mode: 'template' | 'discovery' | 'not-configured';
  template: string;
  discoveryUrl: string;
} {
  const template = String(env.NOVA_WOPI_EDITOR_URL || '').trim();
  const discoveryUrl = String(env.NOVA_WOPI_DISCOVERY_URL || '').trim();
  if (template && validHttpUrl(template.replaceAll('{src}', 'x').replaceAll('{WOPISrc}', 'x'))) {
    return { configured: true, mode: 'template', template, discoveryUrl };
  }
  if (discoveryUrl && validHttpUrl(discoveryUrl)) {
    return { configured: true, mode: 'discovery', template: '', discoveryUrl };
  }
  return { configured: false, mode: 'not-configured', template: '', discoveryUrl: '' };
}
