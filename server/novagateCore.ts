// NovaGate + Nova Horizon core logic (pure, node:crypto only, unit-testable).
//
// NovaGate is NovaCloud's identity authority (the Entra ID / AD DS / AD FS
// equivalent inside the NovaCloud infrastructure layer): SAML 2.0 IdP
// signing, an LDAP directory protocol codec, Kerberos principal key
// derivation, RSAT-style directory operations journaled for both-ways
// replication, and the managed graph database service core. Nova Horizon
// (the suite entrance running ON NovaCloud) home composition also lives
// here so "no fake data" is enforced in one tested place.
//
// Honesty rules: SAML assertions are emitted already in exclusive-C14N
// canonical form (no insignificant whitespace, namespace nodes first,
// attributes sorted, empty elements expanded) so a conforming SP's own
// canonicalization reproduces the exact bytes we digested; interop with a
// given SP is still unproven until tested against it. The Kerberos KDC
// wire protocol is NOT built here — principal registry + RFC 3962 key
// derivation only, and the status API says so.
import crypto from 'node:crypto';

// ---------------------------------------------------------------------------
// XML escaping (canonical form: text escapes &, <, >, CR; attributes also
// escape ", TAB, LF, CR as character references)
// ---------------------------------------------------------------------------
export function xmlEscapeText(value: string): string {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
}
export function xmlEscapeAttr(value: string): string {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/"/g, '&quot;').replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}

const SAML_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';
const SAMLP_NS = 'urn:oasis:names:tc:SAML:2.0:protocol';
const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';
export const SAML_EXC_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
export const SAML_RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
export const SAML_SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256';
export const SAML_ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
export const SAML_BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
export const SAML_PASSWORD_AUTHN = 'urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport';

export interface SamlAssertionInput {
  issuer: string;               // IdP entityID
  audience: string;             // SP entityID
  recipient: string;            // SP ACS URL
  nameId: string;
  nameIdFormat?: string;
  attributes?: Record<string, string[]>;
  inResponseTo?: string | null;
  sessionIndex?: string;
  now?: Date;
  validitySeconds?: number;
  assertionId?: string;
  responseId?: string;
}

function samlTime(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Build the unsigned assertion in exclusive-C14N canonical form. The ds
 * namespace is deliberately NOT declared here: with the Signature element
 * removed (enveloped transform) it is not visibly utilized, so exclusive
 * C14N excludes it — the digest input is exactly this string.
 */
export function buildSamlAssertion(input: SamlAssertionInput): { assertionId: string; xml: string } {
  const now = input.now || new Date();
  const validity = input.validitySeconds ?? 300;
  const notBefore = new Date(now.getTime() - 60_000);
  const notOnOrAfter = new Date(now.getTime() + validity * 1000);
  const assertionId = input.assertionId || `_${crypto.randomUUID().replace(/-/g, '')}`;
  const attrs = Object.entries(input.attributes || {})
    .filter(([, values]) => values.length > 0)
    .map(([name, values]) =>
      `<saml:Attribute Name="${xmlEscapeAttr(name)}">` +
      values.map((v) => `<saml:AttributeValue>${xmlEscapeText(v)}</saml:AttributeValue>`).join('') +
      `</saml:Attribute>`)
    .join('');
  const xml =
    `<saml:Assertion xmlns:saml="${SAML_NS}" ID="${assertionId}" IssueInstant="${samlTime(now)}" Version="2.0">` +
    `<saml:Issuer>${xmlEscapeText(input.issuer)}</saml:Issuer>` +
    `<saml:Subject>` +
    `<saml:NameID Format="${xmlEscapeAttr(input.nameIdFormat || 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress')}">${xmlEscapeText(input.nameId)}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="${SAML_BEARER}">` +
    `<saml:SubjectConfirmationData${input.inResponseTo ? ` InResponseTo="${xmlEscapeAttr(input.inResponseTo)}"` : ''} NotOnOrAfter="${samlTime(notOnOrAfter)}" Recipient="${xmlEscapeAttr(input.recipient)}"></saml:SubjectConfirmationData>` +
    `</saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${samlTime(notBefore)}" NotOnOrAfter="${samlTime(notOnOrAfter)}">` +
    `<saml:AudienceRestriction><saml:Audience>${xmlEscapeText(input.audience)}</saml:Audience></saml:AudienceRestriction>` +
    `</saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${samlTime(now)}"${input.sessionIndex ? ` SessionIndex="${xmlEscapeAttr(input.sessionIndex)}"` : ''}>` +
    `<saml:AuthnContext><saml:AuthnContextClassRef>${SAML_PASSWORD_AUTHN}</saml:AuthnContextClassRef></saml:AuthnContext>` +
    `</saml:AuthnStatement>` +
    (attrs ? `<saml:AttributeStatement>${attrs}</saml:AttributeStatement>` : '') +
    `</saml:Assertion>`;
  return { assertionId, xml };
}

/** Canonical SignedInfo for an assertion digest (exclusive C14N form). */
export function samlSignedInfo(assertionId: string, digestBase64: string): string {
  return `<ds:SignedInfo xmlns:ds="${DS_NS}">` +
    `<ds:CanonicalizationMethod Algorithm="${SAML_EXC_C14N}"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="${SAML_RSA_SHA256}"></ds:SignatureMethod>` +
    `<ds:Reference URI="#${assertionId}">` +
    `<ds:Transforms>` +
    `<ds:Transform Algorithm="${SAML_ENVELOPED}"></ds:Transform>` +
    `<ds:Transform Algorithm="${SAML_EXC_C14N}"></ds:Transform>` +
    `</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="${SAML_SHA256}"></ds:DigestMethod>` +
    `<ds:DigestValue>${digestBase64}</ds:DigestValue>` +
    `</ds:Reference></ds:SignedInfo>`;
}

export interface SignedSamlResponse {
  responseXml: string;
  assertionXml: string;   // signed assertion (Signature after Issuer)
  assertionId: string;
  responseId: string;
}

/**
 * Sign the assertion (enveloped XMLDSig, RSA-SHA256, exclusive C14N) and
 * wrap it in a SAML Response for the HTTP-POST binding. `certificateDerBase64`
 * is embedded in KeyInfo so SPs can verify without prior key exchange.
 */
export function signSamlResponse(
  input: SamlAssertionInput,
  privateKeyPem: string,
  certificateDerBase64?: string,
): SignedSamlResponse {
  const now = input.now || new Date();
  const { assertionId, xml: unsigned } = buildSamlAssertion({ ...input, now });
  const digest = crypto.createHash('sha256').update(unsigned, 'utf8').digest('base64');
  const signedInfo = samlSignedInfo(assertionId, digest);
  const signatureValue = crypto.createSign('RSA-SHA256').update(signedInfo, 'utf8')
    .sign(privateKeyPem, 'base64');
  const signature =
    `<ds:Signature xmlns:ds="${DS_NS}">` +
    signedInfo.replace(`<ds:SignedInfo xmlns:ds="${DS_NS}">`, '<ds:SignedInfo>') +
    `<ds:SignatureValue>${signatureValue}</ds:SignatureValue>` +
    (certificateDerBase64
      ? `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certificateDerBase64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>`
      : '') +
    `</ds:Signature>`;
  // Signature goes immediately after Issuer (SAML schema order).
  const assertionXml = unsigned.replace('</saml:Issuer>', `</saml:Issuer>${signature}`);
  const responseId = input.responseId || `_${crypto.randomUUID().replace(/-/g, '')}`;
  const responseXml =
    `<samlp:Response xmlns:saml="${SAML_NS}" xmlns:samlp="${SAMLP_NS}" Destination="${xmlEscapeAttr(input.recipient)}" ID="${responseId}"${input.inResponseTo ? ` InResponseTo="${xmlEscapeAttr(input.inResponseTo)}"` : ''} IssueInstant="${samlTime(now)}" Version="2.0">` +
    `<saml:Issuer>${xmlEscapeText(input.issuer)}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>` +
    assertionXml.replace(`<saml:Assertion xmlns:saml="${SAML_NS}"`, '<saml:Assertion') +
    `</samlp:Response>`;
  return { responseXml, assertionXml, assertionId, responseId };
}

export interface SamlVerifyResult {
  valid: boolean;
  reason?: string;
  assertionId?: string;
  nameId?: string;
  audience?: string;
  notOnOrAfter?: string;
}

/**
 * Verify a NovaGate-signed assertion (standalone signed form, as produced
 * by signSamlResponse().assertionXml): recompute the enveloped digest and
 * check the RSA-SHA256 signature over canonical SignedInfo. This is the
 * same computation a conforming SP performs after exclusive C14N.
 */
export function verifySamlAssertion(assertionXml: string, publicKeyPem: string, now = new Date()): SamlVerifyResult {
  const sigMatch = assertionXml.match(/<ds:Signature xmlns:ds="[^"]*">[\s\S]*?<\/ds:Signature>/);
  if (!sigMatch) return { valid: false, reason: 'no Signature element' };
  const digestMatch = assertionXml.match(/<ds:DigestValue>([^<]+)<\/ds:DigestValue>/);
  const sigValueMatch = assertionXml.match(/<ds:SignatureValue>([^<]+)<\/ds:SignatureValue>/);
  const refMatch = assertionXml.match(/<ds:Reference URI="#([^"]+)">/);
  const idMatch = assertionXml.match(/<saml:Assertion[^>]* ID="([^"]+)"/);
  if (!digestMatch || !sigValueMatch || !refMatch || !idMatch) {
    return { valid: false, reason: 'missing digest, signature value, reference or assertion ID' };
  }
  if (refMatch[1] !== idMatch[1]) return { valid: false, reason: 'Reference URI does not match assertion ID (wrapping attempt)' };
  const unsigned = assertionXml.replace(sigMatch[0], '');
  const digest = crypto.createHash('sha256').update(unsigned, 'utf8').digest('base64');
  if (!crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(digestMatch[1]))) {
    return { valid: false, reason: 'assertion digest mismatch (content altered after signing)' };
  }
  const signedInfo = samlSignedInfo(idMatch[1], digestMatch[1]);
  const ok = crypto.createVerify('RSA-SHA256').update(signedInfo, 'utf8')
    .verify(publicKeyPem, sigValueMatch[1], 'base64');
  if (!ok) return { valid: false, reason: 'signature does not verify against the NovaGate key' };
  const notOnOrAfter = assertionXml.match(/<saml:Conditions[^>]*NotOnOrAfter="([^"]+)"/)?.[1];
  if (notOnOrAfter && new Date(notOnOrAfter) <= now) {
    return { valid: false, reason: 'assertion expired', assertionId: idMatch[1], notOnOrAfter };
  }
  return {
    valid: true,
    assertionId: idMatch[1],
    nameId: assertionXml.match(/<saml:NameID[^>]*>([^<]*)<\/saml:NameID>/)?.[1],
    audience: assertionXml.match(/<saml:Audience>([^<]*)<\/saml:Audience>/)?.[1],
    notOnOrAfter,
  };
}

