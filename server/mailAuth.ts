// NovaMail inbound authentication: real SPF (RFC 7208), DKIM verification
// against the sender's published selector TXT, and DMARC (RFC 7489)
// alignment + policy evaluation for mail arriving on the SMTP receive
// listener. DNS goes through an injectable resolver so tests prove the
// logic against a fixture zone; production uses node:dns with a bounded
// timeout. Nothing here invents a result: no record is "none", a DNS
// failure is "temperror", and policy enforcement is the caller's explicit
// opt-in (NOVAMAIL_DMARC_ENFORCE=1), never a silent default.
import dns from 'node:dns';
import { dkimPublicKeyFromDnsTxt, dkimVerify, parseAddressList, parseHeaders } from './novamailCore.ts';

export interface MailAuthResolver {
  txt(name: string): Promise<string[][]>;
  a(name: string): Promise<string[]>;
  aaaa(name: string): Promise<string[]>;
  mx(name: string): Promise<{ exchange: string; priority: number }[]>;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error('DNS lookup timed out') as Error & { code?: string };
        error.code = 'ETIMEOUT';
        reject(error);
      }, ms);
      timer.unref?.();
    }),
  ]);
}

export const systemMailAuthResolver: MailAuthResolver = {
  txt: (name) => withTimeout(dns.promises.resolveTxt(name), 5000),
  a: (name) => withTimeout(dns.promises.resolve4(name), 5000),
  aaaa: (name) => withTimeout(dns.promises.resolve6(name), 5000),
  mx: (name) => withTimeout(dns.promises.resolveMx(name), 5000),
};

const isVoidDnsError = (error: unknown): boolean => {
  const code = (error as { code?: string })?.code || '';
  return code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN';
};

// --- IP helpers ------------------------------------------------------------
export function parseIp(ip: string): { version: 4 | 6; value: bigint } | null {
  const clean = String(ip || '').trim().replace(/^::ffff:/i, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(clean)) {
    const parts = clean.split('.').map(Number);
    if (parts.some((p) => p > 255)) return null;
    return { version: 4, value: parts.reduce((acc, p) => (acc << 8n) | BigInt(p), 0n) };
  }
  if (clean.includes(':')) {
    const [head, tail] = clean.split('::');
    const headParts = head ? head.split(':') : [];
    const tailParts = tail === undefined ? null : (tail ? tail.split(':') : []);
    if (tailParts === null && headParts.length !== 8) return null;
    const groups = tailParts === null
      ? headParts
      : [...headParts, ...Array(Math.max(0, 8 - headParts.length - tailParts.length)).fill('0'), ...tailParts];
    if (groups.length !== 8) return null;
    let value = 0n;
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      value = (value << 16n) | BigInt(parseInt(group, 16));
    }
    return { version: 6, value };
  }
  return null;
}

export function ipInCidr(ip: string, network: string, prefix: number): boolean {
  const a = parseIp(ip);
  const b = parseIp(network);
  if (!a || !b || a.version !== b.version) return false;
  const bits = a.version === 4 ? 32 : 128;
  if (prefix < 0 || prefix > bits) return false;
  if (prefix === 0) return true;
  const shift = BigInt(bits - prefix);
  return (a.value >> shift) === (b.value >> shift);
}

// --- SPF (RFC 7208) ----------------------------------------------------------
export type SpfResult = 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror';
export interface SpfEvaluation {
  result: SpfResult;
  domain: string;
  identity: 'mailfrom' | 'helo';
  detail: string;
}

interface SpfBudget { lookups: number; voids: number }

const QUALIFIERS: Record<string, SpfResult> = {
  '+': 'pass', '-': 'fail', '~': 'softfail', '?': 'neutral',
};

function expandMacros(spec: string, ctx: { domain: string; ip: string; sender: string; helo: string }): string {
  return spec.replace(/%\{([a-z])\}/gi, (_m, letter: string) => {
    switch (letter.toLowerCase()) {
      case 'd': return ctx.domain;
      case 'i': return ctx.ip;
      case 's': return ctx.sender;
      case 'h': return ctx.helo;
      case 'v': return ctx.ip.includes(':') ? 'ip6' : 'in-addr';
      default: return '';
    }
  });
}

