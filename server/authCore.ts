// Auth primitives for NovaCloud / Nova Horizon (login-10 + user-11 audit).
// Pure and dependency-free so they are unit-tested without a database.
// Auth (who you are: password, TOTP, external OIDC) is kept separate from
// session (the nova.sid cookie) and from OIDC access/refresh tokens issued
// to suite apps: proving one never silently mints another.
import crypto from 'node:crypto';

// ---------------------------------------------------------------- password
export const PASSWORD_MIN_LENGTH = 12;
// bcrypt silently truncates past 72 bytes; reject instead of pretending the
// extra characters protect anything.
export const PASSWORD_MAX_BYTES = 72;

export function passwordPolicyErrors(password: unknown): string[] {
  const value = typeof password === 'string' ? password : '';
  const errors: string[] = [];
  if (value.length < PASSWORD_MIN_LENGTH) {
    errors.push(`Password must be at least ${PASSWORD_MIN_LENGTH} characters`);
  }
  if (Buffer.byteLength(value, 'utf8') > PASSWORD_MAX_BYTES) {
    errors.push(`Password must be at most ${PASSWORD_MAX_BYTES} bytes`);
  }
  return errors;
}

// ------------------------------------------------------------ one-time tokens
// Password-reset and email-verification tokens are random, shown once in a
// link, and stored only as a SHA-256 hash with an expiry. Consumption is a
// single atomic UPDATE ... WHERE used_at IS NULL in the route layer, so two
// concurrent submissions cannot both redeem the same token.
export const RESET_TOKEN_TTL_MINUTES = 30;
export const VERIFY_TOKEN_TTL_HOURS = 24;

export function newAuthToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: authTokenHash(token) };
}