/** IdP metadata document for SP registration (Entra/AWS-style import). */
export function samlIdpMetadata(entityId: string, ssoUrl: string, certificateDerBase64: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="${DS_NS}" entityID="${xmlEscapeAttr(entityId)}">` +
    `<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol" WantAuthnRequestsSigned="false">` +
    `<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certificateDerBase64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>` +
    `<md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>` +
    `<md:NameIDFormat>urn:oasis:names:tc:SAML:2.0:nameid-format:persistent</md:NameIDFormat>` +
    `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${xmlEscapeAttr(ssoUrl)}"/>` +
    `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${xmlEscapeAttr(ssoUrl)}"/>` +
    `</md:IDPSSODescriptor></md:EntityDescriptor>`;
}

// ---------------------------------------------------------------------------
// Minimal DER self-signed X.509 certificate for the SAML signing key.
// Node can parse certificates but not create them; SPs need a cert in
// metadata/KeyInfo. This builds a standard v3 TBSCertificate signed with
// sha256WithRSAEncryption — verified in tests via crypto.X509Certificate.
// ---------------------------------------------------------------------------
function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}
function derSeq(...parts: Buffer[]): Buffer { return der(0x30, Buffer.concat(parts)); }
function derSet(...parts: Buffer[]): Buffer { return der(0x31, Buffer.concat(parts)); }
function derInt(bytes: Buffer): Buffer {
  let b = bytes;
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return der(0x02, b);
}
function derOid(arcs: number[]): Buffer {
  const out = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const stack = [arc & 0x7f];
    let v = Math.floor(arc / 128);
    while (v > 0) { stack.unshift(0x80 | (v & 0x7f)); v = Math.floor(v / 128); }
    out.push(...stack);
  }
  return der(0x06, Buffer.from(out));
}
function derUtf8(s: string): Buffer { return der(0x0c, Buffer.from(s, 'utf8')); }
function derUtcTime(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return der(0x17, Buffer.from(s, 'ascii'));
}
function derName(cn: string): Buffer {
  return derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derUtf8(cn))));
}