async function spfTxtRecord(domain: string, resolver: MailAuthResolver, budget: SpfBudget):
  Promise<{ record: string | null; error: SpfResult | null }> {
  let records: string[][];
  try {
    records = await resolver.txt(domain);
  } catch (error) {
    if (isVoidDnsError(error)) { budget.voids += 1; return { record: null, error: null }; }
    return { record: null, error: 'temperror' };
  }
  const spf = records.map((chunks) => chunks.join(''))
    .filter((text) => /^v=spf1(\s|$)/i.test(text.trim()));
  if (!spf.length) { budget.voids += 1; return { record: null, error: null }; }
  if (spf.length > 1) return { record: null, error: 'permerror' };
  return { record: spf[0].trim(), error: null };
}

async function evaluateSpfRecord(
  domain: string, ip: string, sender: string, helo: string,
  resolver: MailAuthResolver, budget: SpfBudget, depth: number,
): Promise<{ result: SpfResult; detail: string }> {
  if (depth > 10) return { result: 'permerror', detail: 'SPF include/redirect nesting too deep' };
  const { record, error } = await spfTxtRecord(domain, resolver, budget);
  if (error) return { result: error, detail: `SPF record lookup for ${domain}: ${error}` };
  if (!record) return { result: 'none', detail: `no SPF record for ${domain}` };
  const terms = record.split(/\s+/).slice(1).filter(Boolean);
  let redirect: string | null = null;
  const ctx = { domain, ip, sender, helo };
  const parsedIp = parseIp(ip);

  for (const term of terms) {
    const modifier = /^([a-z]+)=(.*)$/i.exec(term);
    if (modifier && !/^[+\-~?]/.test(term)) {
      if (modifier[1].toLowerCase() === 'redirect') redirect = expandMacros(modifier[2], ctx);
      continue; // exp= and unknown modifiers are ignored per RFC 7208
    }
    const qualifier = QUALIFIERS[term[0]] ? term[0] : '+';
    const body = QUALIFIERS[term[0]] ? term.slice(1) : term;
    const mech = /^([a-z0-9]+)(?::([^/]+))?(?:\/(\d+))?(?:\/\/(\d+))?$/i.exec(body);
    if (!mech) return { result: 'permerror', detail: `unparseable SPF term "${term}"` };
    const name = mech[1].toLowerCase();
    const spec = mech[2] ? expandMacros(mech[2], ctx) : '';
    const cidr4 = mech[3] !== undefined ? Number(mech[3]) : null;
    const cidr6 = mech[4] !== undefined ? Number(mech[4]) : null;
    let matched = false;

    const countLookup = (): boolean => {
      budget.lookups += 1;
      return budget.lookups <= 10;
    };
    const addressMatches = (addresses: string[]): boolean => addresses.some((address) => {
      const parsed = parseIp(address);
      if (!parsed || !parsedIp || parsed.version !== parsedIp.version) return false;
      const prefix = parsed.version === 4
        ? (cidr4 ?? 32)
        : (cidr6 ?? cidr4 ?? 128);
      return ipInCidr(ip, address, prefix);
    });
    const resolveAddresses = async (host: string): Promise<string[] | 'temperror'> => {
      const out: string[] = [];
      for (const lookup of [resolver.a, resolver.aaaa]) {
        try {
          out.push(...await lookup(host));
        } catch (lookupError) {
          if (isVoidDnsError(lookupError)) budget.voids += 1;
          else return 'temperror';
        }
      }
      return out;
    };

    switch (name) {
      case 'all':
        matched = true;
        break;
      case 'ip4':
      case 'ip6': {
        if (!spec) return { result: 'permerror', detail: `${name} without an address` };
        const prefix = cidr4 ?? (name === 'ip4' ? 32 : 128);
        matched = ipInCidr(ip, spec, prefix);
        break;
      }
      case 'a': {
        if (!countLookup()) return { result: 'permerror', detail: 'SPF DNS lookup limit (10) exceeded' };
        const addresses = await resolveAddresses(spec || domain);
        if (addresses === 'temperror') return { result: 'temperror', detail: 'SPF a lookup failed' };
        matched = addressMatches(addresses);
        break;
      }
      case 'mx': {
        if (!countLookup()) return { result: 'permerror', detail: 'SPF DNS lookup limit (10) exceeded' };
        let hosts: { exchange: string; priority: number }[];
        try {
          hosts = await resolver.mx(spec || domain);
        } catch (lookupError) {
          if (isVoidDnsError(lookupError)) { budget.voids += 1; hosts = []; }
          else return { result: 'temperror', detail: 'SPF mx lookup failed' };
        }
        for (const host of hosts.slice(0, 10)) {
          const addresses = await resolveAddresses(host.exchange);
          if (addresses === 'temperror') return { result: 'temperror', detail: 'SPF mx address lookup failed' };
          if (addressMatches(addresses)) { matched = true; break; }
        }
        break;
      }
      case 'include': {
        if (!spec) return { result: 'permerror', detail: 'include without a domain' };
        if (!countLookup()) return { result: 'permerror', detail: 'SPF DNS lookup limit (10) exceeded' };
        const inner = await evaluateSpfRecord(spec, ip, sender, helo, resolver, budget, depth + 1);
        if (inner.result === 'pass') matched = true;
        else if (inner.result === 'temperror') return inner;
        else if (inner.result === 'none' || inner.result === 'permerror') {
          return { result: 'permerror', detail: `include:${spec} gave ${inner.result}` };
        }
        break;
      }
      case 'exists': {
        if (!spec) return { result: 'permerror', detail: 'exists without a domain' };
        if (!countLookup()) return { result: 'permerror', detail: 'SPF DNS lookup limit (10) exceeded' };
        try {
          matched = (await resolver.a(spec)).length > 0;
          if (!matched) budget.voids += 1;
        } catch (lookupError) {
          if (isVoidDnsError(lookupError)) budget.voids += 1;
          else return { result: 'temperror', detail: 'SPF exists lookup failed' };
        }
        break;
      }
      case 'ptr':
        // RFC 7208: ptr SHOULD NOT be used; treat as a non-match rather
        // than doing reverse-DNS validation this server cannot trust.
        matched = false;
        break;
      default:
        return { result: 'permerror', detail: `unknown SPF mechanism "${name}"` };
    }
    if (budget.voids > 2) return { result: 'permerror', detail: 'SPF void lookup limit (2) exceeded' };
    if (matched) {
      return { result: QUALIFIERS[qualifier], detail: `matched ${term} in ${domain} SPF record` };
    }
  }

  if (redirect) {
    budget.lookups += 1;
    if (budget.lookups > 10) return { result: 'permerror', detail: 'SPF DNS lookup limit (10) exceeded' };
    const inner = await evaluateSpfRecord(redirect, ip, sender, helo, resolver, budget, depth + 1);
    if (inner.result === 'none') return { result: 'permerror', detail: `redirect=${redirect} has no SPF record` };
    return inner;
  }
  return { result: 'neutral', detail: `no mechanism matched in ${domain} SPF record` };
}

