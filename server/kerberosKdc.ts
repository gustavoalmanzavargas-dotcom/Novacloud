// NovaGate Kerberos KDC wire protocol (RFC 4120 AS/TGS exchanges,
// RFC 3961 simplified profile, RFC 3962 aes256-cts-hmac-sha1-96 only).
//
// This is the KDC the principal registry was built for: principals
// registered through POST /api/novagate/kerberos/principals carry real
// RFC 3962 keys, and this module answers AS-REQ/TGS-REQ on the wire
// (UDP + TCP, opt-in via NOVAGATE_KDC_PORT) using those keys. The
// krbtgt/<REALM> key is generated on first use and stored encrypted
// through the same at-rest scheme as every other principal key.
//
// Honesty rules: only etype 18 is offered; preauthentication
// (PA-ENC-TIMESTAMP) is required; no PAC/authorization data is issued;
// cross-realm, referrals, FAST, PKINIT and renewable-ticket renewal
// (TGS renew) are not built. Interop is proven against this module's
// own client-side codec plus the RFC 3962 Appendix B ciphertext-
// stealing vectors — a real MIT krb5 / Windows client still has to be
// tested against a deployed instance before production reliance, and
// the status API says so.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';

export const KRB_ETYPE_AES256 = 18;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const TGT_LIFETIME_MS = 10 * 3600 * 1000;
const TGT_RENEW_MS = 7 * 24 * 3600 * 1000;
const SERVICE_LIFETIME_MS = 10 * 3600 * 1000;

// ---------------------------------------------------------------------------
// DER codec (the Kerberos subset: application/context tags, SEQUENCE,
// INTEGER, OCTET STRING, GeneralString, GeneralizedTime, BIT STRING)
// ---------------------------------------------------------------------------
export interface DerNode {
  cls: number; // 0 universal, 1 application, 2 context, 3 private
  constructed: boolean;
  tag: number;
  content: Buffer;
  children: DerNode[];
  raw: Buffer;
}

