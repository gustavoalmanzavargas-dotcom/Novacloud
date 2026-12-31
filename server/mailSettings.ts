// NovaCloud mail settings (SMTP GUI slice): outbound relay / smart-host
// configuration, branded auth-mail templates, and SMTP/IMAP
// auto-discovery for the NovaCloud infrastructure console.
//
// NovaCloud is the infrastructure layer; Nova Horizon is the separate
// suite entrance. Mail sent by this console is branded NovaCloud.
//
// Pure core (validation, templates, discovery shaping) is dependency-
// free and unit-tested; persistence is a singleton row in
// mail_settings. The smart-host password is write-only: stored as
// AES-GCM ciphertext (authCore enc:v1), never returned by any API.
import dns from 'node:dns';
import { decryptTotpSecret, encryptTotpSecret } from './authCore.ts';

export type MailMode = 'mx' | 'smarthost';
export type MailSecurity = 'starttls' | 'ssl' | 'none';
export type MailTemplateId = 'password_reset' | 'email_verify' | 'test';
export type MailState = 'not_configured' | 'configured_unverified' | 'verified' | 'failed';

export interface MailTemplate { subject: string; body: string }
export interface MailSettings {
  mode: MailMode;
  /** null = follow NOVAMAIL_RELAY env bootstrap. */
  relayEnabled: boolean | null;
  host: string;
  port: number;
  security: MailSecurity;
  username: string;
  passwordEnc: string;
  fromName: string;
  fromAddress: string;
  footer: string;
  templates: Record<MailTemplateId, MailTemplate>;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
  updatedAt: string | null;
}

export const MAIL_TEMPLATE_IDS: MailTemplateId[] = ['password_reset', 'email_verify', 'test'];

export function defaultMailTemplates(): Record<MailTemplateId, MailTemplate> {
  return {
    password_reset: {
      subject: 'Reset your NovaCloud password',
      body: 'Hello {{name}},\n\nUse this link to set a new password:\n{{link}}\n\n{{expiry}}\nIf you did not ask for this, you can ignore this message.',
    },
    email_verify: {
      subject: 'Verify your NovaCloud email',
      body: 'Hello {{name}},\n\nUse this link to verify your email:\n{{link}}\n\n{{expiry}}\nIf you did not ask for this, you can ignore this message.',
    },
    test: {
      subject: 'NovaCloud mail test',
      body: 'Hello {{name}},\n\nThis is a test message from your NovaCloud console. Outbound mail is configured and this message was accepted by the configured relay.',
    },
  };
}

/** Env bootstrap: existing installs keep working untouched until an
 *  admin saves GUI settings, which then win over the environment. */