export async function evaluateSpf(options: {
  ip: string;
  /** Envelope MAIL FROM domain; empty for bounces (HELO identity then). */
  mailFromDomain?: string;
  heloDomain?: string;
  sender?: string;
  resolver?: MailAuthResolver;
}): Promise<SpfEvaluation> {
  const resolver = options.resolver || systemMailAuthResolver;
  const mailFromDomain = (options.mailFromDomain || '').trim().toLowerCase();
  const heloDomain = (options.heloDomain || '').trim().toLowerCase();
  const domain = mailFromDomain || heloDomain;
  const identity = mailFromDomain ? 'mailfrom' : 'helo';
  if (!domain || !parseIp(options.ip)) {
    return { result: 'none', domain, identity, detail: 'no usable sender domain or client IP' };
  }
  const budget: SpfBudget = { lookups: 0, voids: 0 };
  const { result, detail } = await evaluateSpfRecord(
    domain, options.ip, options.sender || `postmaster@${domain}`, heloDomain, resolver, budget, 0);
  return { result, domain, identity, detail };
}

// --- DKIM inbound verification ----------------------------------------------
export interface DkimInboundResult {
  result: 'pass' | 'fail' | 'none' | 'temperror';
  domain: string;
  selector: string;
  detail: string;
}

export async function verifyInboundDkim(
  raw: Buffer, resolver: MailAuthResolver = systemMailAuthResolver,
): Promise<DkimInboundResult[]> {
  const signatures = parseHeaders(raw).headers.get('dkim-signature') || [];
  if (!signatures.length) {
    return [{ result: 'none', domain: '', selector: '', detail: 'no DKIM-Signature header' }];
  }
  const results: DkimInboundResult[] = [];
  for (const signature of signatures.slice(0, 5)) {
    const domain = (/\bd=([a-z0-9.-]+)/i.exec(signature)?.[1] || '').toLowerCase();
    const selector = (/\bs=([a-z0-9._-]+)/i.exec(signature)?.[1] || '').toLowerCase();
    if (!domain || !selector) {
      results.push({ result: 'fail', domain, selector, detail: 'signature missing d= or s=' });
      continue;
    }
    let txt: string[][];
    try {
      txt = await resolver.txt(`${selector}._domainkey.${domain}`);
    } catch (error) {
      results.push({
        result: isVoidDnsError(error) ? 'fail' : 'temperror', domain, selector,
        detail: isVoidDnsError(error)
          ? `no DKIM key published at ${selector}._domainkey.${domain}`
          : 'DKIM key lookup failed (DNS)',
      });
      continue;
    }
    const record = txt.map((chunks) => chunks.join(''))
      .find((text) => /(?:^|;)\s*p=/.test(text));
    if (!record) {
      results.push({ result: 'fail', domain, selector, detail: 'DKIM TXT record has no p= key' });
      continue;
    }
    try {
      const verdict = dkimVerify(raw, dkimPublicKeyFromDnsTxt(record), { domain, selector });
      results.push({
        result: verdict.valid ? 'pass' : 'fail', domain, selector, detail: verdict.reason,
      });
    } catch (error) {
      results.push({
        result: 'fail', domain, selector,
        detail: `DKIM key unusable: ${(error as Error).message}`,
      });
    }
  }
  return results;
}

