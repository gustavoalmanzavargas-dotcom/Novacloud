// NovaMail protocol servers: real SMTP receive + authenticated submission,
// IMAP4rev1 mailbox access, and an outbound MX relay queue, over the same
// PostgreSQL mailboxes/aliases/distribution lists the hybrid admin plane
// manages. Opt-in by port env (like the NovaGate LDAP server):
//   NOVAMAIL_SMTP_PORT        receive (local recipients only, no relay)
//   NOVAMAIL_SUBMISSION_PORT  submission (AUTH required, sender must own
//                             the MAIL FROM address; external mail queues)
//   NOVAMAIL_IMAP_PORT        IMAP (LOGIN with mailbox address + the
//                             directory user's password)
//   NOVAMAIL_POP3_PORT        POP3 INBOX access (USER/PASS, same login)
//   NOVAMAIL_POP3S_PORT       POP3 over implicit TLS (e.g. 995); requires
//                             the TLS PEM files below
//   NOVAMAIL_RELAY=1          run the outbound MX relay worker
//   NOVAMAIL_TLS_CERT_FILE / NOVAMAIL_TLS_KEY_FILE
//                             PEM files enabling STARTTLS on SMTP +
//                             submission + IMAP (AUTH/LOGIN then require
//                             TLS first). Without them the listeners are
//                             plain text and status says so plainly.
//   NOVAMAIL_SMTPS_PORT       submission over implicit TLS (e.g. 465);
//                             requires the TLS PEM files below
//   NOVAMAIL_IMAPS_PORT       IMAP over implicit TLS (e.g. 993);
//                             requires the TLS PEM files below
//   NOVAMAIL_INBOUND_AUTH=1   evaluate SPF + DKIM + DMARC on inbound
//                             receive mail and stamp Authentication-Results
//   NOVAMAIL_DMARC_ENFORCE=1  also enforce DMARC policy: p=reject mail is
//                             refused 550, p=quarantine lands in Junk
//   NOVAMAIL_DKIM_DOMAIN / NOVAMAIL_DKIM_SELECTOR /
//   NOVAMAIL_DKIM_PRIVATE_KEY_FILE
//                             DKIM rsa-sha256 signing for authenticated
//                             submission (and relay of queued mail) from
//                             that domain. The selector TXT record to
//                             publish is reported by the status API.
// Honest limits: no CalDAV/CardDAV/ActiveSync/MAPI/EWS, shared
// mailboxes without an owning user cannot log in, no IMAP IDLE. External
// delivery is queued, never faked as sent.
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  DEFAULT_FOLDERS, MailQuotaError, addressDomain, applyFlagChange, dkimAlreadySigned,
  dkimDnsRecord, dkimSign, dotStuff, dotUnstuff, imapEnvelope, imapInternalDate,
  imapQuote, normalizeAddress, normalizeFlags, normalizeFolderName, parseHeaders,
  parseSequenceSet, parseSmtpPath,
} from './novamailCore.ts';
import { evaluateInboundAuth, type MailAuthResolver } from './mailAuth.ts';
import { runRelayPass } from './novaAdapter.ts';
import {
  buildRawMail, discoverMailSettings, effectiveRelayEnabled, isEmailAddress,
  loadMailSettings, publicMailSettings, renderMailTemplate, saveMailSettings,
  smartHostPassword, validateMailSettings, type MailSecurity, type MailSettings,
  type MailTemplateId,
} from './mailSettings.ts';

export interface MailIdentity {
  mailboxId: string;
  address: string;
  userId: string | null;
  passwordHash: string;
}

export interface MailFolder {
  id: string;
  mailboxId: string;
  name: string;
  uidValidity: number;
  nextUid: number;
}

export interface MailMessage {
  uid: number;
  flags: string[];
  internalDate: Date;
  size: number;
  raw: Buffer;
  envelopeFrom: string;
}

export interface RecipientResolution {
  /** Local mailbox ids to deliver a copy to (lists/aliases expanded). */
  mailboxIds: string[];
  /** External addresses reached via distribution-list expansion. */
  external: string[];
  /** True when the domain is a local mail domain. */
  local: boolean;
}

export interface QueuedMail {
  id: string;
  envelopeFrom: string;
  recipient: string;
  raw: Buffer;
  status: string;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: Date;
  createdAt: Date;
}

export interface MailStore {
  authenticate(login: string): Promise<MailIdentity | null>;
  /** Addresses the identity may send as (mailbox + its aliases). */
  senderAddresses(mailboxId: string): Promise<string[]>;
  resolveRecipient(address: string): Promise<RecipientResolution>;
  deliver(mailboxId: string, raw: Buffer, envelopeFrom: string, folder?: string,
    flags?: string[], internalDate?: Date): Promise<{ uid: number }>;
  queueOutbound(envelopeFrom: string, recipient: string, raw: Buffer): Promise<string>;
  listFolders(mailboxId: string): Promise<MailFolder[]>;
  createFolder(mailboxId: string, name: string): Promise<MailFolder>;
  deleteFolder(mailboxId: string, name: string): Promise<boolean>;
  listMessages(mailboxId: string, folder: string): Promise<MailMessage[]>;
  setFlags(mailboxId: string, folder: string, uids: number[],
    mode: 'set' | 'add' | 'remove', flags: string[]): Promise<void>;
  expunge(mailboxId: string, folder: string): Promise<number[]>;
  /** Delete exactly these UIDs (POP3 UPDATE state); other \Deleted flags untouched. */
  deleteMessages(mailboxId: string, folder: string, uids: number[]): Promise<number>;
  copyMessages(mailboxId: string, fromFolder: string, uids: number[], toFolder: string): Promise<boolean>;
  dueQueue(limit: number): Promise<QueuedMail[]>;
  listQueue(limit: number): Promise<Omit<QueuedMail, 'raw'>[]>;
  updateQueue(id: string, patch: { status: string; attempts: number; lastError: string | null; nextAttemptAt: Date }): Promise<void>;
  retryQueue(id: string): Promise<boolean>;
  counts(): Promise<{ domains: number; mailboxes: number; lists: number; messages: number; queued: number }>;
}

type VerifyPassword = (password: string, hash: string) => Promise<boolean>;

const MAX_MESSAGE_BYTES = () => Number(process.env.NOVAMAIL_MAX_MESSAGE_BYTES || 25 * 1024 * 1024);
const HOSTNAME = () => process.env.NOVAMAIL_HOSTNAME || 'novamail.local';

export interface MailTlsOptions { key: string | Buffer; cert: string | Buffer; ca?: string | Buffer }
export interface MailDkimOptions { domain: string; selector: string; privateKeyPem: string }

export function loadMailTlsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  tls: MailTlsOptions | null; error: string | null;
} {
  const certFile = env.NOVAMAIL_TLS_CERT_FILE || '';
  const keyFile = env.NOVAMAIL_TLS_KEY_FILE || '';
  if (!certFile && !keyFile) return { tls: null, error: null };
  if (!certFile || !keyFile) {
    return { tls: null, error: 'Set both NOVAMAIL_TLS_CERT_FILE and NOVAMAIL_TLS_KEY_FILE' };
  }
  try {
    const options: MailTlsOptions = {
      cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile),
    };
    // Prove the pair loads now, not on the first STARTTLS handshake.
    tls.createSecureContext(options);
    return { tls: options, error: null };
  } catch (error) {
    return { tls: null, error: `TLS files did not load: ${(error as Error).message}` };
  }
}

export function loadMailDkimFromEnv(env: NodeJS.ProcessEnv = process.env): {
  dkim: MailDkimOptions | null; error: string | null;
} {
  const domain = (env.NOVAMAIL_DKIM_DOMAIN || '').trim().toLowerCase();
  const selector = (env.NOVAMAIL_DKIM_SELECTOR || '').trim().toLowerCase();
  const keyFile = env.NOVAMAIL_DKIM_PRIVATE_KEY_FILE || '';
  if (!domain && !selector && !keyFile) return { dkim: null, error: null };
  if (!domain || !selector || !keyFile) {
    return { dkim: null, error: 'Set NOVAMAIL_DKIM_DOMAIN, NOVAMAIL_DKIM_SELECTOR and NOVAMAIL_DKIM_PRIVATE_KEY_FILE together' };
  }
  try {
    const privateKeyPem = fs.readFileSync(keyFile, 'utf8');
    crypto.createPrivateKey(privateKeyPem);
    return { dkim: { domain, selector, privateKeyPem }, error: null };
  } catch (error) {
    return { dkim: null, error: `DKIM key did not load: ${(error as Error).message}` };
  }
}

function maybeDkimSign(raw: Buffer, envelopeFrom: string, dkim?: MailDkimOptions | null): Buffer {
  if (!dkim || !envelopeFrom) return raw;
  if (addressDomain(envelopeFrom) !== dkim.domain) return raw;
  if (dkimAlreadySigned(raw, dkim.domain, dkim.selector)) return raw;
  return dkimSign(raw, dkim);
}

// ---------------------------------------------------------------------------
// In-memory store: same semantics as the PostgreSQL store, used by tests so
// protocol behavior is proven over real sockets without a database.
// ---------------------------------------------------------------------------
export interface MemoryMailboxSeed {
  address: string;
  passwordHash: string;
  userId?: string;
  quotaMb?: number;
  aliases?: string[];
}