function derLength(len: number): Buffer {
  if (len < 128) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTlv(firstByte: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([firstByte]), derLength(content.length), content]);
}
const seq = (...parts: Buffer[]) => derTlv(0x30, Buffer.concat(parts));
const ctx = (n: number, inner: Buffer) => derTlv(0xa0 + n, inner);
const app = (n: number, inner: Buffer) => derTlv(0x60 + n, inner);
function derInt(value: number): Buffer {
  let v = Math.trunc(value);
  const bytes: number[] = [];
  if (v === 0) bytes.push(0);
  while (v > 0) { bytes.unshift(v & 0xff); v = Math.floor(v / 256); }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return derTlv(0x02, Buffer.from(bytes));
}
const derOctet = (data: Buffer) => derTlv(0x04, data);
const derGeneralString = (s: string) => derTlv(0x1b, Buffer.from(s, 'ascii'));
function derTime(date: Date): Buffer {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const s = `${p(date.getUTCFullYear(), 4)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  return derTlv(0x18, Buffer.from(s, 'ascii'));
}
function derBitString32(bits: number[]): Buffer {
  const bytes = Buffer.alloc(4);
  for (const bit of bits) bytes[bit >> 3] |= 0x80 >> (bit & 7);
  return derTlv(0x03, Buffer.concat([Buffer.from([0]), bytes]));
}

export function derParse(buf: Buffer, offset = 0): { node: DerNode; next: number } {
  if (offset + 2 > buf.length) throw new Error('truncated DER');
  const first = buf[offset];
  const cls = first >> 6;
  const constructed = (first & 0x20) !== 0;
  let tag = first & 0x1f;
  let pos = offset + 1;
  if (tag === 0x1f) {
    tag = 0;
    for (;;) {
      if (pos >= buf.length) throw new Error('truncated DER tag');
      const b = buf[pos++];
      tag = tag * 128 + (b & 0x7f);
      if (!(b & 0x80)) break;
    }
  }
  if (pos >= buf.length) throw new Error('truncated DER length');
  let len = buf[pos++];
  if (len & 0x80) {
    const count = len & 0x7f;
    if (count === 0 || count > 4 || pos + count > buf.length) throw new Error('bad DER length');
    len = 0;
    for (let i = 0; i < count; i++) len = len * 256 + buf[pos++];
  }
  if (pos + len > buf.length) throw new Error('truncated DER content');
  const content = buf.subarray(pos, pos + len);
  const children: DerNode[] = [];
  if (constructed) {
    let childPos = 0;
    while (childPos < content.length) {
      const parsed = derParse(content, childPos);
      children.push(parsed.node);
      childPos = parsed.next;
    }
  }
  return {
    node: { cls, constructed, tag, content: Buffer.from(content), children, raw: Buffer.from(buf.subarray(offset, pos + len)) },
    next: pos + len,
  };
}
function field(node: DerNode, n: number): DerNode | undefined {
  return node.children.find((c) => c.cls === 2 && c.tag === n);
}
function fieldInner(node: DerNode, n: number): DerNode | undefined {
  const f = field(node, n);
  return f?.children[0];
}
function intValue(node: DerNode | undefined): number | undefined {
  if (!node) return undefined;
  let v = 0;
  for (const b of node.content) v = v * 256 + b;
  return v;
}
function stringValue(node: DerNode | undefined): string | undefined {
  return node ? node.content.toString('ascii') : undefined;
}
function timeValue(node: DerNode | undefined): Date | undefined {
  const s = stringValue(node);
  if (!s) return undefined;
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) return undefined;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}
function principalName(node: DerNode | undefined): { type: number; parts: string[] } | undefined {
  if (!node) return undefined;
  const type = intValue(fieldInner(node, 0)) ?? 1;
  const seqNode = fieldInner(node, 1);
  const parts = (seqNode?.children ?? []).map((c) => c.content.toString('ascii'));
  return { type, parts };
}
function encodePrincipal(parts: string[], type = 1): Buffer {
  return seq(ctx(0, derInt(type)), ctx(1, seq(...parts.map(derGeneralString))));
}
function encodeEncryptedData(etype: number, kvno: number | undefined, cipher: Buffer): Buffer {
  const parts = [ctx(0, derInt(etype))];
  if (kvno !== undefined) parts.push(ctx(1, derInt(kvno)));
  parts.push(ctx(2, derOctet(cipher)));
  return seq(...parts);
}
function parseEncryptedData(node: DerNode | undefined): { etype: number; kvno?: number; cipher: Buffer } | undefined {
  if (!node) return undefined;
  const etype = intValue(fieldInner(node, 0));
  const cipherNode = fieldInner(node, 2);
  if (etype === undefined || !cipherNode) return undefined;
  return { etype, kvno: intValue(fieldInner(node, 1)), cipher: cipherNode.content };
}
function encodeKey(key: Buffer): Buffer {
  return seq(ctx(0, derInt(KRB_ETYPE_AES256)), ctx(1, derOctet(key)));
}

// ---------------------------------------------------------------------------
// RFC 3961 simplified profile + RFC 3962 AES-CTS-HMAC-SHA1-96
// ---------------------------------------------------------------------------
function nFold(input: Buffer, outBits: number): Buffer {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const lcm = (a: number, b: number) => (a * b) / gcd(a, b);
  const inBits = input.length * 8;
  const size = lcm(inBits, outBits);
  const expanded = Buffer.alloc(size / 8);
  for (let i = 0; i < size / inBits; i++) {
    const shift = (13 * i) % inBits;
    const rotated = Buffer.alloc(input.length);
    for (let bit = 0; bit < inBits; bit++) {
      const src = (bit + shift) % inBits;
      if (input[src >> 3] & (0x80 >> (src & 7))) rotated[bit >> 3] |= 0x80 >> (bit & 7);
    }
    rotated.copy(expanded, (i * inBits) / 8);
  }
  const out = Buffer.alloc(outBits / 8);
  for (let i = 0; i < size / outBits; i++) {
    const chunk = expanded.subarray((i * outBits) / 8, ((i + 1) * outBits) / 8);
    let carry = 0;
    for (let j = out.length - 1; j >= 0; j--) {
      const sum = out[j] + chunk[j] + carry;
      out[j] = sum & 0xff;
      carry = sum >> 8;
    }
    while (carry) {
      for (let j = out.length - 1; j >= 0 && carry; j--) {
        const sum = out[j] + carry;
        out[j] = sum & 0xff;
        carry = sum >> 8;
      }
    }
  }
  return out;
}
function aesBlock(key: Buffer, block: Buffer, decrypt = false): Buffer {
  const algo = key.length === 16 ? 'aes-128-ecb' : 'aes-256-ecb';
  const cipher = decrypt
    ? crypto.createDecipheriv(algo, key, null)
    : crypto.createCipheriv(algo, key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(block), cipher.final()]);
}
const xorBuf = (a: Buffer, b: Buffer) => Buffer.from(a.map((x, i) => x ^ b[i]));

/** DK(base key, constant) per RFC 3961 §5.1. */
export function kerberosDeriveKey(baseKey: Buffer, constant: Buffer): Buffer {
  const folded = nFold(constant, 128);
  const out: Buffer[] = [];
  let block = aesBlock(baseKey, folded);
  out.push(block);
  while (Buffer.concat(out).length < baseKey.length) {
    block = aesBlock(baseKey, block);
    out.push(block);
  }
  return Buffer.concat(out).subarray(0, baseKey.length);
}
function usageKey(baseKey: Buffer, usage: number, kind: 0xaa | 0x55 | 0x99): Buffer {
  const constant = Buffer.alloc(5);
  constant.writeUInt32BE(usage >>> 0, 0);
  constant[4] = kind;
  return kerberosDeriveKey(baseKey, constant);
}

/** AES CBC ciphertext stealing (CBC-CS3), RFC 3962 §5. IV is zero in
 *  the Kerberos profile (the confounder plays the IV role). */
export function aesCtsEncrypt(key: Buffer, data: Buffer): Buffer {
  if (data.length <= 16) {
    const padded = Buffer.alloc(16);
    data.copy(padded);
    return aesBlock(key, padded);
  }
  const n = Math.ceil(data.length / 16);
  const m = data.length - 16 * (n - 1);
  const out: Buffer[] = [];
  let prev: Buffer = Buffer.alloc(16);
  for (let i = 0; i < n - 2; i++) {
    prev = aesBlock(key, xorBuf(data.subarray(i * 16, (i + 1) * 16), prev));
    out.push(prev);
  }
  const pn1 = data.subarray((n - 2) * 16, (n - 1) * 16);
  const pn = data.subarray((n - 1) * 16);
  const y = aesBlock(key, xorBuf(pn1, prev));
  const pnPadded = Buffer.concat([pn, Buffer.alloc(16 - m)]);
  const cn1 = aesBlock(key, xorBuf(pnPadded, y));
  return Buffer.concat([...out, cn1, y.subarray(0, m)]);
}
export function aesCtsDecrypt(key: Buffer, data: Buffer): Buffer {
  if (data.length <= 16) return aesBlock(key, data, true);
  const n = Math.ceil(data.length / 16);
  const m = data.length - 16 * (n - 1);
  const out: Buffer[] = [];
  let prev: Buffer = Buffer.alloc(16);
  for (let i = 0; i < n - 2; i++) {
    const c = data.subarray(i * 16, (i + 1) * 16);
    out.push(xorBuf(aesBlock(key, c, true), prev));
    prev = Buffer.from(c);
  }
  const cn1 = data.subarray((n - 2) * 16, (n - 1) * 16);
  const cnStar = data.subarray((n - 1) * 16);
  const d = aesBlock(key, cn1, true); // (Pn || 0…) XOR Y
  const y = Buffer.concat([cnStar, d.subarray(m)]);
  const pn = xorBuf(d.subarray(0, m), cnStar);
  const pn1 = xorBuf(aesBlock(key, y, true), prev);
  return Buffer.concat([...out, pn1, pn]);
}

/** Encrypt with confounder + HMAC-SHA1-96 trailer (RFC 3961 profile). */
export function kerberosEncrypt(baseKey: Buffer, usage: number, plaintext: Buffer): Buffer {
  const ke = usageKey(baseKey, usage, 0xaa);
  const ki = usageKey(baseKey, usage, 0x55);
  const body = Buffer.concat([crypto.randomBytes(16), plaintext]);
  const cipher = aesCtsEncrypt(ke, body);
  const mac = crypto.createHmac('sha1', ki).update(body).digest().subarray(0, 12);
  return Buffer.concat([cipher, mac]);
}
export function kerberosDecrypt(baseKey: Buffer, usage: number, data: Buffer): Buffer {
  if (data.length < 16 + 12) throw new Error('ciphertext too short');
  const ke = usageKey(baseKey, usage, 0xaa);
  const ki = usageKey(baseKey, usage, 0x55);
  const body = aesCtsDecrypt(ke, data.subarray(0, data.length - 12));
  const expected = crypto.createHmac('sha1', ki).update(body).digest().subarray(0, 12);
  if (!crypto.timingSafeEqual(expected, data.subarray(data.length - 12))) {
    throw new Error('integrity check failed');
  }
  return body.subarray(16);
}
/** hmac-sha1-96-aes256 checksum (sumtype 16), RFC 3961 Kc derivation. */
export function kerberosChecksum(baseKey: Buffer, usage: number, data: Buffer): Buffer {
  const kc = usageKey(baseKey, usage, 0x99);
  return crypto.createHmac('sha1', kc).update(data).digest().subarray(0, 12);
}

// ---------------------------------------------------------------------------
// KDC core: pure request -> response over an injected principal store,
// so tests drive the real wire codec without a database.
// ---------------------------------------------------------------------------
export interface KdcPrincipal {
  principal: string; // e.g. "gustavo" or "host/server.example.com"
  realm: string;
  key: Buffer; // 32-byte aes256 long-term key
  kvno: number;
  enabled: boolean;
}
export interface KdcStore {
  /** Look up a principal by name parts joined with '/'. */
  getPrincipal(realm: string, principal: string): Promise<KdcPrincipal | null>;
  /** Return the krbtgt/<realm> principal, creating+storing a random
   *  key on first use. */
  ensureKrbtgt(realm: string): Promise<KdcPrincipal>;
}
export interface KdcOptions {
  realm: string;
  now?: () => Date;
  /** Replay cache shared across requests (authenticator hashes). */
  replayCache?: Map<string, number>;
}

const ERR = {
  C_PRINCIPAL_UNKNOWN: 6,
  S_PRINCIPAL_UNKNOWN: 7,
  ETYPE_NOSUPP: 14,
  PREAUTH_FAILED: 24,
  PREAUTH_REQUIRED: 25,
  BAD_INTEGRITY: 31,
  TKT_EXPIRED: 32,
  TKT_NYV: 33,
  BADMATCH: 36,
  SKEW: 37,
  MSG_TYPE: 60,
  GENERIC: 62,
};

function krbError(opts: {
  code: number; realm: string; sname: string[]; cname?: string[];
  text: string; eData?: Buffer; now: Date;
}): Buffer {
  const parts = [
    ctx(0, derInt(5)), ctx(1, derInt(30)),
    ctx(4, derTime(opts.now)), ctx(5, derInt(opts.now.getUTCMilliseconds() * 1000)),
    ctx(6, derInt(opts.code)),
  ];
  if (opts.cname) {
    parts.push(ctx(7, derGeneralString(opts.realm)));
    parts.push(ctx(8, encodePrincipal(opts.cname)));
  }
  parts.push(ctx(9, derGeneralString(opts.realm)));
  parts.push(ctx(10, encodePrincipal(opts.sname, 2)));
  parts.push(ctx(11, derGeneralString(opts.text)));
  if (opts.eData) parts.push(ctx(12, derOctet(opts.eData)));
  return app(30, seq(...parts));
}

interface ParsedRequest {
  msgType: number;
  padata: Array<{ type: number; value: Buffer }>;
  body: DerNode;
  bodyRaw: Buffer;
  cname?: { type: number; parts: string[] };
  realm: string;
  sname?: { type: number; parts: string[] };
  till?: Date;
  rtime?: Date;
  nonce: number;
  etypes: number[];
}
function parseKdcReq(buf: Buffer): ParsedRequest {
  const { node } = derParse(buf);
  if (node.cls !== 1 || (node.tag !== 10 && node.tag !== 12)) throw new Error('not AS-REQ/TGS-REQ');
  const inner = node.children[0];
  if (!inner) throw new Error('empty KDC-REQ');
  const padataNode = fieldInner(inner, 3);
  const padata = (padataNode?.children ?? []).map((pa) => ({
    type: intValue(fieldInner(pa, 1)) ?? -1,
    value: fieldInner(pa, 2)?.content ?? Buffer.alloc(0),
  }));
  const bodyField = field(inner, 4);
  const body = bodyField?.children[0];
  if (!body || !bodyField) throw new Error('missing req-body');
  const etypeNode = fieldInner(body, 8);
  return {
    msgType: node.tag,
    padata,
    body,
    bodyRaw: body.raw,
    cname: principalName(fieldInner(body, 1)),
    realm: stringValue(fieldInner(body, 2)) ?? '',
    sname: principalName(fieldInner(body, 3)),
    till: timeValue(fieldInner(body, 5)),
    rtime: timeValue(fieldInner(body, 6)),
    nonce: intValue(fieldInner(body, 7)) ?? 0,
    etypes: (etypeNode?.children ?? []).map((c) => intValue(c) ?? -1),
  };
}

function encodeTicket(opts: {
  realm: string; sname: string[]; serviceKey: Buffer; kvno: number;
  sessionKey: Buffer; cname: string[]; flags: number[];
  authtime: Date; starttime: Date; endtime: Date; renewTill?: Date;
}): Buffer {
  const encTicketPart = app(3, seq(
    ctx(0, derBitString32(opts.flags)),
    ctx(1, encodeKey(opts.sessionKey)),
    ctx(2, derGeneralString(opts.realm)),
    ctx(3, encodePrincipal(opts.cname)),
    ctx(4, seq(ctx(0, derInt(0)), ctx(1, derOctet(Buffer.alloc(0))))),
    ctx(5, derTime(opts.authtime)),
    ctx(6, derTime(opts.starttime)),
    ctx(7, derTime(opts.endtime)),
    ...(opts.renewTill ? [ctx(8, derTime(opts.renewTill))] : []),
  ));
  const cipher = kerberosEncrypt(opts.serviceKey, 2, encTicketPart);
  return app(1, seq(
    ctx(0, derInt(5)),
    ctx(1, derGeneralString(opts.realm)),
    ctx(2, encodePrincipal(opts.sname, 2)),
    ctx(3, encodeEncryptedData(KRB_ETYPE_AES256, opts.kvno, cipher)),
  ));
}

function encodeEncRepPart(appTag: number, opts: {
  sessionKey: Buffer; nonce: number; flags: number[];
  authtime: Date; starttime: Date; endtime: Date; renewTill?: Date;
  realm: string; sname: string[];
}): Buffer {
  return app(appTag, seq(
    ctx(0, encodeKey(opts.sessionKey)),
    ctx(1, seq()),
    ctx(2, derInt(opts.nonce)),
    ctx(4, derBitString32(opts.flags)),
    ctx(5, derTime(opts.authtime)),
    ctx(6, derTime(opts.starttime)),
    ctx(7, derTime(opts.endtime)),
    ...(opts.renewTill ? [ctx(8, derTime(opts.renewTill))] : []),
    ctx(9, derGeneralString(opts.realm)),
    ctx(10, encodePrincipal(opts.sname, 2)),
  ));
}

function encodeKdcRep(appTag: number, opts: {
  realm: string; cname: string[]; ticket: Buffer; encPart: Buffer;
}): Buffer {
  return app(appTag, seq(
    ctx(0, derInt(5)),
    ctx(1, derInt(appTag)),
    ctx(3, derGeneralString(opts.realm)),
    ctx(4, encodePrincipal(opts.cname)),
    ctx(5, opts.ticket),
    ctx(6, encodeEncryptedData(KRB_ETYPE_AES256, undefined, opts.encPart)),
  ));
}

const FLAG_FORWARDABLE = 1;
const FLAG_RENEWABLE = 8;
const FLAG_INITIAL = 9;
const FLAG_PRE_AUTHENT = 10;

export async function handleKdcRequest(
  store: KdcStore, options: KdcOptions, request: Buffer,
): Promise<Buffer> {
  const now = (options.now ?? (() => new Date()))();
  const realm = options.realm.toUpperCase();
  let req: ParsedRequest;
  try {
    req = parseKdcReq(request);
  } catch {
    return krbError({ code: ERR.MSG_TYPE, realm, sname: ['krbtgt', realm], text: 'Malformed KDC request', now });
  }
  const snameParts = req.sname?.parts ?? ['krbtgt', realm];
  const fail = (code: number, text: string, eData?: Buffer) => krbError({
    code, realm, sname: snameParts, cname: req.cname?.parts, text, eData, now,
  });
  if (req.realm.toUpperCase() !== realm) {
    return fail(ERR.S_PRINCIPAL_UNKNOWN, `Realm ${req.realm} is not served by this KDC (no cross-realm)`);
  }
  if (req.etypes.length && !req.etypes.includes(KRB_ETYPE_AES256)) {
    return fail(ERR.ETYPE_NOSUPP, 'Only aes256-cts-hmac-sha1-96 (etype 18) is supported');
  }
  try {
    return req.msgType === 10
      ? await handleAsReq(store, realm, req, now, fail)
      : await handleTgsReq(store, options, realm, req, now, fail);
  } catch (error) {
    console.error('KDC request failed', error instanceof Error ? error.message : error);
    return fail(ERR.GENERIC, 'KDC internal error');
  }
}

type Fail = (code: number, text: string, eData?: Buffer) => Buffer;

async function handleAsReq(
  store: KdcStore, realm: string, req: ParsedRequest, now: Date, fail: Fail,
): Promise<Buffer> {
  const cname = req.cname?.parts ?? [];
  if (!cname.length) return fail(ERR.C_PRINCIPAL_UNKNOWN, 'Missing client principal');
  if (req.sname && !(req.sname.parts[0] === 'krbtgt' && req.sname.parts[1]?.toUpperCase() === realm)) {
    return fail(ERR.S_PRINCIPAL_UNKNOWN, 'AS exchange only issues tickets for krbtgt');
  }
  const client = await store.getPrincipal(realm, cname.join('/'));
  if (!client || !client.enabled) {
    return fail(ERR.C_PRINCIPAL_UNKNOWN, `Client principal ${cname.join('/')}@${realm} is not registered`);
  }
  const preauth = req.padata.find((pa) => pa.type === 2);
  if (!preauth) {
    // PA-ETYPE-INFO2 with the real salt, so the client derives the
    // same RFC 3962 key the registry stored.
    const salt = realm + cname.join('');
    const etypeInfo2 = seq(seq(
      ctx(0, derInt(KRB_ETYPE_AES256)),
      ctx(1, derGeneralString(salt)),
      ctx(2, derOctet(Buffer.from([0, 0, 0x10, 0]))),
    ));
    const eData = seq(seq(ctx(1, derInt(19)), ctx(2, derOctet(etypeInfo2))));
    return fail(ERR.PREAUTH_REQUIRED, 'Preauthentication required (PA-ENC-TIMESTAMP)', eData);
  }
  const encData = parseEncryptedData(derParse(preauth.value).node);
  if (!encData || encData.etype !== KRB_ETYPE_AES256) {
    return fail(ERR.ETYPE_NOSUPP, 'Preauthentication must use aes256-cts-hmac-sha1-96');
  }
  let tsNode: DerNode;
  try {
    tsNode = derParse(kerberosDecrypt(client.key, 1, encData.cipher)).node;
  } catch {
    return fail(ERR.PREAUTH_FAILED, 'Preauthentication failed');
  }
  const patimestamp = timeValue(fieldInner(tsNode, 0));
  if (!patimestamp || Math.abs(now.getTime() - patimestamp.getTime()) > CLOCK_SKEW_MS) {
    return fail(ERR.SKEW, 'Clock skew too great');
  }
  const krbtgt = await store.ensureKrbtgt(realm);
  const sessionKey = crypto.randomBytes(32);
  const endtime = new Date(Math.min(
    req.till?.getTime() ?? now.getTime() + TGT_LIFETIME_MS,
    now.getTime() + TGT_LIFETIME_MS,
  ));
  const renewTill = new Date(Math.min(
    req.rtime?.getTime() ?? now.getTime() + TGT_RENEW_MS,
    now.getTime() + TGT_RENEW_MS,
  ));
  const flags = [FLAG_FORWARDABLE, FLAG_RENEWABLE, FLAG_INITIAL, FLAG_PRE_AUTHENT];
  const ticket = encodeTicket({
    realm, sname: ['krbtgt', realm], serviceKey: krbtgt.key, kvno: krbtgt.kvno,
    sessionKey, cname, flags, authtime: now, starttime: now, endtime, renewTill,
  });
  const encPart = kerberosEncrypt(client.key, 3, encodeEncRepPart(25, {
    sessionKey, nonce: req.nonce, flags, authtime: now, starttime: now,
    endtime, renewTill, realm, sname: ['krbtgt', realm],
  }));
  return encodeKdcRep(11, { realm, cname, ticket, encPart });
}

async function handleTgsReq(
  store: KdcStore, options: KdcOptions, realm: string,
  req: ParsedRequest, now: Date, fail: Fail,
): Promise<Buffer> {
  const sname = req.sname?.parts ?? [];
  if (!sname.length) return fail(ERR.S_PRINCIPAL_UNKNOWN, 'Missing service principal');
  const paTgs = req.padata.find((pa) => pa.type === 1);
  if (!paTgs) return fail(ERR.BAD_INTEGRITY, 'PA-TGS-REQ (AP-REQ with TGT) required');
  let apReq: DerNode;
  try {
    apReq = derParse(paTgs.value).node;
  } catch {
    return fail(ERR.BAD_INTEGRITY, 'Malformed AP-REQ');
  }
  if (apReq.cls !== 1 || apReq.tag !== 14) return fail(ERR.BAD_INTEGRITY, 'PA-TGS-REQ is not an AP-REQ');
  const apInner = apReq.children[0];
  const ticketNode = fieldInner(apInner, 3);
  const authenticatorEnc = parseEncryptedData(fieldInner(apInner, 4));
  if (!ticketNode || !authenticatorEnc) return fail(ERR.BAD_INTEGRITY, 'AP-REQ missing ticket/authenticator');
  const ticketInner = ticketNode.children[0];
  const ticketSname = principalName(fieldInner(ticketInner, 2));
  if (!ticketSname || ticketSname.parts[0] !== 'krbtgt') {
    return fail(ERR.BAD_INTEGRITY, 'TGS exchange requires a ticket-granting ticket');
  }
  const ticketEnc = parseEncryptedData(fieldInner(ticketInner, 3));
  if (!ticketEnc || ticketEnc.etype !== KRB_ETYPE_AES256) {
    return fail(ERR.ETYPE_NOSUPP, 'Ticket must use aes256-cts-hmac-sha1-96');
  }
  const krbtgt = await store.ensureKrbtgt(realm);
  let encTicket: DerNode;
  try {
    encTicket = derParse(kerberosDecrypt(krbtgt.key, 2, ticketEnc.cipher)).node;
  } catch {
    return fail(ERR.BAD_INTEGRITY, 'Ticket integrity check failed');
  }
  const encInner = encTicket.children[0];
  const tgtSessionKeyNode = fieldInner(encInner, 1);
  const tgtSessionKey = fieldInner(tgtSessionKeyNode ?? encInner, 1)?.content;
  const cname = principalName(fieldInner(encInner, 3))?.parts ?? [];
  const authtime = timeValue(fieldInner(encInner, 5)) ?? now;
  const starttime = timeValue(fieldInner(encInner, 6));
  const tgtEnd = timeValue(fieldInner(encInner, 7));
  const tgtRenewTill = timeValue(fieldInner(encInner, 8));
  if (!tgtSessionKey || tgtSessionKey.length !== 32 || !cname.length) {
    return fail(ERR.BAD_INTEGRITY, 'Ticket contents invalid');
  }
  if (starttime && starttime.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    return fail(ERR.TKT_NYV, 'Ticket not yet valid');
  }
  if (!tgtEnd || tgtEnd.getTime() <= now.getTime()) {
    return fail(ERR.TKT_EXPIRED, 'Ticket-granting ticket expired');
  }
  if (authenticatorEnc.etype !== KRB_ETYPE_AES256) {
    return fail(ERR.ETYPE_NOSUPP, 'Authenticator must use aes256-cts-hmac-sha1-96');
  }
  let authenticator: DerNode;
  try {
    authenticator = derParse(kerberosDecrypt(tgtSessionKey, 7, authenticatorEnc.cipher)).node;
  } catch {
    return fail(ERR.BAD_INTEGRITY, 'Authenticator integrity check failed');
  }
  const authInner = authenticator.children[0];
  const authCname = principalName(fieldInner(authInner, 2))?.parts ?? [];
  if (authCname.join('/') !== cname.join('/')) {
    return fail(ERR.BADMATCH, 'Authenticator client does not match ticket client');
  }
  const ctime = timeValue(fieldInner(authInner, 5));
  const cusec = intValue(fieldInner(authInner, 4)) ?? 0;
  if (!ctime || Math.abs(now.getTime() - ctime.getTime()) > CLOCK_SKEW_MS) {
    return fail(ERR.SKEW, 'Clock skew too great');
  }
  const replayCache = options.replayCache ?? new Map<string, number>();
  const replayKey = crypto.createHash('sha256')
    .update(authenticatorEnc.cipher).digest('hex');
  for (const [key, seenAt] of replayCache) {
    if (now.getTime() - seenAt > CLOCK_SKEW_MS * 2) replayCache.delete(key);
  }
  if (replayCache.has(replayKey)) return fail(ERR.BAD_INTEGRITY, 'Authenticator replay detected');
  replayCache.set(replayKey, now.getTime());
  // Authenticator checksum over the req-body, when present, must match
  // (usage 6, hmac-sha1-96-aes256 = sumtype 16).
  const cksumNode = fieldInner(authInner, 3);
  if (cksumNode) {
    const sumtype = intValue(fieldInner(cksumNode, 0));
    const checksum = fieldInner(cksumNode, 1)?.content;
    if (sumtype === 16 && checksum) {
      const expected = kerberosChecksum(tgtSessionKey, 6, req.bodyRaw);
      if (checksum.length !== expected.length || !crypto.timingSafeEqual(checksum, expected)) {
        return fail(ERR.BAD_INTEGRITY, 'Authenticator checksum mismatch');
      }
    }
  }
  const subkeyNode = fieldInner(authInner, 6);
  const subkey = subkeyNode ? fieldInner(subkeyNode, 1)?.content : undefined;
  const service = await store.getPrincipal(realm, sname.join('/'));
  if (!service || !service.enabled) {
    return fail(ERR.S_PRINCIPAL_UNKNOWN, `Service principal ${sname.join('/')}@${realm} is not registered`);
  }
  const sessionKey = crypto.randomBytes(32);
  const endtime = new Date(Math.min(
    req.till?.getTime() ?? now.getTime() + SERVICE_LIFETIME_MS,
    now.getTime() + SERVICE_LIFETIME_MS,
    tgtEnd.getTime(),
  ));
  const flags = [FLAG_FORWARDABLE, FLAG_PRE_AUTHENT, ...(tgtRenewTill ? [FLAG_RENEWABLE] : [])];
  const ticket = encodeTicket({
    realm, sname, serviceKey: service.key, kvno: service.kvno,
    sessionKey, cname, flags, authtime, starttime: now, endtime,
    renewTill: tgtRenewTill,
  });
  const replyKey = subkey && subkey.length === 32 ? subkey : tgtSessionKey;
  const usage = subkey && subkey.length === 32 ? 8 : 9;
  const encPart = kerberosEncrypt(replyKey, usage, encodeEncRepPart(26, {
    sessionKey, nonce: req.nonce, flags, authtime, starttime: now,
    endtime, renewTill: tgtRenewTill, realm, sname,
  }));
  return encodeKdcRep(13, { realm, cname, ticket, encPart });
}

// ---------------------------------------------------------------------------
// UDP + TCP listener (opt-in). Rate-limited per source address; every
// datagram/frame is answered with a KDC-REP or KRB-ERROR, never dropped
// silently except for oversized garbage.
// ---------------------------------------------------------------------------
export interface KdcServerHandle {
  listening: boolean;
  port: number | null;
  close: () => void;
}

export function startKdcServer(store: KdcStore, realm: string): KdcServerHandle {
  const portEnv = process.env.NOVAGATE_KDC_PORT;
  const handle: KdcServerHandle = { listening: false, port: null, close: () => undefined };
  if (!portEnv || portEnv === '0') return handle;
  const port = Number(portEnv);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return handle;
  const host = process.env.NOVAGATE_KDC_HOST || '0.0.0.0';
  const replayCache = new Map<string, number>();
  const buckets = new Map<string, { count: number; resetAt: number }>();
  const allowed = (address: string): boolean => {
    const nowMs = Date.now();
    const bucket = buckets.get(address);
    if (!bucket || bucket.resetAt <= nowMs) {
      buckets.set(address, { count: 1, resetAt: nowMs + 60_000 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= 120;
  };
  const answer = async (request: Buffer): Promise<Buffer | null> => {
    if (request.length < 10 || request.length > 65536) return null;
    return handleKdcRequest(store, { realm, replayCache }, request);
  };
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    if (!allowed(rinfo.address)) return;
    answer(msg).then((response) => {
      if (response) udp.send(response, rinfo.port, rinfo.address);
    }).catch(() => undefined);
  });
  udp.on('error', (error) => console.error(`NovaGate KDC UDP failed on ${port}:`, error.message));
  const tcp = net.createServer((socket) => {
    if (!allowed(socket.remoteAddress || 'unknown')) { socket.destroy(); return; }
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (length > 65536) { socket.destroy(); return; }
        if (buffer.length < 4 + length) return;
        const request = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        answer(Buffer.from(request)).then((response) => {
          if (!response) return;
          const framed = Buffer.alloc(4 + response.length);
          framed.writeUInt32BE(response.length, 0);
          response.copy(framed, 4);
          socket.write(framed);
        }).catch(() => undefined);
      }
    });
    socket.on('error', () => undefined);
  });
  tcp.on('error', (error) => console.error(`NovaGate KDC TCP failed on ${port}:`, error.message));
  udp.bind(port, host, () => {
    handle.listening = true;
    handle.port = port;
    console.log(`NovaGate Kerberos KDC listening on ${host}:${port} (UDP+TCP, realm ${realm.toUpperCase()}, aes256 only, preauth required)`);
  });
  tcp.listen(port, host);
  // The HTTP console owns process lifetime; the KDC listeners alone
  // must not keep a test/short-lived process alive.
  udp.unref();
  tcp.unref();
  handle.close = () => { try { udp.close(); } catch { /* already closed */ } try { tcp.close(); } catch { /* already closed */ } };
  return handle;
}

// Client-side helpers, exported for tests (and only tests): build the
// same AS-REQ/TGS-REQ a real client sends, so the wire codec is
// exercised end to end.
export const kdcTestClient = {
  derParse, field, fieldInner, intValue, stringValue, timeValue,
  principalName, parseEncryptedData,
  buildAsReq(opts: {
    realm: string; cname: string[]; clientKey?: Buffer; nonce: number; now: Date;
  }): Buffer {
    const body = seq(
      ctx(0, derBitString32([1, 8])),
      ctx(1, encodePrincipal(opts.cname)),
      ctx(2, derGeneralString(opts.realm)),
      ctx(3, encodePrincipal(['krbtgt', opts.realm], 2)),
      ctx(5, derTime(new Date(opts.now.getTime() + TGT_LIFETIME_MS))),
      ctx(6, derTime(new Date(opts.now.getTime() + TGT_RENEW_MS))),
      ctx(7, derInt(opts.nonce)),
      ctx(8, seq(derInt(KRB_ETYPE_AES256))),
    );
    const parts = [ctx(1, derInt(5)), ctx(2, derInt(10))];
    if (opts.clientKey) {
      const tsEnc = seq(ctx(0, derTime(opts.now)), ctx(1, derInt(0)));
      const cipher = kerberosEncrypt(opts.clientKey, 1, tsEnc);
      const paValue = encodeEncryptedData(KRB_ETYPE_AES256, undefined, cipher);
      parts.push(ctx(3, seq(seq(ctx(1, derInt(2)), ctx(2, derOctet(paValue))))));
    }
    parts.push(ctx(4, body));
    return app(10, seq(...parts));
  },
  buildTgsReq(opts: {
    realm: string; cname: string[]; sname: string[]; ticket: Buffer;
    tgtSessionKey: Buffer; nonce: number; now: Date;
  }): Buffer {
    const body = seq(
      ctx(0, derBitString32([1, 8])),
      ctx(2, derGeneralString(opts.realm)),
      ctx(3, encodePrincipal(opts.sname, 2)),
      ctx(5, derTime(new Date(opts.now.getTime() + SERVICE_LIFETIME_MS))),
      ctx(7, derInt(opts.nonce)),
      ctx(8, seq(derInt(KRB_ETYPE_AES256))),
    );
    const checksum = kerberosChecksum(opts.tgtSessionKey, 6, body);
    const authenticator = app(2, seq(
      ctx(0, derInt(5)),
      ctx(1, derGeneralString(opts.realm)),
      ctx(2, encodePrincipal(opts.cname)),
      ctx(3, seq(ctx(0, derInt(16)), ctx(1, derOctet(checksum)))),
      ctx(4, derInt(123456)),
      ctx(5, derTime(opts.now)),
    ));
    const authCipher = kerberosEncrypt(opts.tgtSessionKey, 7, authenticator);
    const apReq = app(14, seq(
      ctx(0, derInt(5)), ctx(1, derInt(14)),
      ctx(2, derBitString32([])),
      ctx(3, opts.ticket),
      ctx(4, encodeEncryptedData(KRB_ETYPE_AES256, undefined, authCipher)),
    ));
    return app(12, seq(
      ctx(1, derInt(5)), ctx(2, derInt(12)),
      ctx(3, seq(seq(ctx(1, derInt(1)), ctx(2, derOctet(apReq))))),
      ctx(4, body),
    ));
  },
};