// --- DMARC (RFC 7489) ---------------------------------------------------------
// Organizational-domain approximation: last two labels, three for common
// two-label public suffixes. The full public suffix list is not bundled;
// alignment for exotic suffixes may be stricter than a PSL-aware checker,
// which fails closed (no false pass) rather than open.
const TWO_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au',
  'co.nz', 'com.br', 'com.mx', 'co.jp', 'co.kr', 'com.cn', 'com.tw',
  'co.in', 'com.sg', 'com.hk', 'co.za', 'com.ar', 'com.co', 'com.pe',
]);

export function organizationalDomain(domain: string): string {
  const labels = domain.trim().toLowerCase().split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  return TWO_LABEL_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

export interface DmarcEvaluation {
  result: 'pass' | 'fail' | 'none' | 'temperror';
  fromDomain: string;
  policyDomain: string;
  policy: 'none' | 'quarantine' | 'reject' | null;
  disposition: 'none' | 'quarantine' | 'reject';
  alignedVia: 'spf' | 'dkim' | null;
  detail: string;
}

function parseTagRecord(text: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of text.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) tags.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
  }
  return tags;
}

export async function evaluateDmarc(options: {
  fromDomain: string;
  spf: SpfEvaluation;
  dkim: DkimInboundResult[];
  resolver?: MailAuthResolver;
  /** 0..1 sample for pct=; injectable for tests. */
  random?: () => number;
}): Promise<DmarcEvaluation> {
  const resolver = options.resolver || systemMailAuthResolver;
  const fromDomain = options.fromDomain.trim().toLowerCase();
  const base: DmarcEvaluation = {
    result: 'none', fromDomain, policyDomain: '', policy: null,
    disposition: 'none', alignedVia: null, detail: '',
  };
  if (!fromDomain) return { ...base, detail: 'no From domain' };

  const org = organizationalDomain(fromDomain);
  let tags: Map<string, string> | null = null;
  let policyDomain = '';
  for (const candidate of fromDomain === org ? [fromDomain] : [fromDomain, org]) {
    let records: string[][];
    try {
      records = await resolver.txt(`_dmarc.${candidate}`);
    } catch (error) {
      if (isVoidDnsError(error)) continue;
      return { ...base, result: 'temperror', detail: 'DMARC record lookup failed (DNS)' };
    }
    const found = records.map((chunks) => chunks.join(''))
      .filter((text) => /^v=DMARC1(\s|;|$)/i.test(text.trim()));
    if (found.length > 1) {
      return { ...base, detail: `multiple DMARC records at _dmarc.${candidate}; ignoring policy` };
    }
    if (found.length === 1) { tags = parseTagRecord(found[0]); policyDomain = candidate; break; }
  }
  if (!tags) return { ...base, detail: `no DMARC record for ${fromDomain}` };

  const policyValue = (policyDomain === fromDomain ? tags.get('p') : tags.get('sp') || tags.get('p') || '')
    .toLowerCase();
  const policy = (['none', 'quarantine', 'reject'].includes(policyValue)
    ? policyValue : 'none') as DmarcEvaluation['policy'];
  const spfStrict = (tags.get('aspf') || 'r').toLowerCase() === 's';
  const dkimStrict = (tags.get('adkim') || 'r').toLowerCase() === 's';
  const aligned = (domain: string, strict: boolean): boolean => Boolean(domain)
    && (strict ? domain === fromDomain
      : organizationalDomain(domain) === org);

  let alignedVia: DmarcEvaluation['alignedVia'] = null;
  if (options.spf.result === 'pass' && aligned(options.spf.domain, spfStrict)) alignedVia = 'spf';
  else if (options.dkim.some((d) => d.result === 'pass' && aligned(d.domain, dkimStrict))) alignedVia = 'dkim';

  if (alignedVia) {
    return {
      ...base, result: 'pass', policyDomain, policy, alignedVia,
      detail: `aligned ${alignedVia} pass for ${fromDomain}`,
    };
  }
  const pct = Math.min(100, Math.max(0, Number(tags.get('pct') ?? 100) || 0));
  const sampled = (options.random || Math.random)() * 100 < pct;
  const disposition = !sampled ? 'none'
    : policy === 'reject' ? 'reject'
    : policy === 'quarantine' ? 'quarantine' : 'none';
  return {
    ...base, result: 'fail', policyDomain, policy, disposition,
    detail: `no aligned SPF/DKIM pass for ${fromDomain}; policy p=${policy}`
      + (pct < 100 ? ` pct=${pct}${sampled ? ' (sampled)' : ' (not sampled)'}` : ''),
  };
}