export function authTokenHash(token: string): string {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

// --------------------------------------------------------------------- TOTP
// RFC 4226/6238, SHA-1, 30s step, 6 digits — what authenticator apps expect.
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = String(text || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function newTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function totpCodeAt(secretBase32: string, counter: number): string {
  const key = base32Decode(secretBase32);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

/**
 * Verify a code with a ±1 step window. Returns the matched counter so the
 * caller can store it and reject replays of the same (or an older) code.
 */
export function verifyTotp(
  secretBase32: string,
  code: unknown,
  nowMs: number = Date.now(),
  lastUsedCounter: number | null = null,
): { ok: boolean; counter: number | null } {
  const presented = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(presented) || !secretBase32) return { ok: false, counter: null };
  const current = Math.floor(nowMs / 30_000);
  for (const counter of [current, current - 1, current + 1]) {
    const expected = Buffer.from(totpCodeAt(secretBase32, counter));
    const given = Buffer.from(presented);
    if (expected.length === given.length && crypto.timingSafeEqual(expected, given)) {
      if (lastUsedCounter !== null && counter <= lastUsedCounter) {
        return { ok: false, counter: null }; // replay
      }
      return { ok: true, counter };
    }
  }
  return { ok: false, counter: null };
}

export function totpEnrollmentUri(secretBase32: string, account: string, issuer = 'Nova Horizon'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret: secretBase32, issuer, algorithm: 'SHA1', digits: '6', period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// TOTP secrets are encrypted at rest with a key derived from SESSION_SECRET
// (same pattern as the NovaGate/OIDC signing key). The stored column keeps
// its old name; values carry an enc:v1: prefix so a legacy plaintext value
// is recognisable and never silently trusted as ciphertext.
function totpKey(sessionSecret: string): Buffer {
  return crypto.createHash('sha256').update(`novacloud-totp:${sessionSecret}`).digest();
}

export function encryptTotpSecret(secretBase32: string, sessionSecret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', totpKey(sessionSecret), iv);
  const data = Buffer.concat([cipher.update(secretBase32, 'utf8'), cipher.final()]);
  return `enc:v1:${[iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.')}`;
}

export function decryptTotpSecret(stored: string, sessionSecret: string): string | null {
  if (!stored || !stored.startsWith('enc:v1:')) return null;
  try {
    const [iv, tag, data] = stored.slice('enc:v1:'.length).split('.')
      .map((part) => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', totpKey(sessionSecret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// --------------------------------------------------------------- return path
// After sign-in we may resume an SSO flow that bounced through login. Only
// same-site federation/portal paths are honoured — never an arbitrary URL,
// so the login page cannot be turned into an open redirect.
const RETURN_TO_PREFIXES = ['/oauth2/authorize', '/saml/sso', '/horizon'];

export function safeReturnTo(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 2048 || !raw.startsWith('/') || raw.startsWith('//')) return null;
  if (/[\s\\]/.test(raw)) return null;
  const path = raw.split(/[?#]/)[0];
  return RETURN_TO_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
    ? raw
    : null;
}

// ------------------------------------------------------------ tenant scope
export interface TenantActor { role: string; tenantId: string | null }

/**
 * Tenant isolation decision for directory/entity reads.
 * - A global admin (no tenant, or admin role) may read across tenants.
 * - A tenant-bound non-admin is pinned to their own tenant; asking for
 *   another tenant is denied, not silently widened.
 * - A non-admin with no tenant keeps the legacy single-tenant behaviour
 *   (their install has no tenant split to enforce).
 */
export function tenantScope(
  actor: TenantActor,
  requestedTenantId: string | null,
): { mode: 'all' | 'tenant' | 'deny'; tenantId: string | null } {
  if (actor.role === 'admin') {
    return requestedTenantId
      ? { mode: 'tenant', tenantId: requestedTenantId }
      : { mode: 'all', tenantId: null };
  }
  if (!actor.tenantId) {
    return requestedTenantId
      ? { mode: 'tenant', tenantId: requestedTenantId }
      : { mode: 'all', tenantId: null };
  }
  if (requestedTenantId && requestedTenantId !== actor.tenantId) {
    return { mode: 'deny', tenantId: null };
  }
  return { mode: 'tenant', tenantId: actor.tenantId };
}

export function canAccessTenant(actor: TenantActor, rowTenantId: string | null): boolean {
  if (actor.role === 'admin' || !actor.tenantId) return true;
  return rowTenantId === actor.tenantId;
}

// ------------------------------------------------------- configured-only IdP
export interface ExternalOidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  label: string;
}

/**
 * External sign-in (Google or any OIDC provider) exists only when the
 * operator configured it. No button, no dead flow, when it is absent.
 * Google is just an issuer: NOVA_EXTERNAL_OIDC_ISSUER=https://accounts.google.com
 */
export function externalOidcConfig(env: Record<string, string | undefined>): ExternalOidcConfig | null {
  const issuer = String(env.NOVA_EXTERNAL_OIDC_ISSUER || '').trim().replace(/\/$/, '');
  const clientId = String(env.NOVA_EXTERNAL_OIDC_CLIENT_ID || '').trim();
  const clientSecret = String(env.NOVA_EXTERNAL_OIDC_CLIENT_SECRET || '').trim();
  if (!issuer || !clientId || !clientSecret) return null;
  if (!/^https:\/\//.test(issuer) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(issuer)) {
    return null; // never fetch discovery/JWKS over plaintext off-box
  }
  const isGoogle = issuer === 'https://accounts.google.com';
  return {
    issuer,
    clientId,
    clientSecret,
    label: String(env.NOVA_EXTERNAL_OIDC_LABEL || '').trim() || (isGoogle ? 'Google' : 'single sign-on'),
  };
}

/**
 * Auth mail (reset/verification links) is delivered through the NovaMail
 * outbound queue + MX relay. It counts as configured only when a From
 * address is set AND the relay worker is enabled; otherwise links can
 * still be issued by an admin, and the UI must not promise an email.
 */
export function authMailState(env: Record<string, string | undefined>): 'configured' | 'queued-relay-off' | 'not-configured' {
  const from = String(env.NOVA_AUTH_MAIL_FROM || '').trim();
  if (!from) return 'not-configured';
  return env.NOVAMAIL_RELAY === '1' ? 'configured' : 'queued-relay-off';
}

// ------------------------------------------------------------- error shape
/**
 * User-11 readable errors without leaking internals: expected client errors
 * (4xx with a message we wrote) pass through; unexpected failures become one
 * plain sentence. The real error belongs in server logs, not the response.
 */
export function publicErrorMessage(status: number, error: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (status >= 400 && status < 500 && error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}