export function mailSettingsFromEnv(env: Record<string, string | undefined>): MailSettings {
  const from = String(env.NOVA_AUTH_MAIL_FROM || '').trim();
  const host = String(env.NOVAMAIL_SMARTHOST_HOST || '').trim();
  const port = Number(env.NOVAMAIL_SMARTHOST_PORT || 587);
  const security = (['starttls', 'ssl', 'none'].includes(String(env.NOVAMAIL_SMARTHOST_SECURITY))
    ? env.NOVAMAIL_SMARTHOST_SECURITY : 'starttls') as MailSecurity;
  return {
    mode: host ? 'smarthost' : 'mx',
    relayEnabled: null,
    host,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 587,
    security,
    username: String(env.NOVAMAIL_SMARTHOST_USERNAME || '').trim(),
    passwordEnc: '',
    fromName: String(env.NOVA_AUTH_MAIL_FROM_NAME || 'NovaCloud').trim() || 'NovaCloud',
    fromAddress: from,
    footer: 'NovaCloud infrastructure console',
    templates: defaultMailTemplates(),
    lastTestAt: null, lastTestOk: null, lastTestError: null, updatedAt: null,
  };
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export const isEmailAddress = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 320 && EMAIL_RE.test(v.trim());

function cleanText(v: unknown, max: number): string {
  return String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

export interface MailSettingsInput {
  mode?: unknown; relayEnabled?: unknown; host?: unknown; port?: unknown;
  security?: unknown; username?: unknown; password?: unknown;
  clearPassword?: unknown; fromName?: unknown; fromAddress?: unknown;
  footer?: unknown; templates?: unknown;
}

/** Validate + normalize an admin save. Password is write-only: an
 *  empty password keeps the stored one; clearPassword removes it.
 *  Credentials are refused over a plaintext ('none') connection. */
export function validateMailSettings(
  input: MailSettingsInput, existing: MailSettings, sessionSecret: string,
): { ok: true; settings: MailSettings } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const mode = input.mode === 'smarthost' ? 'smarthost' : input.mode === 'mx' ? 'mx' : null;
  if (!mode) errors.push('mode must be mx or smarthost');
  const security = (['starttls', 'ssl', 'none'] as const)
    .includes(input.security as MailSecurity) ? input.security as MailSecurity : null;
  if (!security) errors.push('security must be starttls, ssl or none');
  const host = cleanText(input.host, 255).toLowerCase();
  const port = Number(input.port);
  const username = cleanText(input.username, 320);
  const fromName = cleanText(input.fromName, 120) || 'NovaCloud';
  const fromAddress = cleanText(input.fromAddress, 320).toLowerCase();
  const footer = String(input.footer ?? '').trim().slice(0, 500);
  if (mode === 'smarthost') {
    if (!host || /[\s<>@]/.test(host)) errors.push('smart-host host is required (hostname only)');
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('smart-host port must be 1-65535');
    if (username && security === 'none') {
      errors.push('refusing to send smart-host credentials over a plaintext connection; choose starttls or ssl');
    }
  }
  if (fromAddress && !isEmailAddress(fromAddress)) errors.push('from address must be a valid email address');
  const templates = defaultMailTemplates();
  const rawTemplates = (input.templates && typeof input.templates === 'object')
    ? input.templates as Record<string, unknown> : {};
  for (const id of MAIL_TEMPLATE_IDS) {
    const t = rawTemplates[id] as Record<string, unknown> | undefined;
    const subject = cleanText(t?.subject ?? existing.templates[id].subject, 200);
    const body = String(t?.body ?? existing.templates[id].body).slice(0, 8000);
    if (!subject) errors.push(`${id} template subject is required`);
    if (!body.trim()) errors.push(`${id} template body is required`);
    if ((id === 'password_reset' || id === 'email_verify') && !body.includes('{{link}}')) {
      errors.push(`${id} template body must contain {{link}}`);
    }
    templates[id] = { subject, body };
  }
  if (errors.length) return { ok: false, errors };
  let passwordEnc = existing.passwordEnc;
  if (input.clearPassword === true) passwordEnc = '';
  const password = typeof input.password === 'string' ? input.password : '';
  if (password) {
    if (!sessionSecret) return { ok: false, errors: ['SESSION_SECRET is required to store a smart-host password'] };
    passwordEnc = encryptTotpSecret(password, sessionSecret);
  }
  return {
    ok: true,
    settings: {
      mode: mode!, security: security!, host,
      port: Number.isInteger(port) && port > 0 ? port : 587,
      relayEnabled: typeof input.relayEnabled === 'boolean' ? input.relayEnabled : null,
      username, passwordEnc, fromName, fromAddress, footer, templates,
      // A config change invalidates any earlier verification.
      lastTestAt: null, lastTestOk: null, lastTestError: null,
      updatedAt: new Date().toISOString(),
    },
  };
}

export function mailSettingsState(s: MailSettings): MailState {
  if (!s.fromAddress) return 'not_configured';
  if (s.mode === 'smarthost' && !s.host) return 'not_configured';
  if (s.lastTestOk === true) return 'verified';
  if (s.lastTestOk === false) return 'failed';
  return 'configured_unverified';
}

export function effectiveRelayEnabled(s: MailSettings, env: Record<string, string | undefined>): boolean {
  return s.relayEnabled ?? env.NOVAMAIL_RELAY === '1';
}

/** API shape: never carries the password or its ciphertext. */
export function publicMailSettings(s: MailSettings, env: Record<string, string | undefined>) {
  const { passwordEnc, ...rest } = s;
  return {
    ...rest,
    passwordSet: Boolean(passwordEnc),
    state: mailSettingsState(s),
    relayEnabledEffective: effectiveRelayEnabled(s, env),
    appName: 'NovaCloud',
  };
}

export function smartHostPassword(s: MailSettings, sessionSecret: string): string {
  if (!s.passwordEnc || !sessionSecret) return '';
  return decryptTotpSecret(s.passwordEnc, sessionSecret) || '';
}

// ---------------------------------------------------------------- templates
export function escapeHtml(v: string): string {
  return v.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]!));
}