// --- Combined inbound evaluation + Authentication-Results --------------------
export interface InboundAuthEvaluation {
  spf: SpfEvaluation;
  dkim: DkimInboundResult[];
  dmarc: DmarcEvaluation;
  header: string;
}

const headerSafe = (value: string): string =>
  String(value || '').replace(/[^a-z0-9@._/-]/gi, '').slice(0, 200);

export async function evaluateInboundAuth(options: {
  raw: Buffer;
  ip: string;
  /** Envelope MAIL FROM address ('' for bounces). */
  mailFrom: string;
  heloDomain?: string;
  hostname: string;
  resolver?: MailAuthResolver;
  random?: () => number;
}): Promise<InboundAuthEvaluation> {
  const resolver = options.resolver || systemMailAuthResolver;
  const mailFromDomain = options.mailFrom.includes('@')
    ? options.mailFrom.slice(options.mailFrom.lastIndexOf('@') + 1).toLowerCase() : '';
  const spf = await evaluateSpf({
    ip: options.ip, mailFromDomain, heloDomain: options.heloDomain,
    sender: options.mailFrom || undefined, resolver,
  });
  const dkim = await verifyInboundDkim(options.raw, resolver);
  const from = parseAddressList(parseHeaders(options.raw).from)[0];
  const fromDomain = from ? from.host.toLowerCase() : '';
  const dmarc = await evaluateDmarc({ fromDomain, spf, dkim, resolver, random: options.random });

  const parts = [`${headerSafe(options.hostname) || 'novamail'}`];
  parts.push(`spf=${spf.result} smtp.mailfrom=${headerSafe(options.mailFrom || spf.domain)}`);
  for (const result of dkim) {
    parts.push(result.domain
      ? `dkim=${result.result} header.d=${headerSafe(result.domain)}`
      : `dkim=${result.result}`);
  }
  parts.push(`dmarc=${dmarc.result} header.from=${headerSafe(fromDomain)}`);
  return { spf, dkim, dmarc, header: `Authentication-Results: ${parts.join('; ')}\r\n` };
}