export function selfSignedCertDer(
  publicKeyPem: string, privateKeyPem: string, commonName: string,
  serialHex: string, notBefore: Date, notAfter: Date,
): Buffer {
  const spki = crypto.createPublicKey(publicKeyPem)
    .export({ type: 'spki', format: 'der' }) as Buffer;
  const algId = derSeq(derOid([1, 2, 840, 113549, 1, 1, 11]), der(0x05, Buffer.alloc(0)));
  const name = derName(commonName);
  const tbs = derSeq(
    der(0xa0, derInt(Buffer.from([2]))),                    // version v3
    derInt(Buffer.from(serialHex.replace(/[^0-9a-fA-F]/g, '').padStart(16, '0').slice(0, 32), 'hex')),
    algId,
    name,                                                   // issuer
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    name,                                                   // subject
    spki,
  );
  const signature = crypto.createSign('RSA-SHA256').update(tbs).sign(privateKeyPem);
  const bitString = der(0x03, Buffer.concat([Buffer.from([0]), signature]));
  return derSeq(tbs, algId, bitString);
}

// ---------------------------------------------------------------------------
// LDAP (RFC 4511) BER codec + search-filter evaluation.
// Enough of the protocol for real directory clients (ldapsearch, ADUC-style
// tools that speak plain LDAP): simple bind, search, add, modify, delete,
// unbind. LDAPS/SASL/Kerberos bind are not claimed.
// ---------------------------------------------------------------------------
export interface BerNode {
  tag: number;          // full tag byte (class | constructed | number)
  constructed: boolean;
  value: Buffer;        // raw content bytes
  children: BerNode[];  // parsed when constructed
}

