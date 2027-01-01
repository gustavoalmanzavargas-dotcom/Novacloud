import express, { NextFunction, Request, Response } from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import path from 'path';
import os from 'os';
import fs from 'fs';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { spawn, spawnSync } from 'child_process';
import http from 'http';
import net from 'net';
import { novaAgentConfigured, novaAgentRequest, novaAgentUpload } from './server/novaAgentClient';
import { registerHybridRoutes } from './server/hybridRoutes';
import { registerNovaGateRoutes } from './server/novagateRoutes';
import { registerNovaMailRoutes } from './server/novamail';
import {
  buildRawMail, effectiveRelayEnabled, loadMailSettings, renderMailTemplate,
} from './server/mailSettings';
import { horizonRedirectTarget } from './server/horizonShim';
import {
  RESET_TOKEN_TTL_MINUTES, VERIFY_TOKEN_TTL_HOURS, authMailState, authTokenHash,
  decryptTotpSecret, encryptTotpSecret, externalOidcConfig, newAuthToken,
  newTotpSecret, passwordPolicyErrors, safeReturnTo, totpEnrollmentUri, verifyTotp,
} from './server/authCore';
import {
  cachedClusterSummary, cachedSessionUser, invalidateClusterCache,
  invalidateSessionUser, loginRateLimit, novaEngineStats, peekClusterSummary,
  writeRateLimit, type SessionUser,
} from './server/novaAdapter';

dotenv.config();

if (!process.env.DATABASE_URL || !process.env.SESSION_SECRET) {
  throw new Error('DATABASE_URL and SESSION_SECRET must be set');
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express { interface Request { novaUser?: SessionUser } }
}

declare module 'express-session' {
  interface SessionData {
    userId: string;
    shellCwd?: string;
    authAt?: number;
    pendingTotpUserId?: string;
    pendingTotpAt?: number;
    externalOidc?: { state: string; nonce: string; verifier: string; returnTo: string | null };
  }
}

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const PgStore = connectPgSimple(session);
const app = express();
const port = Number(process.env.PORT || 3000);

// Express 4 does not forward async handler rejections to error middleware:
// a database hiccup in a route would hang the request (or crash the
// process on unhandled rejection) instead of answering. Wrap every route
// handler so failures reach the generic error handler below.
for (const method of ['get', 'post', 'patch', 'put', 'delete'] as const) {
  const original = (app as any)[method].bind(app);
  (app as any)[method] = (pathArg: unknown, ...handlers: unknown[]) => original(
    pathArg,
    ...handlers.map((handler) => (typeof handler === 'function' && handler.length < 4
      ? (req: Request, res: Response, next: NextFunction) => {
        Promise.resolve((handler as any)(req, res, next)).catch(next);
      }
      : handler)),
  );
}

const novaAgentUrl = String(process.env.NOVA_AGENT_URL || 'http://127.0.0.1:9443');
let novaSyncInFlight: Promise<void> | null = null;
const eventClients = new Set<Response>();

function publishNovaEvent(event: string, data: unknown) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of eventClients) {
    try {
      client.write(payload);
    } catch {
      eventClients.delete(client);
    }
  }
}