export interface MailVars { name?: string; link?: string; expiry?: string; appName?: string }

function fillVars(text: string, vars: MailVars): string {
  return text
    .replaceAll('{{name}}', vars.name || 'there')
    .replaceAll('{{link}}', vars.link || '')
    .replaceAll('{{expiry}}', vars.expiry || '')
    .replaceAll('{{appName}}', vars.appName || 'NovaCloud');
}

/** Branded NovaCloud rendering: plain text + HTML alternative.
 *  Variables are escaped in HTML; the link becomes a button plus a
 *  copyable URL. No suite (Nova Horizon) branding here. */
export function renderMailTemplate(
  template: MailTemplate, vars: MailVars, footer: string,
): { subject: string; text: string; html: string } {
  const subject = fillVars(template.subject, vars).replace(/[\r\n]+/g, ' ');
  const bodyText = fillVars(template.body, vars);
  const text = footer ? `${bodyText}\n\n--\n${footer}` : bodyText;
  const paragraphs = bodyText.split(/\n{2,}/).map((block) => {
    const lines = block.split('\n').map((line) => {
      const trimmed = line.trim();
      if (vars.link && trimmed === vars.link) return '';
      return escapeHtml(line);
    }).filter(Boolean);
    return lines.length ? `<p style="margin:0 0 16px;line-height:1.55">${lines.join('<br>')}</p>` : '';
  }).join('');
  const button = vars.link
    ? `<p style="margin:0 0 16px"><a href="${escapeHtml(vars.link)}" style="display:inline-block;background:#0891b2;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px">Open NovaCloud</a></p>`
      + `<p style="margin:0 0 16px;font-size:13px;color:#475569">Or copy this link:<br><a href="${escapeHtml(vars.link)}" style="color:#0891b2;word-break:break-all">${escapeHtml(vars.link)}</a></p>`
    : '';
  const html = '<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a">'
    + '<div style="max-width:560px;margin:24px auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px">'
    + '<div style="font-size:13px;font-weight:700;letter-spacing:2px;color:#0891b2;margin-bottom:18px">NOVACLOUD</div>'
    + paragraphs + button
    + (footer ? `<div style="border-top:1px solid #e2e8f0;padding-top:14px;font-size:12px;color:#64748b">${escapeHtml(footer)}</div>` : '')
    + '</div></body></html>';
  return { subject, text, html };
}

function headerSafe(v: string): string {
  return v.replace(/[\r\n]+/g, ' ').trim();
}