export function berEncodeLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
export function berTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), berEncodeLength(content.length), content]);
}
export function berSequence(...parts: Buffer[]): Buffer { return berTlv(0x30, Buffer.concat(parts)); }
export function berSet(...parts: Buffer[]): Buffer { return berTlv(0x31, Buffer.concat(parts)); }
export function berOctetString(s: string | Buffer): Buffer {
  return berTlv(0x04, typeof s === 'string' ? Buffer.from(s, 'utf8') : s);
}
export function berInteger(n: number): Buffer {
  if (n === 0) return berTlv(0x02, Buffer.from([0]));
  const bytes: number[] = [];
  let v = n;
  while (v > 0) { bytes.unshift(v & 0xff); v = Math.floor(v / 256); }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return berTlv(0x02, Buffer.from(bytes));
}
export function berEnum(n: number): Buffer {
  const body = berInteger(n);
  body[0] = 0x0a;
  return body;
}
export function berBoolean(b: boolean): Buffer { return berTlv(0x01, Buffer.from([b ? 0xff : 0])); }

/** Parse one BER element; returns null when more bytes are needed. */
export function berParse(buf: Buffer, offset = 0): { node: BerNode; next: number } | null {
  if (buf.length - offset < 2) return null;
  const tag = buf[offset];
  let pos = offset + 1;
  const firstLen = buf[pos++];
  let length: number;
  if (firstLen & 0x80) {
    const count = firstLen & 0x7f;
    if (count === 0 || count > 4) throw new Error('unsupported BER length form');
    if (buf.length - pos < count) return null;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + buf[pos++];
  } else {
    length = firstLen;
  }
  if (buf.length - pos < length) return null;
  const value = buf.subarray(pos, pos + length);
  const constructed = (tag & 0x20) !== 0;
  const children: BerNode[] = [];
  if (constructed) {
    let inner = 0;
    while (inner < value.length) {
      const parsed = berParse(value, inner);
      if (!parsed) throw new Error('truncated BER element');
      children.push(parsed.node);
      inner = parsed.next;
    }
  }
  return { node: { tag, constructed, value: Buffer.from(value), children }, next: pos + length };
}

export function berIntValue(node: BerNode): number {
  let n = 0;
  for (const b of node.value) n = n * 256 + b;
  return n;
}
export function berStringValue(node: BerNode): string {
  return node.value.toString('utf8');
}

export type LdapFilter =
  | { type: 'and' | 'or'; filters: LdapFilter[] }
  | { type: 'not'; filter: LdapFilter }
  | { type: 'eq' | 'ge' | 'le' | 'approx'; attr: string; value: string }
  | { type: 'present'; attr: string }
  | { type: 'substring'; attr: string; initial?: string; any: string[]; final?: string };

