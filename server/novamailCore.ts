// NovaMail pure helpers: address/header parsing, IMAP sequence sets and
// envelope rendering, SMTP dot-stuffing. No I/O here; the protocol servers
// and stores live in novamail.ts. Nothing in this file invents mail data —
// every value is parsed from the real message bytes.
import crypto from 'node:crypto';

export const DEFAULT_FOLDERS = ['INBOX', 'Sent', 'Drafts', 'Trash', 'Junk'] as const;
export const SYSTEM_FLAGS = ['\\Seen', '\\Answered', '\\Flagged', '\\Deleted', '\\Draft'] as const;

export function normalizeAddress(value: string): string | null {
  const address = String(value || '').trim().replace(/^<|>$/g, '').trim().toLowerCase();
  if (!address || address.length > 254) return null;
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) return null;
  return address;
}

export function addressDomain(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1);
}

/** Parse an SMTP path argument: `FROM:<a@b> SIZE=123` / `TO:<a@b>`. */
export function parseSmtpPath(rest: string): { address: string; params: Record<string, string> } | null {
  const match = /^\s*<([^>]*)>\s*(.*)$/.exec(rest);
  if (!match) return null;
  const params: Record<string, string> = {};
  for (const token of match[2].trim().split(/\s+/).filter(Boolean)) {
    const eq = token.indexOf('=');
    if (eq > 0) params[token.slice(0, eq).toUpperCase()] = token.slice(eq + 1);
    else params[token.toUpperCase()] = '';
  }
  // Empty reverse-path <> is legal for bounces.
  if (match[1].trim() === '') return { address: '', params };
  const address = normalizeAddress(match[1]);
  return address ? { address, params } : null;
}

export function dotStuff(raw: Buffer): Buffer {
  const text = raw.toString('latin1').replace(/\r\n|\r|\n/g, '\r\n');
  const stuffed = text.replace(/^\./gm, '..');
  return Buffer.from(stuffed.endsWith('\r\n') ? stuffed : `${stuffed}\r\n`, 'latin1');
}

export function dotUnstuff(text: string): string {
  return text.replace(/^\.\./gm, '.');
}

export interface ParsedHeaders {
  headers: Map<string, string[]>;
  headerBytes: number;
  subject: string;
  from: string;
  to: string;
  date: string;
  messageId: string;
}

export function parseHeaders(raw: Buffer): ParsedHeaders {
  const text = raw.toString('latin1');
  const splitAt = text.indexOf('\r\n\r\n');
  const splitLf = text.indexOf('\n\n');
  let head: string;
  let headerBytes: number;
  if (splitAt >= 0 && (splitLf < 0 || splitAt <= splitLf)) {
    head = text.slice(0, splitAt);
    headerBytes = splitAt + 4;
  } else if (splitLf >= 0) {
    head = text.slice(0, splitLf);
    headerBytes = splitLf + 2;
  } else {
    head = text;
    headerBytes = raw.length;
  }
  const headers = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of head.split(/\r\n|\n/)) {
    if (/^[ \t]/.test(line) && current) {
      const list = headers.get(current)!;
      list[list.length - 1] += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) { current = null; continue; }
    current = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const list = headers.get(current) || [];
    list.push(value);
    headers.set(current, list);
  }
  const first = (name: string) => headers.get(name)?.[0] || '';
  return {
    headers, headerBytes,
    subject: decodeEncodedWords(first('subject')),
    from: first('from'), to: first('to'), date: first('date'),
    messageId: first('message-id'),
  };
}

/** Decode RFC 2047 encoded-words (=?utf-8?B?...?= / ?Q?) for display/search. */
export function decodeEncodedWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, charset, enc, data) => {
    try {
      const bytes = enc.toLowerCase() === 'b'
        ? Buffer.from(data, 'base64')
        : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9a-fA-F]{2})/g,
            (_h: string, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
      return new TextDecoder(String(charset).toLowerCase()).decode(bytes);
    } catch {
      return data;
    }
  });
}

export function imapQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ')}"`;
}

function imapNString(value: string): string {
  return value ? imapQuote(value) : 'NIL';
}

interface EnvelopeAddress { name: string; mailbox: string; host: string }

export function parseAddressList(value: string): EnvelopeAddress[] {
  if (!value.trim()) return [];
  const out: EnvelopeAddress[] = [];
  // Split on commas outside quotes.
  const parts: string[] = [];
  let depth = false;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '"') depth = !depth;
    if (value[i] === ',' && !depth) { parts.push(value.slice(start, i)); start = i + 1; }
  }
  parts.push(value.slice(start));
  for (const part of parts) {
    const angled = /^(.*?)<([^>]*)>\s*$/.exec(part.trim());
    const rawAddress = (angled ? angled[2] : part).trim();
    const address = normalizeAddress(rawAddress);
    if (!address) continue;
    const name = angled ? decodeEncodedWords(angled[1].trim().replace(/^"|"$/g, '')) : '';
    const at = address.lastIndexOf('@');
    out.push({ name, mailbox: address.slice(0, at), host: address.slice(at + 1) });
  }
  return out;
}