async function syncNovaAgentInventory() {
  if (!novaAgentConfigured()) return;
  if (novaSyncInFlight) return novaSyncInFlight;
  novaSyncInFlight = (async () => {
  const [host, instances, images, networks, volumes, apps, containers] = await Promise.all([
    novaAgentRequest('/v1/host'),
    novaAgentRequest('/v1/instances'),
    novaAgentRequest('/v1/images'),
    novaAgentRequest('/v1/networks'),
    novaAgentRequest('/v1/volumes'),
    novaAgentRequest('/v1/apps'),
    novaAgentRequest('/v1/containers'),
  ]);

  const hostResult = await pool.query(
    `INSERT INTO nova_hosts (agent_id, name, endpoint, status, capabilities, telemetry, last_seen_at)
     VALUES ($1, $2, $3, 'online', $4, $5, NOW())
     ON CONFLICT (agent_id)
     DO UPDATE SET name = EXCLUDED.name, endpoint = EXCLUDED.endpoint, status = 'online',
                   capabilities = EXCLUDED.capabilities, telemetry = EXCLUDED.telemetry,
                   last_seen_at = NOW(), updated_at = NOW()
     RETURNING id`,
    [host.id, host.hostname, novaAgentUrl, host.capabilities || {}, host],
  );
  const hostId = hostResult.rows[0]?.id;

  const instanceIds: string[] = [];
  for (const item of Array.isArray(instances) ? instances : []) {
    instanceIds.push(item.id);
    const memoryGb = Number((Number(item.memoryMb || 0) / 1024).toFixed(2));
    const data = {
      id: item.id,
      name: item.name,
      status: item.status,
      os: 'Nova VM',
      vcpu: Number(item.vcpu || 0),
      memoryGb,
      storageGb: Number(item.diskGb || 0),
      privateIp: '—',
      publicIp: '—',
      region: 'local',
      environment: 'Production',
      vpc: item.bridge || 'novabr0',
      subnet: 'Nova managed',
      securityPolicy: 'Nova host policy',
      hostname: item.name,
      created: item.createdAt,
      uptime: item.status === 'Running' ? 'Running' : '0h',
      cpuUsagePct: 0,
      memUsagePct: 0,
      diskIops: 0,
      networkInMb: 0,
      networkOutMb: 0,
      tags: {
        provider: 'nova-native',
        hostId: String(hostId || ''),
        agentId: String(host.id || ''),
      },
      attachedDisks: [{ name: 'root', sizeGb: Number(item.diskGb || 0), type: 'qcow2', mount: '/' }],
      snapshots: [],
    };
    await pool.query(
      `INSERT INTO resources (type, provider, external_id, data)
       VALUES ('vm', 'nova-native', $1, $2)
       ON CONFLICT (provider, external_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [item.id, data],
    );
  }

  if (instanceIds.length > 0) {
    await pool.query(
      `DELETE FROM resources
       WHERE provider = 'nova-native' AND type = 'vm'
         AND NOT (external_id = ANY($1::text[]))`,
      [instanceIds],
    );
  } else {
    await pool.query(`DELETE FROM resources WHERE provider = 'nova-native' AND type = 'vm'`);
  }

  for (const image of Array.isArray(images) ? images : []) {
    await pool.query(
      `INSERT INTO resources (type, provider, external_id, data)
       VALUES ('image', 'nova-native', $1, $2)
       ON CONFLICT (provider, external_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [image.id, image],
    );
  }

  const networkIds: string[] = [];
  for (const network of Array.isArray(networks) ? networks : []) {
    networkIds.push(network.id);
    await pool.query(
      `INSERT INTO resources (type, provider, external_id, data)
       VALUES ('network', 'nova-native', $1, $2)
       ON CONFLICT (provider, external_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [network.id, network],
    );
  }
  if (networkIds.length) {
    await pool.query(
      `DELETE FROM resources WHERE provider = 'nova-native' AND type = 'network'
       AND NOT (external_id = ANY($1::text[]))`,
      [networkIds],
    );
  } else {
    await pool.query(`DELETE FROM resources WHERE provider = 'nova-native' AND type = 'network'`);
  }

  const volumeIds: string[] = [];
  for (const volume of Array.isArray(volumes) ? volumes : []) {
    volumeIds.push(volume.id);
    await pool.query(
      `INSERT INTO resources (type, provider, external_id, data)
       VALUES ('storage', 'nova-native', $1, $2)
       ON CONFLICT (provider, external_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [volume.id, {
        ...volume,
        type: 'Block Volume',
        capacityGb: Number(volume.sizeGb || 0),
        usedGb: 0,
        region: 'local',
      }],
    );
  }
  if (volumeIds.length) {
    await pool.query(
      `DELETE FROM resources WHERE provider = 'nova-native' AND type = 'storage'
       AND NOT (external_id = ANY($1::text[]))`,
      [volumeIds],
    );
  } else {
    await pool.query(`DELETE FROM resources WHERE provider = 'nova-native' AND type = 'storage'`);
  }

  const appIds: string[] = [];
  for (const appState of Array.isArray(apps) ? apps : []) {
    appIds.push(appState.id);
    await pool.query(
      `INSERT INTO resources (type, provider, external_id, data)
       VALUES ('application', 'nova-native', $1, $2)
       ON CONFLICT (provider, external_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [appState.id, {
        id: appState.id,
        name: appState.name,
        status: appState.status,
        domain: appState.domain || '',
        url: appState.domain ? `https://${appState.domain}` : `http://127.0.0.1:${appState.port}`,
        infrastructure: 'Nova Agent',
        lastDeployment: appState.updatedAt,
        lastDeploy: appState.updatedAt,
        health: appState.status === 'Running' ? 'Healthy' : appState.status === 'Failed' ? 'Failed' : 'Degraded',
        replicas: 1,
        cpuUsagePct: 0,
        memUsageMb: 0,
        gitBranch: appState.branch,
        branch: appState.branch,
        port: appState.port,
        type: 'Git Application',
        repoUrl: appState.repoUrl,
      }],
    );
  }
  if (appIds.length) {
    await pool.query(
      `DELETE FROM resources WHERE provider = 'nova-native' AND type = 'application'
       AND NOT (external_id = ANY($1::text[]))`,
      [appIds],
    );
  } else {
    await pool.query(`DELETE FROM resources WHERE provider = 'nova-native' AND type = 'application'`);
  }

  const containerIds: string[] = [];
  for (const container of Array.isArray(containers) ? containers : []) {
    containerIds.push(container.id);
    await pool.query(
      `INSERT INTO resources (type, provider, external_id, data)
       VALUES ('container', 'nova-native', $1, $2)
       ON CONFLICT (provider, external_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [container.id, container],
    );
  }
  if (containerIds.length) {
    await pool.query(
      `DELETE FROM resources WHERE provider = 'nova-native' AND type = 'container'
       AND NOT (external_id = ANY($1::text[]))`,
      [containerIds],
    );
  } else {
    await pool.query(`DELETE FROM resources WHERE provider = 'nova-native' AND type = 'container'`);
  }

  invalidateClusterCache();
  publishNovaEvent('resource-sync', {
    hostId: host.id,
    instances: instanceIds.length,
    images: Array.isArray(images) ? images.length : 0,
    networks: networkIds.length,
    volumes: volumeIds.length,
    applications: appIds.length,
    containers: containerIds.length,
    timestamp: new Date().toISOString(),
  });
  })().finally(() => {
    novaSyncInFlight = null;
  });
  return novaSyncInFlight;
}

async function createJob(kind: string, userId: string | undefined, resourceType: string | null, resourceId: string | null, input: any) {
  const result = await pool.query(
    `INSERT INTO jobs (kind, resource_type, resource_id, requested_by, status, input)
     VALUES ($1, $2, $3, $4, 'running', $5)
     RETURNING id`,
    [kind, resourceType, resourceId, userId || null, input || {}],
  );
  return result.rows[0].id as string;
}

async function finishJob(id: string, status: 'succeeded' | 'failed', output: any, error?: string) {
  await pool.query(
    `UPDATE jobs
     SET status = $2, output = $3, error = $4, finished_at = NOW(), updated_at = NOW()
     WHERE id = $1`,
    [id, status, output || {}, error || null],
  );
  publishNovaEvent('job-update', { id, status, output: output || {}, error: error || null });
}

// Behind Nginx/Cloudflare Tunnel (the installer's default) one proxy hop
// is trusted so req.ip/req.protocol are the real client's. Set
// TRUST_PROXY=0 for a direct LAN install with no proxy in front.
app.set('trust proxy', process.env.TRUST_PROXY === '0' || process.env.TRUST_PROXY === 'false'
  ? false
  : /^\d+$/.test(process.env.TRUST_PROXY || '') ? Number(process.env.TRUST_PROXY) : 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(session({
  store: new PgStore({ pool, createTableIfMissing: true }),
  name: 'nova.sid',
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  // Idle timeout: the 8h cookie rolls forward only while the session is
  // actually used; an untouched session expires instead of living forever.
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    // 'auto': Secure on HTTPS (domain/Cloudflare Tunnel), usable on LAN HTTP.
    // Force with COOKIE_SECURE=true/false.
    secure: process.env.COOKIE_SECURE === 'true' ? true
      : process.env.COOKIE_SECURE === 'false' ? false : 'auto',
    maxAge: 8 * 60 * 60 * 1000,
  },
}));
app.use(writeRateLimit);

// Transitional /horizon shim: Horizon is its own instance. Only when the
// operator sets NOVAHORIZON_URL does this console redirect /horizon to
// that instance; unset/invalid falls through to the embedded surface.
app.get(['/horizon', '/horizon/*'], (req, res, next) => {
  const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
  const target = horizonRedirectTarget(process.env.NOVAHORIZON_URL, req.path, q);
  if (!target) return next();
  res.setHeader('Cache-Control', 'no-store');
  return res.redirect(302, target);
});

// Nova Horizon (own instance, separate suite entrance) reads real
// infrastructure counts from here with a shared bearer token the
// operator sets on both sides (NOVACLOUD_HORIZON_TOKEN here,
// NOVACLOUD_STATUS_TOKEN in Horizon). Counts only — no console access,
// no resource detail, and 501 until the operator configures the token.
app.get('/api/horizon/infra-summary', async (req, res) => {
  const expected = String(process.env.NOVACLOUD_HORIZON_TOKEN || '');
  if (!expected) {
    return res.status(501).json({ error: 'NovaCloud Horizon summary is not configured (set NOVACLOUD_HORIZON_TOKEN)' });
  }
  const presented = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Invalid Horizon summary token' });
  }
  try {
    const [hosts, counts] = await Promise.all([
      pool.query(`SELECT status, last_seen_at FROM nova_hosts`),
      pool.query(
        `SELECT type, COUNT(*)::int AS count FROM resources
          WHERE provider = 'nova-native' GROUP BY type`),
    ]);
    const now = Date.now();
    const byType: Record<string, number> = {};
    for (const row of counts.rows) byType[String(row.type)] = Number(row.count || 0);
    const hostsOnline = hosts.rows.filter((row: any) =>
      row.status === 'online' && row.last_seen_at
      && new Date(row.last_seen_at).getTime() > now - 30000).length;
    res.json({
      ok: true,
      product: 'NovaCloud',
      hosts: hosts.rows.length,
      hostsOnline,
      vms: byType.vm || 0,
      containers: byType.container || 0,
      networks: byType.network || 0,
      volumes: byType.storage || 0,
      tenants: byType.tenant || 0,
      attention: hosts.rows.length > 0 && hostsOnline === 0 ? 1 : 0,
      checkedAt: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({ error: 'NovaCloud summary unavailable (database)' });
  }
});

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'healthy', database: 'connected', version: '1.1.0', novaEngine: novaEngineStats() });
  } catch {
    res.status(503).json({ status: 'unhealthy', database: 'unavailable' });
  }
});

// ---------------------------------------------------------------------------
// Auth (login-10 + user-11 audit). Auth and session are separate: password /
// TOTP / external OIDC prove who you are, then a fresh session id is issued.
// OIDC tokens for suite apps are minted only by the federation endpoints,
// never by login itself. Errors on these routes are generic where an
// attacker could learn whether an account exists.
// ---------------------------------------------------------------------------
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('novacloud-timing-equalizer', 12);
const SESSION_TIMEOUT_MINUTES = 8 * 60;
const requireAdminTotp = () => process.env.NOVA_REQUIRE_ADMIN_TOTP === 'true';

async function auditAuth(req: Request, action: string, resource: string, status = 'SUCCESS') {
  await pool.query(
    `INSERT INTO activity_events (actor, action, resource, status, source_ip)
     VALUES ($1, $2, $3, $4, $5)`,
    [String(req.session.userId || 'anonymous'), action, resource, status, req.ip || null],
  ).catch(() => undefined);
}

function publicUser(user: any) {
  return {
    id: user.id, email: user.email, displayName: user.display_name, role: user.role,
    emailVerified: Boolean(user.email_verified_at),
    mustChangePassword: Boolean(user.must_change_password),
    totpEnabled: Boolean(user.totp_enabled),
  };
}

async function establishSession(req: Request, user: any) {
  // Regenerate the session id on privilege change (fixation protection).
  await new Promise<void>((resolve) => req.session.regenerate(() => resolve()));
  req.session.userId = String(user.id);
  req.session.authAt = Date.now();
  invalidateSessionUser(String(user.id));
  await pool.query(
    `UPDATE users SET last_login_at = NOW(), failed_logins = 0, locked_until = NULL
     WHERE id = $1`, [user.id]).catch(() => undefined);
}

/** Verify + consume a TOTP code for a user row; replay-safe via last counter. */
async function consumeTotp(user: any, code: unknown): Promise<boolean> {
  const secret = decryptTotpSecret(String(user.totp_secret || ''), String(process.env.SESSION_SECRET));
  if (!secret) return false;
  const verdict = verifyTotp(secret, code, Date.now(),
    user.totp_last_counter === null || user.totp_last_counter === undefined
      ? null : Number(user.totp_last_counter));
  if (!verdict.ok) return false;
  // Atomic claim of this counter: a concurrent replay loses the race.
  const claimed = await pool.query(
    `UPDATE users SET totp_last_counter = $2 WHERE id = $1
       AND (totp_last_counter IS NULL OR totp_last_counter < $2) RETURNING id`,
    [user.id, verdict.counter]);
  return claimed.rows.length > 0;
}

app.get('/api/auth/config', async (_req, res) => {
  const external = externalOidcConfig(process.env);
  // GUI first-admin: a fresh install has no users, so the console
  // offers account creation instead of a dead login form. Once any
  // user exists this is false forever and setup closes.
  const userCount = await pool.query('SELECT COUNT(*)::int AS n FROM users')
    .then((r) => r.rows[0].n).catch(() => -1);
  const mailSettings = await loadMailSettings(pool, process.env).catch(() => null);
  const emailDelivery = mailSettings
    ? (!mailSettings.fromAddress ? 'not-configured'
      : effectiveRelayEnabled(mailSettings, process.env) ? 'configured' : 'queued-relay-off')
    : authMailState(process.env);
  res.json({
    passwordLogin: true,
    // Configured-only: no external button exists unless the operator set
    // the issuer + client credentials (Google is an issuer value).
    externalOidc: external ? { configured: true, label: external.label } : { configured: false },
    emailDelivery,
    totpAvailable: true,
    adminTotpRequired: requireAdminTotp(),
    sessionTimeoutMinutes: SESSION_TIMEOUT_MINUTES,
    passwordMinLength: 12,
    needsSetup: userCount === 0,
  });
});

// GUI first-admin setup: only while the users table is empty. The
// advisory lock + recount inside one transaction means two racing
// setup requests cannot both create an administrator; the loser
// gets the same closed response as any later caller.
app.post('/api/auth/setup', loginRateLimit, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 320);
  const displayName = String(req.body?.displayName || '').trim().slice(0, 120) || 'Nova Administrator';
  const password = String(req.body?.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }
  if (password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(400).json({ error: 'Password must be at least 12 characters' });
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const client = await pool.connect();
  let user: any = null;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['novacloud-first-admin']);
    const count = await client.query('SELECT COUNT(*)::int AS n FROM users');
    if (count.rows[0].n > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Setup is already complete. Sign in instead.' });
    }
    const inserted = await client.query(
      `INSERT INTO users (email, display_name, password_hash, role, email_verified_at, password_changed_at)
       VALUES ($1, $2, $3, 'admin', NOW(), NOW())
       RETURNING id, email, display_name, role, email_verified_at, must_change_password, totp_enabled`,
      [email, displayName, passwordHash],
    );
    user = inserted.rows[0];
    await client.query('COMMIT');
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return res.status(500).json({ error: 'Setup failed. Please try again.' });
  } finally {
    client.release();
  }
  await establishSession(req, user);
  await auditAuth(req, 'auth.setup', user.email);
  res.status(201).json({ user: publicUser(user) });
});

app.post('/api/auth/login', loginRateLimit, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 320);
  const password = String(req.body?.password || '');
  if (!email || !password || password.length > 256) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const result = await pool.query(
    `SELECT id, email, display_name, password_hash, role, tenant_id,
            must_change_password, totp_secret, totp_enabled, totp_last_counter,
            email_verified_at, locked_until
     FROM users WHERE (email = $1 OR lower(upn) = $1) AND active = TRUE`,
    [email],
  );
  const user = result.rows[0];
  if (user?.locked_until && new Date(user.locked_until) > new Date()) {
    res.setHeader('Retry-After',
      String(Math.max(1, Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 1000))));
    return res.status(429).json({ error: 'Too many failed login attempts; account temporarily locked' });
  }
  // Compare against a dummy hash for unknown accounts: same timing, same error.
  const passwordOk = await bcrypt.compare(password, user?.password_hash || DUMMY_PASSWORD_HASH);
  if (!user || !passwordOk) {
    if (user) {
      // Persisted lockout (survives restart, shared by LDAP bind): 5
      // failures lock the account for 15 minutes. Atomic increment so
      // concurrent guesses cannot lose counts.
      await pool.query(
        `UPDATE users SET failed_logins = failed_logins + 1,
           locked_until = CASE WHEN failed_logins + 1 >= 5
             THEN NOW() + INTERVAL '15 minutes' ELSE locked_until END
         WHERE id = $1`, [user.id]).catch(() => undefined);
      await pool.query(
        `UPDATE users SET failed_logins = 0 WHERE id = $1 AND locked_until > NOW()`,
        [user.id]).catch(() => undefined);
    }
    await auditAuth(req, 'auth.login', email, 'FAILED');
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  if (user.totp_enabled) {
    const code = req.body?.totpCode;
    if (!code) {
      return res.status(401).json({ error: 'Two-factor code required', code: 'totp_required' });
    }
    if (!(await consumeTotp(user, code))) {
      await auditAuth(req, 'auth.totp', email, 'FAILED');
      return res.status(401).json({ error: 'Invalid two-factor code', code: 'totp_required' });
    }
  }
  await establishSession(req, user);
  await auditAuth(req, 'auth.login', user.email);
  res.json({ user: publicUser(user), returnTo: safeReturnTo(req.body?.returnTo) });
});

app.post('/api/auth/logout', async (req, res) => {
  const userId = req.session.userId;
  if (userId) {
    // Logging out also revokes suite-app refresh tokens for this user, so a
    // signed-out browser cannot keep minting access tokens. Access tokens
    // already issued expire on their own (15 minutes).
    await pool.query(
      `UPDATE oauth_refresh_tokens SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`, [userId]).catch(() => undefined);
    await auditAuth(req, 'auth.logout', String(userId));
  }
  req.session.destroy(() => {
    res.clearCookie('nova.sid');
    res.status(204).end();
  });
});

app.get('/api/auth/me', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Authentication required' });
  const result = await pool.query(
    `SELECT id, email, display_name, role, email_verified_at,
            must_change_password, totp_enabled, password_changed_at
     FROM users WHERE id = $1 AND active = TRUE`,
    [req.session.userId],
  );
  const user = result.rows[0];
  if (!user || sessionStale(req, user.password_changed_at)) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  res.json({ user: publicUser(user) });
});

/** A session minted before the last password change is no longer valid. */
function sessionStale(req: Request, passwordChangedAt: unknown): boolean {
  if (!passwordChangedAt) return false;
  const changed = new Date(passwordChangedAt as string).getTime();
  return !req.session.authAt || req.session.authAt < changed;
}

// ------------------------------------------------------- password recovery
async function issueAuthToken(
  req: Request, user: any, purpose: 'password_reset' | 'email_verify',
): Promise<string> {
  const { token, tokenHash } = newAuthToken();
  // A fresh link invalidates earlier unused links for the same purpose.
  await pool.query(
    `UPDATE auth_tokens SET used_at = NOW()
     WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`, [user.id, purpose]);
  const ttl = purpose === 'password_reset'
    ? `${RESET_TOKEN_TTL_MINUTES} minutes` : `${VERIFY_TOKEN_TTL_HOURS} hours`;
  await pool.query(
    `INSERT INTO auth_tokens (user_id, purpose, token_hash, expires_at, requested_ip)
     VALUES ($1, $2, $3, NOW() + $4::interval, $5)`,
    [user.id, purpose, tokenHash, ttl, req.ip || null]);
  const base = String(process.env.NOVA_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const param = purpose === 'password_reset' ? 'resetToken' : 'verifyToken';
  return `${base}/?${param}=${encodeURIComponent(token)}`;
}

async function deliverAuthLink(user: any, purpose: string, link: string): Promise<string> {
  // Settings > Mail (GUI) wins; env is the bootstrap. NovaCloud is
  // the infrastructure console sending this mail — branded NovaCloud,
  // never Nova Horizon (the separate suite entrance).
  const settings = await loadMailSettings(pool, process.env);
  if (!settings.fromAddress) return 'not-configured';
  const expiry = purpose === 'password_reset'
    ? `This link expires in ${RESET_TOKEN_TTL_MINUTES} minutes and can be used once.`
    : `This link expires in ${VERIFY_TOKEN_TTL_HOURS} hours and can be used once.`;
  const template = purpose === 'password_reset'
    ? settings.templates.password_reset : settings.templates.email_verify;
  const rendered = renderMailTemplate(template, {
    name: user.display_name || '', link, expiry,
  }, settings.footer);
  const raw = buildRawMail({
    fromName: settings.fromName, fromAddress: settings.fromAddress,
    to: user.email, subject: rendered.subject,
    text: rendered.text, html: rendered.html,
  });
  await pool.query(
    `INSERT INTO mail_outbound_queue (envelope_from, recipient, raw) VALUES ($1, $2, $3)`,
    [settings.fromAddress, user.email, Buffer.from(raw)]);
  return effectiveRelayEnabled(settings, process.env)
    ? 'configured' : 'queued-relay-off'; // never "sent" early
}

// Forgot password: the response is identical whether or not the account
// exists, and whether or not mail delivery is configured.
app.post('/api/auth/forgot-password', loginRateLimit, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 320);
  const generic = {
    ok: true,
    message: 'If an account exists for that email, a password reset link is on its way. '
      + 'If email delivery is not set up on this server, ask an administrator for a reset link.',
  };
  if (!email) return res.json(generic);
  const result = await pool.query(
    `SELECT id, email, display_name FROM users
     WHERE (email = $1 OR lower(upn) = $1) AND active = TRUE`, [email]);
  const user = result.rows[0];
  if (user) {
    const link = await issueAuthToken(req, user, 'password_reset');
    await deliverAuthLink(user, 'password_reset', link).catch(() => undefined);
    await auditAuth(req, 'auth.password_reset.request', user.email);
  }
  res.json(generic);
});

app.post('/api/auth/reset-password', loginRateLimit, async (req, res) => {
  const token = String(req.body?.token || '');
  const newPassword = String(req.body?.newPassword || '');
  const errors = passwordPolicyErrors(newPassword);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });
  if (!token) return res.status(400).json({ error: 'This reset link is invalid or has expired' });
  // Atomic single-use consume: two concurrent submissions, one winner.
  const consumed = await pool.query(
    `UPDATE auth_tokens SET used_at = NOW()
     WHERE token_hash = $1 AND purpose = 'password_reset'
       AND used_at IS NULL AND expires_at > NOW()
     RETURNING user_id`, [authTokenHash(token)]);
  const userId = consumed.rows[0]?.user_id;
  if (!userId) return res.status(400).json({ error: 'This reset link is invalid or has expired' });
  const passwordHash = await bcrypt.hash(newPassword, 12);
  await pool.query(
    `UPDATE users SET password_hash = $2, password_changed_at = NOW(),
       must_change_password = FALSE, failed_logins = 0, locked_until = NULL
     WHERE id = $1 AND active = TRUE`, [userId, passwordHash]);
  await pool.query(
    `UPDATE oauth_refresh_tokens SET revoked_at = NOW()
     WHERE user_id = $1 AND revoked_at IS NULL`, [userId]).catch(() => undefined);
  invalidateSessionUser(String(userId));
  await auditAuth(req, 'auth.password_reset.complete', String(userId));
  res.json({ ok: true, message: 'Password updated. Sign in with your new password.' });
});

app.post('/api/auth/verify-email', loginRateLimit, async (req, res) => {
  const token = String(req.body?.token || '');
  if (!token) return res.status(400).json({ error: 'This verification link is invalid or has expired' });
  const consumed = await pool.query(
    `UPDATE auth_tokens SET used_at = NOW()
     WHERE token_hash = $1 AND purpose = 'email_verify'
       AND used_at IS NULL AND expires_at > NOW()
     RETURNING user_id`, [authTokenHash(token)]);
  const userId = consumed.rows[0]?.user_id;
  if (!userId) return res.status(400).json({ error: 'This verification link is invalid or has expired' });
  await pool.query(
    'UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = $1',
    [userId]);
  invalidateSessionUser(String(userId));
  await auditAuth(req, 'auth.email_verify', String(userId));
  res.json({ ok: true, message: 'Email verified.' });
});

// ------------------------------------------------------------- session user
async function loadSessionUser(req: Request): Promise<SessionUser | null> {
  if (!req.session.userId) return null;
  const userId = String(req.session.userId);
  return cachedSessionUser(userId, async () => {
    const result = await pool.query(
      `SELECT id, email, role, tenant_id, must_change_password, totp_enabled,
              email_verified_at, password_changed_at
       FROM users WHERE id = $1 AND active = TRUE`,
      [userId],
    );
    const row = result.rows[0];
    return row ? {
      id: String(row.id), email: row.email, role: row.role,
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      mustChangePassword: Boolean(row.must_change_password),
      totpEnabled: Boolean(row.totp_enabled),
      emailVerified: Boolean(row.email_verified_at),
      passwordChangedAt: row.password_changed_at
        ? new Date(row.password_changed_at).toISOString() : null,
    } : null;
  });
}

// Paths a restricted session may still use to fix itself.
const SELF_SERVICE_PATHS = [
  '/api/auth/me', '/api/auth/logout', '/api/auth/change-password',
  '/api/auth/totp/enroll', '/api/auth/totp/confirm', '/api/auth/totp/disable',
  '/api/auth/email-verification/request', '/api/terms/current',
  '/api/terms/status', '/api/terms/accept',
];

async function requireAuth(req: Request, res: Response, next: NextFunction) {
  // Re-check the account on every request (15s NovaCache): a deactivated
  // or deleted user loses access promptly, not at session expiry.
  const user = await loadSessionUser(req).catch(() => null);
  if (!user || sessionStale(req, user.passwordChangedAt)) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  req.novaUser = user;
  const selfService = SELF_SERVICE_PATHS.includes(req.path);
  if (user.mustChangePassword && !selfService) {
    return res.status(403).json({
      error: 'You must change your temporary password before continuing',
      code: 'must_change_password',
    });
  }
  if (requireAdminTotp() && user.role === 'admin' && !user.totpEnabled && !selfService) {
    return res.status(403).json({
      error: 'Administrators must set up two-factor authentication before continuing',
      code: 'admin_totp_required',
    });
  }
  // Viewer role is read-only across the whole API.
  if (user.role === 'viewer' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      && !selfService) {
    return res.status(403).json({ error: 'Viewer access is read-only' });
  }
  next();
}
async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const user = req.novaUser || await loadSessionUser(req).catch(() => null);
  if (!user || sessionStale(req, user.passwordChangedAt)) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  req.novaUser = user;
  if (user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required' });
  if (user.mustChangePassword && !SELF_SERVICE_PATHS.includes(req.path)) {
    return res.status(403).json({
      error: 'You must change your temporary password before continuing',
      code: 'must_change_password',
    });
  }
  next();
}

// ------------------------------------------------- self-service credentials
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  const errors = passwordPolicyErrors(newPassword);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });
  const result = await pool.query(
    'SELECT id, email, display_name, role, password_hash FROM users WHERE id = $1 AND active = TRUE',
    [req.session.userId]);
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(currentPassword, user.password_hash))) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  if (await bcrypt.compare(newPassword, user.password_hash)) {
    return res.status(400).json({ error: 'New password must be different from the current password' });
  }
  const passwordHash = await bcrypt.hash(newPassword, 12);
  await pool.query(
    `UPDATE users SET password_hash = $2, password_changed_at = NOW(),
       must_change_password = FALSE WHERE id = $1`, [user.id, passwordHash]);
  // Keep this session, kill the user's other sessions and refresh tokens.
  req.session.authAt = Date.now() + 1000;
  await pool.query(
    `UPDATE oauth_refresh_tokens SET revoked_at = NOW()
     WHERE user_id = $1 AND revoked_at IS NULL`, [user.id]).catch(() => undefined);
  invalidateSessionUser(String(user.id));
  await auditAuth(req, 'auth.change_password', user.email);
  res.json({ ok: true, message: 'Password updated.' });
});

app.post('/api/auth/email-verification/request', requireAuth, async (req, res) => {
  const result = await pool.query(
    'SELECT id, email, display_name, email_verified_at FROM users WHERE id = $1 AND active = TRUE',
    [req.session.userId]);
  const user = result.rows[0];
  if (!user) return res.status(401).json({ error: 'Authentication required' });
  if (user.email_verified_at) return res.json({ ok: true, emailVerified: true });
  const link = await issueAuthToken(req, user, 'email_verify');
  const delivery = await deliverAuthLink(user, 'email_verify', link).catch(() => 'not-configured');
  await auditAuth(req, 'auth.email_verify.request', user.email);
  res.json({
    ok: true, emailVerified: false, delivery,
    message: delivery === 'configured'
      ? 'Verification link sent.'
      : 'Email delivery is not configured on this server; ask an administrator for a verification link.',
  });
});

// Admin-issued recovery/verification link: the honest fallback when mail
// delivery is not configured on a self-hosted install. Shown once.
app.post('/api/auth/admin/link/:userId', requireAdmin, async (req, res) => {
  const purpose = req.body?.purpose === 'email_verify' ? 'email_verify' : 'password_reset';
  const result = await pool.query(
    'SELECT id, email, display_name FROM users WHERE id = $1 AND active = TRUE',
    [req.params.userId]);
  const user = result.rows[0];
  if (!user) return res.status(404).json({ error: 'User not found' });
  const link = await issueAuthToken(req, user, purpose);
  await auditAuth(req, `auth.admin_link.${purpose}`, user.email);
  res.json({
    link, purpose,
    expiresInMinutes: purpose === 'password_reset'
      ? RESET_TOKEN_TTL_MINUTES : VERIFY_TOKEN_TTL_HOURS * 60,
    note: 'Shown once. Send it to the user over a channel you trust.',
  });
});

// --------------------------------------------------------------------- TOTP
app.post('/api/auth/totp/enroll', requireAuth, async (req, res) => {
  const result = await pool.query(
    'SELECT id, email, password_hash, totp_enabled FROM users WHERE id = $1 AND active = TRUE',
    [req.session.userId]);
  const user = result.rows[0];
  if (!user) return res.status(401).json({ error: 'Authentication required' });
  if (user.totp_enabled) return res.status(409).json({ error: 'Two-factor authentication is already on' });
  if (!(await bcrypt.compare(String(req.body?.password || ''), user.password_hash))) {
    return res.status(401).json({ error: 'Password is incorrect' });
  }
  const secret = newTotpSecret();
  await pool.query(
    'UPDATE users SET totp_secret = $2, totp_last_counter = NULL WHERE id = $1',
    [user.id, encryptTotpSecret(secret, String(process.env.SESSION_SECRET))]);
  await auditAuth(req, 'auth.totp.enroll', user.email);
  res.json({
    secret, otpauthUri: totpEnrollmentUri(secret, user.email),
    note: 'Add this to your authenticator app, then confirm with a code. It is not active until confirmed.',
  });
});

app.post('/api/auth/totp/confirm', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, email, totp_secret, totp_enabled, totp_last_counter
     FROM users WHERE id = $1 AND active = TRUE`, [req.session.userId]);
  const user = result.rows[0];
  if (!user || user.totp_enabled || !user.totp_secret) {
    return res.status(400).json({ error: 'Start two-factor setup first' });
  }
  if (!(await consumeTotp(user, req.body?.code))) {
    return res.status(401).json({ error: 'That code did not match. Check your authenticator app and try again.' });
  }
  await pool.query('UPDATE users SET totp_enabled = TRUE WHERE id = $1', [user.id]);
  invalidateSessionUser(String(user.id));
  await auditAuth(req, 'auth.totp.confirm', user.email);
  res.json({ ok: true, totpEnabled: true });
});

app.post('/api/auth/totp/disable', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, email, role, password_hash, totp_secret, totp_enabled, totp_last_counter
     FROM users WHERE id = $1 AND active = TRUE`, [req.session.userId]);
  const user = result.rows[0];
  if (!user || !user.totp_enabled) return res.status(400).json({ error: 'Two-factor authentication is not on' });
  if (requireAdminTotp() && user.role === 'admin') {
    return res.status(403).json({ error: 'Administrators must keep two-factor authentication on this server' });
  }
  if (!(await bcrypt.compare(String(req.body?.password || ''), user.password_hash))
      || !(await consumeTotp(user, req.body?.code))) {
    return res.status(401).json({ error: 'Password or two-factor code is incorrect' });
  }
  await pool.query(
    `UPDATE users SET totp_enabled = FALSE, totp_secret = NULL, totp_last_counter = NULL
     WHERE id = $1`, [user.id]);
  invalidateSessionUser(String(user.id));
  await auditAuth(req, 'auth.totp.disable', user.email);
  res.json({ ok: true, totpEnabled: false });
});

// Completes an external-OIDC sign-in that still owes a TOTP code.
app.post('/api/auth/totp/complete', loginRateLimit, async (req, res) => {
  const pendingId = req.session.pendingTotpUserId;
  const pendingAt = req.session.pendingTotpAt || 0;
  if (!pendingId || Date.now() - pendingAt > 5 * 60 * 1000) {
    return res.status(401).json({ error: 'Sign-in expired. Please sign in again.' });
  }
  const result = await pool.query(
    `SELECT id, email, display_name, role, must_change_password, totp_secret,
            totp_enabled, totp_last_counter, email_verified_at
     FROM users WHERE id = $1 AND active = TRUE`, [pendingId]);
  const user = result.rows[0];
  if (!user || !(await consumeTotp(user, req.body?.code))) {
    return res.status(401).json({ error: 'Invalid two-factor code', code: 'totp_required' });
  }
  await establishSession(req, user);
  await auditAuth(req, 'auth.login.external_totp', user.email);
  res.json({ user: publicUser(user) });
});

// ---------------------------------------------------------- external OIDC
// Configured-only federation IN (Google etc.): authorization code + PKCE,
// ID token verified against the provider JWKS, verified-email claim
// required, and the email must already belong to a NovaCloud account —
// no silent auto-provisioning.
let externalDiscoveryCache: { issuer: string; doc: any; fetchedAt: number } | null = null;
async function externalDiscovery(issuer: string): Promise<any> {
  if (externalDiscoveryCache?.issuer === issuer
      && Date.now() - externalDiscoveryCache.fetchedAt < 3600_000) {
    return externalDiscoveryCache.doc;
  }
  const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('identity provider discovery failed');
  const doc = await response.json();
  if (doc.issuer !== issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
    throw new Error('identity provider discovery document is not valid');
  }
  externalDiscoveryCache = { issuer, doc, fetchedAt: Date.now() };
  return doc;
}

app.get('/api/auth/external/start', async (req, res) => {
  const config = externalOidcConfig(process.env);
  if (!config) return res.status(404).json({ error: 'External sign-in is not configured on this server' });
  try {
    const doc = await externalDiscovery(config.issuer);
    const state = crypto.randomBytes(24).toString('base64url');
    const nonce = crypto.randomBytes(24).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    req.session.externalOidc = {
      state, nonce, verifier, returnTo: safeReturnTo(req.query.returnTo),
    };
    const base = String(process.env.NOVA_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const url = new URL(doc.authorization_endpoint);
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('redirect_uri', `${base}/api/auth/external/callback`);
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    res.redirect(302, url.toString());
  } catch {
    res.redirect(302, '/?authError=external_unavailable');
  }
});

app.get('/api/auth/external/callback', async (req, res) => {
  const config = externalOidcConfig(process.env);
  const pending = req.session.externalOidc;
  delete req.session.externalOidc;
  const fail = (reason: string) => res.redirect(302, `/?authError=${reason}`);
  if (!config || !pending || String(req.query.state || '') !== pending.state
      || !req.query.code) {
    return fail('external_failed');
  }
  try {
    const doc = await externalDiscovery(config.issuer);
    const base = String(process.env.NOVA_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const tokenResponse = await fetch(doc.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: String(req.query.code),
        redirect_uri: `${base}/api/auth/external/callback`,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code_verifier: pending.verifier,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!tokenResponse.ok) return fail('external_failed');
    const tokens = await tokenResponse.json();
    const idToken = String(tokens.id_token || '');
    const [headerB64, bodyB64, signatureB64] = idToken.split('.');
    if (!headerB64 || !bodyB64 || !signatureB64) return fail('external_failed');
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
    if (header.alg !== 'RS256') return fail('external_failed');
    const jwks = await (await fetch(doc.jwks_uri, { signal: AbortSignal.timeout(8000) })).json();
    const jwk = (jwks.keys || []).find((k: any) => k.kid === header.kid);
    if (!jwk) return fail('external_failed');
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' } as any);
    const verified = crypto.verify(
      'RSA-SHA256', Buffer.from(`${headerB64}.${bodyB64}`), publicKey,
      Buffer.from(signatureB64, 'base64url'));
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!verified || claims.iss !== config.issuer || claims.aud !== config.clientId
        || claims.nonce !== pending.nonce || Number(claims.exp || 0) < nowSeconds
        || !claims.email || claims.email_verified !== true) {
      return fail('external_failed');
    }
    const email = String(claims.email).trim().toLowerCase();
    const result = await pool.query(
      `SELECT id, email, display_name, role, must_change_password, totp_enabled,
              email_verified_at
       FROM users WHERE email = $1 AND active = TRUE`, [email]);
    const user = result.rows[0];
    if (!user) return fail('external_no_account');
    if (!user.email_verified_at) {
      await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [user.id]);
      user.email_verified_at = new Date();
    }
    if (user.totp_enabled) {
      await new Promise<void>((resolve) => req.session.regenerate(() => resolve()));
      req.session.pendingTotpUserId = String(user.id);
      req.session.pendingTotpAt = Date.now();
      return res.redirect(302, '/?totp=1');
    }
    await establishSession(req, user);
    await auditAuth(req, 'auth.login.external', user.email);
    res.redirect(302, pending.returnTo || '/');
  } catch {
    fail('external_failed');
  }
});

// Nova Identity + hybrid management (directory, policy/RSoP, OIDC federation,
// SCCM/WSUS/MDT control planes, hybrid sync, NovaMail/Sites administration,
// managed SQL, stack registry, Terms). See server/hybridRoutes.ts.
registerHybridRoutes(app, { pool, requireAuth, requireAdmin });

// NovaGate identity (SAML signing, LDAP, Kerberos registry, RSAT-style
// journaled ops + both-ways replication), managed graph service, and the
// Nova Horizon suite entrance API. See server/novagateRoutes.ts.
registerNovaGateRoutes(app, { pool, requireAuth, requireAdmin });

// NovaMail protocol servers (SMTP receive/submission, IMAP, MX relay queue),
// opt-in by NOVAMAIL_*_PORT env. See server/novamail.ts and docs/NOVAMAIL.md.
registerNovaMailRoutes(app, {
  pool, requireAuth, requireAdmin,
  verifyPassword: (password, hash) => bcrypt.compare(password, hash),
});

app.post('/api/shell/exec', requireAdmin, async (req, res) => {
  const command = String(req.body?.command || '').trim();
  if (!command) return res.status(400).json({ error: 'Command is required' });
  if (command.length > 4096) return res.status(400).json({ error: 'Command is too long' });

  const currentCwd = req.session.shellCwd || process.cwd();
  if (/^cd(?:\s|$)/.test(command)) {
    const targetText = command.replace(/^cd\s*/, '').trim();
    const target = targetText
      ? path.resolve(currentCwd, targetText.replace(/^~(?=\/|$)/, process.env.HOME || '/opt/novacloud'))
      : (process.env.HOME || '/opt/novacloud');
    try {
      if (!fs.statSync(target).isDirectory()) return res.status(400).json({ error: 'Target is not a directory' });
      req.session.shellCwd = target;
      return res.json({ stdout: '', stderr: '', code: 0, cwd: target });
    } catch {
      return res.status(400).json({ error: `Directory not found: ${targetText || '~'}` });
    }
  }

  const child = spawn('/bin/bash', ['-lc', command], {
    cwd: currentCwd,
    env: {
      ...process.env,
      TERM: 'xterm-256color',
      NOVA_SHELL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let killedForLimit = false;
  const outputLimit = 1024 * 1024;
  const append = (which: 'stdout' | 'stderr', chunk: Buffer) => {
    const textChunk = chunk.toString('utf8');
    if (which === 'stdout') stdout += textChunk;
    else stderr += textChunk;
    if (stdout.length + stderr.length > outputLimit && !killedForLimit) {
      killedForLimit = true;
      child.kill('SIGKILL');
    }
  };
  child.stdout.on('data', (chunk) => append('stdout', chunk));
  child.stderr.on('data', (chunk) => append('stderr', chunk));

  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  child.on('error', (error) => {
    clearTimeout(timer);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  });
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    if (res.headersSent) return;
    if (killedForLimit) stderr += '\nNova Shell stopped the command because output exceeded 1 MiB.\n';
    if (signal === 'SIGKILL' && !killedForLimit) stderr += '\nNova Shell stopped the command after 30 seconds.\n';
    res.json({ stdout, stderr, code: code ?? 137, cwd: currentCwd });
  });
});


app.get('/api/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString() })}\n\n`);
  eventClients.add(res);
  const heartbeat = setInterval(() => {
    try { res.write(`: heartbeat ${Date.now()}\n\n`); } catch {}
  }, 15000);
  req.on('close', () => {
    clearInterval(heartbeat);
    eventClients.delete(res);
  });
});

