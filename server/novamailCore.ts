// NovaMail pure helpers: address/header parsing, IMAP sequence sets and
// envelope rendering, SMTP dot-stuffing. No I/O here; the protocol servers
// and stores live in novamail.ts. Nothing in this file invents mail data —
// every value is parsed from the real message bytes.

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