function envelopeAddressList(value: string): string {
  const list = parseAddressList(value);
  if (!list.length) return 'NIL';
  return `(${list.map((a) =>
    `(${imapNString(a.name)} NIL ${imapQuote(a.mailbox)} ${imapQuote(a.host)})`).join(' ')})`;
}

/** RFC 3501 ENVELOPE structure built from the real headers. */
export function imapEnvelope(raw: Buffer): string {
  const h = parseHeaders(raw);
  const from = envelopeAddressList(h.from);
  const sender = envelopeAddressList(h.headers.get('sender')?.[0] || h.from);
  const replyTo = envelopeAddressList(h.headers.get('reply-to')?.[0] || h.from);
  const to = envelopeAddressList(h.to);
  const cc = envelopeAddressList(h.headers.get('cc')?.[0] || '');
  const bcc = envelopeAddressList(h.headers.get('bcc')?.[0] || '');
  const inReplyTo = h.headers.get('in-reply-to')?.[0] || '';
  return `(${imapNString(h.date)} ${imapNString(h.subject)} ${from} ${sender} ${replyTo} ${to} ${cc} ${bcc} ${imapNString(inReplyTo)} ${imapNString(h.messageId)})`;
}

export function imapInternalDate(date: Date): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getUTCDate())}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
}

/**
 * Parse an IMAP sequence-set ("1,3:5,9:*") against an ordered list of ids
 * (sequence numbers are 1-based positions, or UIDs when byUid). Returns the
 * matched positions (0-based indexes into ids), ascending, deduplicated.
 */
export function parseSequenceSet(set: string, ids: number[], byUid: boolean): number[] | null {
  if (!set || ids.length === 0) return set ? [] : null;
  const maxValue = byUid ? Math.max(...ids) : ids.length;
  const matched = new Set<number>();
  for (const part of set.split(',')) {
    const range = /^(\d+|\*)(?::(\d+|\*))?$/.exec(part.trim());
    if (!range) return null;
    const lo = range[1] === '*' ? maxValue : Number(range[1]);
    const hi = range[2] === undefined ? lo : range[2] === '*' ? maxValue : Number(range[2]);
    const [from, to] = lo <= hi ? [lo, hi] : [hi, lo];
    ids.forEach((id, index) => {
      const value = byUid ? id : index + 1;
      if (value >= from && value <= to) matched.add(index);
    });
  }
  return [...matched].sort((a, b) => a - b);
}

export function normalizeFlags(flags: string[]): string[] {
  const out: string[] = [];
  for (const flag of flags) {
    const canonical = SYSTEM_FLAGS.find((f) => f.toLowerCase() === flag.toLowerCase());
    const value = canonical || (/^[A-Za-z0-9_-]+$/.test(flag) ? flag : null);
    if (value && value !== '\\Recent' && !out.includes(value)) out.push(value);
  }
  return out;
}

export function applyFlagChange(current: string[], mode: 'set' | 'add' | 'remove', flags: string[]): string[] {
  const next = mode === 'set' ? [] : [...current];
  if (mode === 'remove') return next.filter((f) => !flags.includes(f));
  for (const flag of flags) if (!next.includes(flag)) next.push(flag);
  return next;
}

/** Folder names: no hierarchy tricks, no control chars, INBOX canonical. */
export function normalizeFolderName(name: string): string | null {
  const trimmed = String(name || '').trim();
  if (!trimmed || trimmed.length > 200) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (trimmed.toLowerCase() === 'inbox') return 'INBOX';
  if (trimmed.includes('..') || trimmed.startsWith('/') || trimmed.endsWith('/')) return null;
  return trimmed;
}

export class MailQuotaError extends Error {
  constructor(address: string) {
    super(`Mailbox ${address} is over quota`);
    this.name = 'MailQuotaError';
  }
}

// ---------------------------------------------------------------------------
// DKIM (RFC 6376) rsa-sha256 signing + verification. Relaxed/relaxed is
// what NovaMail signs with; verification also accepts simple canonicalization
// so inbound signatures from other servers can be checked. The private key
// is operator-supplied (env file path) — never generated silently and never
// logged. Publishing the selector TXT record stays an operator DNS action;
// dkimDnsRecord() renders the exact record to publish.
// ---------------------------------------------------------------------------
export interface DkimSignOptions {
  domain: string;
  selector: string;
  privateKeyPem: string;
  /** Header names to sign; defaults to the usual identity headers present. */
  headers?: string[];
  timestampSeconds?: number;
}