app.get('/api/jobs', requireAuth, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 500);
  const result = await pool.query(
    `SELECT j.id, j.kind, j.resource_type AS "resourceType", j.resource_id AS "resourceId",
            j.status, j.input, j.output, j.error, j.created_at AS "createdAt",
            j.started_at AS "startedAt", j.finished_at AS "finishedAt",
            u.email AS "requestedBy"
       FROM jobs j
       LEFT JOIN users u ON u.id = j.requested_by
       ORDER BY j.created_at DESC
       LIMIT $1`,
    [limit],
  );
  res.json(result.rows);
});

app.get('/api/hosts', requireAuth, async (_req, res) => {
  const result = await pool.query(
    `SELECT id, agent_id AS "agentId", name, endpoint, status, capabilities, telemetry,
            last_seen_at AS "lastSeenAt", created_at AS "createdAt", updated_at AS "updatedAt"
       FROM nova_hosts ORDER BY name ASC`,
  );
  res.json(result.rows);
});

function bytesToGb(value: unknown) {
  return Number((Number(value || 0) / 1024 ** 3).toFixed(2));
}

async function getNovaClusterSummary() {
  const hosts = await pool.query(
    `SELECT id, agent_id, name, endpoint, status, capabilities, telemetry, last_seen_at
       FROM nova_hosts ORDER BY name ASC`,
  );
  const tenants = await pool.query(
    `SELECT id, data FROM resources WHERE type = 'tenant' AND provider = 'nova-native' ORDER BY created_at DESC`,
  );
  const vms = await pool.query(
    `SELECT data FROM resources WHERE type = 'vm' AND provider = 'nova-native'`,
  );
  const networks = await pool.query(
    `SELECT data FROM resources WHERE type = 'network' AND provider = 'nova-native'`,
  );
  const volumes = await pool.query(
    `SELECT data FROM resources WHERE type = 'storage' AND provider = 'nova-native'`,
  );

  const now = Date.now();
  const normalizedHosts = hosts.rows.map((row: any) => {
    const telemetry = row.telemetry || {};
    const lastSeen = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
    const online = row.status === 'online' && lastSeen > now - 30000;
    return {
      id: row.id,
      name: row.name,
      status: online ? 'Online' : 'Degraded',
      cpuModel: String(telemetry.cpuModel || 'Unknown'),
      totalCores: Number(telemetry.cpuCount || 0),
      allocatedCores: 0,
      totalRamGb: bytesToGb(telemetry.memory?.totalBytes),
      allocatedRamGb: 0,
      gpuUnits: Array.isArray(telemetry.gpus) ? telemetry.gpus : [],
      allocatedGpus: 0,
      storageNvmeTb: Number((Number(telemetry.storage?.totalBytes || 0) / 1024 ** 4).toFixed(2)),
      temperatureC: 0,
      uptimeDays: Number((Number(telemetry.uptimeSeconds || 0) / 86400).toFixed(1)),
      capabilities: row.capabilities || {},
      lastSeenAt: row.last_seen_at,
    };
  });

  const allocatedVcpu = vms.rows.reduce((sum: number, row: any) => sum + Number(row.data?.vcpu || 0), 0);
  const allocatedRamGb = vms.rows.reduce((sum: number, row: any) => sum + Number(row.data?.memoryGb || 0), 0);
  const allocatedStorageTb = volumes.rows.reduce((sum: number, row: any) => sum + Number(row.data?.capacityGb || row.data?.sizeGb || 0), 0) / 1024;
  const totalPhysicalCores = normalizedHosts.reduce((sum: number, host: any) => sum + host.totalCores, 0);
  const totalRamGb = normalizedHosts.reduce((sum: number, host: any) => sum + host.totalRamGb, 0);
  const totalStorageTb = normalizedHosts.reduce((sum: number, host: any) => sum + host.storageNvmeTb, 0);
  const totalGpus = normalizedHosts.reduce((sum: number, host: any) => sum + host.gpuUnits.length, 0);
  const onlineNodes = normalizedHosts.filter((host: any) => host.status === 'Online').length;

  return {
    clusterName: 'NovaCloud',
    location: 'Local',
    hypervisor: normalizedHosts.some((host: any) => host.capabilities?.acceleration === 'kvm')
      ? 'Nova Native KVM/QEMU'
      : normalizedHosts.some((host: any) => host.capabilities?.acceleration === 'tcg')
        ? 'Nova Native QEMU/TCG'
        : 'Nova Compute Not Ready',
    networkFabric: networks.rows.length
      ? (networks.rows.some((row: any) => row.data?.mode === 'bridge') ? 'Nova Linux Bridge/NAT' : 'Nova QEMU User NAT')
      : 'Not configured',
    status: onlineNodes > 0 ? 'Healthy' : 'Degraded',
    totalNodes: normalizedHosts.length,
    onlineNodes,
    totalPhysicalCores,
    allocatedVcpu,
    totalRamGb,
    allocatedRamGb,
    totalGpus,
    allocatedGpus: 0,
    totalStorageTb: Number(totalStorageTb.toFixed(2)),
    allocatedStorageTb: Number(allocatedStorageTb.toFixed(2)),
    totalClients: tenants.rows.length,
    activeVlansCount: networks.rows.length,
    vlanRange: 'Nova managed',
    sdnController: 'Nova Networking',
    crossTenantIsolation: networks.rows.length ? 'Nova bridge isolation enabled' : 'Not configured',
    nodes: normalizedHosts,
    computeReady: onlineNodes > 0,
  };
}