export function ldapFilterFromBer(node: BerNode): LdapFilter {
  switch (node.tag) {
    case 0xa0: return { type: 'and', filters: node.children.map(ldapFilterFromBer) };
    case 0xa1: return { type: 'or', filters: node.children.map(ldapFilterFromBer) };
    case 0xa2: return { type: 'not', filter: ldapFilterFromBer(node.children[0]) };
    case 0xa3: case 0xa5: case 0xa6: case 0xa8:
      return {
        type: node.tag === 0xa3 ? 'eq' : node.tag === 0xa5 ? 'ge' : node.tag === 0xa6 ? 'le' : 'approx',
        attr: berStringValue(node.children[0]).toLowerCase(),
        value: berStringValue(node.children[1]),
      };
    case 0x87:
      return { type: 'present', attr: berStringValue(node).toLowerCase() };
    case 0xa4: {
      const attr = berStringValue(node.children[0]).toLowerCase();
      const parts = node.children[1]?.children || [];
      const out: Extract<LdapFilter, { type: 'substring' }> = { type: 'substring', attr, any: [] };
      for (const part of parts) {
        if (part.tag === 0x80) out.initial = berStringValue(part);
        else if (part.tag === 0x81) out.any.push(berStringValue(part));
        else if (part.tag === 0x82) out.final = berStringValue(part);
      }
      return out;
    }
    default:
      throw new Error(`unsupported LDAP filter tag 0x${node.tag.toString(16)}`);
  }
}

/** Case-insensitive directory-string matching, as LDAP requires by default. */
export function ldapFilterMatches(filter: LdapFilter, attributes: Record<string, string[]>): boolean {
  const values = (attr: string) => attributes[attr.toLowerCase()] || [];
  switch (filter.type) {
    case 'and': return filter.filters.every((f) => ldapFilterMatches(f, attributes));
    case 'or': return filter.filters.some((f) => ldapFilterMatches(f, attributes));
    case 'not': return !ldapFilterMatches(filter.filter, attributes);
    case 'present': return values(filter.attr).length > 0;
    case 'eq': case 'approx':
      return values(filter.attr).some((v) => v.toLowerCase() === filter.value.toLowerCase());
    case 'ge': return values(filter.attr).some((v) => v.toLowerCase() >= filter.value.toLowerCase());
    case 'le': return values(filter.attr).some((v) => v.toLowerCase() <= filter.value.toLowerCase());
    case 'substring':
      return values(filter.attr).some((raw) => {
        const v = raw.toLowerCase();
        let pos = 0;
        if (filter.initial !== undefined) {
          if (!v.startsWith(filter.initial.toLowerCase())) return false;
          pos = filter.initial.length;
        }
        for (const part of filter.any) {
          const idx = v.indexOf(part.toLowerCase(), pos);
          if (idx < 0) return false;
          pos = idx + part.length;
        }
        if (filter.final !== undefined) {
          return v.endsWith(filter.final.toLowerCase()) && v.length - filter.final.length >= pos;
        }
        return true;
      });
  }
}

/** Parse a DN into RDNs (rightmost = root). Handles \, \= \\ escapes. */
export function parseDn(dn: string): Array<{ type: string; value: string }> {
  const rdns: Array<{ type: string; value: string }> = [];
  let current = '';
  const parts: string[] = [];
  for (let i = 0; i < dn.length; i++) {
    if (dn[i] === '\\' && i + 1 < dn.length) { current += dn[++i]; continue; }
    if (dn[i] === ',') { parts.push(current); current = ''; continue; }
    current += dn[i];
  }
  if (current.trim()) parts.push(current);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    rdns.push({ type: part.slice(0, eq).trim().toLowerCase(), value: part.slice(eq + 1).trim() });
  }
  return rdns;
}