const DKIM_DEFAULT_HEADERS = [
  'from', 'to', 'cc', 'subject', 'date', 'message-id', 'mime-version',
  'content-type', 'reply-to',
];

interface RawHeader { name: string; raw: string }

function splitMessage(raw: Buffer): { headers: RawHeader[]; body: Buffer } {
  const text = raw.toString('latin1');
  const splitAt = text.indexOf('\r\n\r\n');
  const splitLf = text.indexOf('\n\n');
  let head: string; let bodyStart: number;
  if (splitAt >= 0 && (splitLf < 0 || splitAt <= splitLf)) {
    head = text.slice(0, splitAt); bodyStart = splitAt + 4;
  } else if (splitLf >= 0) {
    head = text.slice(0, splitLf); bodyStart = splitLf + 2;
  } else {
    head = text; bodyStart = raw.length;
  }
  const headers: RawHeader[] = [];
  for (const line of head.split(/\r\n|\n/)) {
    if (/^[ \t]/.test(line) && headers.length) {
      headers[headers.length - 1].raw += `\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({ name: line.slice(0, colon).trim().toLowerCase(), raw: line });
  }
  return { headers, body: raw.subarray(bodyStart) };
}

function canonHeaderRelaxed(raw: string): string {
  const colon = raw.indexOf(':');
  const name = raw.slice(0, colon).trim().toLowerCase();
  const value = raw.slice(colon + 1).replace(/\r\n[ \t]+/g, ' ')
    .replace(/[ \t]+/g, ' ').trim();
  return `${name}:${value}`;
}

function canonHeader(raw: string, mode: string): string {
  return mode === 'simple' ? raw : canonHeaderRelaxed(raw);
}

function canonBody(body: Buffer, mode: string): Buffer {
  const text = body.toString('latin1').replace(/\r\n|\r|\n/g, '\r\n');
  if (mode === 'simple') {
    if (!text) return Buffer.from('\r\n', 'latin1');
    return Buffer.from(text.endsWith('\r\n') ? text : `${text}\r\n`, 'latin1');
  }
  const lines = text.split('\r\n').map((line) =>
    line.replace(/[ \t]+/g, ' ').replace(/[ \t]+$/, ''));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length) return Buffer.alloc(0);
  return Buffer.from(`${lines.join('\r\n')}\r\n`, 'latin1');
}

function pickHeaders(headers: RawHeader[], names: string[], mode: string): string[] {
  // Bottom-up per RFC 6376 so a header prepended later cannot shadow the
  // signed instance. A named header that is absent canonicalizes as empty
  // (that is how oversigning From works).
  const used = new Set<number>();
  return names.map((name) => {
    for (let i = headers.length - 1; i >= 0; i -= 1) {
      if (!used.has(i) && headers[i].name === name) {
        used.add(i);
        return canonHeader(headers[i].raw, mode);
      }
    }
    return `${name}:`;
  });
}

function foldSignatureHeader(value: string): string {
  const parts: string[] = [];
  let line = 'DKIM-Signature:';
  for (const token of value.split('; ')) {
    const piece = parts.length || line !== 'DKIM-Signature:' ? `${token};` : `${token};`;
    if (line.length + piece.length + 1 > 76 && line !== 'DKIM-Signature:') {
      parts.push(line);
      line = `\t${piece}`;
    } else {
      line = `${line} ${piece}`;
    }
  }
  parts.push(line.replace(/;$/, ''));
  return parts.join('\r\n');
}

/** Sign a raw message; returns a new buffer with DKIM-Signature prepended. */
export function dkimSign(raw: Buffer, options: DkimSignOptions): Buffer {
  const domain = options.domain.trim().toLowerCase();
  const selector = options.selector.trim().toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(domain) || !/^[a-z0-9._-]+$/.test(selector)) {
    throw new Error('DKIM domain/selector is invalid');
  }
  const { headers, body } = splitMessage(raw);
  if (!headers.some((h) => h.name === 'from')) {
    throw new Error('DKIM requires a From header');
  }
  const present = new Set(headers.map((h) => h.name));
  const signed = (options.headers || DKIM_DEFAULT_HEADERS)
    .map((h) => h.toLowerCase())
    .filter((h) => h === 'from' || present.has(h));
  // Oversign From: a second From added after signing breaks verification.
  const headerList = [...signed, 'from'];
  const bodyHash = crypto.createHash('sha256')
    .update(canonBody(body, 'relaxed')).digest('base64');
  const timestamp = options.timestampSeconds || Math.floor(Date.now() / 1000);
  const unsigned = `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${domain}; ` +
    `s=${selector}; t=${timestamp}; h=${headerList.join(':')}; ` +
    `bh=${bodyHash}; b=`;
  const signingInput = [
    ...pickHeaders(headers, headerList, 'relaxed'),
    canonHeaderRelaxed(`DKIM-Signature: ${unsigned}`),
  ].join('\r\n');
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'latin1'),
    options.privateKeyPem).toString('base64');
  const header = foldSignatureHeader(`${unsigned}${signature}`);
  return Buffer.concat([Buffer.from(`${header}\r\n`, 'latin1'), raw]);
}

export function dkimAlreadySigned(raw: Buffer, domain: string, selector: string): boolean {
  const { headers } = splitMessage(raw);
  return headers.some((h) => h.name === 'dkim-signature'
    && new RegExp(`\\bd=${domain.replace(/\./g, '\\.')}\\b`, 'i').test(h.raw)
    && new RegExp(`\\bs=${selector}\\b`, 'i').test(h.raw));
}

export interface DkimVerifyResult {
  valid: boolean;
  reason: string;
  domain?: string;
  selector?: string;
}

/** Verify the first DKIM-Signature against a supplied public key (PEM). */
export function dkimVerify(raw: Buffer, publicKeyPem: string,
  match?: { domain: string; selector: string }): DkimVerifyResult {
  const { headers, body } = splitMessage(raw);
  const sigIndex = headers.findIndex((h) => h.name === 'dkim-signature'
    && (!match || (new RegExp(`\\bd=${match.domain.replace(/\./g, '\\.')}\\b`, 'i').test(h.raw)
      && new RegExp(`\\bs=${match.selector}\\b`, 'i').test(h.raw))));
  if (sigIndex < 0) return { valid: false, reason: 'no DKIM-Signature header' };
  const sigHeader = headers[sigIndex];
  const tags = new Map<string, string>();
  for (const part of sigHeader.raw.slice(sigHeader.raw.indexOf(':') + 1).split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) tags.set(part.slice(0, eq).trim().toLowerCase(),
      part.slice(eq + 1).replace(/\s+/g, ''));
  }
  const domain = tags.get('d'); const selector = tags.get('s');
  if (tags.get('v') !== '1' || tags.get('a') !== 'rsa-sha256' || !domain || !selector) {
    return { valid: false, reason: 'unsupported DKIM signature', domain, selector };
  }
  const [headerMode, bodyMode] = (tags.get('c') || 'simple/simple').split('/');
  const bodyHash = crypto.createHash('sha256')
    .update(canonBody(body, bodyMode || 'simple')).digest('base64');
  if (bodyHash !== tags.get('bh')) {
    return { valid: false, reason: 'body hash mismatch', domain, selector };
  }
  const signedNames = (tags.get('h') || '').split(':').filter(Boolean);
  const rest = headers.filter((_, i) => i !== sigIndex);
  const unsignedRaw = sigHeader.raw.replace(/(\bb=)[^;]*/i, '$1');
  const signingInput = [
    ...pickHeaders(rest, signedNames, headerMode || 'simple'),
    canonHeader(unsignedRaw, headerMode || 'simple'),
  ].join('\r\n');
  try {
    const valid = crypto.verify('RSA-SHA256', Buffer.from(signingInput, 'latin1'),
      publicKeyPem, Buffer.from(tags.get('b') || '', 'base64'));
    return { valid, reason: valid ? 'signature verified' : 'signature mismatch', domain, selector };
  } catch (error) {
    return { valid: false, reason: `verify failed: ${(error as Error).message}`, domain, selector };
  }
}

/** Exact DNS TXT record the operator publishes for this selector. */
export function dkimDnsRecord(domain: string, selector: string, publicKeyPem: string): {
  name: string; type: 'TXT'; value: string;
} {
  const der = crypto.createPublicKey(publicKeyPem)
    .export({ type: 'spki', format: 'der' }).toString('base64');
  return {
    name: `${selector}._domainkey.${domain}`,
    type: 'TXT',
    value: `v=DKIM1; k=rsa; p=${der}`,
  };
}

/** Public key PEM from a DKIM DNS TXT value (for inbound verification). */
export function dkimPublicKeyFromDnsTxt(txt: string): string {
  const match = /(?:^|;)\s*p=([A-Za-z0-9+/= \t]+)/.exec(txt);
  if (!match) throw new Error('DKIM TXT record has no p= key');
  const der = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' })
    .export({ type: 'spki', format: 'pem' }).toString();
}