app.get('/api/cluster/summary', requireAuth, async (_req, res) => {
  try {
    const cached = peekClusterSummary();
    if (cached) return res.json(cached);
    if (novaAgentConfigured()) {
      try { await syncNovaAgentInventory(); } catch {}
    }
    res.json(await cachedClusterSummary(getNovaClusterSummary));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unable to read Nova cluster state' });
  }
});

app.get('/api/clients', requireAuth, async (_req, res) => {
  const result = await pool.query(
    `SELECT id, data, created_at, updated_at
       FROM resources
       WHERE type = 'tenant' AND provider = 'nova-native'
       ORDER BY created_at DESC`,
  );
  res.json(result.rows.map((row: any) => ({ id: row.id, ...row.data, createdAt: row.data?.createdAt || row.created_at, updatedAt: row.updated_at })));
});

app.get('/api/clients/:id', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, data, created_at, updated_at FROM resources
       WHERE id = $1 AND type = 'tenant' AND provider = 'nova-native' LIMIT 1`,
    [req.params.id],
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'Client instance not found' });
  const row = result.rows[0];
  res.json({ id: row.id, ...row.data, createdAt: row.data?.createdAt || row.created_at, updatedAt: row.updated_at });
});

app.post('/api/clients', requireAuth, async (req, res) => {
  const company = String(req.body?.clientCompany || '').trim();
  const email = String(req.body?.clientEmail || '').trim();
  const name = String(req.body?.name || company).trim();
  const vCpu = Number(req.body?.vCpu || 2);
  const ramGb = Number(req.body?.ramGb || 4);
  const storageGb = Number(req.body?.storageGb || 32);
  const bandwidthLimitMbps = Number(req.body?.bandwidthLimitMbps || 1000);
  if (!company || !email || !name) return res.status(400).json({ error: 'Company, contact email, and instance name are required' });
  if (!novaAgentConfigured()) return res.status(503).json({ error: 'Nova compute host is not connected. Install and connect Nova Agent before deploying client instances.' });

  let host: any;
  try {
    host = await novaAgentRequest('/v1/host');
  } catch (error) {
    return res.status(503).json({ error: error instanceof Error ? error.message : 'Nova compute host is unavailable' });
  }
  if (!host?.capabilities?.qemu) {
    return res.status(409).json({ error: 'Connected Nova host is not compute-ready: QEMU is required.' });
  }

  const count = await pool.query(`SELECT COUNT(*)::int AS count FROM resources WHERE type = 'tenant' AND provider = 'nova-native'`);
  const index = Number(count.rows[0]?.count || 0) + 20;
  const cidr = `10.200.${index % 240}.0/24`;
  const networkName = `tenant-${company.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || Date.now()}`;
  const jobId = await createJob('tenant.deploy', req.session.userId, 'tenant', null, { company, email, name, vCpu, ramGb, storageGb, cidr });

  let network: any = null;
  let vm: any = null;
  try {
    network = await novaAgentRequest('/v1/networks', 'POST', { name: networkName, cidr, nat: true });
    vm = await novaAgentRequest('/v1/instances', 'POST', {
      name: name.replace(/\s+/g, '-').slice(0, 63),
      vcpu: vCpu,
      memoryMb: Math.round(ramGb * 1024),
      diskGb: storageGb,
      bridge: network.bridge,
      start: true,
    });

    const tenant = {
      name,
      clientCompany: company,
      clientEmail: email,
      status: vm.status === 'Running' ? 'Active' : 'Provisioning',
      plan: String(req.body?.plan || 'Starter'),
      monthlyBilling: 0,
      clusterNodeId: String(host.hostname || host.id || 'nova-host'),
      vlanId: 0,
      vxlanVni: 0,
      vpcCidr: network.cidr,
      isolatedSubnet: network.cidr,
      virtualGateway: network.gateway,
      natGatewayIp: 'Host NAT',
      dnsServers: [],
      firewallRulesCount: 0,
      isolationStatus: 'Nova bridge isolated',
      vCpuAllocated: vCpu,
      vCpuMaxQuota: vCpu,
      ramGbAllocated: ramGb,
      ramGbMaxQuota: ramGb,
      gpuAllocated: String(req.body?.gpu || 'None'),
      storageGbAllocated: storageGb,
      bandwidthLimitMbps,
      cpuUsagePct: 0,
      ramUsagePct: 0,
      storageUsedGb: 0,
      activeWorkloadsCount: vm.status === 'Running' ? 1 : 0,
      networkThroughputMbps: 0,
      installedApps: [],
      networkId: network.id,
      vmId: vm.id,
      createdAt: new Date().toISOString(),
    };
    const saved = await pool.query(
      `INSERT INTO resources (type, provider, external_id, data)
       VALUES ('tenant', 'nova-native', $1, $2)
       RETURNING id, data, created_at, updated_at`,
      [`tenant:${vm.id}`, tenant],
    );
    await finishJob(jobId, 'succeeded', { tenantId: saved.rows[0].id, networkId: network.id, vmId: vm.id });
    await syncNovaAgentInventory();
    const row = saved.rows[0];
    res.status(201).json({ id: row.id, ...row.data, updatedAt: row.updated_at });
  } catch (error) {
    if (vm?.id) {
      try { await novaAgentRequest(`/v1/instances/${encodeURIComponent(vm.id)}`, 'DELETE'); } catch {}
    }
    if (network?.id) {
      try { await novaAgentRequest(`/v1/networks/${encodeURIComponent(network.id)}`, 'DELETE'); } catch {}
    }
    const message = error instanceof Error ? error.message : 'Client deployment failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.patch('/api/clients/:id/resources', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, data FROM resources WHERE id = $1 AND type = 'tenant' AND provider = 'nova-native' LIMIT 1`,
    [req.params.id],
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'Client instance not found' });
  const tenant = result.rows[0].data || {};
  const requestedVcpu = Number(req.body?.vCpu ?? tenant.vCpuAllocated);
  const requestedRam = Number(req.body?.ramGb ?? tenant.ramGbAllocated);
  const requestedStorage = Number(req.body?.storageGb ?? tenant.storageGbAllocated);
  if (requestedVcpu === Number(tenant.vCpuAllocated) && requestedRam === Number(tenant.ramGbAllocated) && requestedStorage === Number(tenant.storageGbAllocated)) {
    return res.json({ id: result.rows[0].id, ...tenant });
  }
  if (!tenant.vmId) return res.status(409).json({ error: 'Client instance is missing its Nova VM reference' });
  // Real resize through the Nova Agent (VM must be stopped; disk grows
  // only). The tenant record updates only after the agent applied it —
  // Nova never reports a resource change that was not applied to the VM.
  const jobId = await createJob('tenant.resize', req.session.userId, 'tenant', req.params.id, { requestedVcpu, requestedRam, requestedStorage });
  try {
    const vm = await novaAgentRequest(`/v1/instances/${encodeURIComponent(tenant.vmId)}`, 'PATCH', {
      vcpu: requestedVcpu,
      memoryMb: Math.round(requestedRam * 1024),
      diskGb: requestedStorage,
    }, 120000);
    tenant.vCpuAllocated = vm.vcpu;
    tenant.vCpuMaxQuota = vm.vcpu;
    tenant.ramGbAllocated = Math.round((vm.memoryMb / 1024) * 100) / 100;
    tenant.ramGbMaxQuota = tenant.ramGbAllocated;
    tenant.storageGbAllocated = vm.diskGb;
    await pool.query(`UPDATE resources SET data = $2, updated_at = NOW() WHERE id = $1`, [req.params.id, tenant]);
    await finishJob(jobId, 'succeeded', vm);
    await syncNovaAgentInventory();
    res.json({ id: result.rows[0].id, ...tenant, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Tenant resize failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/clients/:id/action', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, data FROM resources WHERE id = $1 AND type = 'tenant' AND provider = 'nova-native' LIMIT 1`,
    [req.params.id],
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'Client instance not found' });
  const tenant = result.rows[0].data || {};
  const requested = String(req.body?.action || '');
  if (requested === 'isolate') return res.status(409).json({ error: 'Additional tenant isolation controls are not enabled yet.' });
  const action = requested === 'restart' ? 'reboot' : requested;
  if (!['start', 'stop', 'reboot'].includes(action)) return res.status(400).json({ error: 'Unsupported client action' });
  if (!tenant.vmId) return res.status(409).json({ error: 'Client instance is missing its Nova VM reference' });
  try {
    const vm = await novaAgentRequest(`/v1/instances/${encodeURIComponent(tenant.vmId)}/action`, 'POST', { action });
    tenant.status = vm.status === 'Running' ? 'Active' : 'Suspended';
    tenant.activeWorkloadsCount = vm.status === 'Running' ? 1 : 0;
    await pool.query(`UPDATE resources SET data = $2, updated_at = NOW() WHERE id = $1`, [req.params.id, tenant]);
    res.json({ id: req.params.id, ...tenant });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Client action failed' });
  }
});