export function dnToDomain(dn: string): string {
  return parseDn(dn).filter((r) => r.type === 'dc').map((r) => r.value).join('.').toLowerCase();
}
export function domainToBaseDn(domain: string): string {
  return domain.split('.').filter(Boolean).map((p) => `dc=${p}`).join(',');
}
export function escapeDnValue(value: string): string {
  return value.replace(/([,=+<>#;\\" ])/g, '\\$1').replace(/^ /, '\\ ').replace(/ $/, '\\ ');
}

// ---------------------------------------------------------------------------
// Kerberos principal keys (RFC 3962 AES256-CTS-HMAC-SHA1-96 string-to-key).
// The KDC wire protocol is not built; this is the real key derivation a
// KDC would use, so principals registered now carry correct keys later.
// ---------------------------------------------------------------------------
function nFold(input: Buffer, outBits: number): Buffer {
  // RFC 3961 n-fold.
  const lcm = (a: number, b: number) => (a * b) / gcd(a, b);
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const inBits = input.length * 8;
  const size = lcm(inBits, outBits);
  const expanded = Buffer.alloc(size / 8);
  for (let i = 0; i < size / inBits; i++) {
    const rotated = rotateRight(input, 13 * i);
    rotated.copy(expanded, (i * inBits) / 8);
  }
  const out = Buffer.alloc(outBits / 8);
  for (let i = 0; i < size / outBits; i++) {
    const chunk = expanded.subarray((i * outBits) / 8, ((i + 1) * outBits) / 8);
    addOnesComplement(out, chunk);
  }
  return out;
}
function rotateRight(buf: Buffer, bits: number): Buffer {
  const out = Buffer.alloc(buf.length);
  const totalBits = buf.length * 8;
  const shift = ((bits % totalBits) + totalBits) % totalBits;
  for (let i = 0; i < totalBits; i++) {
    const src = (i + shift) % totalBits;
    const bit = (buf[src >> 3] >> (7 - (src & 7))) & 1;
    if (bit) out[i >> 3] |= 1 << (7 - (i & 7));
  }
  return out;
}
function addOnesComplement(acc: Buffer, chunk: Buffer): void {
  let carry = 0;
  for (let i = acc.length - 1; i >= 0; i--) {
    const sum = acc[i] + chunk[i] + carry;
    acc[i] = sum & 0xff;
    carry = sum >> 8;
  }
  while (carry) {
    for (let i = acc.length - 1; i >= 0 && carry; i--) {
      const sum = acc[i] + carry;
      acc[i] = sum & 0xff;
      carry = sum >> 8;
    }
  }
}

export function kerberosSalt(realm: string, principal: string): string {
  // RFC 3962: salt = realm + principal components concatenated (no separators).
  const name = principal.split('@')[0];
  return realm.toUpperCase() + name.split('/').join('');
}

export function kerberosAes256Key(password: string, realm: string, principal: string, iterations = 4096): Buffer {
  const salt = kerberosSalt(realm, principal);
  const tkey = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha1');
  // DK(tkey, "kerberos"): AES-256 encrypt n-folded constant, chaining blocks.
  const constant = nFold(Buffer.from('kerberos', 'ascii'), 128);
  const cipher = crypto.createCipheriv('aes-256-ecb', tkey, null);
  cipher.setAutoPadding(false);
  const block1 = Buffer.concat([cipher.update(constant), cipher.final()]);
  const cipher2 = crypto.createCipheriv('aes-256-ecb', tkey, null);
  cipher2.setAutoPadding(false);
  const block2 = Buffer.concat([cipher2.update(block1), cipher2.final()]);
  return Buffer.concat([block1, block2]);
}

export function validateKerberosPrincipal(principal: string): string[] {
  const errors: string[] = [];
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)?(@[A-Z0-9.-]+)?$/.test(principal)) {
    errors.push('principal must be name[/instance][@REALM] using letters, digits, dot, dash, underscore');
  }
  return errors;
}

// ---------------------------------------------------------------------------
// RSAT-style operations + both-ways replication journal.
// Every directory write — from the cloud console, an RSAT-style API call,
// LDAP, or a peer instance — lands in one append-only journal with an
// origin, a per-entity version and an idempotency key. Peers pull/push
// journal entries; applying is idempotent and version-checked so the same
// change made on a laptop or in the cloud converges, and a stale-base
// update becomes a conflict instead of a silent overwrite.
// ---------------------------------------------------------------------------
export type DirectoryEntityType = 'user' | 'group' | 'ou' | 'policy' | 'device';
export type DirectoryOp = 'create' | 'update' | 'delete' | 'password-reset' | 'policy-refresh';

export interface DirectoryChange {
  changeId: string;
  origin: string;               // instance/site id that authored the change
  entityType: DirectoryEntityType;
  entityId: string;             // stable id (uuid) shared across instances
  op: DirectoryOp;
  baseVersion: number;          // version the author saw (0 = new)
  version: number;              // version after this change
  payload: Record<string, unknown>;
  actor: string;
  createdAt: string;
}

export type ApplyDecision = 'apply' | 'duplicate' | 'conflict' | 'stale';

export function decideApply(
  change: DirectoryChange,
  currentVersion: number | null,
  seenChangeIds: Set<string>,
): ApplyDecision {
  if (seenChangeIds.has(change.changeId)) return 'duplicate';
  if (change.op === 'create') {
    if (currentVersion !== null && currentVersion >= change.version) return 'duplicate';
    return 'apply';
  }
  if (currentVersion === null) return 'conflict'; // update for unknown entity: surface, don't invent
  if (change.version <= currentVersion) return 'stale';
  if (change.baseVersion !== currentVersion) return 'conflict';
  return 'apply';
}

export function signReplicationPayload(secret: string, body: string): string {
  return crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}
export function verifyReplicationPayload(secret: string, body: string, signature: string): boolean {
  const expected = signReplicationPayload(secret, body);
  if (expected.length !== signature.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

/** Fields that may travel in a replication payload per entity (no plaintext secrets, ever). */
export const REPLICABLE_FIELDS: Record<DirectoryEntityType, string[]> = {
  user: ['email', 'display_name', 'upn', 'department', 'job_title', 'active', 'tenant_id', 'ou_id', 'source', 'password_hash', 'must_change_password'],
  group: ['name', 'type', 'scope', 'description', 'tenant_id', 'ou_id', 'source'],
  ou: ['name', 'path', 'tenant_id', 'parent_id'],
  policy: ['name', 'description', 'tenant_id', 'settings', 'links'],
  device: ['hostname', 'os', 'os_version', 'serial', 'join_type', 'tenant_id', 'ou_id'],
};

export function sanitizeReplicationPayload(
  entityType: DirectoryEntityType, payload: Record<string, unknown>,
): Record<string, unknown> {
  const allowed = new Set(REPLICABLE_FIELDS[entityType]);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) if (allowed.has(k)) out[k] = v;
  return out;
}

// ---------------------------------------------------------------------------
// Managed graph database service core (provisions Horus's graph instance;
// standalone or hybrid-synced). Nodes/edges are real rows; traversal and
// shortest-path run over the stored adjacency — no placeholder graphs.
// ---------------------------------------------------------------------------
export interface GraphEdgeInput { from: string; to: string; type?: string }

export function graphNeighbors(
  edges: GraphEdgeInput[], start: string, depth: number, directed = true,
): Array<{ nodeId: string; depth: number; viaType: string | null }> {
  const adjacency = new Map<string, Array<{ to: string; type: string | null }>>();
  const add = (from: string, to: string, type: string | null) => {
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from)!.push({ to, type });
  };
  for (const e of edges) {
    add(e.from, e.to, e.type || null);
    if (!directed) add(e.to, e.from, e.type || null);
  }
  const seen = new Map<string, { nodeId: string; depth: number; viaType: string | null }>();
  seen.set(start, { nodeId: start, depth: 0, viaType: null });
  let frontier = [start];
  for (let d = 1; d <= depth; d++) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const edge of adjacency.get(node) || []) {
        if (!seen.has(edge.to)) {
          seen.set(edge.to, { nodeId: edge.to, depth: d, viaType: edge.type });
          next.push(edge.to);
        }
      }
    }
    frontier = next;
    if (!frontier.length) break;
  }
  return [...seen.values()].sort((a, b) => a.depth - b.depth || a.nodeId.localeCompare(b.nodeId));
}