/** Multipart/alternative raw message for the outbound queue / relay. */
export function buildRawMail(input: {
  fromName: string; fromAddress: string; to: string;
  subject: string; text: string; html: string;
}): string {
  const boundary = `novacloud-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
  const from = input.fromName
    ? `${headerSafe(input.fromName)} <${headerSafe(input.fromAddress)}>`
    : headerSafe(input.fromAddress);
  return [
    `From: ${from}`,
    `To: ${headerSafe(input.to)}`,
    `Subject: ${headerSafe(input.subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    input.text,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    input.html,
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

// ---------------------------------------------------------------- discovery
export interface MailDiscoveryCandidate {
  protocol: 'smtp' | 'imap';
  host: string;
  port: number;
  security: MailSecurity;
  username: string;
  source: 'discovered' | 'provider-preset' | 'guessed';
  detail: string;
}

export interface DiscoveryDeps {
  resolveSrv?: (name: string) => Promise<{ name: string; port: number; priority: number }[]>;
  resolveMx?: (domain: string) => Promise<{ exchange: string; priority: number }[]>;
}

const PROVIDER_PRESETS: { match: RegExp; label: string; smtp: [string, number, MailSecurity]; imap: [string, number, MailSecurity] }[] = [
  { match: /(^|\.)google\.com$|googlemail\.com$|gmail\.com$/, label: 'Google Workspace / Gmail',
    smtp: ['smtp.gmail.com', 587, 'starttls'], imap: ['imap.gmail.com', 993, 'ssl'] },
  { match: /outlook\.com$|hotmail\.com$|protection\.outlook\.com$/, label: 'Microsoft 365 / Outlook',
    smtp: ['smtp.office365.com', 587, 'starttls'], imap: ['outlook.office365.com', 993, 'ssl'] },
  { match: /yahoo\.com$/, label: 'Yahoo Mail',
    smtp: ['smtp.mail.yahoo.com', 465, 'ssl'], imap: ['imap.mail.yahoo.com', 993, 'ssl'] },
  { match: /icloud\.com$|me\.com$|mac\.com$/, label: 'iCloud Mail',
    smtp: ['smtp.mail.me.com', 587, 'starttls'], imap: ['imap.mail.me.com', 993, 'ssl'] },
  { match: /zoho\.(com|eu|in)$/, label: 'Zoho Mail',
    smtp: ['smtp.zoho.com', 465, 'ssl'], imap: ['imap.zoho.com', 993, 'ssl'] },
  { match: /fastmail\.com$|messagingengine\.com$/, label: 'Fastmail',
    smtp: ['smtp.fastmail.com', 465, 'ssl'], imap: ['imap.fastmail.com', 993, 'ssl'] },
];

/** Smart SMTP/IMAP auto-discovery from an email address. Real DNS
 *  SRV/MX answers are labelled discovered; known providers are
 *  provider-preset; smtp./mail. hostnames are only ever guessed.
 *  Nothing here invents a host for an unknown provider as fact. */
export async function discoverMailSettings(
  email: string, deps: DiscoveryDeps = {},
): Promise<{ email: string; domain: string; candidates: MailDiscoveryCandidate[] }> {
  const clean = String(email || '').trim().toLowerCase();
  if (!isEmailAddress(clean)) throw new Error('Enter a valid email address to discover mail settings');
  const domain = clean.split('@')[1];
  const resolveSrv = deps.resolveSrv || ((n: string) => dns.promises.resolveSrv(n));
  const resolveMx = deps.resolveMx || ((d: string) => dns.promises.resolveMx(d));
  const candidates: MailDiscoveryCandidate[] = [];
  const seen = new Set<string>();
  const add = (c: MailDiscoveryCandidate) => {
    const key = `${c.protocol}:${c.host}:${c.port}`;
    if (!seen.has(key)) { seen.add(key); candidates.push(c); }
  };
  const srvLookups: [string, 'smtp' | 'imap', MailSecurity][] = [
    [`_submission._tcp.${domain}`, 'smtp', 'starttls'],
    [`_submissions._tcp.${domain}`, 'smtp', 'ssl'],
    [`_imaps._tcp.${domain}`, 'imap', 'ssl'],
    [`_imap._tcp.${domain}`, 'imap', 'starttls'],
  ];
  for (const [name, protocol, security] of srvLookups) {
    try {
      const records = (await resolveSrv(name)).sort((a, b) => a.priority - b.priority);
      for (const r of records.slice(0, 3)) {
        add({ protocol, host: r.name.replace(/\.$/, '').toLowerCase(), port: r.port,
          security, username: clean, source: 'discovered', detail: `DNS SRV ${name}` });
      }
    } catch { /* no SRV record: fall through to presets/guesses */ }
  }
  let mxHosts: string[] = [];
  try {
    mxHosts = (await resolveMx(domain)).sort((a, b) => a.priority - b.priority)
      .map((r) => r.exchange.replace(/\.$/, '').toLowerCase());
  } catch { /* no MX: presets by domain still apply */ }
  for (const preset of PROVIDER_PRESETS) {
    if (preset.match.test(domain) || mxHosts.some((h) => preset.match.test(h))) {
      add({ protocol: 'smtp', host: preset.smtp[0], port: preset.smtp[1], security: preset.smtp[2],
        username: clean, source: 'provider-preset', detail: preset.label });
      add({ protocol: 'imap', host: preset.imap[0], port: preset.imap[1], security: preset.imap[2],
        username: clean, source: 'provider-preset', detail: preset.label });
    }
  }
  if (!candidates.some((c) => c.protocol === 'smtp')) {
    add({ protocol: 'smtp', host: `smtp.${domain}`, port: 587, security: 'starttls',
      username: clean, source: 'guessed', detail: 'Common hostname guess — confirm with your mail provider' });
    add({ protocol: 'smtp', host: `mail.${domain}`, port: 587, security: 'starttls',
      username: clean, source: 'guessed', detail: 'Common hostname guess — confirm with your mail provider' });
  }
  if (!candidates.some((c) => c.protocol === 'imap')) {
    add({ protocol: 'imap', host: `imap.${domain}`, port: 993, security: 'ssl',
      username: clean, source: 'guessed', detail: 'Common hostname guess — confirm with your mail provider' });
    add({ protocol: 'imap', host: `mail.${domain}`, port: 993, security: 'ssl',
      username: clean, source: 'guessed', detail: 'Common hostname guess — confirm with your mail provider' });
  }
  return { email: clean, domain, candidates };
}

// --------------------------------------------------------------- persistence
export interface PoolLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export const MAIL_SETTINGS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS mail_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`;

let tableReady: Promise<void> | null = null;
export function ensureMailSettingsTable(pool: PoolLike): Promise<void> {
  if (!tableReady) {
    tableReady = pool.query(MAIL_SETTINGS_TABLE_SQL).then(() => undefined)
      .catch((e) => { tableReady = null; throw e; });
  }
  return tableReady;
}

function mergeSettings(base: MailSettings, stored: any): MailSettings {
  if (!stored || typeof stored !== 'object') return base;
  const templates = defaultMailTemplates();
  for (const id of MAIL_TEMPLATE_IDS) {
    if (stored.templates?.[id]?.subject && stored.templates?.[id]?.body) {
      templates[id] = { subject: String(stored.templates[id].subject), body: String(stored.templates[id].body) };
    }
  }
  return {
    ...base, ...stored, templates,
    passwordEnc: String(stored.passwordEnc || ''),
    relayEnabled: typeof stored.relayEnabled === 'boolean' ? stored.relayEnabled : null,
  };
}

export async function loadMailSettings(
  pool: PoolLike, env: Record<string, string | undefined>,
): Promise<MailSettings> {
  const base = mailSettingsFromEnv(env);
  try {
    await ensureMailSettingsTable(pool);
    const result = await pool.query('SELECT settings FROM mail_settings WHERE id = 1');
    return mergeSettings(base, result.rows[0]?.settings);
  } catch {
    return base; // DB hiccup: env bootstrap still describes delivery honestly
  }
}

export async function saveMailSettings(pool: PoolLike, settings: MailSettings): Promise<void> {
  await ensureMailSettingsTable(pool);
  await pool.query(
    `INSERT INTO mail_settings (id, settings, updated_at) VALUES (1, $1::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
    [JSON.stringify(settings)]);
}