app.delete('/api/clients/:id', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, data FROM resources WHERE id = $1 AND type = 'tenant' AND provider = 'nova-native' LIMIT 1`,
    [req.params.id],
  );
  if (!result.rows[0]) return res.status(404).json({ error: 'Client instance not found' });
  const tenant = result.rows[0].data || {};
  try {
    if (tenant.vmId) await novaAgentRequest(`/v1/instances/${encodeURIComponent(tenant.vmId)}`, 'DELETE');
    if (tenant.networkId) await novaAgentRequest(`/v1/networks/${encodeURIComponent(tenant.networkId)}`, 'DELETE');
    await pool.query(`DELETE FROM resources WHERE id = $1`, [req.params.id]);
    res.status(204).end();
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Client deprovision failed' });
  }
});

app.get('/api/marketplace/catalog', requireAuth, async (_req, res) => {
  res.json({ total: 0, apps: [], gpuOptions: [] });
});

app.post('/api/marketplace/install', requireAuth, async (_req, res) => {
  res.status(409).json({ error: 'Nova application marketplace installation is not enabled yet.' });
});

app.get('/api/nova/host', requireAuth, async (_req, res) => {
  try {
    const host = await novaAgentRequest('/v1/host');
    await syncNovaAgentInventory();
    res.json({ configured: true, connected: true, host });
  } catch (error) {
    res.status(502).json({
      configured: novaAgentConfigured(),
      connected: false,
      error: error instanceof Error ? error.message : 'Nova Agent unavailable',
    });
  }
});

app.post('/api/nova/sync', requireAuth, async (_req, res) => {
  try {
    await syncNovaAgentInventory();
    res.json({ success: true, syncedAt: new Date().toISOString() });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Nova Agent sync failed' });
  }
});

app.get('/api/containers/options', requireAuth, async (_req, res) => {
  try {
    const host = await novaAgentRequest('/v1/host');
    res.json({
      configured: true,
      host: { id: host.id, name: host.hostname },
      available: Boolean(host.capabilities?.containers),
      runtime: host.capabilities?.containerRuntime || 'none',
      bases: [{ id: 'debian-13', name: 'Debian 13 Minimal' }],
      networks: [
        { id: 'private', name: 'Private namespace (isolated)' },
        ...((await novaAgentRequest('/v1/networks').catch(() => [])) as any[])
          .filter((network: any) => network.mode === 'bridge')
          .map((network: any) => ({ id: network.id, name: `${network.name} (${network.cidr})` })),
      ],
    });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to read container options' });
  }
});

app.get('/api/containers', requireAuth, async (_req, res) => {
  try {
    res.json(await novaAgentRequest('/v1/containers'));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to load Nova containers' });
  }
});

app.post('/api/containers', requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const cpuLimit = Number(req.body?.cpuLimit || 1);
  const memoryMb = Number(req.body?.memoryMb || 1024);
  const base = String(req.body?.base || 'debian-13');
  const networkId = String(req.body?.networkId || '').trim();
  const ipAddress = String(req.body?.ipAddress || '').trim();
  const jobId = await createJob('container.create', req.session.userId, 'container', null, { name, cpuLimit, memoryMb, base, networkId });
  try {
    const container = await novaAgentRequest('/v1/containers', 'POST', {
      name, cpuLimit, memoryMb, base, start: true,
      networkId: networkId && networkId !== 'private' ? networkId : undefined,
      ipAddress: ipAddress || undefined,
    }, 360000);
    await finishJob(jobId, 'succeeded', container);
    await syncNovaAgentInventory();
    res.status(201).json({ ...container, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Container creation failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/containers/:id/action', requireAuth, async (req, res) => {
  try {
    const action = String(req.body?.action || '');
    if (!['start', 'stop', 'shutdown', 'restart'].includes(action)) return res.status(400).json({ error: 'Unsupported container action' });
    const container = await novaAgentRequest(
      `/v1/containers/${encodeURIComponent(req.params.id)}/action`,
      'POST',
      { action },
      60000,
    );
    await syncNovaAgentInventory();
    res.json(container);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Container action failed' });
  }
});

app.patch('/api/containers/:id', requireAuth, async (req, res) => {
  try {
    const container = await novaAgentRequest(
      `/v1/containers/${encodeURIComponent(req.params.id)}`, 'PATCH',
      { cpuLimit: req.body?.cpuLimit, memoryMb: req.body?.memoryMb }, 60000);
    await syncNovaAgentInventory();
    res.json(container);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Container resize failed' });
  }
});

app.post('/api/containers/:id/exec', requireAuth, async (req, res) => {
  try {
    const result = await novaAgentRequest(
      `/v1/containers/${encodeURIComponent(req.params.id)}/exec`,
      'POST',
      { command: String(req.body?.command || '') },
      45000,
    );
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Container command failed' });
  }
});

app.delete('/api/containers/:id', requireAuth, async (req, res) => {
  try {
    await novaAgentRequest(`/v1/containers/${encodeURIComponent(req.params.id)}`, 'DELETE', undefined, 60000);
    await syncNovaAgentInventory();
    res.status(204).end();
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Container deletion failed' });
  }
});

app.get('/api/compute/options', requireAuth, async (_req, res) => {
  try {
    const host = await novaAgentRequest('/v1/host');
    const images = await novaAgentRequest('/v1/images');
    res.json({
      configured: true,
      hosts: [{ id: host.id, name: host.hostname }],
      nodes: [host.hostname],
      storages: [{ node: host.hostname, storage: 'nova-local', type: 'qcow2' }],
      bridges: [host.capabilities?.bridge || 'novabr0'],
      images,
    });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to read Nova host options' });
  }
});

app.post('/api/compute/vms', requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const cores = Number(req.body?.cores || req.body?.vcpu || 2);
  const memoryMb = Number(req.body?.memoryMb || 4096);
  const diskGb = Number(req.body?.diskGb || 32);
  const bridge = String(req.body?.bridge || 'novabr0');
  const networkId = String(req.body?.networkId || '').trim();
  const ipAddress = String(req.body?.ipAddress || '').trim();
  const imageId = String(req.body?.imageId || req.body?.iso || '');
  const bootMode = String(req.body?.bootMode || 'image') === 'blank' ? 'blank' : 'image';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) return res.status(400).json({ error: 'A valid VM name is required' });
  if (bootMode === 'image' && !imageId) return res.status(400).json({ error: 'Select an image from Nova storage before creating the VM' });

  const jobId = await createJob('compute.create', req.session.userId, 'vm', null, { name, cores, memoryMb, diskGb, bridge, imageId, bootMode });
  try {
    const vm = await novaAgentRequest('/v1/instances', 'POST', {
      name,
      vcpu: cores,
      memoryMb,
      diskGb,
      bridge,
      networkId: networkId || undefined,
      ipAddress: ipAddress || undefined,
      imageId: imageId || undefined,
      bootMode,
      start: bootMode === 'image',
    });
    await finishJob(jobId, 'succeeded', vm);
    await syncNovaAgentInventory();
    await pool.query(
      `INSERT INTO activity_events (actor, action, resource, status)
       VALUES ($1, 'compute.create', $2, 'SUCCESS')`,
      [String(req.session.userId || 'user'), vm.id],
    );
    res.status(201).json({ success: true, jobId, ...vm });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'VM creation failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.patch('/api/compute/vms/:id', requireAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const jobId = await createJob('compute.resize', req.session.userId, 'vm', id, {
    vcpu: req.body?.vcpu ?? req.body?.cores, memoryMb: req.body?.memoryMb, diskGb: req.body?.diskGb,
  });
  try {
    const vm = await novaAgentRequest(`/v1/instances/${encodeURIComponent(id)}`, 'PATCH', {
      vcpu: req.body?.vcpu ?? req.body?.cores,
      memoryMb: req.body?.memoryMb,
      diskGb: req.body?.diskGb,
    }, 120000);
    await finishJob(jobId, 'succeeded', vm);
    await syncNovaAgentInventory();
    res.json({ success: true, jobId, ...vm });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'VM resize failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.get('/api/compute/vms/:id/console', requireAuth, async (req, res) => {
  try {
    const consoleInfo = await novaAgentRequest(`/v1/instances/${encodeURIComponent(req.params.id)}/console`);
    if (!consoleInfo?.running) return res.status(409).json({ error: 'Start the VM before opening its graphical console' });
    const vm = String(req.params.id);
    const signature = crypto
      .createHmac('sha256', String(process.env.SESSION_SECRET))
      .update(vm)
      .digest('hex');
    const pathValue = `api/compute/console-ws?vm=${encodeURIComponent(vm)}&sig=${signature}`;
    res.json({
      type: 'novnc',
      vm,
      running: true,
      url: `/novnc/vnc.html?autoconnect=1&resize=scale&path=${encodeURIComponent(pathValue)}`,
    });
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to open VM console' });
  }
});

app.get('/api/compute/images', requireAuth, async (_req, res) => {
  try {
    const images = await novaAgentRequest('/v1/images');
    res.json((Array.isArray(images) ? images : []).map((image: any) => ({
      id: image.id,
      name: image.name,
      distribution: image.format === 'iso' ? 'ISO Image' : 'Disk Image',
      version: '—',
      arch: 'x86_64',
      size: `${(Number(image.sizeBytes || 0) / 1024 ** 3).toFixed(2)} GB`,
      type: 'Custom AMI',
      status: 'Ready',
    })));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to read Nova images' });
  }
});

app.post('/api/compute/images/upload', requireAuth, async (req, res) => {
  const filename = String(req.headers['x-nova-filename'] || '').trim();
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(filename)) {
    return res.status(400).json({ error: 'A valid image filename is required' });
  }
  const lengthHeader = Number(req.headers['content-length'] || 0);
  const jobId = await createJob('image.upload', req.session.userId, 'image', filename, {
    filename,
    sizeBytes: Number.isFinite(lengthHeader) ? lengthHeader : 0,
  });
  try {
    const image = await novaAgentUpload(filename, req, Number.isFinite(lengthHeader) ? lengthHeader : undefined);
    await finishJob(jobId, 'succeeded', image);
    await syncNovaAgentInventory();
    res.status(201).json({ success: true, jobId, ...image });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Image upload failed';
    await finishJob(jobId, 'failed', {}, message);
    if (!res.headersSent) res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/compute/images/import-url', requireAuth, async (req, res) => {
  const url = String(req.body?.url || '').trim();
  const filename = String(req.body?.filename || '').trim();
  const jobId = await createJob('image.import', req.session.userId, 'image', filename || null, { url, filename });
  try {
    const image = await novaAgentRequest('/v1/images/import-url', 'POST', { url, filename });
    await finishJob(jobId, 'succeeded', image);
    await syncNovaAgentInventory();
    res.status(201).json({ success: true, jobId, ...image });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Image import failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.get('/api/compute/snapshots', requireAuth, async (_req, res) => {
  try {
    const instances = await novaAgentRequest('/v1/instances');
    const all: any[] = [];
    for (const vm of Array.isArray(instances) ? instances : []) {
      try {
        const snapshots = await novaAgentRequest(`/v1/instances/${encodeURIComponent(vm.id)}/snapshots`);
        all.push(...(Array.isArray(snapshots) ? snapshots : []));
      } catch {}
    }
    res.json(all);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to list snapshots' });
  }
});

app.post('/api/compute/vms/:id/snapshots', requireAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const name = String(req.body?.name || '').trim();
  const jobId = await createJob('snapshot.create', req.session.userId, 'vm', id, { name });
  try {
    const result = await novaAgentRequest(`/v1/instances/${encodeURIComponent(id)}/snapshots`, 'POST', { name });
    await finishJob(jobId, 'succeeded', result);
    res.status(201).json({ success: true, jobId, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Snapshot creation failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/compute/snapshots/rollback', requireAuth, async (req, res) => {
  const full = String(req.body?.id || '');
  const split = full.indexOf(':');
  if (split < 1) return res.status(400).json({ error: 'Invalid snapshot identifier' });
  const id = full.slice(0, split);
  const name = full.slice(split + 1);
  const jobId = await createJob('snapshot.rollback', req.session.userId, 'vm', id, { name });
  try {
    const result = await novaAgentRequest(
      `/v1/instances/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(name)}/rollback`,
      'POST',
    );
    await finishJob(jobId, 'succeeded', result);
    res.json({ success: true, jobId, ...result });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Snapshot rollback failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/compute/vms/:id/action', requireAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const action = String(req.body?.action || '');
  if (!['start', 'stop', 'shutdown', 'reboot', 'delete'].includes(action)) return res.status(400).json({ error: 'Unsupported VM action' });
  const jobId = await createJob(`compute.${action}`, req.session.userId, 'vm', id, { action });
  try {
    let result: any = {};
    if (action === 'delete') {
      await novaAgentRequest(`/v1/instances/${encodeURIComponent(id)}`, 'DELETE');
    } else {
      result = await novaAgentRequest(`/v1/instances/${encodeURIComponent(id)}/action`, 'POST', { action },
        action === 'shutdown' ? 45000 : 30000);
    }
    await finishJob(jobId, 'succeeded', result);
    await syncNovaAgentInventory();
    await pool.query(
      `INSERT INTO activity_events (actor, action, resource, status)
       VALUES ($1, $2, $3, 'SUCCESS')`,
      [String(req.session.userId || 'user'), `compute.${action}`, id],
    );
    res.json({ success: true, jobId, result });
  } catch (error) {
    const message = error instanceof Error ? error.message : `VM ${action} failed`;
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

function safeDatabaseName(value: string) {
  const cleaned = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(cleaned)) throw new Error('Database name must start with a letter and contain only letters, numbers, underscores, or hyphens');
  return cleaned;
}

function quoteIdentifier(value: string) {
  return '"' + value.replace(/"/g, '""') + '"';
}

function databaseSchemaFor(id: string) {
  return `nova_db_${id.replace(/-/g, '').slice(0, 24)}`;
}

function databaseRecord(row: any) {
  return {
    id: row.id,
    ...row.data,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

app.get('/api/databases', requireAuth, async (_req, res) => {
  const result = await pool.query(
    `SELECT id, data, created_at, updated_at
       FROM resources WHERE type = 'database' AND provider = 'nova-native'
       ORDER BY created_at DESC`,
  );
  res.json(result.rows.map(databaseRecord));
});

app.post('/api/databases', requireAuth, async (req, res) => {
  try {
    const name = safeDatabaseName(String(req.body?.name || ''));
    const engine = String(req.body?.engine || 'PostgreSQL 16');
    if (!engine.startsWith('PostgreSQL')) return res.status(400).json({ error: 'This Nova build currently supports PostgreSQL databases.' });
    const id = crypto.randomUUID();
    const schema = databaseSchemaFor(id);
    await pool.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
    const serverVersion = await pool.query('SHOW server_version');
    const data = {
      id,
      name,
      engine: 'PostgreSQL',
      version: String(serverVersion.rows[0]?.server_version || 'PostgreSQL'),
      status: 'Running',
      cpuUsagePct: 0,
      storageUsedGb: 0,
      storageTotalGb: 20,
      connections: 0,
      maxConnections: 100,
      replication: 'Single Node',
      backups: 'Manual snapshots',
      endpoint: '127.0.0.1',
      port: 5432,
      environment: 'Production',
      region: 'local',
      schema,
    };
    const saved = await pool.query(
      `INSERT INTO resources (id, type, provider, external_id, data)
       VALUES ($1, 'database', 'nova-native', $2, $3)
       RETURNING id, data, created_at, updated_at`,
      [id, `database:${id}`, data],
    );
    await pool.query(
      `INSERT INTO activity_events (actor, action, resource, status)
       VALUES ($1, 'database.create', $2, 'SUCCESS')`,
      [String(req.session.userId || 'user'), id],
    );
    res.status(201).json(databaseRecord(saved.rows[0]));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Database creation failed' });
  }
});

app.post('/api/databases/:id/query', requireAuth, async (req, res) => {
  const db = await pool.query(
    `SELECT id, data FROM resources WHERE id = $1 AND type = 'database' AND provider = 'nova-native' LIMIT 1`,
    [req.params.id],
  );
  if (!db.rows[0]) return res.status(404).json({ error: 'Nova database not found' });
  const sql = String(req.body?.sql || '').trim();
  if (!sql) return res.status(400).json({ error: 'SQL query is required' });
  if (sql.length > 100000) return res.status(400).json({ error: 'SQL query is too large' });

  const schema = String(db.rows[0].data?.schema || '');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL search_path TO ${quoteIdentifier(schema)}, public`);
    await client.query(`SET LOCAL statement_timeout = '15s'`);
    const result = await client.query(sql);
    await client.query('COMMIT');
    res.json({
      command: result.command,
      rowCount: result.rowCount,
      fields: result.fields?.map((field: any) => field.name) || [],
      rows: Array.isArray(result.rows) ? result.rows.slice(0, 1000) : [],
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    res.status(400).json({ error: error instanceof Error ? error.message : 'SQL execution failed' });
  } finally {
    client.release();
  }
});