export function graphShortestPath(
  edges: GraphEdgeInput[], from: string, to: string, directed = true,
): string[] | null {
  if (from === to) return [from];
  const adjacency = new Map<string, string[]>();
  const add = (a: string, b: string) => {
    if (!adjacency.has(a)) adjacency.set(a, []);
    adjacency.get(a)!.push(b);
  };
  for (const e of edges) { add(e.from, e.to); if (!directed) add(e.to, e.from); }
  const parent = new Map<string, string>();
  const queue = [from];
  const visited = new Set([from]);
  while (queue.length) {
    const node = queue.shift() as string;
    for (const next of adjacency.get(node) || []) {
      if (visited.has(next)) continue;
      visited.add(next);
      parent.set(next, node);
      if (next === to) {
        const path = [to];
        let cur = to;
        while (cur !== from) { cur = parent.get(cur) as string; path.unshift(cur); }
        return path;
      }
      queue.push(next);
    }
  }
  return null;
}

export function validateGraphInstanceCreate(body: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const name = String(body.name || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,62}$/.test(name)) errors.push('name is required (letters, digits, space, dot, dash, underscore)');
  const purpose = String(body.purpose || 'general');
  if (!['general', 'horus', 'identity', 'assets'].includes(purpose)) {
    errors.push('purpose must be general, horus, identity or assets');
  }
  const mode = String(body.mode || 'standalone');
  if (!['standalone', 'hybrid'].includes(mode)) errors.push('mode must be standalone or hybrid');
  return errors;
}

// ---------------------------------------------------------------------------
// Nova Horizon home composition. Tiles reflect real stack-service
// registrations and real counts only: an unconfigured app says
// "Not configured", never an invented number. Oracle is Horus-system
// only and is not a Horizon tile.
// ---------------------------------------------------------------------------
export interface HorizonStackService {
  kind: string;
  name: string;
  base_url: string | null;
  status: string;
  last_health_at: string | null;
}