export function createMemoryMailStore(seed: {
  domains?: string[];
  mailboxes?: MemoryMailboxSeed[];
  lists?: { address: string; members: string[] }[];
} = {}): MailStore & { mailboxIdFor(address: string): string | undefined } {
  const domains = new Set((seed.domains || []).map((d) => d.toLowerCase()));
  const mailboxes = new Map<string, { id: string; address: string; passwordHash: string; userId: string | null; quotaMb: number; aliases: string[] }>();
  const byAddress = new Map<string, string>();
  for (const m of seed.mailboxes || []) {
    const id = crypto.randomUUID();
    const address = m.address.toLowerCase();
    mailboxes.set(id, {
      id, address, passwordHash: m.passwordHash, userId: m.userId || null,
      quotaMb: m.quotaMb ?? 51200, aliases: (m.aliases || []).map((a) => a.toLowerCase()),
    });
    byAddress.set(address, id);
    for (const alias of m.aliases || []) byAddress.set(alias.toLowerCase(), id);
    domains.add(addressDomain(address));
  }
  const lists = new Map<string, string[]>();
  for (const list of seed.lists || []) {
    lists.set(list.address.toLowerCase(), list.members.map((m) => m.toLowerCase()));
    domains.add(addressDomain(list.address.toLowerCase()));
  }
  const folders = new Map<string, MailFolder>(); // `${mailboxId}\n${name}`
  const messages = new Map<string, MailMessage[]>(); // folder key -> messages
  const queue: QueuedMail[] = [];

  const folderKey = (mailboxId: string, name: string) => `${mailboxId}\n${name}`;
  function ensureFolder(mailboxId: string, name: string): MailFolder {
    const key = folderKey(mailboxId, name);
    let folder = folders.get(key);
    if (!folder) {
      folder = {
        id: crypto.randomUUID(), mailboxId, name,
        uidValidity: Math.floor(Date.now() / 1000), nextUid: 1,
      };
      folders.set(key, folder);
      messages.set(key, []);
    }
    return folder;
  }
  function ensureDefaults(mailboxId: string): void {
    for (const name of DEFAULT_FOLDERS) ensureFolder(mailboxId, name);
  }
  function usage(mailboxId: string): number {
    let total = 0;
    for (const [key, list] of messages) {
      if (key.startsWith(`${mailboxId}\n`)) total += list.reduce((sum, m) => sum + m.size, 0);
    }
    return total;
  }

  const store: MailStore & { mailboxIdFor(address: string): string | undefined } = {
    mailboxIdFor: (address) => byAddress.get(address.toLowerCase()),
    async authenticate(login) {
      const id = byAddress.get(login.trim().toLowerCase());
      if (!id) return null;
      const box = mailboxes.get(id)!;
      return { mailboxId: id, address: box.address, userId: box.userId, passwordHash: box.passwordHash };
    },
    async senderAddresses(mailboxId) {
      const box = mailboxes.get(mailboxId);
      return box ? [box.address, ...box.aliases] : [];
    },
    async resolveRecipient(address) {
      const target = address.toLowerCase();
      const mailboxIds = new Set<string>();
      const external = new Set<string>();
      const seenLists = new Set<string>();
      const expand = (addr: string): void => {
        const boxId = byAddress.get(addr);
        if (boxId) { mailboxIds.add(boxId); return; }
        const members = lists.get(addr);
        if (members) {
          if (seenLists.has(addr)) return; // list loop guard
          seenLists.add(addr);
          for (const member of members) expand(member);
          return;
        }
        if (!domains.has(addressDomain(addr))) external.add(addr);
      };
      expand(target);
      return { mailboxIds: [...mailboxIds], external: [...external], local: domains.has(addressDomain(target)) };
    },
    async deliver(mailboxId, raw, envelopeFrom, folderName = 'INBOX', flags = [], internalDate = new Date()) {
      const box = mailboxes.get(mailboxId);
      if (!box) throw new Error('mailbox not found');
      if (box.quotaMb > 0 && usage(mailboxId) + raw.length > box.quotaMb * 1024 * 1024) {
        throw new MailQuotaError(box.address);
      }
      ensureDefaults(mailboxId);
      const folder = ensureFolder(mailboxId, folderName);
      const uid = folder.nextUid;
      folder.nextUid += 1;
      messages.get(folderKey(mailboxId, folderName))!.push({
        uid, flags: normalizeFlags(flags), internalDate, size: raw.length,
        raw: Buffer.from(raw), envelopeFrom,
      });
      return { uid };
    },
    async queueOutbound(envelopeFrom, recipient, raw) {
      const id = crypto.randomUUID();
      queue.push({
        id, envelopeFrom, recipient, raw: Buffer.from(raw), status: 'queued',
        attempts: 0, lastError: null, nextAttemptAt: new Date(), createdAt: new Date(),
      });
      return id;
    },
    async listFolders(mailboxId) {
      ensureDefaults(mailboxId);
      return [...folders.values()].filter((f) => f.mailboxId === mailboxId)
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async createFolder(mailboxId, name) {
      ensureDefaults(mailboxId);
      if (folders.has(folderKey(mailboxId, name))) throw new Error('folder exists');
      return ensureFolder(mailboxId, name);
    },
    async deleteFolder(mailboxId, name) {
      if ((DEFAULT_FOLDERS as readonly string[]).includes(name)) return false;
      const key = folderKey(mailboxId, name);
      messages.delete(key);
      return folders.delete(key);
    },
    async listMessages(mailboxId, folderName) {
      ensureDefaults(mailboxId);
      if (!folders.has(folderKey(mailboxId, folderName))) throw new Error('folder not found');
      return [...(messages.get(folderKey(mailboxId, folderName)) || [])]
        .sort((a, b) => a.uid - b.uid);
    },
    async setFlags(mailboxId, folderName, uids, mode, flags) {
      for (const message of messages.get(folderKey(mailboxId, folderName)) || []) {
        if (uids.includes(message.uid)) message.flags = applyFlagChange(message.flags, mode, normalizeFlags(flags));
      }
    },
    async expunge(mailboxId, folderName) {
      const key = folderKey(mailboxId, folderName);
      const list = messages.get(key) || [];
      const removedPositions: number[] = [];
      const kept: MailMessage[] = [];
      list.forEach((message, index) => {
        if (message.flags.includes('\\Deleted')) removedPositions.push(index + 1);
        else kept.push(message);
      });
      messages.set(key, kept);
      return removedPositions;
    },
    async deleteMessages(mailboxId, folderName, uids) {
      const key = folderKey(mailboxId, folderName);
      const list = messages.get(key) || [];
      const kept = list.filter((m) => !uids.includes(m.uid));
      messages.set(key, kept);
      return list.length - kept.length;
    },
    async copyMessages(mailboxId, fromFolder, uids, toFolder) {
      if (!folders.has(folderKey(mailboxId, toFolder))) return false;
      const source = messages.get(folderKey(mailboxId, fromFolder)) || [];
      for (const message of source.filter((m) => uids.includes(m.uid))) {
        await store.deliver(mailboxId, message.raw, message.envelopeFrom, toFolder,
          message.flags, message.internalDate);
      }
      return true;
    },
    async dueQueue(limit) {
      const now = Date.now();
      return queue.filter((item) => item.status === 'queued' && item.nextAttemptAt.getTime() <= now)
        .slice(0, limit);
    },
    async listQueue(limit) {
      return queue.slice(-limit).reverse().map(({ raw: _raw, ...rest }) => rest);
    },
    async updateQueue(id, patch) {
      const item = queue.find((entry) => entry.id === id);
      if (item) Object.assign(item, patch);
    },
    async retryQueue(id) {
      const item = queue.find((entry) => entry.id === id);
      if (!item) return false;
      item.status = 'queued';
      item.nextAttemptAt = new Date();
      return true;
    },
    async counts() {
      let messageCount = 0;
      for (const list of messages.values()) messageCount += list.length;
      return {
        domains: domains.size, mailboxes: mailboxes.size, lists: lists.size,
        messages: messageCount, queued: queue.filter((item) => item.status === 'queued').length,
      };
    },
  };
  return store;
}

// ---------------------------------------------------------------------------
// PostgreSQL store over mail_domains / mailboxes / mail_aliases /
// distribution_lists (admin plane) + mail_folders / mail_messages /
// mail_outbound_queue (this data plane).
// ---------------------------------------------------------------------------
type PoolLike = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export function createPgMailStore(pool: PoolLike): MailStore {
  const q = (text: string, params?: unknown[]) => pool.query(text, params);

  async function ensureFolder(mailboxId: string, name: string): Promise<MailFolder> {
    const inserted = await q(
      `INSERT INTO mail_folders (mailbox_id, name, uid_validity)
       VALUES ($1, $2, $3)
       ON CONFLICT (mailbox_id, name) DO UPDATE SET name = EXCLUDED.name
       RETURNING id, mailbox_id, name, uid_validity, next_uid`,
      [mailboxId, name, Math.floor(Date.now() / 1000)]);
    const row = inserted.rows[0];
    return {
      id: row.id, mailboxId: row.mailbox_id, name: row.name,
      uidValidity: Number(row.uid_validity), nextUid: Number(row.next_uid),
    };
  }
  async function ensureDefaults(mailboxId: string): Promise<void> {
    for (const name of DEFAULT_FOLDERS) await ensureFolder(mailboxId, name);
  }
  async function folderRow(mailboxId: string, name: string): Promise<any | null> {
    const r = await q('SELECT * FROM mail_folders WHERE mailbox_id = $1 AND name = $2', [mailboxId, name]);
    return r.rows[0] || null;
  }

  const store: MailStore = {
    async authenticate(login) {
      const name = login.trim().toLowerCase();
      const r = await q(
        `SELECT m.id AS mailbox_id, m.address, m.user_id, u.password_hash
           FROM mailboxes m JOIN users u ON u.id = m.user_id
          WHERE u.active = TRUE AND (
            lower(m.address) = $1 OR lower(u.email) = $1 OR lower(u.upn) = $1
            OR EXISTS (SELECT 1 FROM mail_aliases a
                        WHERE a.mailbox_id = m.id AND lower(a.alias) = $1))
          ORDER BY (lower(m.address) = $1) DESC LIMIT 1`, [name]);
      const row = r.rows[0];
      if (!row) return null;
      return {
        mailboxId: row.mailbox_id, address: row.address,
        userId: row.user_id, passwordHash: row.password_hash,
      };
    },
    async senderAddresses(mailboxId) {
      const r = await q(
        `SELECT address FROM mailboxes WHERE id = $1
         UNION SELECT alias FROM mail_aliases WHERE mailbox_id = $1`, [mailboxId]);
      return r.rows.map((row) => String(row.address).toLowerCase());
    },
    async resolveRecipient(address) {
      const target = address.toLowerCase();
      const mailboxIds = new Set<string>();
      const external = new Set<string>();
      const seenLists = new Set<string>();
      const expand = async (addr: string): Promise<void> => {
        const box = await q(
          `SELECT m.id FROM mailboxes m WHERE lower(m.address) = $1
           UNION SELECT a.mailbox_id FROM mail_aliases a WHERE lower(a.alias) = $1
           LIMIT 1`, [addr]);
        if (box.rows[0]) { mailboxIds.add(box.rows[0].id); return; }
        const list = await q(
          'SELECT id FROM distribution_lists WHERE lower(address) = $1 LIMIT 1', [addr]);
        if (list.rows[0]) {
          if (seenLists.has(addr)) return;
          seenLists.add(addr);
          const members = await q(
            'SELECT member_address FROM distribution_members WHERE list_id = $1', [list.rows[0].id]);
          for (const member of members.rows) {
            const memberAddress = normalizeAddress(String(member.member_address));
            if (memberAddress) await expand(memberAddress);
          }
          return;
        }
        const local = await q(
          `SELECT 1 FROM mail_domains WHERE lower(domain) = $1
           UNION SELECT 1 FROM mailboxes WHERE lower(split_part(address, '@', 2)) = $1
           UNION SELECT 1 FROM distribution_lists WHERE lower(split_part(address, '@', 2)) = $1
           LIMIT 1`, [addressDomain(addr)]);
        if (!local.rows[0]) external.add(addr);
      };
      await expand(target);
      const localDomain = await q(
        `SELECT 1 FROM mail_domains WHERE lower(domain) = $1
         UNION SELECT 1 FROM mailboxes WHERE lower(split_part(address, '@', 2)) = $1
         UNION SELECT 1 FROM distribution_lists WHERE lower(split_part(address, '@', 2)) = $1
         LIMIT 1`, [addressDomain(target)]);
      return {
        mailboxIds: [...mailboxIds], external: [...external],
        local: Boolean(localDomain.rows[0]),
      };
    },
    async deliver(mailboxId, raw, envelopeFrom, folderName = 'INBOX', flags = [], internalDate = new Date()) {
      const box = await q('SELECT address, quota_mb FROM mailboxes WHERE id = $1', [mailboxId]);
      if (!box.rows[0]) throw new Error('mailbox not found');
      const quotaMb = Number(box.rows[0].quota_mb);
      if (quotaMb > 0) {
        const used = await q(
          'SELECT COALESCE(SUM(size_bytes), 0)::bigint AS bytes FROM mail_messages WHERE mailbox_id = $1',
          [mailboxId]);
        if (Number(used.rows[0].bytes) + raw.length > quotaMb * 1024 * 1024) {
          throw new MailQuotaError(box.rows[0].address);
        }
      }
      await ensureDefaults(mailboxId);
      const folder = await ensureFolder(mailboxId, folderName);
      const allocated = await q(
        'UPDATE mail_folders SET next_uid = next_uid + 1 WHERE id = $1 RETURNING next_uid - 1 AS uid',
        [folder.id]);
      const uid = Number(allocated.rows[0].uid);
      const parsed = parseHeaders(raw);
      await q(
        `INSERT INTO mail_messages
           (mailbox_id, folder_id, uid, message_id, envelope_from, subject,
            raw, size_bytes, flags, internal_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [mailboxId, folder.id, uid, parsed.messageId || null, envelopeFrom,
         parsed.subject || null, raw, raw.length, normalizeFlags(flags), internalDate]);
      return { uid };
    },
    async queueOutbound(envelopeFrom, recipient, raw) {
      const r = await q(
        `INSERT INTO mail_outbound_queue (envelope_from, recipient, raw)
         VALUES ($1, $2, $3) RETURNING id`, [envelopeFrom, recipient, raw]);
      return r.rows[0].id;
    },
    async listFolders(mailboxId) {
      await ensureDefaults(mailboxId);
      const r = await q(
        'SELECT * FROM mail_folders WHERE mailbox_id = $1 ORDER BY name', [mailboxId]);
      return r.rows.map((row) => ({
        id: row.id, mailboxId: row.mailbox_id, name: row.name,
        uidValidity: Number(row.uid_validity), nextUid: Number(row.next_uid),
      }));
    },
    async createFolder(mailboxId, name) {
      await ensureDefaults(mailboxId);
      if (await folderRow(mailboxId, name)) throw new Error('folder exists');
      return ensureFolder(mailboxId, name);
    },
    async deleteFolder(mailboxId, name) {
      if ((DEFAULT_FOLDERS as readonly string[]).includes(name)) return false;
      const r = await q(
        'DELETE FROM mail_folders WHERE mailbox_id = $1 AND name = $2 RETURNING id',
        [mailboxId, name]);
      return Boolean(r.rows[0]);
    },
    async listMessages(mailboxId, folderName) {
      await ensureDefaults(mailboxId);
      const folder = await folderRow(mailboxId, folderName);
      if (!folder) throw new Error('folder not found');
      const r = await q(
        `SELECT uid, flags, internal_date, size_bytes, raw, envelope_from
           FROM mail_messages WHERE folder_id = $1 ORDER BY uid`, [folder.id]);
      return r.rows.map((row) => ({
        uid: Number(row.uid), flags: row.flags || [],
        internalDate: new Date(row.internal_date), size: Number(row.size_bytes),
        raw: Buffer.isBuffer(row.raw) ? row.raw : Buffer.from(row.raw),
        envelopeFrom: row.envelope_from || '',
      }));
    },
    async setFlags(mailboxId, folderName, uids, mode, flags) {
      const folder = await folderRow(mailboxId, folderName);
      if (!folder || !uids.length) return;
      const clean = normalizeFlags(flags);
      if (mode === 'set') {
        await q('UPDATE mail_messages SET flags = $3 WHERE folder_id = $1 AND uid = ANY($2::bigint[])',
          [folder.id, uids, clean]);
      } else if (mode === 'add') {
        await q(
          `UPDATE mail_messages
              SET flags = (SELECT ARRAY(SELECT DISTINCT unnest(flags || $3::text[])))
            WHERE folder_id = $1 AND uid = ANY($2::bigint[])`,
          [folder.id, uids, clean]);
      } else {
        await q(
          `UPDATE mail_messages
              SET flags = (SELECT COALESCE(ARRAY(SELECT unnest(flags) EXCEPT SELECT unnest($3::text[])), '{}'))
            WHERE folder_id = $1 AND uid = ANY($2::bigint[])`,
          [folder.id, uids, clean]);
      }
    },
    async expunge(mailboxId, folderName) {
      const before = await store.listMessages(mailboxId, folderName);
      const removed = before
        .map((message, index) => (message.flags.includes('\\Deleted') ? index + 1 : 0))
        .filter(Boolean);
      const folder = await folderRow(mailboxId, folderName);
      if (folder) {
        await q(`DELETE FROM mail_messages WHERE folder_id = $1 AND flags @> ARRAY['\\Deleted']`,
          [folder.id]);
      }
      return removed;
    },
    async deleteMessages(mailboxId, folderName, uids) {
      const folder = await folderRow(mailboxId, folderName);
      if (!folder || !uids.length) return 0;
      const r = await q(
        'DELETE FROM mail_messages WHERE folder_id = $1 AND uid = ANY($2::bigint[]) RETURNING uid',
        [folder.id, uids]);
      return r.rows.length;
    },
    async copyMessages(mailboxId, fromFolder, uids, toFolder) {
      if (!(await folderRow(mailboxId, toFolder))) return false;
      const source = await store.listMessages(mailboxId, fromFolder);
      for (const message of source.filter((m) => uids.includes(m.uid))) {
        await store.deliver(mailboxId, message.raw, message.envelopeFrom, toFolder,
          message.flags, message.internalDate);
      }
      return true;
    },
    async dueQueue(limit) {
      const r = await q(
        `SELECT * FROM mail_outbound_queue
          WHERE status = 'queued' AND next_attempt_at <= NOW()
          ORDER BY created_at LIMIT $1`, [limit]);
      return r.rows.map((row) => ({
        id: row.id, envelopeFrom: row.envelope_from, recipient: row.recipient,
        raw: Buffer.isBuffer(row.raw) ? row.raw : Buffer.from(row.raw),
        status: row.status, attempts: Number(row.attempts),
        lastError: row.last_error, nextAttemptAt: new Date(row.next_attempt_at),
        createdAt: new Date(row.created_at),
      }));
    },
    async listQueue(limit) {
      const r = await q(
        `SELECT id, envelope_from, recipient, status, attempts, last_error,
                next_attempt_at, created_at
           FROM mail_outbound_queue ORDER BY created_at DESC LIMIT $1`, [limit]);
      return r.rows.map((row) => ({
        id: row.id, envelopeFrom: row.envelope_from, recipient: row.recipient,
        status: row.status, attempts: Number(row.attempts),
        lastError: row.last_error, nextAttemptAt: new Date(row.next_attempt_at),
        createdAt: new Date(row.created_at),
      }));
    },
    async updateQueue(id, patch) {
      await q(
        `UPDATE mail_outbound_queue
            SET status = $2, attempts = $3, last_error = $4,
                next_attempt_at = $5, updated_at = NOW()
          WHERE id = $1`,
        [id, patch.status, patch.attempts, patch.lastError, patch.nextAttemptAt]);
    },
    async retryQueue(id) {
      const r = await q(
        `UPDATE mail_outbound_queue SET status = 'queued', next_attempt_at = NOW(), updated_at = NOW()
          WHERE id = $1 RETURNING id`, [id]);
      return Boolean(r.rows[0]);
    },
    async counts() {
      const r = await q(`
        SELECT (SELECT COUNT(*)::int FROM mail_domains) AS domains,
               (SELECT COUNT(*)::int FROM mailboxes) AS mailboxes,
               (SELECT COUNT(*)::int FROM distribution_lists) AS lists,
               (SELECT COUNT(*)::int FROM mail_messages) AS messages,
               (SELECT COUNT(*)::int FROM mail_outbound_queue WHERE status = 'queued') AS queued`);
      return r.rows[0];
    },
  };
  return store;
}

// ---------------------------------------------------------------------------
// SMTP server (receive or submission mode).
// ---------------------------------------------------------------------------
export interface MailServerHandle {
  server: net.Server;
  port: number;
  listening: boolean;
  close(): Promise<void>;
}

function listenHandle(server: net.Server, port: number): MailServerHandle {
  const handle: MailServerHandle = {
    server, port, listening: false,
    close: () => new Promise((resolve) => {
      (server as any).closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
  server.on('listening', () => {
    handle.listening = true;
    const address = server.address();
    if (address && typeof address === 'object') handle.port = address.port;
  });
  server.on('error', (error) => {
    handle.listening = false;
    console.error(`[novamail] listener on ${port} failed:`, error.message);
  });
  if (port > 0) server.listen(port);
  return handle;
}

/** Start listening on an ephemeral port (tests / proof) and await readiness. */
export async function listenEphemeral(handle: MailServerHandle): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    handle.server.once('error', reject);
    handle.server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = handle.server.address();
  handle.port = address && typeof address === 'object' ? address.port : 0;
  handle.listening = true;
  return handle.port;
}

export function startSmtpServer(options: {
  store: MailStore;
  verifyPassword: VerifyPassword;
  port: number;
  /** Submission mode: AUTH required, sender ownership enforced, relay queued. */
  submission: boolean;
  /** When set, STARTTLS is advertised; submission AUTH then requires TLS. */
  tls?: MailTlsOptions | null;
  /** When set, authenticated mail from the DKIM domain is signed. */
  dkim?: MailDkimOptions | null;
  /** Implicit TLS from the first byte (SMTPS 465); requires tls options. */
  implicitTls?: boolean;
  /** Receive mode only: SPF/DKIM/DMARC evaluation + Authentication-Results.
   *  enforce=true refuses DMARC p=reject mail and files p=quarantine in Junk. */
  inboundAuth?: { enforce?: boolean; resolver?: MailAuthResolver } | null;
}): MailServerHandle {
  const { store, verifyPassword, submission } = options;
  const tlsOptions = options.tls || null;
  const dkim = options.dkim || null;
  let connections = 0;
  const server = net.createServer((socket) => {
    if (connections >= 100) { socket.end('421 Too many connections\r\n'); return; }
    connections += 1;
    socket.on('close', () => { connections -= 1; });
    socket.setTimeout(120_000, () => socket.destroy());

    const implicitTls = Boolean(options.implicitTls && tlsOptions);
    let stream: net.Socket = socket;
    let secure = implicitTls;
    let buffer = '';
    let greeted = false;
    let heloDomain = '';
    let identity: MailIdentity | null = null;
    let sender: string | null = null;
    let recipients: { address: string; resolution: RecipientResolution }[] = [];
    let inData = false;
    let dataLines: string[] = [];
    let dataBytes = 0;
    let authStage: 'plain' | 'login-user' | 'login-pass' | null = null;
    let authUser = '';
    let busy = Promise.resolve();

    const send = (line: string) => stream.write(`${line}\r\n`);
    const resetTransaction = () => { sender = null; recipients = []; };
    if (implicitTls) {
      const secureSocket = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext(tlsOptions!),
      });
      secureSocket.on('error', () => socket.destroy());
      stream = secureSocket as unknown as net.Socket;
    }
    send(`220 ${HOSTNAME()} NovaMail ${submission ? 'submission' : 'SMTP'} ready`);

    async function finishData(): Promise<void> {
      const rawText = dotUnstuff(dataLines.join('\r\n'));
      dataLines = [];
      inData = false;
      if (dataBytes > MAX_MESSAGE_BYTES()) {
        send('552 Message exceeds maximum size');
        resetTransaction();
        return;
      }
      const received = `Received: from ${socket.remoteAddress || 'unknown'} by ${HOSTNAME()} ` +
        `with ${submission ? 'ESMTPSA' : secure ? 'ESMTPS' : 'ESMTP'} id ${crypto.randomUUID()}; ${new Date().toUTCString()}\r\n`;
      let authHeader = '';
      let deliverFolder: string | undefined;
      if (!submission && options.inboundAuth) {
        try {
          const verdict = await evaluateInboundAuth({
            raw: Buffer.from(rawText, 'latin1'),
            ip: socket.remoteAddress || '',
            mailFrom: sender || '',
            heloDomain,
            hostname: HOSTNAME(),
            resolver: options.inboundAuth.resolver,
          });
          authHeader = verdict.header;
          if (options.inboundAuth.enforce && verdict.dmarc.result === 'fail') {
            if (verdict.dmarc.disposition === 'reject') {
              send(`550 5.7.1 DMARC policy reject for ${verdict.dmarc.fromDomain}`);
              resetTransaction();
              return;
            }
            if (verdict.dmarc.disposition === 'quarantine') deliverFolder = 'Junk';
          }
        } catch (error) {
          // Evaluation failure never silently passes as authenticated:
          // stamp temperror and deliver (enforcement needs a real verdict).
          console.error('[novamail] inbound auth evaluation failed:', (error as Error).message);
          authHeader = `Authentication-Results: ${HOSTNAME()}; dmarc=temperror\r\n`;
        }
      }
      let raw: Buffer = Buffer.from(authHeader + received + (rawText.endsWith('\r\n') ? rawText : `${rawText}\r\n`), 'latin1');
      // DKIM-sign only authenticated submission mail from our domain —
      // never inbound receive traffic, whose sender can be spoofed.
      if (submission && identity) {
        try {
          raw = maybeDkimSign(raw, sender || '', dkim);
        } catch (error) {
          console.error('[novamail] DKIM signing failed:', (error as Error).message);
          send('451 DKIM signing failed, try again later');
          resetTransaction();
          return;
        }
      }
      const mailboxIds = new Set<string>();
      const external = new Set<string>();
      for (const recipient of recipients) {
        for (const id of recipient.resolution.mailboxIds) mailboxIds.add(id);
        for (const addr of recipient.resolution.external) external.add(addr);
        if (!recipient.resolution.local && !recipient.resolution.mailboxIds.length) {
          external.add(recipient.address);
        }
      }
      try {
        for (const mailboxId of mailboxIds) {
          await store.deliver(mailboxId, raw, sender || '', deliverFolder);
        }
        for (const addr of external) {
          await store.queueOutbound(sender || '', addr, raw);
        }
      } catch (error) {
        if (error instanceof MailQuotaError) send(`552 ${error.message}`);
        else send('451 Local delivery failed, try again later');
        resetTransaction();
        return;
      }
      // Authenticated sender keeps a real copy in Sent.
      if (submission && identity) {
        await store.deliver(identity.mailboxId, raw, sender || '', 'Sent', ['\\Seen'])
          .catch(() => undefined);
      }
      send(`250 OK queued/delivered for ${recipients.length} recipient(s)`);
      resetTransaction();
    }

    async function handleLine(line: string): Promise<void> {
      if (inData) {
        if (line === '.') { await finishData(); return; }
        dataBytes += line.length + 2;
        if (dataBytes <= MAX_MESSAGE_BYTES() + 65536) dataLines.push(line);
        return;
      }
      if (authStage) {
        const decoded = Buffer.from(line.trim(), 'base64').toString('utf8');
        if (authStage === 'plain') {
          authStage = null;
          const parts = decoded.split('\0');
          const user = parts.length === 3 ? parts[1] : '';
          const password = parts.length === 3 ? parts[2] : '';
          await tryAuth(user, password);
          return;
        }
        if (authStage === 'login-user') {
          authUser = decoded;
          authStage = 'login-pass';
          send('334 UGFzc3dvcmQ6'); // "Password:"
          return;
        }
        authStage = null;
        await tryAuth(authUser, decoded);
        return;
      }

      const space = line.indexOf(' ');
      const verb = (space < 0 ? line : line.slice(0, space)).toUpperCase();
      const rest = space < 0 ? '' : line.slice(space + 1);
      switch (verb) {
        case 'EHLO':
        case 'HELO': {
          greeted = true;
          heloDomain = rest.trim().split(/\s+/)[0]?.toLowerCase() || '';
          if (verb === 'HELO') { send(`250 ${HOSTNAME()}`); break; }
          const extensions = [
            `250-${HOSTNAME()} greets ${rest.trim() || 'client'}`,
            `250-SIZE ${MAX_MESSAGE_BYTES()}`,
            '250-8BITMIME',
          ];
          if (tlsOptions && !secure) extensions.push('250-STARTTLS');
          if (submission && (!tlsOptions || secure)) extensions.push('250-AUTH LOGIN PLAIN');
          extensions.push('250 HELP');
          stream.write(`${extensions.join('\r\n')}\r\n`);
          break;
        }
        case 'AUTH': {
          if (!submission) { send('502 AUTH is only available on the submission port'); break; }
          if (tlsOptions && !secure) { send('530 Must issue a STARTTLS command first'); break; }
          if (identity) { send('503 Already authenticated'); break; }
          const [mechanism, initial] = rest.trim().split(/\s+/, 2);
          const mech = (mechanism || '').toUpperCase();
          if (mech === 'PLAIN') {
            if (initial) {
              const parts = Buffer.from(initial, 'base64').toString('utf8').split('\0');
              await tryAuth(parts.length === 3 ? parts[1] : '', parts.length === 3 ? parts[2] : '');
            } else {
              authStage = 'plain';
              send('334 ');
            }
          } else if (mech === 'LOGIN') {
            if (initial) {
              authUser = Buffer.from(initial, 'base64').toString('utf8');
              authStage = 'login-pass';
              send('334 UGFzc3dvcmQ6');
            } else {
              authStage = 'login-user';
              send('334 VXNlcm5hbWU6'); // "Username:"
            }
          } else {
            send('504 Unsupported authentication mechanism');
          }
          break;
        }
        case 'MAIL': {
          if (!greeted) { send('503 Send EHLO first'); break; }
          if (submission && !identity) { send('530 Authentication required'); break; }
          const match = /^FROM:\s*(.*)$/i.exec(rest.trim());
          const path = match ? parseSmtpPath(match[1]) : null;
          if (!path) { send('501 Syntax: MAIL FROM:<address>'); break; }
          if (path.params.SIZE && Number(path.params.SIZE) > MAX_MESSAGE_BYTES()) {
            send('552 Message exceeds maximum size');
            break;
          }
          if (submission && identity) {
            const allowed = await store.senderAddresses(identity.mailboxId);
            if (!allowed.includes(path.address)) {
              send('553 Sender address is not owned by the authenticated mailbox');
              break;
            }
          }
          sender = path.address;
          recipients = [];
          send('250 OK');
          break;
        }
        case 'RCPT': {
          if (sender === null) { send('503 Send MAIL FROM first'); break; }
          if (recipients.length >= 100) { send('452 Too many recipients'); break; }
          const match = /^TO:\s*(.*)$/i.exec(rest.trim());
          const path = match ? parseSmtpPath(match[1]) : null;
          if (!path || !path.address) { send('501 Syntax: RCPT TO:<address>'); break; }
          const resolution = await store.resolveRecipient(path.address);
          if (resolution.local && !resolution.mailboxIds.length && !resolution.external.length) {
            send('550 No such mailbox or list here');
            break;
          }
          if (!resolution.local && !submission) {
            send('550 Relay denied: recipient domain is not local');
            break;
          }
          recipients.push({ address: path.address, resolution });
          send('250 OK');
          break;
        }
        case 'DATA': {
          if (sender === null || !recipients.length) { send('503 Send MAIL FROM and RCPT TO first'); break; }
          inData = true;
          dataLines = [];
          dataBytes = 0;
          send('354 End data with <CR><LF>.<CR><LF>');
          break;
        }
        case 'RSET':
          resetTransaction();
          send('250 OK');
          break;
        case 'NOOP':
          send('250 OK');
          break;
        case 'QUIT':
          send('221 Bye');
          stream.end();
          break;
        case 'STARTTLS': {
          if (!tlsOptions) {
            send('502 STARTTLS is not configured (set NOVAMAIL_TLS_CERT_FILE and NOVAMAIL_TLS_KEY_FILE)');
            break;
          }
          if (secure) { send('503 TLS already active'); break; }
          if (sender !== null || recipients.length) { send('503 RSET before STARTTLS'); break; }
          await new Promise<void>((resolve) => {
            stream.write('220 2.0.0 Ready to start TLS\r\n', () => resolve());
          });
          upgradeToTls();
          break;
        }
        case 'VRFY':
        case 'EXPN':
          send('502 Command not implemented');
          break;
        default:
          send('500 Unrecognized command');
      }
    }

    async function tryAuth(user: string, password: string): Promise<void> {
      const candidate = user ? await store.authenticate(user) : null;
      const ok = candidate ? await verifyPassword(password, candidate.passwordHash) : false;
      if (!candidate || !ok) {
        send('535 Authentication failed');
        return;
      }
      identity = candidate;
      send('235 Authentication successful');
    }

    function onData(chunk: string): void {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (!inData && line.length > 8192) {
          send('500 Line too long');
          continue;
        }
        busy = busy.then(() => handleLine(line)).catch(() => {
          if (!socket.destroyed) send('451 Internal error, try again later');
        });
      }
      if (buffer.length > MAX_MESSAGE_BYTES() + 131072) socket.destroy();
    }
    function attach(next: net.Socket): void {
      stream = next;
      next.setEncoding('latin1');
      next.on('data', onData);
      next.on('error', () => undefined);
    }
    function upgradeToTls(): void {
      // Discard any pipelined plaintext; state resets per RFC 3207.
      stream.removeListener('data', onData);
      buffer = '';
      greeted = false;
      identity = null;
      authStage = null;
      resetTransaction();
      const secureSocket = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext(tlsOptions!),
      });
      secure = true;
      secureSocket.on('error', () => socket.destroy());
      attach(secureSocket as unknown as net.Socket);
    }
    attach(stream);
  });
  return listenHandle(server, options.port);
}

// ---------------------------------------------------------------------------
// IMAP4rev1 server: LOGIN, LIST/LSUB, CREATE/DELETE, SELECT/EXAMINE,
// STATUS, APPEND, FETCH/UID FETCH, STORE/UID STORE, SEARCH/UID SEARCH,
// COPY/UID COPY, EXPUNGE, CLOSE, CHECK, NOOP, LOGOUT, CAPABILITY,
// STARTTLS (when TLS files are configured; LOGIN then requires TLS).
// Not built: IDLE, MOVE, THREAD/SORT, CONDSTORE/QRESYNC.
// ---------------------------------------------------------------------------
function imapTokens(rest: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && rest[i] === ' ') i += 1;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let value = '';
      i += 1;
      while (i < rest.length && rest[i] !== '"') {
        if (rest[i] === '\\' && i + 1 < rest.length) i += 1;
        value += rest[i];
        i += 1;
      }
      i += 1;
      tokens.push(value);
    } else if (rest[i] === '(') {
      let depth = 0;
      const start = i;
      while (i < rest.length) {
        if (rest[i] === '(') depth += 1;
        if (rest[i] === ')') { depth -= 1; if (depth === 0) { i += 1; break; } }
        i += 1;
      }
      tokens.push(rest.slice(start, i));
    } else {
      const start = i;
      while (i < rest.length && rest[i] !== ' ') i += 1;
      tokens.push(rest.slice(start, i));
    }
  }
  return tokens;
}

export function startImapServer(options: {
  store: MailStore;
  verifyPassword: VerifyPassword;
  port: number;
  tls?: MailTlsOptions | null;
  /** Implicit TLS from the first byte (IMAPS 993); requires tls options. */
  implicitTls?: boolean;
}): MailServerHandle {
  const { store, verifyPassword } = options;
  const tlsOptions = options.tls || null;
  let connections = 0;
  const server = net.createServer((socket) => {
    if (connections >= 100) { socket.end('* BYE Too many connections\r\n'); return; }
    connections += 1;
    socket.on('close', () => { connections -= 1; });
    socket.setTimeout(30 * 60_000, () => socket.destroy());

    const implicitTls = Boolean(options.implicitTls && tlsOptions);
    let stream: net.Socket = socket;
    let secure = implicitTls;
    let buffer = '';
    let identity: MailIdentity | null = null;
    let selected: { folder: MailFolder; readOnly: boolean } | null = null;
    let pendingAppend: {
      tag: string; folder: string; flags: string[]; date: Date | null; bytes: number;
    } | null = null;
    let busy = Promise.resolve();

    const send = (line: string) => stream.write(`${line}\r\n`);
    const capabilities = () => {
      const parts = ['IMAP4rev1', 'LITERAL+', 'UIDPLUS', 'CHILDREN'];
      if (tlsOptions && !secure) parts.push('STARTTLS', 'LOGINDISABLED');
      else if (!identity) parts.push('AUTH=PLAIN');
      return parts.join(' ');
    };
    if (implicitTls) {
      const secureSocket = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext(tlsOptions!),
      });
      secureSocket.on('error', () => socket.destroy());
      stream = secureSocket as unknown as net.Socket;
    }
    send(`* OK [CAPABILITY ${capabilities()}] NovaMail IMAP ready`);

    async function folderOrNull(name: string): Promise<MailFolder | null> {
      if (!identity) return null;
      const folders = await store.listFolders(identity.mailboxId);
      return folders.find((f) => f.name === name) || null;
    }

    function fetchItems(message: MailMessage, items: string[], byUid: boolean): (string | Buffer)[] {
      const parts: (string | Buffer)[] = [];
      const pushText = (text: string) => {
        if (parts.length) parts.push(' ');
        parts.push(text);
      };
      const wanted = new Set(items.map((item) => item.toUpperCase()));
      if (byUid) wanted.add('UID');
      for (const item of wanted) {
        if (item === 'FLAGS') pushText(`FLAGS (${message.flags.join(' ')})`);
        else if (item === 'UID') pushText(`UID ${message.uid}`);
        else if (item === 'RFC822.SIZE') pushText(`RFC822.SIZE ${message.size}`);
        else if (item === 'INTERNALDATE') pushText(`INTERNALDATE ${imapQuote(imapInternalDate(message.internalDate))}`);
        else if (item === 'ENVELOPE') pushText(`ENVELOPE ${imapEnvelope(message.raw)}`);
        else if (item === 'BODY[]' || item === 'BODY.PEEK[]' || item === 'RFC822') {
          pushText(`${item === 'RFC822' ? 'RFC822' : 'BODY[]'} {${message.raw.length}}`);
          parts.push('\r\n', message.raw);
        } else if (item === 'BODY[HEADER]' || item === 'BODY.PEEK[HEADER]') {
          const head = message.raw.subarray(0, parseHeaders(message.raw).headerBytes);
          pushText(`BODY[HEADER] {${head.length}}`);
          parts.push('\r\n', Buffer.from(head));
        } else if (item === 'BODY[TEXT]' || item === 'BODY.PEEK[TEXT]') {
          const body = message.raw.subarray(parseHeaders(message.raw).headerBytes);
          pushText(`BODY[TEXT] {${body.length}}`);
          parts.push('\r\n', Buffer.from(body));
        }
      }
      return parts;
    }

    async function handleFetch(tag: string, rest: string, byUid: boolean): Promise<void> {
      if (!identity || !selected) { send(`${tag} BAD No folder selected`); return; }
      const tokens = imapTokens(rest);
      const set = tokens[0] || '';
      let itemsText = rest.slice(rest.indexOf(set) + set.length).trim();
      if (itemsText.startsWith('(') && itemsText.endsWith(')')) itemsText = itemsText.slice(1, -1);
      let items = itemsText.split(/\s+/).filter(Boolean);
      const macros: Record<string, string[]> = {
        ALL: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE'],
        FAST: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE'],
        FULL: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE'],
      };
      if (items.length === 1 && macros[items[0].toUpperCase()]) items = macros[items[0].toUpperCase()];
      const messages = await store.listMessages(identity.mailboxId, selected.folder.name);
      const positions = parseSequenceSet(set, messages.map((m) => m.uid), byUid);
      if (positions === null) { send(`${tag} BAD Invalid sequence set`); return; }
      const seenUids: number[] = [];
      for (const position of positions) {
        const message = messages[position];
        const wantsBody = items.some((item) => /^BODY\[\]|^RFC822$/i.test(item));
        if (wantsBody && !selected.readOnly && !message.flags.includes('\\Seen')) {
          seenUids.push(message.uid);
          message.flags = [...message.flags, '\\Seen'];
        }
        const parts = fetchItems(message, items, byUid);
        stream.write(`* ${position + 1} FETCH (`);
        for (const part of parts) stream.write(part as any);
        stream.write(')\r\n');
      }
      if (seenUids.length) {
        await store.setFlags(identity.mailboxId, selected.folder.name, seenUids, 'add', ['\\Seen']);
      }
      send(`${tag} OK FETCH completed`);
    }

    async function handleSearch(tag: string, rest: string, byUid: boolean): Promise<void> {
      if (!identity || !selected) { send(`${tag} BAD No folder selected`); return; }
      const tokens = imapTokens(rest);
      const messages = await store.listMessages(identity.mailboxId, selected.folder.name);
      const matches = messages.filter((message) => {
        const parsed = parseHeaders(message.raw);
        const text = message.raw.toString('latin1').toLowerCase();
        for (let i = 0; i < tokens.length; i += 1) {
          const criterion = tokens[i].toUpperCase();
          const flagChecks: Record<string, [string, boolean]> = {
            UNSEEN: ['\\Seen', false], SEEN: ['\\Seen', true],
            FLAGGED: ['\\Flagged', true], UNFLAGGED: ['\\Flagged', false],
            DELETED: ['\\Deleted', true], UNDELETED: ['\\Deleted', false],
            DRAFT: ['\\Draft', true], UNDRAFT: ['\\Draft', false],
            ANSWERED: ['\\Answered', true], UNANSWERED: ['\\Answered', false],
          };
          if (criterion === 'ALL') continue;
          if (flagChecks[criterion]) {
            const [flag, wanted] = flagChecks[criterion];
            if (message.flags.includes(flag) !== wanted) return false;
            continue;
          }
          if (['SUBJECT', 'FROM', 'TO', 'TEXT', 'BODY'].includes(criterion)) {
            const needle = (tokens[i + 1] || '').toLowerCase();
            i += 1;
            const haystack = criterion === 'SUBJECT' ? parsed.subject.toLowerCase()
              : criterion === 'FROM' ? parsed.from.toLowerCase()
              : criterion === 'TO' ? parsed.to.toLowerCase() : text;
            if (!haystack.includes(needle)) return false;
            continue;
          }
          if (criterion === 'UID') {
            const positions = parseSequenceSet(tokens[i + 1] || '', messages.map((m) => m.uid), true);
            i += 1;
            if (!positions || !positions.includes(messages.indexOf(message))) return false;
            continue;
          }
          return false; // unsupported criterion: no match rather than wrong match
        }
        return true;
      });
      const ids = matches.map((message) =>
        byUid ? message.uid : messages.indexOf(message) + 1);
      send(`* SEARCH${ids.length ? ` ${ids.join(' ')}` : ''}`);
      send(`${tag} OK SEARCH completed`);
    }

    async function handleCommand(tag: string, verb: string, rest: string): Promise<void> {
      const needAuth = !['CAPABILITY', 'LOGIN', 'LOGOUT', 'NOOP', 'AUTHENTICATE', 'STARTTLS'].includes(verb);
      if (needAuth && !identity) { send(`${tag} BAD Not logged in`); return; }
      switch (verb) {
        case 'CAPABILITY':
          send(`* CAPABILITY ${capabilities()}`);
          send(`${tag} OK CAPABILITY completed`);
          return;
        case 'NOOP':
          send(`${tag} OK NOOP completed`);
          return;
        case 'LOGOUT':
          send('* BYE NovaMail IMAP signing off');
          send(`${tag} OK LOGOUT completed`);
          stream.end();
          return;
        case 'STARTTLS': {
          if (!tlsOptions) {
            send(`${tag} BAD STARTTLS is not configured (set NOVAMAIL_TLS_CERT_FILE and NOVAMAIL_TLS_KEY_FILE)`);
            return;
          }
          if (secure) { send(`${tag} BAD TLS already active`); return; }
          if (identity) { send(`${tag} BAD STARTTLS is only available before login`); return; }
          await new Promise<void>((resolve) => {
            stream.write(`${tag} OK Begin TLS negotiation now\r\n`, () => resolve());
          });
          upgradeToTls();
          return;
        }
        case 'AUTHENTICATE': {
          if (tlsOptions && !secure) {
            send(`${tag} NO [PRIVACYREQUIRED] STARTTLS required before authentication`);
            return;
          }
          send(`${tag} BAD AUTHENTICATE is not built; use LOGIN`);
          return;
        }
        case 'LOGIN': {
          if (tlsOptions && !secure) {
            send(`${tag} NO [PRIVACYREQUIRED] STARTTLS required before LOGIN`);
            return;
          }
          const [user, password] = imapTokens(rest);
          const candidate = user ? await store.authenticate(user) : null;
          const ok = candidate && password !== undefined
            ? await verifyPassword(password, candidate.passwordHash) : false;
          if (!candidate || !ok) { send(`${tag} NO LOGIN failed`); return; }
          identity = candidate;
          send(`${tag} OK [CAPABILITY ${capabilities()}] LOGIN completed`);
          return;
        }
        case 'LIST':
        case 'LSUB': {
          const [, pattern] = imapTokens(rest);
          const folders = await store.listFolders(identity!.mailboxId);
          const wanted = !pattern || pattern === '*' || pattern === '%'
            ? folders
            : folders.filter((f) => f.name.toLowerCase() === pattern.toLowerCase());
          for (const folder of wanted) {
            send(`* ${verb} (\\HasNoChildren) "/" ${imapQuote(folder.name)}`);
          }
          send(`${tag} OK ${verb} completed`);
          return;
        }
        case 'CREATE': {
          const [nameRaw] = imapTokens(rest);
          const name = normalizeFolderName(nameRaw || '');
          if (!name) { send(`${tag} BAD Invalid folder name`); return; }
          try {
            await store.createFolder(identity!.mailboxId, name);
            send(`${tag} OK CREATE completed`);
          } catch {
            send(`${tag} NO Folder already exists`);
          }
          return;
        }
        case 'DELETE': {
          const [nameRaw] = imapTokens(rest);
          const name = normalizeFolderName(nameRaw || '');
          if (!name || !(await store.deleteFolder(identity!.mailboxId, name))) {
            send(`${tag} NO Cannot delete that folder`);
            return;
          }
          if (selected?.folder.name === name) selected = null;
          send(`${tag} OK DELETE completed`);
          return;
        }
        case 'SELECT':
        case 'EXAMINE': {
          const [nameRaw] = imapTokens(rest);
          const name = normalizeFolderName(nameRaw || '');
          const folder = name ? await folderOrNull(name) : null;
          if (!folder) { send(`${tag} NO Folder does not exist`); return; }
          const messages = await store.listMessages(identity!.mailboxId, folder.name);
          const unseen = messages.filter((m) => !m.flags.includes('\\Seen')).length;
          const firstUnseen = messages.findIndex((m) => !m.flags.includes('\\Seen'));
          selected = { folder, readOnly: verb === 'EXAMINE' };
          send(`* ${messages.length} EXISTS`);
          send('* 0 RECENT');
          if (firstUnseen >= 0) send(`* OK [UNSEEN ${firstUnseen + 1}] First unseen`);
          send(`* OK [UIDVALIDITY ${folder.uidValidity}] UIDs valid`);
          send(`* OK [UIDNEXT ${folder.nextUid}] Predicted next UID`);
          send('* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)');
          send('* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] Flags permitted');
          send(`${tag} OK [${verb === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] ${verb} completed (${unseen} unseen)`);
          return;
        }
        case 'STATUS': {
          const tokens = imapTokens(rest);
          const name = normalizeFolderName(tokens[0] || '');
          const folder = name ? await folderOrNull(name) : null;
          if (!folder) { send(`${tag} NO Folder does not exist`); return; }
          const messages = await store.listMessages(identity!.mailboxId, folder.name);
          const unseen = messages.filter((m) => !m.flags.includes('\\Seen')).length;
          send(`* STATUS ${imapQuote(folder.name)} (MESSAGES ${messages.length} RECENT 0 ` +
            `UIDNEXT ${folder.nextUid} UIDVALIDITY ${folder.uidValidity} UNSEEN ${unseen})`);
          send(`${tag} OK STATUS completed`);
          return;
        }
        case 'APPEND': {
          const literal = /\{(\d+)\+?\}\s*$/.exec(rest);
          if (!literal) { send(`${tag} BAD APPEND requires a literal`); return; }
          const bytes = Number(literal[1]);
          if (bytes > MAX_MESSAGE_BYTES()) { send(`${tag} NO Message exceeds maximum size`); return; }
          const head = rest.slice(0, literal.index).trim();
          const tokens = imapTokens(head);
          const name = normalizeFolderName(tokens[0] || '');
          if (!name || !(await folderOrNull(name))) { send(`${tag} NO [TRYCREATE] Folder does not exist`); return; }
          let flags: string[] = [];
          let date: Date | null = null;
          for (const token of tokens.slice(1)) {
            if (token.startsWith('(')) flags = normalizeFlags(token.slice(1, -1).split(/\s+/).filter(Boolean));
            else {
              const parsed = new Date(token);
              if (!Number.isNaN(parsed.getTime())) date = parsed;
            }
          }
          pendingAppend = { tag, folder: name, flags, date, bytes };
          if (!rest.trimEnd().endsWith('+}')) send('+ Ready for literal data');
          return;
        }
        case 'FETCH':
          await handleFetch(tag, rest, false);
          return;
        case 'STORE':
        case 'UID': {
          // UID handled below via verb rewriting; STORE here is plain.
          if (verb === 'STORE') await handleStore(tag, rest, false);
          return;
        }
        case 'SEARCH':
          await handleSearch(tag, rest, false);
          return;
        case 'COPY':
          await handleCopy(tag, rest, false);
          return;
        case 'EXPUNGE': {
          if (!selected) { send(`${tag} BAD No folder selected`); return; }
          if (selected.readOnly) { send(`${tag} NO Folder is read-only`); return; }
          const removed = await store.expunge(identity!.mailboxId, selected.folder.name);
          // Report highest first so sequence numbers stay valid for clients.
          for (const position of [...removed].reverse()) send(`* ${position} EXPUNGE`);
          send(`${tag} OK EXPUNGE completed`);
          return;
        }
        case 'CLOSE': {
          if (selected && !selected.readOnly) {
            await store.expunge(identity!.mailboxId, selected.folder.name);
          }
          selected = null;
          send(`${tag} OK CLOSE completed`);
          return;
        }
        case 'CHECK':
          send(`${tag} OK CHECK completed`);
          return;
        default:
          send(`${tag} BAD Command not implemented`);
      }
    }

    async function handleStore(tag: string, rest: string, byUid: boolean): Promise<void> {
      if (!identity || !selected) { send(`${tag} BAD No folder selected`); return; }
      if (selected.readOnly) { send(`${tag} NO Folder is read-only`); return; }
      const tokens = imapTokens(rest);
      const [set, modeToken, flagsToken] = tokens;
      const mode = modeToken?.startsWith('+') ? 'add' : modeToken?.startsWith('-') ? 'remove' : 'set';
      const silent = /\.SILENT$/i.test(modeToken || '');
      const flags = normalizeFlags((flagsToken || '').replace(/^\(|\)$/g, '').split(/\s+/).filter(Boolean));
      const messages = await store.listMessages(identity.mailboxId, selected.folder.name);
      const positions = parseSequenceSet(set || '', messages.map((m) => m.uid), byUid);
      if (positions === null) { send(`${tag} BAD Invalid sequence set`); return; }
      const uids = positions.map((position) => messages[position].uid);
      await store.setFlags(identity.mailboxId, selected.folder.name, uids, mode, flags);
      if (!silent) {
        for (const position of positions) {
          const message = messages[position];
          message.flags = applyFlagChange(message.flags, mode, flags);
          send(`* ${position + 1} FETCH (FLAGS (${message.flags.join(' ')}) UID ${message.uid})`);
        }
      }
      send(`${tag} OK STORE completed`);
    }

    async function handleCopy(tag: string, rest: string, byUid: boolean): Promise<void> {
      if (!identity || !selected) { send(`${tag} BAD No folder selected`); return; }
      const tokens = imapTokens(rest);
      const name = normalizeFolderName(tokens[1] || '');
      const messages = await store.listMessages(identity.mailboxId, selected.folder.name);
      const positions = parseSequenceSet(tokens[0] || '', messages.map((m) => m.uid), byUid);
      if (positions === null || !name) { send(`${tag} BAD Invalid COPY arguments`); return; }
      const ok = await store.copyMessages(identity.mailboxId, selected.folder.name,
        positions.map((position) => messages[position].uid), name);
      send(ok ? `${tag} OK COPY completed` : `${tag} NO [TRYCREATE] Destination folder does not exist`);
    }

    async function handleLine(line: string): Promise<void> {
      const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
      if (!match) { send('* BAD Invalid command'); return; }
      const [, tag, rawVerb, rest = ''] = match;
      const verb = rawVerb.toUpperCase();
      if (verb === 'UID') {
        const sub = /^(\S+)(?:\s+(.*))?$/.exec(rest);
        const subVerb = (sub?.[1] || '').toUpperCase();
        const subRest = sub?.[2] || '';
        if (!identity) { send(`${tag} BAD Not logged in`); return; }
        if (subVerb === 'FETCH') await handleFetch(tag, subRest, true);
        else if (subVerb === 'STORE') await handleStore(tag, subRest, true);
        else if (subVerb === 'SEARCH') await handleSearch(tag, subRest, true);
        else if (subVerb === 'COPY') await handleCopy(tag, subRest, true);
        else if (subVerb === 'EXPUNGE') {
          if (!selected || selected.readOnly) { send(`${tag} NO Cannot expunge`); return; }
          const removed = await store.expunge(identity.mailboxId, selected.folder.name);
          for (const position of [...removed].reverse()) send(`* ${position} EXPUNGE`);
          send(`${tag} OK EXPUNGE completed`);
        } else send(`${tag} BAD UID subcommand not implemented`);
        return;
      }
      await handleCommand(tag, verb, rest);
    }

    function onData(chunk: string): void {
      buffer += chunk;
      const drain = async (): Promise<void> => {
        for (;;) {
          if (pendingAppend) {
            if (buffer.length < pendingAppend.bytes) return;
            const rawText = buffer.slice(0, pendingAppend.bytes);
            buffer = buffer.slice(pendingAppend.bytes);
            const append = pendingAppend;
            pendingAppend = null;
            // Consume the trailing CRLF of the APPEND command if present.
            if (buffer.startsWith('\r\n')) buffer = buffer.slice(2);
            else if (buffer.startsWith('\n')) buffer = buffer.slice(1);
            try {
              const raw = Buffer.from(rawText, 'latin1');
              const { uid } = await store.deliver(identity!.mailboxId, raw, '',
                append.folder, append.flags, append.date || new Date());
              const folder = await folderOrNull(append.folder);
              send(`${append.tag} OK [APPENDUID ${folder?.uidValidity || 0} ${uid}] APPEND completed`);
            } catch (error) {
              send(error instanceof MailQuotaError
                ? `${append.tag} NO [OVERQUOTA] ${error.message}`
                : `${append.tag} NO APPEND failed`);
            }
            continue;
          }
          const index = buffer.indexOf('\n');
          if (index < 0) {
            if (buffer.length > 16384) { send('* BAD Command line too long'); buffer = ''; }
            return;
          }
          const line = buffer.slice(0, index).replace(/\r$/, '');
          buffer = buffer.slice(index + 1);
          await handleLine(line);
        }
      };
      busy = busy.then(drain).catch(() => {
        if (!socket.destroyed) send('* BAD Internal error');
      });
    }
    function attach(next: net.Socket): void {
      stream = next;
      next.setEncoding('latin1');
      next.on('data', onData);
      next.on('error', () => undefined);
    }
    function upgradeToTls(): void {
      stream.removeListener('data', onData);
      buffer = '';
      identity = null;
      selected = null;
      pendingAppend = null;
      const secureSocket = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext(tlsOptions!),
      });
      secure = true;
      secureSocket.on('error', () => socket.destroy());
      attach(secureSocket as unknown as net.Socket);
    }
    attach(stream);
  });
  return listenHandle(server, options.port);
}

// ---------------------------------------------------------------------------
// POP3 (RFC 1939 + CAPA RFC 2449 + STLS RFC 2595): INBOX access over the
// same mailboxes as IMAP. Message numbers are a snapshot taken at PASS;
// DELE marks are applied only in the UPDATE state on QUIT — a dropped
// connection deletes nothing. UIDL is `<uidValidity>-<uid>`, stable across
// sessions. One POP3 session per mailbox per process (maildrop lock);
// APOP is not offered because passwords are stored hashed, never plain.
// ---------------------------------------------------------------------------
const pop3Locks = new Set<string>();

export function startPop3Server(options: {
  store: MailStore;
  verifyPassword: VerifyPassword;
  port: number;
  tls?: MailTlsOptions | null;
  /** Implicit TLS from the first byte (POP3S 995); requires tls options. */
  implicitTls?: boolean;
}): MailServerHandle {
  const { store, verifyPassword } = options;
  const tlsOptions = options.tls || null;
  let connections = 0;
  const server = net.createServer((socket) => {
    if (connections >= 100) { socket.end('-ERR Too many connections\r\n'); return; }
    connections += 1;
    socket.on('close', () => { connections -= 1; });
    socket.setTimeout(10 * 60_000, () => socket.destroy());

    const implicitTls = Boolean(options.implicitTls && tlsOptions);
    let stream: net.Socket = socket;
    let secure = implicitTls;
    let buffer = '';
    let pendingUser: string | null = null;
    let identity: MailIdentity | null = null;
    let snapshot: MailMessage[] = [];
    let uidValidity = 0;
    const deleted = new Set<number>(); // snapshot indexes marked by DELE
    let failedAuth = 0;
    let busy = Promise.resolve();

    const send = (line: string) => stream.write(`${line}\r\n`);
    const releaseLock = () => {
      if (identity) pop3Locks.delete(identity.mailboxId);
    };
    socket.on('close', releaseLock);

    if (implicitTls) {
      const secureSocket = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext(tlsOptions!),
      });
      secureSocket.on('error', () => socket.destroy());
      stream = secureSocket as unknown as net.Socket;
    }
    send('+OK NovaMail POP3 ready');

    const live = () => snapshot.filter((_, i) => !deleted.has(i));
    const messageAt = (arg: string): { index: number; message: MailMessage } | null => {
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 1 || n > snapshot.length || deleted.has(n - 1)) return null;
      return { index: n - 1, message: snapshot[n - 1] };
    };

    async function handleLine(line: string): Promise<void> {
      const space = line.indexOf(' ');
      const command = (space < 0 ? line : line.slice(0, space)).toUpperCase();
      const arg = space < 0 ? '' : line.slice(space + 1).trim();

      if (command === 'CAPA') {
        send('+OK Capability list follows');
        send('TOP');
        send('UIDL');
        send('USER');
        if (tlsOptions && !secure && !identity) send('STLS');
        send('EXPIRE NEVER');
        send('IMPLEMENTATION NovaMail');
        send('.');
        return;
      }
      if (command === 'STLS') {
        if (!tlsOptions || secure || identity) { send('-ERR STLS not available'); return; }
        send('+OK Begin TLS negotiation');
        upgradeToTls();
        return;
      }
      if (command === 'QUIT') {
        if (identity && deleted.size) {
          const uids = [...deleted].map((i) => snapshot[i].uid);
          await store.deleteMessages(identity.mailboxId, 'INBOX', uids);
          send(`+OK NovaMail POP3 signing off (${uids.length} message${uids.length === 1 ? '' : 's'} deleted)`);
        } else {
          send('+OK NovaMail POP3 signing off');
        }
        releaseLock();
        identity = null;
        stream.end();
        return;
      }
      if (command === 'NOOP') { send('+OK'); return; }

      if (!identity) {
        if (command === 'USER') {
          if (tlsOptions && !secure) { send('-ERR STLS required before USER'); return; }
          if (!arg) { send('-ERR USER requires a mailbox address'); return; }
          pendingUser = arg;
          send('+OK User accepted, send PASS');
          return;
        }
        if (command === 'PASS') {
          if (!pendingUser) { send('-ERR USER first'); return; }
          const found = await store.authenticate(pendingUser);
          const ok = found !== null && await verifyPassword(arg, found.passwordHash);
          pendingUser = null;
          if (!ok || !found) {
            failedAuth += 1;
            send('-ERR Authentication failed');
            if (failedAuth >= 5) stream.end();
            return;
          }
          if (pop3Locks.has(found.mailboxId)) {
            send('-ERR Mailbox is locked by another POP3 session');
            return;
          }
          pop3Locks.add(found.mailboxId);
          identity = found;
          const folders = await store.listFolders(found.mailboxId);
          uidValidity = folders.find((f) => f.name === 'INBOX')?.uidValidity || 0;
          snapshot = await store.listMessages(found.mailboxId, 'INBOX');
          const octets = snapshot.reduce((sum, m) => sum + m.size, 0);
          send(`+OK Mailbox ready: ${snapshot.length} message${snapshot.length === 1 ? '' : 's'} (${octets} octets)`);
          return;
        }
        if (command === 'APOP' || command === 'AUTH') {
          send('-ERR Not supported; use USER/PASS (over STLS or POP3S when TLS is configured)');
          return;
        }
        send('-ERR Authenticate with USER/PASS first');
        return;
      }

      // TRANSACTION state.
      switch (command) {
        case 'STAT': {
          const messages = live();
          send(`+OK ${messages.length} ${messages.reduce((sum, m) => sum + m.size, 0)}`);
          return;
        }
        case 'LIST': {
          if (arg) {
            const found = messageAt(arg);
            if (!found) { send('-ERR No such message'); return; }
            send(`+OK ${found.index + 1} ${found.message.size}`);
            return;
          }
          const messages = live();
          send(`+OK ${messages.length} messages (${messages.reduce((sum, m) => sum + m.size, 0)} octets)`);
          snapshot.forEach((message, i) => {
            if (!deleted.has(i)) send(`${i + 1} ${message.size}`);
          });
          send('.');
          return;
        }
        case 'UIDL': {
          if (arg) {
            const found = messageAt(arg);
            if (!found) { send('-ERR No such message'); return; }
            send(`+OK ${found.index + 1} ${uidValidity}-${found.message.uid}`);
            return;
          }
          send('+OK Unique-id listing follows');
          snapshot.forEach((message, i) => {
            if (!deleted.has(i)) send(`${i + 1} ${uidValidity}-${message.uid}`);
          });
          send('.');
          return;
        }
        case 'RETR': {
          const found = messageAt(arg);
          if (!found) { send('-ERR No such message'); return; }
          send(`+OK ${found.message.size} octets`);
          stream.write(dotStuff(found.message.raw));
          send('.');
          if (!found.message.flags.includes('\\Seen')) {
            await store.setFlags(identity.mailboxId, 'INBOX', [found.message.uid], 'add', ['\\Seen']);
          }
          return;
        }
        case 'TOP': {
          const [num, linesArg] = arg.split(/\s+/);
          const found = messageAt(num || '');
          const wanted = Number(linesArg);
          if (!found || !Number.isInteger(wanted) || wanted < 0) {
            send('-ERR TOP requires a message number and a non-negative line count');
            return;
          }
          const text = found.message.raw.toString('latin1').replace(/\r\n|\r|\n/g, '\r\n');
          const splitAt = text.indexOf('\r\n\r\n');
          const head = splitAt < 0 ? text : text.slice(0, splitAt + 2);
          const bodyLines = splitAt < 0 ? [] : text.slice(splitAt + 4).split('\r\n');
          // A trailing CRLF yields a final empty element, not a body line.
          if (bodyLines.length && bodyLines[bodyLines.length - 1] === '') bodyLines.pop();
          const top = `${head}\r\n${bodyLines.slice(0, wanted).join('\r\n')}${wanted > 0 && bodyLines.length ? '\r\n' : ''}`;
          send('+OK Top of message follows');
          stream.write(dotStuff(Buffer.from(top, 'latin1')));
          send('.');
          return;
        }
        case 'DELE': {
          const found = messageAt(arg);
          if (!found) { send('-ERR No such message'); return; }
          deleted.add(found.index);
          send(`+OK Message ${found.index + 1} marked for deletion (applied on QUIT)`);
          return;
        }
        case 'RSET': {
          deleted.clear();
          const messages = live();
          send(`+OK ${messages.length} messages (${messages.reduce((sum, m) => sum + m.size, 0)} octets)`);
          return;
        }
        case 'USER':
        case 'PASS':
          send('-ERR Already authenticated');
          return;
        default:
          send('-ERR Unknown command');
      }
    }

    function onData(chunk: string): void {
      buffer += chunk;
      if (buffer.length > 64 * 1024) { socket.destroy(); return; }
      const lines: string[] = [];
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        lines.push(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
      }
      if (!lines.length) return;
      const drain = async () => {
        for (const line of lines) {
          if (line.length > 4096) { send('-ERR Line too long'); continue; }
          await handleLine(line);
        }
      };
      busy = busy.then(drain).catch(() => {
        if (!socket.destroyed) send('-ERR Internal error');
      });
    }
    function attach(next: net.Socket): void {
      stream = next;
      next.setEncoding('latin1');
      next.on('data', onData);
      next.on('error', () => undefined);
    }
    function upgradeToTls(): void {
      stream.removeListener('data', onData);
      buffer = '';
      pendingUser = null;
      const secureSocket = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext(tlsOptions!),
      });
      secure = true;
      secureSocket.on('error', () => socket.destroy());
      attach(secureSocket as unknown as net.Socket);
    }
    attach(stream);
  });
  return listenHandle(server, options.port);
}

// ---------------------------------------------------------------------------
// Outbound relay: real SMTP client to the recipient domain's MX hosts.
// Injectable resolver/connector so tests prove it against a local server;
// production defaults are DNS MX + TCP 25. Failures stay queued with
// backoff — a message is only marked sent after the MX accepts DATA.
// ---------------------------------------------------------------------------
export interface RelayDeps {
  resolveMx?: (domain: string) => Promise<{ exchange: string; priority: number }[]>;
  connect?: (host: string, port: number) => net.Socket;
  port?: number;
  timeoutMs?: number;
  /** Opportunistic STARTTLS when the MX advertises it (default on). A
   *  failed TLS handshake fails that MX attempt and the mail stays queued
   *  for retry — it never silently downgrades to plaintext. */
  starttls?: boolean;
  tlsRejectUnauthorized?: boolean;
  tlsCa?: string | Buffer;
  /** Sign queued mail from the DKIM domain at relay time if unsigned. */
  dkim?: MailDkimOptions | null;
  /** Smart-host relay (Settings > Mail): deliver through the operator's
   *  SMTP provider instead of recipient MX hosts. Credentials are only
   *  ever sent over TLS (starttls required / implicit ssl). */
  smarthost?: SmartHostOptions | null;
}

export interface SmartHostOptions {
  host: string;
  port: number;
  security: MailSecurity;
  username?: string;
  password?: string;
}

function smtpClientExchange(socket: net.Socket, timeoutMs: number): {
  readReply(): Promise<{ code: number; text: string }>;
  command(line: string): Promise<{ code: number; text: string }>;
  write(data: string | Buffer): void;
  upgradeToTls(servername: string, deps: RelayDeps): Promise<void>;
  end(): void;
} {
  let stream: net.Socket = socket;
  let buffer = '';
  const waiters: { resolve: (r: { code: number; text: string }) => void;
    reject: (e: Error) => void; timer: NodeJS.Timeout }[] = [];
  const replies: { code: number; text: string }[] = [];
  let partial: string[] = [];
  const onData = (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) continue;
      partial.push(match[3]);
      if (match[2] === ' ') {
        const reply = { code: Number(match[1]), text: partial.join(' ') };
        partial = [];
        const waiter = waiters.shift();
        if (waiter) { clearTimeout(waiter.timer); waiter.resolve(reply); }
        else replies.push(reply);
      }
    }
  };
  const attach = (next: net.Socket) => {
    stream = next;
    next.setEncoding('latin1');
    next.on('data', onData);
  };
  attach(socket);
  const failWaiters = (error: Error) => {
    while (waiters.length) {
      const waiter = waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };
  socket.once('error', (error) => failWaiters(error));
  socket.once('close', () => failWaiters(new Error('SMTP relay connection closed')));
  const readReply = () => new Promise<{ code: number; text: string }>((resolve, reject) => {
    const ready = replies.shift();
    if (ready) { resolve(ready); return; }
    const timer = setTimeout(() => reject(new Error('SMTP relay timeout')), timeoutMs);
    waiters.push({ resolve, reject, timer });
  });
  return {
    readReply,
    command: async (line: string) => {
      stream.write(`${line}\r\n`);
      return readReply();
    },
    write: (data) => { stream.write(data as any); },
    end: () => stream.end(),
    upgradeToTls: (servername, deps) => new Promise<void>((resolve, reject) => {
      stream.removeListener('data', onData);
      buffer = '';
      partial = [];
      const secureSocket = tls.connect({
        socket,
        servername,
        rejectUnauthorized: deps.tlsRejectUnauthorized !== false,
        ca: deps.tlsCa,
      });
      const timer = setTimeout(() => reject(new Error('STARTTLS handshake timeout')), timeoutMs);
      secureSocket.once('secureConnect', () => {
        clearTimeout(timer);
        attach(secureSocket as unknown as net.Socket);
        resolve();
      });
      secureSocket.once('error', (error) => { clearTimeout(timer); reject(error); });
    }),
  };
}

export async function deliverViaMx(item: QueuedMail, deps: RelayDeps = {}): Promise<void> {
  const domain = addressDomain(item.recipient);
  const resolveMx = deps.resolveMx || ((d: string) =>
    dns.promises.resolveMx(d).then((records) =>
      records.map((r) => ({ exchange: r.exchange, priority: r.priority }))));
  let hosts: { exchange: string; priority: number }[];
  try {
    hosts = (await resolveMx(domain)).sort((a, b) => a.priority - b.priority);
  } catch {
    hosts = [{ exchange: domain, priority: 0 }]; // RFC 5321 implicit MX
  }
  if (!hosts.length) hosts = [{ exchange: domain, priority: 0 }];
  const timeoutMs = deps.timeoutMs || 30_000;
  let lastError: Error = new Error('no MX host reachable');
  for (const host of hosts.slice(0, 5)) {
    const socket = deps.connect
      ? deps.connect(host.exchange, deps.port || 25)
      : net.connect(deps.port || 25, host.exchange);
    try {
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP relay timeout')));
      const client = smtpClientExchange(socket, timeoutMs);
      const greeting = await client.readReply();
      if (greeting.code !== 220) throw new Error(`MX greeting ${greeting.code} ${greeting.text}`);
      let reply = await client.command(`EHLO ${HOSTNAME()}`);
      if (reply.code >= 400) reply = await client.command(`HELO ${HOSTNAME()}`);
      if (reply.code >= 400) throw new Error(`EHLO rejected ${reply.code} ${reply.text}`);
      if (deps.starttls !== false && /\bSTARTTLS\b/i.test(reply.text)) {
        reply = await client.command('STARTTLS');
        if (reply.code !== 220) throw new Error(`STARTTLS rejected ${reply.code} ${reply.text}`);
        await client.upgradeToTls(host.exchange, deps);
        reply = await client.command(`EHLO ${HOSTNAME()}`);
        if (reply.code >= 400) throw new Error(`EHLO after STARTTLS rejected ${reply.code} ${reply.text}`);
      }
      reply = await client.command(`MAIL FROM:<${item.envelopeFrom}>`);
      if (reply.code >= 400) throw new Error(`MAIL FROM rejected ${reply.code} ${reply.text}`);
      reply = await client.command(`RCPT TO:<${item.recipient}>`);
      if (reply.code >= 400) throw new Error(`RCPT TO rejected ${reply.code} ${reply.text}`);
      reply = await client.command('DATA');
      if (reply.code !== 354) throw new Error(`DATA rejected ${reply.code} ${reply.text}`);
      const raw = maybeDkimSign(item.raw, item.envelopeFrom, deps.dkim);
      client.write(dotStuff(raw));
      client.write('.\r\n');
      reply = await client.readReply();
      if (reply.code >= 400) throw new Error(`message rejected ${reply.code} ${reply.text}`);
      await client.command('QUIT').catch(() => undefined);
      client.end();
      return;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      socket.destroy();
      // A definitive 5xx from one MX will not change on the next host for
      // recipient/message rejections; connection failures try the next MX.
      if (/rejected 5\d\d/.test(lastError.message)) break;
    }
  }
  throw lastError;
}

/** Deliver one queued message through the configured smart host.
 *  security=starttls fails closed when the host does not advertise
 *  STARTTLS (credentials and mail never downgrade to plaintext);
 *  security=ssl is implicit TLS from the first byte; security=none
 *  is plaintext and validation refuses credentials with it. */
export async function deliverViaSmartHost(
  item: QueuedMail, smarthost: SmartHostOptions, deps: RelayDeps = {},
): Promise<void> {
  const timeoutMs = deps.timeoutMs || 30_000;
  const socket: net.Socket = smarthost.security === 'ssl' && !deps.connect
    ? tls.connect({ host: smarthost.host, port: smarthost.port,
        servername: smarthost.host, rejectUnauthorized: deps.tlsRejectUnauthorized !== false,
        ca: deps.tlsCa }) as unknown as net.Socket
    : deps.connect
      ? deps.connect(smarthost.host, smarthost.port)
      : net.connect(smarthost.port, smarthost.host);
  try {
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('SMTP smart-host timeout')));
    const client = smtpClientExchange(socket, timeoutMs);
    const greeting = await client.readReply();
    if (greeting.code !== 220) throw new Error(`smart-host greeting ${greeting.code} ${greeting.text}`);
    let reply = await client.command(`EHLO ${HOSTNAME()}`);
    if (reply.code >= 400) reply = await client.command(`HELO ${HOSTNAME()}`);
    if (reply.code >= 400) throw new Error(`EHLO rejected ${reply.code} ${reply.text}`);
    if (smarthost.security === 'starttls') {
      if (!/\bSTARTTLS\b/i.test(reply.text)) {
        throw new Error('smart host does not advertise STARTTLS; refusing plaintext delivery');
      }
      reply = await client.command('STARTTLS');
      if (reply.code !== 220) throw new Error(`STARTTLS rejected ${reply.code} ${reply.text}`);
      await client.upgradeToTls(smarthost.host, deps);
      reply = await client.command(`EHLO ${HOSTNAME()}`);
      if (reply.code >= 400) throw new Error(`EHLO after STARTTLS rejected ${reply.code} ${reply.text}`);
    }
    if (smarthost.username) {
      if (smarthost.security === 'none') {
        throw new Error('refusing to send smart-host credentials over a plaintext connection');
      }
      const plain = Buffer.from(
        `\0${smarthost.username}\0${smarthost.password || ''}`, 'utf8').toString('base64');
      reply = await client.command(`AUTH PLAIN ${plain}`);
      if (reply.code >= 400) {
        // Fall back to AUTH LOGIN for providers without PLAIN.
        reply = await client.command('AUTH LOGIN');
        if (reply.code === 334) {
          reply = await client.command(Buffer.from(smarthost.username, 'utf8').toString('base64'));
        }
        if (reply.code === 334) {
          reply = await client.command(Buffer.from(smarthost.password || '', 'utf8').toString('base64'));
        }
      }
      if (reply.code >= 400) throw new Error(`smart-host AUTH rejected ${reply.code} ${reply.text}`);
    }
    reply = await client.command(`MAIL FROM:<${item.envelopeFrom}>`);
    if (reply.code >= 400) throw new Error(`MAIL FROM rejected ${reply.code} ${reply.text}`);
    reply = await client.command(`RCPT TO:<${item.recipient}>`);
    if (reply.code >= 400) throw new Error(`RCPT TO rejected ${reply.code} ${reply.text}`);
    reply = await client.command('DATA');
    if (reply.code !== 354) throw new Error(`DATA rejected ${reply.code} ${reply.text}`);
    const raw = maybeDkimSign(item.raw, item.envelopeFrom, deps.dkim);
    client.write(dotStuff(raw));
    client.write('.\r\n');
    reply = await client.readReply();
    if (reply.code >= 400) throw new Error(`message rejected ${reply.code} ${reply.text}`);
    await client.command('QUIT').catch(() => undefined);
    client.end();
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function runRelayOnce(store: MailStore, deps: RelayDeps = {}): Promise<{
  attempted: number; sent: number; failed: number; requeued: number;
}> {
  const due = await store.dueQueue(20);
  let sent = 0;
  let failed = 0;
  let requeued = 0;
  for (const item of due) {
    const attempts = item.attempts + 1;
    try {
      if (deps.smarthost) await deliverViaSmartHost(item, deps.smarthost, deps);
      else await deliverViaMx(item, deps);
      await store.updateQueue(item.id, {
        status: 'sent', attempts, lastError: null, nextAttemptAt: new Date(),
      });
      sent += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const permanent = /rejected 5\d\d/.test(message) || attempts >= 10;
      const backoffMinutes = Math.min(60, 2 ** attempts);
      await store.updateQueue(item.id, {
        status: permanent ? 'failed' : 'queued',
        attempts,
        lastError: message.slice(0, 500),
        nextAttemptAt: new Date(Date.now() + backoffMinutes * 60_000),
      });
      if (permanent) failed += 1;
      else requeued += 1;
    }
  }
  return { attempted: due.length, sent, failed, requeued };
}

// ---------------------------------------------------------------------------
// HTTP surface + listener wiring.
// ---------------------------------------------------------------------------
type Handler = (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown;

export interface NovaMailDeps {
  pool: PoolLike;
  requireAuth: Handler;
  requireAdmin: Handler;
  verifyPassword: VerifyPassword;
}

export function registerNovaMailRoutes(app: Express, deps: NovaMailDeps): {
  smtp: MailServerHandle; submission: MailServerHandle; imap: MailServerHandle;
  smtps: MailServerHandle; imaps: MailServerHandle;
  pop3: MailServerHandle; pop3s: MailServerHandle;
  relayEnabled: boolean; store: MailStore;
} {
  const store = createPgMailStore(deps.pool);
  const smtpPort = Number(process.env.NOVAMAIL_SMTP_PORT || 0);
  const submissionPort = Number(process.env.NOVAMAIL_SUBMISSION_PORT || 0);
  const imapPort = Number(process.env.NOVAMAIL_IMAP_PORT || 0);
  const smtpsPort = Number(process.env.NOVAMAIL_SMTPS_PORT || 0);
  const imapsPort = Number(process.env.NOVAMAIL_IMAPS_PORT || 0);
  const pop3Port = Number(process.env.NOVAMAIL_POP3_PORT || 0);
  const pop3sPort = Number(process.env.NOVAMAIL_POP3S_PORT || 0);
  const dmarcEnforce = process.env.NOVAMAIL_DMARC_ENFORCE === '1';
  const inboundAuthEnabled = dmarcEnforce || process.env.NOVAMAIL_INBOUND_AUTH === '1';
  const tlsConfig = loadMailTlsFromEnv();
  if (tlsConfig.error) console.error('[novamail]', tlsConfig.error);
  const dkimConfig = loadMailDkimFromEnv();
  if (dkimConfig.error) console.error('[novamail]', dkimConfig.error);
  const smtp = startSmtpServer({
    store, verifyPassword: deps.verifyPassword, port: smtpPort, submission: false,
    tls: tlsConfig.tls,
    inboundAuth: inboundAuthEnabled ? { enforce: dmarcEnforce } : null,
  });
  const submission = startSmtpServer({
    store, verifyPassword: deps.verifyPassword, port: submissionPort, submission: true,
    tls: tlsConfig.tls, dkim: dkimConfig.dkim,
  });
  const imap = startImapServer({
    store, verifyPassword: deps.verifyPassword, port: imapPort, tls: tlsConfig.tls,
  });
  // Implicit-TLS listeners need the PEM pair; without it they stay off
  // and the status API says why instead of listening in plain text.
  if ((smtpsPort || imapsPort || pop3sPort) && !tlsConfig.tls) {
    console.error('[novamail] NOVAMAIL_SMTPS_PORT/NOVAMAIL_IMAPS_PORT/NOVAMAIL_POP3S_PORT need NOVAMAIL_TLS_CERT_FILE and NOVAMAIL_TLS_KEY_FILE; implicit-TLS listeners not started');
  }
  const smtps = startSmtpServer({
    store, verifyPassword: deps.verifyPassword,
    port: tlsConfig.tls ? smtpsPort : 0, submission: true,
    tls: tlsConfig.tls, dkim: dkimConfig.dkim, implicitTls: true,
  });
  const imaps = startImapServer({
    store, verifyPassword: deps.verifyPassword,
    port: tlsConfig.tls ? imapsPort : 0, tls: tlsConfig.tls, implicitTls: true,
  });
  const pop3 = startPop3Server({
    store, verifyPassword: deps.verifyPassword, port: pop3Port, tls: tlsConfig.tls,
  });
  const pop3s = startPop3Server({
    store, verifyPassword: deps.verifyPassword,
    port: tlsConfig.tls ? pop3sPort : 0, tls: tlsConfig.tls, implicitTls: true,
  });
  // Relay worker: settings are re-read every pass so Settings > Mail
  // (mode, smart host, relay on/off) applies without a restart. The
  // NOVAMAIL_RELAY env remains the bootstrap default until an admin
  // saves GUI settings. A pass with the relay off does nothing.
  const relayDeps = async (): Promise<{ enabled: boolean; deps: RelayDeps; settings: MailSettings }> => {
    const settings = await loadMailSettings(deps.pool, process.env);
    const enabled = effectiveRelayEnabled(settings, process.env);
    return {
      enabled, settings,
      deps: {
        dkim: dkimConfig.dkim,
        smarthost: settings.mode === 'smarthost' && settings.host ? {
          host: settings.host, port: settings.port, security: settings.security,
          username: settings.username || undefined,
          password: smartHostPassword(settings, String(process.env.SESSION_SECRET || '')) || undefined,
        } : null,
      },
    };
  };
  const relayTimer = setInterval(() => {
    relayDeps().then(async ({ enabled, deps: rd }) => {
      if (!enabled) return undefined;
      // Serialized through the Nova Engine bounded pipeline: an
      // overlapping pass is skipped, never raced against the queue.
      const outcome = await runRelayPass(() => runRelayOnce(store, rd));
      if (outcome.skipped) console.error('[novamail] relay pass skipped: previous pass still running');
      return outcome;
    }).catch((error) => console.error('[novamail] relay pass failed:', error.message));
  }, 60_000);
  relayTimer.unref();
  const relayEnabled = process.env.NOVAMAIL_RELAY === '1';

  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>): Handler =>
    (req, res) => Promise.resolve(fn(req, res)).catch((error: any) => {
      if (!res.headersSent) res.status(500).json({ error: error?.message || 'Request failed' });
    });

  app.get('/api/novamail/status', deps.requireAuth, wrap(async (_req, res) => {
    const counts = await store.counts();
    const mailSettings = await loadMailSettings(deps.pool, process.env);
    const relayOn = effectiveRelayEnabled(mailSettings, process.env);
    const listener = (handle: MailServerHandle, envName: string) => ({
      state: handle.listening ? 'listening' : 'not-enabled',
      port: handle.listening ? handle.port : null,
      enable: `Set ${envName} (e.g. ${envName}=${envName === 'NOVAMAIL_IMAPS_PORT' ? '4993' : envName === 'NOVAMAIL_SMTPS_PORT' ? '4465' : envName === 'NOVAMAIL_POP3S_PORT' ? '4995' : envName.includes('POP3') ? '1110' : envName.includes('IMAP') ? '1143' : envName.includes('SUBMISSION') ? '1587' : '2525'}) and restart`,
    });
    res.json({
      ...counts,
      hostname: HOSTNAME(),
      protocols: {
        smtpReceive: listener(smtp, 'NOVAMAIL_SMTP_PORT'),
        smtpSubmission: { ...listener(submission, 'NOVAMAIL_SUBMISSION_PORT'), auth: 'LOGIN/PLAIN, sender ownership enforced' },
        imap: { ...listener(imap, 'NOVAMAIL_IMAP_PORT'), commands: 'LOGIN/LIST/CREATE/DELETE/SELECT/STATUS/APPEND/FETCH/STORE/SEARCH/COPY/EXPUNGE (UID variants included)' },
        smtps: { ...listener(smtps, 'NOVAMAIL_SMTPS_PORT'),
          detail: tlsConfig.tls
            ? 'Submission over implicit TLS (465); AUTH LOGIN/PLAIN, sender ownership enforced'
            : 'Needs NOVAMAIL_TLS_CERT_FILE and NOVAMAIL_TLS_KEY_FILE; not started without them' },
        imaps: { ...listener(imaps, 'NOVAMAIL_IMAPS_PORT'),
          detail: tlsConfig.tls
            ? 'IMAP over implicit TLS (993)'
            : 'Needs NOVAMAIL_TLS_CERT_FILE and NOVAMAIL_TLS_KEY_FILE; not started without them' },
        inboundAuth: inboundAuthEnabled
          ? { state: 'enabled', enforce: dmarcEnforce,
              detail: dmarcEnforce
                ? 'SPF + DKIM + DMARC evaluated on inbound mail, Authentication-Results stamped; DMARC p=reject refused 550, p=quarantine filed in Junk'
                : 'SPF + DKIM + DMARC evaluated on inbound mail, Authentication-Results stamped; policy not enforced (set NOVAMAIL_DMARC_ENFORCE=1)' }
          : { state: 'not-enabled', enforce: false,
              detail: 'Set NOVAMAIL_INBOUND_AUTH=1 to evaluate SPF/DKIM/DMARC on inbound mail; NOVAMAIL_DMARC_ENFORCE=1 also enforces DMARC policy' },
        outboundRelay: {
          state: relayOn ? 'enabled' : 'not-enabled',
          mode: mailSettings.mode,
          smartHost: mailSettings.mode === 'smarthost'
            ? { host: mailSettings.host, port: mailSettings.port, security: mailSettings.security }
            : null,
          enable: 'Enable the relay in Settings > Mail, or set NOVAMAIL_RELAY=1; queued mail then delivers via the smart host or recipient MX hosts',
          queued: counts.queued,
          starttls: 'opportunistic when the MX advertises it; failed TLS keeps mail queued, never plaintext downgrade',
        },
        starttls: tlsConfig.tls
          ? { state: 'configured', detail: 'STARTTLS advertised on SMTP, submission and IMAP (STLS on POP3); AUTH/LOGIN/USER require TLS first' }
          : { state: 'not-configured', detail: tlsConfig.error || 'Set NOVAMAIL_TLS_CERT_FILE and NOVAMAIL_TLS_KEY_FILE (PEM) and restart; until then listeners are plain text — private network or TLS proxy only' },
        dkim: dkimConfig.dkim
          ? {
            state: 'configured', domain: dkimConfig.dkim.domain,
            selector: dkimConfig.dkim.selector,
            dnsRecord: dkimDnsRecord(dkimConfig.dkim.domain, dkimConfig.dkim.selector,
              crypto.createPublicKey(dkimConfig.dkim.privateKeyPem)
                .export({ type: 'spki', format: 'pem' }).toString()),
            detail: 'Authenticated submission mail from this domain is signed rsa-sha256 relaxed/relaxed; publish dnsRecord as a TXT record',
          }
          : { state: 'not-configured', detail: dkimConfig.error || 'Set NOVAMAIL_DKIM_DOMAIN, NOVAMAIL_DKIM_SELECTOR and NOVAMAIL_DKIM_PRIVATE_KEY_FILE and restart' },
        pop3: { ...listener(pop3, 'NOVAMAIL_POP3_PORT'),
          commands: 'CAPA/USER/PASS/STAT/LIST/RETR/TOP/DELE/RSET/UIDL/NOOP/QUIT over INBOX; DELE applies only on QUIT; one session per mailbox',
          detail: tlsConfig.tls
            ? 'STLS advertised; USER requires TLS first'
            : 'Plain text until TLS files are configured — private network or TLS proxy only' },
        pop3s: { ...listener(pop3s, 'NOVAMAIL_POP3S_PORT'),
          detail: tlsConfig.tls
            ? 'POP3 over implicit TLS (995)'
            : 'Needs NOVAMAIL_TLS_CERT_FILE and NOVAMAIL_TLS_KEY_FILE; not started without them' },
        caldav: 'not-built', carddav: 'not-built',
        activesync: 'not-claimed', mapi: 'not-claimed', ews: 'not-claimed',
      },
      limits: (tlsConfig.tls
        ? 'STARTTLS configured for SMTP/submission/IMAP/POP3. '
        : 'Plain SMTP/IMAP/POP3 until TLS files are configured — private network or TLS-terminating proxy. ') +
        (dkimConfig.dkim ? 'DKIM signing configured. ' : 'No DKIM signing until configured. ') +
        (inboundAuthEnabled
          ? `Inbound SPF/DKIM/DMARC evaluation on${dmarcEnforce ? ' with DMARC enforcement' : ''}. `
          : 'Inbound SPF/DMARC evaluation off until NOVAMAIL_INBOUND_AUTH=1. ') +
        'Shared mailboxes without an owning directory user cannot log in. ' +
        'External mail is queued until the relay delivers it; it is never reported sent early. ' +
        'No Exchange equivalence is claimed.',
    });
  }));

  app.get('/api/novamail/queue', deps.requireAdmin, wrap(async (_req, res) => {
    const items = await store.listQueue(100);
    res.json(items.map((item) => ({
      id: item.id, envelopeFrom: item.envelopeFrom, recipient: item.recipient,
      status: item.status, attempts: item.attempts, lastError: item.lastError,
      nextAttemptAt: item.nextAttemptAt, createdAt: item.createdAt,
    })));
  }));

  app.post('/api/novamail/queue/:id/retry', deps.requireAdmin, wrap(async (req, res) => {
    const ok = await store.retryQueue(String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Queue item not found' });
    const { enabled } = await relayDeps();
    res.json({ ok: true, note: enabled ? 'Will retry on the next relay pass' : 'Queued; relay is not enabled (Settings > Mail or NOVAMAIL_RELAY=1)' });
  }));

  app.post('/api/novamail/relay/run', deps.requireAdmin, wrap(async (_req, res) => {
    const { deps: rd } = await relayDeps();
    const outcome = await runRelayPass(() => runRelayOnce(store, rd));
    if (outcome.skipped === true) {
      return res.status(409).json({ error: 'A relay pass is already running; queued mail will be picked up by it or the next pass' });
    }
    return res.json(outcome.result);
  }));

  // ---- Settings > Mail: SMTP GUI, discovery, templates, test send ----
  // Admin only. Password is write-only (encrypted at rest, never
  // returned). NovaCloud branding only; Nova Horizon is the suite.
  app.get('/api/novamail/settings', deps.requireAdmin, wrap(async (_req, res) => {
    const settings = await loadMailSettings(deps.pool, process.env);
    res.json(publicMailSettings(settings, process.env));
  }));

  app.put('/api/novamail/settings', deps.requireAdmin, wrap(async (req, res) => {
    const existing = await loadMailSettings(deps.pool, process.env);
    const verdict = validateMailSettings(req.body || {}, existing,
      String(process.env.SESSION_SECRET || ''));
    if (!verdict.ok) return res.status(400).json({ error: (verdict as { errors: string[] }).errors.join('; ') });
    await saveMailSettings(deps.pool, verdict.settings);
    res.json(publicMailSettings(verdict.settings, process.env));
  }));

  app.post('/api/novamail/settings/discover', deps.requireAdmin, wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim();
    if (!isEmailAddress(email)) {
      return res.status(400).json({ error: 'Enter a valid email address to discover mail settings' });
    }
    res.json(await discoverMailSettings(email));
  }));

  app.post('/api/novamail/settings/preview', deps.requireAdmin, wrap(async (req, res) => {
    const settings = await loadMailSettings(deps.pool, process.env);
    const id = (['password_reset', 'email_verify', 'test'].includes(String(req.body?.template))
      ? req.body.template : 'test') as MailTemplateId;
    const template = req.body?.subject || req.body?.body
      ? { subject: String(req.body.subject || settings.templates[id].subject),
          body: String(req.body.body || settings.templates[id].body) }
      : settings.templates[id];
    const base = String(process.env.NOVA_PUBLIC_URL || 'https://novacloud.example').replace(/\/$/, '');
    res.json(renderMailTemplate(template, {
      name: 'Sample User', link: `${base}/?sampleToken=preview-only`,
      expiry: 'This link expires in 30 minutes and can be used once.',
    }, settings.footer));
  }));

  app.post('/api/novamail/settings/test', deps.requireAdmin, wrap(async (req, res) => {
    const to = String(req.body?.to || '').trim().toLowerCase();
    if (!isEmailAddress(to)) return res.status(400).json({ error: 'Enter a valid test recipient address' });
    const settings = await loadMailSettings(deps.pool, process.env);
    if (!settings.fromAddress) {
      return res.status(400).json({ error: 'Set a From address in Settings > Mail first', state: 'not_configured' });
    }
    const rendered = renderMailTemplate(settings.templates.test,
      { name: to }, settings.footer);
    const raw = buildRawMail({
      fromName: settings.fromName, fromAddress: settings.fromAddress,
      to, subject: rendered.subject, text: rendered.text, html: rendered.html,
    });
    const finish = async (ok: boolean, error: string | null, note: string) => {
      const updated = { ...settings, lastTestAt: new Date().toISOString(),
        lastTestOk: ok, lastTestError: error };
      await saveMailSettings(deps.pool, updated).catch(() => undefined);
      res.json({ ok, note, state: ok ? 'verified' : 'failed', error });
    };
    if (settings.mode === 'smarthost') {
      if (!settings.host) return res.status(400).json({ error: 'Set the smart-host host first', state: 'not_configured' });
      try {
        await deliverViaSmartHost(
          { id: 'test', envelopeFrom: settings.fromAddress, recipient: to,
            raw: Buffer.from(raw), status: 'queued', attempts: 0,
            lastError: null, nextAttemptAt: new Date(), createdAt: new Date() } as QueuedMail,
          { host: settings.host, port: settings.port, security: settings.security,
            username: settings.username || undefined,
            password: smartHostPassword(settings, String(process.env.SESSION_SECRET || '')) || undefined },
          { dkim: dkimConfig.dkim });
        return finish(true, null, 'Test message accepted by the smart host');
      } catch (error: any) {
        return finish(false, String(error?.message || error).slice(0, 500),
          'Test message was not accepted by the smart host');
      }
    }
    // MX mode: queue honestly; verified only means a relay accepted
    // it, which a queued message has not proven yet.
    await deps.pool.query(
      'INSERT INTO mail_outbound_queue (envelope_from, recipient, raw) VALUES ($1, $2, $3)',
      [settings.fromAddress, to, Buffer.from(raw)]);
    const { enabled } = await relayDeps();
    res.json({ ok: true, state: 'configured_unverified',
      note: enabled
        ? 'Test message queued; the relay will deliver it to the recipient MX'
        : 'Test message queued; enable the relay in Settings > Mail to deliver it' });
  }));

  return { smtp, submission, imap, smtps, imaps, pop3, pop3s, relayEnabled, store };
}