app.get('/api/databases/:id/snapshots', requireAuth, async (req, res) => {
  const result = await pool.query(
    `SELECT id, data, created_at FROM resources
       WHERE type = 'database-snapshot' AND provider = 'nova-native'
         AND data->>'databaseId' = $1
       ORDER BY created_at DESC`,
    [req.params.id],
  );
  res.json(result.rows.map((row: any) => ({ id: row.id, ...row.data, createdAt: row.created_at })));
});

app.post('/api/databases/:id/snapshots', requireAuth, async (req, res) => {
  const db = await pool.query(
    `SELECT id, data FROM resources WHERE id = $1 AND type = 'database' AND provider = 'nova-native' LIMIT 1`,
    [req.params.id],
  );
  if (!db.rows[0]) return res.status(404).json({ error: 'Nova database not found' });
  const schema = String(db.rows[0].data?.schema || '');
  const snapshotName = String(req.body?.name || `${db.rows[0].data?.name}-${Date.now()}`).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80);
  const backupDir = path.join(process.cwd(), 'data', 'database-snapshots');
  fs.mkdirSync(backupDir, { recursive: true });
  const filename = `${req.params.id}-${Date.now()}.sql`;
  const filePath = path.join(backupDir, filename);
  try {
    const dbUrl = new URL(String(process.env.DATABASE_URL));
    const args = [
      '--host', dbUrl.hostname,
      '--port', dbUrl.port || '5432',
      '--username', decodeURIComponent(dbUrl.username),
      '--dbname', decodeURIComponent(dbUrl.pathname.replace(/^\//, '')),
      '--schema', schema,
      '--no-owner',
      '--no-privileges',
      '--file', filePath,
    ];
    const dump = spawnSync('pg_dump', args, {
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, PGPASSWORD: decodeURIComponent(dbUrl.password || '') },
    });
    if (dump.error) throw dump.error;
    if (dump.status !== 0) throw new Error((dump.stderr || dump.stdout || 'pg_dump failed').trim());
    const stat = fs.statSync(filePath);
    const data = {
      databaseId: req.params.id,
      databaseName: db.rows[0].data?.name,
      name: snapshotName,
      filePath,
      sizeBytes: stat.size,
      status: 'Available',
    };
    const saved = await pool.query(
      `INSERT INTO resources (type, provider, external_id, data)
       VALUES ('database-snapshot', 'nova-native', $1, $2)
       RETURNING id, data, created_at`,
      [`database-snapshot:${req.params.id}:${Date.now()}`, data],
    );
    res.status(201).json({ id: saved.rows[0].id, ...saved.rows[0].data, createdAt: saved.rows[0].created_at });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Database snapshot failed' });
  }
});