export interface HorizonHomeInput {
  user: { id: string; email: string; displayName: string; role: string };
  workspaceName: string | null;
  stackServices: HorizonStackService[];
  counts: {
    mailboxes: number; sites: number; devices: number; groups: number;
    openConflicts: number; backupJobs: number; sqlInstances: number;
    graphInstances: number; tenants: number;
  };
  termsAccepted: boolean;
  replicationPeers: number;
  ldapListening: boolean;
}

export interface HorizonTile {
  kind: string;
  name: string;
  status: 'online' | 'offline' | 'degraded' | 'not-configured' | 'built-in';
  detail: string;
  launchable: boolean;
}

const HORIZON_APPS: Array<{ kind: string; name: string; builtinDetail?: (c: HorizonHomeInput['counts']) => string }> = [
  { kind: 'horus', name: 'Eye of Horus' },
  { kind: 'nexusrmm', name: 'NexusRMM' },
  { kind: 'horussupport', name: 'HorusSupport' },
  { kind: 'nexuscrm', name: 'Nexus CRM' },
  { kind: 'novamdm', name: 'NovaMDM' },
  { kind: 'workspace', name: 'Nexus Workspace' },
  { kind: 'novamail', name: 'NovaMail', builtinDetail: (c) => `${c.mailboxes} mailbox${c.mailboxes === 1 ? '' : 'es'} administered` },
  { kind: 'sites', name: 'Sites & Files', builtinDetail: (c) => `${c.sites} site${c.sites === 1 ? '' : 's'}` },
  { kind: 'lightnas', name: 'LightNas' },
];

export function buildHorizonHome(input: HorizonHomeInput) {
  const byKind = new Map(input.stackServices.map((s) => [s.kind, s]));
  const tiles: HorizonTile[] = HORIZON_APPS.map((app) => {
    const svc = byKind.get(app.kind);
    if (svc) {
      const status = (['online', 'offline', 'degraded'].includes(svc.status)
        ? svc.status : 'not-configured') as HorizonTile['status'];
      return {
        kind: app.kind, name: app.name, status,
        detail: status === 'online' ? 'Connected'
          : status === 'not-configured' ? 'Registered, health not verified yet'
          : `Last reported ${status}`,
        launchable: Boolean(svc.base_url),
      };
    }
    if (app.builtinDetail) {
      return {
        kind: app.kind, name: app.name, status: 'built-in' as const,
        detail: app.builtinDetail(input.counts), launchable: true,
      };
    }
    return {
      kind: app.kind, name: app.name, status: 'not-configured' as const,
      detail: 'Not configured', launchable: false,
    };
  });

  const needsAttention: Array<{ severity: 'high' | 'info'; title: string; detail: string }> = [];
  if (!input.termsAccepted) {
    needsAttention.push({ severity: 'info', title: 'Terms & Conditions', detail: 'Accept the current terms in Settings to finish setup' });
  }
  if (input.counts.openConflicts > 0) {
    needsAttention.push({
      severity: 'high',
      title: `${input.counts.openConflicts} sync conflict${input.counts.openConflicts === 1 ? '' : 's'}`,
      detail: 'Directory changes need review before they converge',
    });
  }
  for (const svc of input.stackServices) {
    if (svc.status === 'offline' || svc.status === 'degraded') {
      needsAttention.push({ severity: 'high', title: `${svc.name} is ${svc.status}`, detail: 'Health probe reported a problem' });
    }
  }

  const configured = tiles.filter((t) => t.status !== 'not-configured').length;
  return {
    user: input.user,
    workspaceName: input.workspaceName,
    tagline: 'Endless solutions. Endless support.',
    tiles,
    needsAttention,
    suiteHealth: [
      { label: 'Apps connected', value: `${configured} of ${tiles.length}` },
      { label: 'Directory', value: `${input.counts.devices} devices · ${input.counts.groups} groups` },
      { label: 'Sync & replication', value: input.replicationPeers > 0 ? `${input.replicationPeers} peer${input.replicationPeers === 1 ? '' : 's'}` : 'No peers yet' },
      { label: 'NovaGate LDAP', value: input.ldapListening ? 'Listening' : 'Not enabled' },
    ],
    infrastructure: {
      label: 'NovaCloud infrastructure',
      detail: `${input.counts.tenants} tenant${input.counts.tenants === 1 ? '' : 's'} · ${input.counts.sqlInstances} managed SQL · ${input.counts.graphInstances} graph instance${input.counts.graphInstances === 1 ? '' : 's'} · ${input.counts.backupJobs} backup job${input.counts.backupJobs === 1 ? '' : 's'}`,
    },
    termsAccepted: input.termsAccepted,
  };
}