app.get('/api/applications', requireAuth, async (_req, res) => {
  try {
    res.json(await novaAgentRequest('/v1/apps'));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to load Nova applications' });
  }
});

app.post('/api/applications', requireAuth, async (req, res) => {
  const payload = {
    name: String(req.body?.name || '').trim(),
    sourceType: String(req.body?.sourceType || 'git'),
    repoUrl: String(req.body?.repoUrl || '').trim(),
    branch: String(req.body?.branch || 'main').trim(),
    buildCommand: String(req.body?.buildCommand || 'npm run build').trim(),
    startCommand: String(req.body?.startCommand || 'npm start').trim(),
    outputDir: String(req.body?.outputDir || 'dist').trim(),
    envVars: String(req.body?.envVars || ''),
    domain: String(req.body?.domain || '').trim(),
  };
  const jobId = await createJob('application.deploy', req.session.userId, 'application', null, payload);
  try {
    const appState = await novaAgentRequest('/v1/apps', 'POST', payload);
    await finishJob(jobId, 'succeeded', appState);
    await syncNovaAgentInventory();
    res.status(201).json({ ...appState, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Application deployment failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/applications/:id/redeploy', requireAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const jobId = await createJob('application.redeploy', req.session.userId, 'application', id, {});
  try {
    const appState = await novaAgentRequest(`/v1/apps/${encodeURIComponent(id)}/redeploy`, 'POST', {});
    await finishJob(jobId, 'succeeded', appState);
    await syncNovaAgentInventory();
    res.json({ ...appState, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Application redeploy failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/applications/:id/action', requireAuth, async (req, res) => {
  try {
    const appState = await novaAgentRequest(
      `/v1/apps/${encodeURIComponent(req.params.id)}/action`,
      'POST',
      { action: String(req.body?.action || '') },
    );
    await syncNovaAgentInventory();
    res.json(appState);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Application action failed' });
  }
});

app.get('/api/applications/:id/logs', requireAuth, async (req, res) => {
  try {
    res.json(await novaAgentRequest(`/v1/apps/${encodeURIComponent(req.params.id)}/logs`));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to load application logs' });
  }
});

app.get('/api/networking/vpcs', requireAuth, async (_req, res) => {
  try {
    res.json(await novaAgentRequest('/v1/networks'));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to load Nova networks' });
  }
});

app.post('/api/networking/vpcs', requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const cidr = String(req.body?.cidr || '').trim();
  const nat = req.body?.nat !== false;
  const jobId = await createJob('network.create', req.session.userId, 'network', null, { name, cidr, nat });
  try {
    const network = await novaAgentRequest('/v1/networks', 'POST', { name, cidr, nat });
    await finishJob(jobId, 'succeeded', network);
    await syncNovaAgentInventory();
    res.status(201).json({ ...network, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Network creation failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.delete('/api/networking/vpcs/:id', requireAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const jobId = await createJob('network.delete', req.session.userId, 'network', id, {});
  try {
    await novaAgentRequest(`/v1/networks/${encodeURIComponent(id)}`, 'DELETE');
    await finishJob(jobId, 'succeeded', {});
    await syncNovaAgentInventory();
    res.status(204).end();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Network deletion failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.get('/api/networking/vpcs/:id', requireAuth, async (req, res) => {
  try {
    res.json(await novaAgentRequest(`/v1/networks/${encodeURIComponent(req.params.id)}`));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to load Nova network' });
  }
});

app.post('/api/networking/vpcs/:id/allocations', requireAuth, async (req, res) => {
  try {
    const allocation = await novaAgentRequest(
      `/v1/networks/${encodeURIComponent(req.params.id)}/allocations`, 'POST', {
        ownerType: req.body?.ownerType, ownerId: req.body?.ownerId,
        label: req.body?.label, ip: req.body?.ip, mac: req.body?.mac,
      });
    await syncNovaAgentInventory();
    res.status(201).json(allocation);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'IP allocation failed' });
  }
});

app.delete('/api/networking/vpcs/:id/allocations/:ip', requireAuth, async (req, res) => {
  try {
    await novaAgentRequest(
      `/v1/networks/${encodeURIComponent(req.params.id)}/allocations/${encodeURIComponent(req.params.ip)}`,
      'DELETE');
    await syncNovaAgentInventory();
    res.status(204).end();
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'IP release failed' });
  }
});

app.put('/api/networking/vpcs/:id/firewall', requireAuth, async (req, res) => {
  const jobId = await createJob('network.firewall', req.session.userId, 'network', req.params.id, {
    ruleCount: Array.isArray(req.body?.rules) ? req.body.rules.length : 0,
  });
  try {
    const result = await novaAgentRequest(
      `/v1/networks/${encodeURIComponent(req.params.id)}/firewall`, 'PUT',
      { rules: req.body?.rules }, 60000);
    await finishJob(jobId, 'succeeded', result);
    await syncNovaAgentInventory();
    res.json({ ...result, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Firewall update failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.put('/api/networking/vpcs/:id/dhcp', requireAuth, async (req, res) => {
  const jobId = await createJob('network.dhcp', req.session.userId, 'network', req.params.id, {
    enabled: req.body?.enabled !== false,
  });
  try {
    const result = await novaAgentRequest(
      `/v1/networks/${encodeURIComponent(req.params.id)}/dhcp`, 'PUT',
      { enabled: req.body?.enabled, leaseSeconds: req.body?.leaseSeconds, dnsServers: req.body?.dnsServers },
      60000);
    await finishJob(jobId, 'succeeded', result);
    await syncNovaAgentInventory();
    res.json({ ...result, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'DHCP update failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.get('/api/networking/floating-ips', requireAuth, async (_req, res) => {
  try {
    res.json(await novaAgentRequest('/v1/floating-ips'));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to load floating IPs' });
  }
});

app.post('/api/networking/floating-ips', requireAuth, async (req, res) => {
  try {
    const item = await novaAgentRequest('/v1/floating-ips', 'POST', {
      poolCidr: req.body?.poolCidr, ip: req.body?.ip, label: req.body?.label,
    });
    await syncNovaAgentInventory();
    res.status(201).json(item);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Floating IP allocation failed' });
  }
});

app.post('/api/networking/floating-ips/:id/associate', requireAuth, async (req, res) => {
  try {
    const item = await novaAgentRequest(
      `/v1/floating-ips/${encodeURIComponent(req.params.id)}/associate`, 'POST',
      { networkId: req.body?.networkId, fixedIp: req.body?.fixedIp }, 60000);
    await syncNovaAgentInventory();
    res.json(item);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Floating IP association failed' });
  }
});

app.post('/api/networking/floating-ips/:id/disassociate', requireAuth, async (req, res) => {
  try {
    const item = await novaAgentRequest(
      `/v1/floating-ips/${encodeURIComponent(req.params.id)}/disassociate`, 'POST', {}, 60000);
    await syncNovaAgentInventory();
    res.json(item);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Floating IP disassociation failed' });
  }
});

app.delete('/api/networking/floating-ips/:id', requireAuth, async (req, res) => {
  try {
    await novaAgentRequest(`/v1/floating-ips/${encodeURIComponent(req.params.id)}`, 'DELETE');
    await syncNovaAgentInventory();
    res.status(204).end();
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Floating IP release failed' });
  }
});

app.get('/api/networking/load-balancers', requireAuth, async (_req, res) => {
  try {
    res.json(await novaAgentRequest('/v1/load-balancers'));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to load load balancers' });
  }
});

app.post('/api/networking/load-balancers', requireAuth, async (req, res) => {
  try {
    const item = await novaAgentRequest('/v1/load-balancers', 'POST', {
      networkId: req.body?.networkId, name: req.body?.name,
      listenerPort: req.body?.listenerPort, targets: req.body?.targets,
      healthCheck: req.body?.healthCheck, enabled: req.body?.enabled,
      algorithm: req.body?.algorithm,
    }, 60000);
    await syncNovaAgentInventory();
    res.status(201).json(item);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Load balancer creation failed' });
  }
});

app.put('/api/networking/load-balancers/:id', requireAuth, async (req, res) => {
  try {
    const item = await novaAgentRequest(
      `/v1/load-balancers/${encodeURIComponent(req.params.id)}`, 'PUT', {
        name: req.body?.name, listenerPort: req.body?.listenerPort,
        targets: req.body?.targets, healthCheck: req.body?.healthCheck,
        enabled: req.body?.enabled, algorithm: req.body?.algorithm,
      }, 60000);
    await syncNovaAgentInventory();
    res.json(item);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Load balancer update failed' });
  }
});

app.delete('/api/networking/load-balancers/:id', requireAuth, async (req, res) => {
  try {
    await novaAgentRequest(`/v1/load-balancers/${encodeURIComponent(req.params.id)}`, 'DELETE');
    await syncNovaAgentInventory();
    res.status(204).end();
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Load balancer deletion failed' });
  }
});

app.get('/api/storage/devices', requireAuth, async (_req, res) => {
  try {
    res.json(await novaAgentRequest('/v1/storage/devices'));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to discover host storage devices' });
  }
});

app.get('/api/storage/volumes', requireAuth, async (_req, res) => {
  try {
    res.json(await novaAgentRequest('/v1/volumes'));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : 'Unable to load Nova volumes' });
  }
});

app.post('/api/storage/volumes', requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const sizeGb = Number(req.body?.sizeGb || 20);
  const jobId = await createJob('storage.volume.create', req.session.userId, 'storage', null, { name, sizeGb });
  try {
    const volume = await novaAgentRequest('/v1/volumes', 'POST', { name, sizeGb });
    await finishJob(jobId, 'succeeded', volume);
    await syncNovaAgentInventory();
    res.status(201).json({ ...volume, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Volume creation failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.patch('/api/storage/volumes/:id', requireAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const sizeGb = Number(req.body?.sizeGb);
  const jobId = await createJob('storage.volume.resize', req.session.userId, 'storage', id, { sizeGb });
  try {
    const volume = await novaAgentRequest(`/v1/volumes/${encodeURIComponent(id)}`, 'PATCH', { sizeGb });
    await finishJob(jobId, 'succeeded', volume);
    await syncNovaAgentInventory();
    res.json({ ...volume, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Volume resize failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.delete('/api/storage/volumes/:id', requireAuth, async (req, res) => {
  const id = String(req.params.id || '');
  const jobId = await createJob('storage.volume.delete', req.session.userId, 'storage', id, {});
  try {
    await novaAgentRequest(`/v1/volumes/${encodeURIComponent(id)}`, 'DELETE');
    await finishJob(jobId, 'succeeded', {});
    await syncNovaAgentInventory();
    res.status(204).end();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Volume deletion failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/storage/volumes/:id/attach', requireAuth, async (req, res) => {
  const jobId = await createJob('storage.volume.attach', req.session.userId, 'storage', req.params.id, { vmId: req.body?.vmId });
  try {
    const result = await novaAgentRequest(
      `/v1/volumes/${encodeURIComponent(req.params.id)}/attach`, 'POST',
      { vmId: req.body?.vmId }, 60000);
    await finishJob(jobId, 'succeeded', result);
    await syncNovaAgentInventory();
    res.json({ ...result, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Volume attach failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.post('/api/storage/volumes/:id/detach', requireAuth, async (req, res) => {
  const jobId = await createJob('storage.volume.detach', req.session.userId, 'storage', req.params.id, {});
  try {
    const result = await novaAgentRequest(
      `/v1/volumes/${encodeURIComponent(req.params.id)}/detach`, 'POST', {}, 60000);
    await finishJob(jobId, 'succeeded', result);
    await syncNovaAgentInventory();
    res.json({ ...result, jobId });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Volume detach failed';
    await finishJob(jobId, 'failed', {}, message);
    res.status(502).json({ error: message, jobId });
  }
});

app.get('/api/vlan/matrix', requireAuth, async (_req, res) => {
  res.json({ totalVlans: 0, vlanRange: 'Not configured', fabric: 'Nova native networking', matrix: [] });
});

app.post('/api/vlan/verify', requireAuth, async (_req, res) => {
  res.status(409).json({ error: 'Nova VLAN isolation testing is not enabled yet' });
});

app.get('/api/compute/ssh-keys', requireAuth, async (_req, res) => {
  const result = await pool.query(
    `SELECT id, data, created_at FROM resources WHERE type = 'ssh-key' ORDER BY created_at DESC`
  );
  res.json(result.rows.map((row: any) => ({ id: row.id, ...row.data, created: row.data?.created || row.created_at })));
});

app.post('/api/compute/ssh-keys', requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const publicKey = String(req.body?.publicKey || '').trim();
  if (!name || !publicKey) return res.status(400).json({ error: 'Key name and public key are required' });
  if (!/^(ssh-ed25519|ssh-rsa)\s+[A-Za-z0-9+/=]+(?:\s+.*)?$/.test(publicKey)) return res.status(400).json({ error: 'Invalid OpenSSH public key' });
  const crypto = await import('crypto');
  const body = publicKey.split(/\s+/)[1];
  const fingerprint = `SHA256:${crypto.createHash('sha256').update(Buffer.from(body, 'base64')).digest('base64').replace(/=+$/, '')}`;
  const key = {
    name,
    publicKey,
    fingerprint,
    type: publicKey.startsWith('ssh-rsa') ? 'RSA-4096' : 'ED25519',
    created: new Date().toISOString(),
    lastUsed: 'Never',
  };
  const result = await pool.query(
    `INSERT INTO resources (type, provider, external_id, data) VALUES ('ssh-key', 'novacloud', $1, $2) RETURNING id`,
    [`ssh-key:${Date.now()}:${name}`, key],
  );
  res.status(201).json({ id: result.rows[0].id, ...key });
});

app.delete('/api/compute/ssh-keys/:id', requireAuth, async (req, res) => {
  const result = await pool.query(`DELETE FROM resources WHERE id = $1 AND type = 'ssh-key'`, [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: 'SSH key not found' });
  res.status(204).end();
});

app.get('/api/system/summary', requireAuth, async (_req, res) => {
  const rootFs = fs.statfsSync('/');
  const [resourceCount, userCount, activityCount] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS count FROM resources'),
    pool.query('SELECT COUNT(*)::int AS count FROM users WHERE active = TRUE'),
    pool.query('SELECT COUNT(*)::int AS count FROM activity_events'),
  ]);

  const totalMemoryBytes = os.totalmem();
  const freeMemoryBytes = os.freemem();
  const network = Object.entries(os.networkInterfaces())
    .flatMap(([name, addresses]) =>
      (addresses || [])
        .filter((address) => address.family === 'IPv4' && !address.internal)
        .map((address) => ({ name, address: address.address, cidr: address.cidr }))
    );

  res.json({
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    architecture: os.arch(),
    cpuModel: os.cpus()[0]?.model || 'Unknown',
    cpuCount: os.cpus().length,
    loadAverage: os.loadavg(),
    uptimeSeconds: os.uptime(),
    memory: {
      totalBytes: totalMemoryBytes,
      usedBytes: totalMemoryBytes - freeMemoryBytes,
      freeBytes: freeMemoryBytes,
      usedPercent: totalMemoryBytes > 0
        ? Number((((totalMemoryBytes - freeMemoryBytes) / totalMemoryBytes) * 100).toFixed(1))
        : 0,
    },
    disk: {
      totalBytes: rootFs.blocks * rootFs.bsize,
      freeBytes: rootFs.bavail * rootFs.bsize,
      usedBytes: (rootFs.blocks - rootFs.bfree) * rootFs.bsize,
    },
    database: {
      resources: resourceCount.rows[0]?.count || 0,
      activeUsers: userCount.rows[0]?.count || 0,
      activityEvents: activityCount.rows[0]?.count || 0,
    },
    network,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/dashboard', requireAuth, async (_req, res) => {
  try { await syncNovaAgentInventory(); } catch (error) { console.error('Nova Agent sync failed', error); }
  const [resources, activity] = await Promise.all([
    pool.query('SELECT id, type, data FROM resources ORDER BY updated_at DESC'),
    pool.query(`SELECT id, action, resource, status, actor AS "user", source_ip AS ip,
                       created_at AS timestamp FROM activity_events ORDER BY created_at DESC LIMIT 20`),
  ]);
  const byType = (type: string) => resources.rows.filter((row) => row.type === type).map((row) => ({ id: row.id, ...row.data }));
  res.json({
    vms: byType('vm'),
    applications: byType('application'),
    databases: byType('database'),
    storage: byType('storage'),
    notifications: byType('notification'),
    securityAlerts: byType('security_alert'),
    aiRecommendations: byType('ai_recommendation'),
    activities: activity.rows,
  });
});

app.get('/api/activity', requireAuth, async (req, res) => {
  const isAdmin = req.novaUser?.role === 'admin';
  const result = isAdmin
    ? await pool.query(
      `SELECT id, actor, action, resource, status, source_ip AS ip, created_at AS timestamp
         FROM activity_events ORDER BY created_at DESC LIMIT 250`)
    : await pool.query(
      `SELECT id, actor, action, resource, status, source_ip AS ip, created_at AS timestamp
         FROM activity_events WHERE actor = $1 ORDER BY created_at DESC LIMIT 250`,
      [String(req.session.userId)]);
  res.json(result.rows);
});

app.get('/api/iam/users', requireAuth, async (req, res) => {
  if (req.novaUser?.role === 'viewer') {
    return res.status(403).json({ error: 'Viewer access cannot list user accounts' });
  }
  const result = await pool.query(
    `SELECT id, email, display_name AS "displayName", role, active,
            created_at AS "createdAt", last_login_at AS "lastLoginAt"
       FROM users ORDER BY created_at ASC`
  );
  res.json(result.rows);
});

app.post('/api/iam/users', requireAdmin, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const displayName = String(req.body?.displayName || '').trim();
  const requestedRole = String(req.body?.role || 'operator');
  const role = ['admin', 'operator', 'viewer'].includes(requestedRole) ? requestedRole : 'operator';
  if (!displayName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'A valid display name and email are required' });
  }
  const tempPassword = crypto.randomBytes(18).toString('base64url');
  const passwordHash = await bcrypt.hash(tempPassword, 12);
  try {
    const result = await pool.query(
      `INSERT INTO users (email, display_name, password_hash, role, active, must_change_password)
       VALUES ($1, $2, $3, $4, TRUE, TRUE)
       RETURNING id, email, display_name AS "displayName", role, active,
                 created_at AS "createdAt", last_login_at AS "lastLoginAt"`,
      [email, displayName, passwordHash, role],
    );
    await pool.query(
      `INSERT INTO activity_events (actor, action, resource, status)
       VALUES ($1, 'iam.user.create', $2, 'SUCCESS')`,
      [String(req.session.userId || 'user'), result.rows[0].id],
    );
    res.status(201).json({ ...result.rows[0], temporaryPassword: tempPassword });
  } catch (error: any) {
    if (error?.code === '23505') return res.status(409).json({ error: 'A user with that email already exists' });
    console.error('IAM user create failed', error); res.status(500).json({ error: 'Unable to create user' });
  }
});

app.patch('/api/iam/users/:id', requireAdmin, async (req, res) => {
  const role = req.body?.role ? String(req.body.role) : undefined;
  const active = typeof req.body?.active === 'boolean' ? req.body.active : undefined;
  if (role && !['admin', 'operator', 'viewer'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
  const current = await pool.query('SELECT id, role, active FROM users WHERE id = $1', [req.params.id]);
  if (!current.rows[0]) return res.status(404).json({ error: 'User not found' });
  const nextRole = role || current.rows[0].role;
  const nextActive = active ?? current.rows[0].active;
  if (String(req.params.id) === String(req.session.userId) && (!nextActive || nextRole !== 'admin')) {
    return res.status(400).json({ error: 'You cannot deactivate or demote your own administrator account' });
  }
  if (current.rows[0].role === 'admin' && current.rows[0].active && (!nextActive || nextRole !== 'admin')) {
    const admins = await pool.query(
      `SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND active = TRUE`);
    if (admins.rows[0].n <= 1) {
      return res.status(400).json({ error: 'This is the last active administrator; promote another admin first' });
    }
  }
  const result = await pool.query(
    `UPDATE users SET role = $2, active = $3 WHERE id = $1
     RETURNING id, email, display_name AS "displayName", role, active,
               created_at AS "createdAt", last_login_at AS "lastLoginAt"`,
    [req.params.id, role || current.rows[0].role, active ?? current.rows[0].active],
  );
  invalidateSessionUser(String(req.params.id));
  res.json(result.rows[0]);
});

app.post('/api/security/remediate/:id', requireAdmin, async (req, res) => {
  const finding = await pool.query(
    `SELECT id, data FROM resources WHERE id = $1 AND type = 'security_alert' LIMIT 1`,
    [req.params.id],
  );
  if (!finding.rows[0]) return res.status(404).json({ error: 'Security finding not found' });
  res.status(409).json({ error: 'This finding does not have an automated Nova remediation handler. No changes were applied.' });
});

app.get('/api/resources', requireAuth, async (req, res) => {
  const type = typeof req.query.type === 'string' ? req.query.type : null;
  const result = type
    ? await pool.query('SELECT id, type, provider, external_id, data, created_at, updated_at FROM resources WHERE type = $1 ORDER BY updated_at DESC', [type])
    : await pool.query('SELECT id, type, provider, external_id, data, created_at, updated_at FROM resources ORDER BY updated_at DESC');
  res.json(result.rows);
});

app.post('/api/resources', requireAuth, async (req, res) => {
  const type = String(req.body?.type || '');
  const data = req.body?.data;
  if (!type || !data || typeof data !== 'object') {
    return res.status(400).json({ error: 'type and data are required' });
  }
  const result = await pool.query(
    'INSERT INTO resources (type, data) VALUES ($1, $2) RETURNING id, type, data, created_at, updated_at',
    [type, data],
  );
  res.status(201).json(result.rows[0]);
});

let aiClient: GoogleGenAI | null = null;
app.post('/api/ai/query', requireAuth, async (req, res) => {
  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'Prompt is required' });
  if (!process.env.GEMINI_API_KEY) {
    return res.status(503).json({ error: 'Nova AI is not configured on this installation' });
  }
  aiClient ||= new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  try {
    const response = await aiClient.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: `You are Nova AI, a cloud infrastructure assistant. Give precise, safe, actionable guidance. User request: ${prompt}`,
    });
    res.json({ source: 'gemini', response: response.text || 'No response returned', timestamp: new Date().toISOString() });
  } catch (error) {
    console.error('Gemini request failed', error);
    res.status(502).json({ error: 'Nova AI request failed' });
  }
});

// Generic last-resort error shape: readable sentence, no internals leaked,
// real error in server logs. Registered after all API routes.
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('request failed', error);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const noVncPath = '/usr/share/novnc';
    if (fs.existsSync(noVncPath)) app.use('/novnc', express.static(noVncPath));
    const distPath = path.join(process.cwd(), 'dist');
    app.use('/assets', express.static(path.join(distPath, 'assets'), {
      immutable: true,
      maxAge: '1y',
    }));
    app.use(express.static(distPath, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        }
      },
    }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => {
    try {
      const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (requestUrl.pathname !== '/api/compute/console-ws') {
        socket.destroy();
        return;
      }
      const vm = String(requestUrl.searchParams.get('vm') || '');
      const sig = String(requestUrl.searchParams.get('sig') || '');
      const expected = crypto
        .createHmac('sha256', String(process.env.SESSION_SECRET))
        .update(vm)
        .digest('hex');
      if (!vm || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
        socket.destroy();
        return;
      }

      const upstream = net.createConnection({ host: '127.0.0.1', port: 6080 }, () => {
        const headers = Object.entries(req.headers)
          .filter(([key]) => key.toLowerCase() !== 'host')
          .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value || ''}\r\n`)
          .join('');
        upstream.write(
          `${req.method || 'GET'} /websockify?token=${encodeURIComponent(vm)} HTTP/1.1\r\nHost: 127.0.0.1:6080\r\n${headers}\r\n`
        );
        if (head?.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    } catch {
      socket.destroy();
    }
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`Cyverax Nova listening on http://127.0.0.1:${port}`);
    if (novaAgentConfigured()) {
      syncNovaAgentInventory().catch((error) => console.error('Initial Nova Agent sync failed', error));
      setInterval(() => {
        syncNovaAgentInventory().catch((error) => console.error('Nova Agent sync failed', error));
      }, 5000);
    }
  });
}

startServer().catch((error) => {
  console.error(error);
  process.exit(1);
});
