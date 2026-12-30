import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import {
  evaluateDmarc, evaluateInboundAuth, evaluateSpf, ipInCidr,
  organizationalDomain, verifyInboundDkim,
} from '../server/mailAuth.ts';
import {
  createMemoryMailStore, listenEphemeral, startImapServer, startSmtpServer,
} from '../server/novamail.ts';
import { dkimDnsRecord, dkimSign } from '../server/novamailCore.ts';

const verifyPassword = async (password, hash) => hash === `plain:${password}`;

// Fixture DNS zone: no real lookups, results are exactly what the zone says.
function fixtureResolver(zone) {
  const missing = () => { const e = new Error('NXDOMAIN'); e.code = 'ENOTFOUND'; throw e; };
  return {
    async txt(name) { const v = zone.txt?.[name]; if (!v) missing(); return v.map((t) => [t]); },
    async a(name) { const v = zone.a?.[name]; if (!v) missing(); return v; },
    async aaaa(name) { const v = zone.aaaa?.[name]; if (!v) missing(); return v; },
    async mx(name) { const v = zone.mx?.[name]; if (!v) missing(); return v; },
  };
}

const zone = {
  txt: {
    'sender.example': ['v=spf1 ip4:203.0.113.0/24 include:_spf.sender.example -all'],
    '_spf.sender.example': ['v=spf1 a:mail.sender.example ~all'],
    'soft.example': ['v=spf1 ~all'],
    'none.example': ['some other txt'],
    '_dmarc.sender.example': ['v=DMARC1; p=reject; sp=quarantine; pct=100'],
    '_dmarc.soft.example': ['v=DMARC1; p=quarantine'],
    '_dmarc.strict.example': ['v=DMARC1; p=reject; aspf=s; adkim=s'],
  },
  a: { 'mail.sender.example': ['198.51.100.7'] },
  mx: { 'sender.example': [{ exchange: 'mail.sender.example', priority: 10 }] },
};
const resolver = fixtureResolver(zone);

test('SPF: ip4 pass, include/a pass, hard fail, softfail, none', async () => {
  assert.equal((await evaluateSpf({ ip: '203.0.113.9', mailFromDomain: 'sender.example', resolver })).result, 'pass');
  assert.equal((await evaluateSpf({ ip: '198.51.100.7', mailFromDomain: 'sender.example', resolver })).result, 'pass');
  assert.equal((await evaluateSpf({ ip: '192.0.2.55', mailFromDomain: 'sender.example', resolver })).result, 'fail');
  assert.equal((await evaluateSpf({ ip: '192.0.2.55', mailFromDomain: 'soft.example', resolver })).result, 'softfail');
  assert.equal((await evaluateSpf({ ip: '192.0.2.55', mailFromDomain: 'none.example', resolver })).result, 'none');
  const helo = await evaluateSpf({ ip: '203.0.113.9', mailFromDomain: '', heloDomain: 'sender.example', resolver });
  assert.equal(helo.result, 'pass');
  assert.equal(helo.identity, 'helo');
});

test('SPF: lookup limit is permerror, DNS failure is temperror', async () => {
  const loopZone = { txt: {} };
  for (let i = 0; i < 15; i += 1) loopZone.txt[`l${i}.example`] = [`v=spf1 include:l${i + 1}.example -all`];
  const looped = await evaluateSpf({ ip: '192.0.2.1', mailFromDomain: 'l0.example', resolver: fixtureResolver(loopZone) });
  assert.equal(looped.result, 'permerror');
  const broken = { ...resolver, async txt() { const e = new Error('SERVFAIL'); e.code = 'ESERVFAIL'; throw e; } };
  assert.equal((await evaluateSpf({ ip: '192.0.2.1', mailFromDomain: 'sender.example', resolver: broken })).result, 'temperror');
});

test('ipInCidr and organizationalDomain', () => {
  assert.equal(ipInCidr('203.0.113.9', '203.0.113.0', 24), true);
  assert.equal(ipInCidr('203.0.114.9', '203.0.113.0', 24), false);
  assert.equal(ipInCidr('2001:db8::1', '2001:db8::', 32), true);
  assert.equal(organizationalDomain('mail.sender.example'), 'sender.example');
  assert.equal(organizationalDomain('mail.example.co.uk'), 'example.co.uk');
});

function dkimFixture() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const raw = Buffer.from(
    'From: Carol <carol@sender.example>\r\nTo: alice@example.com\r\n' +
    'Subject: authenticated hello\r\nDate: Tue, 29 Dec 2026 20:00:00 -0500\r\n' +
    'Message-ID: <auth1@sender.example>\r\n\r\nReal body.\r\n');
  const signed = dkimSign(raw, { domain: 'sender.example', selector: 'nova', privateKeyPem });
  const record = dkimDnsRecord('sender.example', 'nova', publicKeyPem);
  const withKey = fixtureResolver({
    ...zone, txt: { ...zone.txt, [record.name]: [record.value] },
  });
  return { raw, signed, withKey };
}

test('inbound DKIM verifies against published selector TXT; tamper fails', async () => {
  const { signed, withKey } = dkimFixture();
  const [ok] = await verifyInboundDkim(signed, withKey);
  assert.equal(ok.result, 'pass');
  assert.equal(ok.domain, 'sender.example');
  const tampered = Buffer.from(signed.toString().replace('Real body', 'Forged body'));
  assert.equal((await verifyInboundDkim(tampered, withKey))[0].result, 'fail');
  assert.equal((await verifyInboundDkim(signed, resolver))[0].result, 'fail'); // no key published
  assert.equal((await verifyInboundDkim(Buffer.from('From: a@b.example\r\n\r\nx\r\n'), resolver))[0].result, 'none');
});

test('DMARC: aligned SPF/DKIM pass, reject/quarantine/sp/strict/pct', async () => {
  const spfPass = { result: 'pass', domain: 'sender.example', identity: 'mailfrom', detail: '' };
  const spfFail = { result: 'fail', domain: 'sender.example', identity: 'mailfrom', detail: '' };
  const dkimPass = [{ result: 'pass', domain: 'sender.example', selector: 'nova', detail: '' }];
  assert.equal((await evaluateDmarc({ fromDomain: 'sender.example', spf: spfPass, dkim: [], resolver })).result, 'pass');
  const viaDkim = await evaluateDmarc({ fromDomain: 'sender.example', spf: spfFail, dkim: dkimPass, resolver });
  assert.equal(viaDkim.result, 'pass');
  assert.equal(viaDkim.alignedVia, 'dkim');
  const rejected = await evaluateDmarc({ fromDomain: 'sender.example', spf: spfFail, dkim: [], resolver });
  assert.equal(rejected.result, 'fail');
  assert.equal(rejected.disposition, 'reject');
  const sub = await evaluateDmarc({ fromDomain: 'mail.sender.example', spf: spfFail, dkim: [], resolver });
  assert.equal(sub.disposition, 'quarantine'); // sp= applies to subdomains
  const strict = await evaluateDmarc({
    fromDomain: 'strict.example',
    spf: { result: 'pass', domain: 'mail.strict.example', identity: 'mailfrom', detail: '' },
    dkim: [], resolver,
  });
  assert.equal(strict.result, 'fail'); // aspf=s: subdomain does not align
  assert.equal((await evaluateDmarc({ fromDomain: 'none.example', spf: spfFail, dkim: [], resolver })).result, 'none');
});

test('evaluateInboundAuth stamps a real Authentication-Results header', async () => {
  const { signed, withKey } = dkimFixture();
  const verdict = await evaluateInboundAuth({
    raw: signed, ip: '192.0.2.55', mailFrom: 'carol@sender.example',
    heloDomain: 'mail.sender.example', hostname: 'mail.example.com', resolver: withKey,
  });
  assert.equal(verdict.spf.result, 'fail');
  assert.equal(verdict.dkim[0].result, 'pass');
  assert.equal(verdict.dmarc.result, 'pass'); // aligned DKIM carries it
  assert.match(verdict.header, /^Authentication-Results: mail\.example\.com; spf=fail smtp\.mailfrom=carol@sender\.example; dkim=pass header\.d=sender\.example; dmarc=pass header\.from=sender\.example\r\n$/);
});

// --- SMTP integration: enforcement + implicit TLS ---------------------------
// Throwaway self-signed localhost pair generated for these tests only.
const TEST_TLS = { cert: `-----BEGIN CERTIFICATE-----
MIIDCTCCAfGgAwIBAgIUXdIenAEZ9YhoViAm8cVyQG7vhbwwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIzMDAxMzAzM1oXDTM2MTIy
NzAxMzAzM1owFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAs17qfyESvPaG2B8dqkE1+SccOD/B2sKEbpwoNVvEAhsd
cj4LuJ9M/GXxCFvDz1Mbr/OF9jCGLoZHmeKSODdBaXKNHXKJZFntJyq7i6xeq6Dk
gCpVkUeELFSSTbMcuRX0HcIcgkRA7OCVnhG7bktclcJUEwejVe6kTtsSecGt4h5W
55ITkQaq5zI+mw8U2TIWi2333yGrkjtKrLfYJckxdKok+l4CdAmi+0ZNle5jxKw4
P2P8llp+1oPrpkpBVCQCho57RqIw8+9ntQP7DANlNYuNhBYsc8M0NML4veB9UYJC
6LfMSDyOyX4olExhIvpJZRJGNRaSWoM88wCccHhFtwIDAQABo1MwUTAdBgNVHQ4E
FgQUwOndvoZsCtKy12azgj088hRAqnQwHwYDVR0jBBgwFoAUwOndvoZsCtKy12az
gj088hRAqnQwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAdcj2
En/a3lpZF3t3EHjsidPzU3OAnSeF3OsXH+xjVTbBKV5tfeKEqO39cmbMIi+Xoq6a
+TS0eL+EpiTc7GHfFFdGOBTjRkYmI5j9tghYiI5tUdxKtk5SquW77kUvTEvU3H7j
UVpCaPuQjnqvSLaYPue8L9aprCsapJhYp1MW1DKhGaVk7NLUJjEbMliKNr2glcoH
JdIyE1uS9zqWKAGPwtkiswwx2GNmIrenbNYs1HSbI37FhoUN3Uh6OrnzXIhxEUfT
NrWURUqmDi+inZBTy9UIJxdB6C7peqD9BmqCai5pHDwvaB06XEm1pgfmhW5oBWny
P9d1ub3oKgTyGPlhpg==
-----END CERTIFICATE-----`, key: `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCzXup/IRK89obY
Hx2qQTX5Jxw4P8HawoRunCg1W8QCGx1yPgu4n0z8ZfEIW8PPUxuv84X2MIYuhkeZ
4pI4N0Fpco0dcolkWe0nKruLrF6roOSAKlWRR4QsVJJNsxy5FfQdwhyCREDs4JWe
EbtuS1yVwlQTB6NV7qRO2xJ5wa3iHlbnkhORBqrnMj6bDxTZMhaLbfffIauSO0qs
t9glyTF0qiT6XgJ0CaL7Rk2V7mPErDg/Y/yWWn7Wg+umSkFUJAKGjntGojDz72e1
A/sMA2U1i42EFixzwzQ0wvi94H1RgkLot8xIPI7JfiiUTGEi+kllEkY1FpJagzzz
AJxweEW3AgMBAAECggEAQl7qsiPQxS8LckkBNxBuIkVAgefFmWbEjhEmJ6hO/OB/
otgmiigX2oT2DTu3Vq3P3uljNld6LxjswZo+tKJth9ElOjI5eHJ1+Dotr18WoLcm
Fe6UPu+Rjr20bR/Ljwj6jVBYMDOFOqFXe2fgTM2B8sA3T9tRquhkz/DsAzWRW8ty
euENDk/ZZf0R6Q0RlZoN7RsbUmrVdVsEPudSVqkDI8AVlTEwdHDP5eKYlcy9miif
ZjGw8D6+eVzi9QZjSFkwNGUM/ccB2Q7KIWzK1b2BPlRBQaugfT9YGrcfKH+8rPPk
ZuOO2RrhzmDW5B67WElc7YToe1xqeCwFwijTScokEQKBgQDxAFQgls+gUFr4gqys
GGgWobcZll2GvxnAQF1tBPsKdY9KNJY8/JwsZ+LERsXUliAYU/jNgggBPiag8v8u
rJQannC8uMr++h+0GPLxyOsV6lAcBTwzbFiUDuCJviMy0ro0ltrqzuxEcYjd9kll
Ve/uQOcSLVSc2JliWtsNYz+wRQKBgQC+iK4VRbT8YbGLlAOf2hubohY2P2lLT/2c
I2PNApPnDpw+mrjTqJvC5LD5sRGCgRkwIEZvQ8nbskxlz5eVp8oWrWL155f8U3O9
fQqNNxlVe1rdTSQkeJtyVM6A/dnS7DozqUBpgCLYQSuEthBVOf/Ov7vqHARcybxw
j5bxj27zywKBgH3Q9BqHYSGKkdOHNOorW7vk9RgQngcIoULy11Ng9EZDlWjiB0UT
g9zS51ocsI8JSPwqaouvRMqRTc1czsfpJPC4opaDysZOglqdY8fCYqhwSR43xXP7
LkstcR+3+dxAkyF9WBCZslMRCqkGOM8EjFvP2lJtA+1WTs1ALXfRxqAZAoGACvUf
VdfZbb5MkKNlhfbsKYorztjcvFkQU79xSOQCD4K2l58cTAfhVVcDmoiFYkT8Ztkk
U9fJLxpU7HIA3Ll2lNFJ5Kx6ACfoexhK2A44JcNfWWTLVFGfVvbrnV17/nZZboko
TCjzWA5/azVxQQWB4akDLJaJ5bAwZyTK4H+IOPsCgYEA7+JBYEPugTCwz05n9pPT
gb/iUBf0KjwzwGOv+OeR0iAvFULlbc/TwEYj9WWj1QCzlS29mYKHcUeD4+a04ECC
kL+VHrhU8szv7PTcuPwqfWqAnxT4OwNZJE+d6zQnQx3IWkoqNnMemg3eKyTut4d2
7JfRKLcseiAGRZX9IH1gDm0=
-----END PRIVATE KEY-----` };

function seedStore() {
  return createMemoryMailStore({
    domains: ['example.com'],
    mailboxes: [{ address: 'alice@example.com', passwordHash: 'plain:alice-pw' }],
  });
}

function smtpSession(port, { secure = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ port, host: '127.0.0.1', servername: 'localhost', rejectUnauthorized: false })
      : net.connect(port, '127.0.0.1');
    socket.setEncoding('latin1');
    let buffer = '';
    const lines = [];
    const waiters = [];
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        lines.push(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
      }
      while (waiters.length && lines.length) waiters.shift()(lines.shift());
    });
    socket.on('error', reject);
    socket.once(secure ? 'secureConnect' : 'connect', () => resolve({
      socket,
      send(line) { socket.write(`${line}\r\n`); },
      next() {
        if (lines.length) return Promise.resolve(lines.shift());
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('timed out')), 10000);
          waiters.push((line) => { clearTimeout(timer); res(line); });
        });
      },
      async command(line) {
        this.send(line);
        let reply = await this.next();
        const collected = [reply];
        while (/^\d{3}-/.test(reply)) { reply = await this.next(); collected.push(reply); }
        return collected;
      },
    }));
  });
}

async function deliverOnce(port, { from, subject }) {
  const c = await smtpSession(port);
  await c.next(); // greeting
  await c.command('EHLO mail.sender.example');
  await c.command(`MAIL FROM:<${from}>`);
  await c.command('RCPT TO:<alice@example.com>');
  await c.command('DATA');
  c.send(`From: ${from}`);
  c.send('To: alice@example.com');
  c.send(`Subject: ${subject}`);
  c.send('');
  c.send('Body.');
  c.send('.');
  const reply = await c.next();
  c.send('QUIT');
  c.socket.end();
  return reply;
}

test('SMTP receive + DMARC enforce: reject refused, quarantine to Junk, pass stamped', async () => {
  const store = seedStore();
  const smtp = startSmtpServer({
    store, verifyPassword, port: 0, submission: false,
    inboundAuth: { enforce: true, resolver },
  });
  const port = await listenEphemeral(smtp);
  try {
    // 127.0.0.1 is not in sender.example SPF and no DKIM: p=reject refuses.
    const refused = await deliverOnce(port, { from: 'carol@sender.example', subject: 'spoofed' });
    assert.match(refused, /^550 5\.7\.1 DMARC policy reject/);
    // soft.example p=quarantine: accepted, filed in Junk, header stamped.
    const quarantined = await deliverOnce(port, { from: 'dan@soft.example', subject: 'iffy' });
    assert.match(quarantined, /^250 OK/);
    const mailboxId = store.mailboxIdFor('alice@example.com');
    const junk = await store.listMessages(mailboxId, 'Junk');
    assert.equal(junk.length, 1);
    assert.match(junk[0].raw.toString(), /Authentication-Results: .*spf=softfail .*dmarc=fail header\.from=soft\.example/);
    const inbox = await store.listMessages(mailboxId, 'INBOX');
    assert.equal(inbox.length, 0);
  } finally {
    await smtp.close();
  }
});

test('SMTP receive without enforce: DMARC fail still delivered with header', async () => {
  const store = seedStore();
  const smtp = startSmtpServer({
    store, verifyPassword, port: 0, submission: false,
    inboundAuth: { enforce: false, resolver },
  });
  const port = await listenEphemeral(smtp);
  try {
    const reply = await deliverOnce(port, { from: 'carol@sender.example', subject: 'monitored' });
    assert.match(reply, /^250 OK/);
    const inbox = await store.listMessages(store.mailboxIdFor('alice@example.com'), 'INBOX');
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].raw.toString(), /dmarc=fail header\.from=sender\.example/);
  } finally {
    await smtp.close();
  }
});

test('SMTPS implicit TLS: AUTH advertised, login + send works from first byte', async () => {
  const store = seedStore();
  const smtps = startSmtpServer({
    store, verifyPassword, port: 0, submission: true, tls: TEST_TLS, implicitTls: true,
  });
  const port = await listenEphemeral(smtps);
  try {
    const c = await smtpSession(port, { secure: true });
    assert.match(await c.next(), /^220 /);
    const ehlo = await c.command('EHLO localhost');
    assert.ok(ehlo.some((l) => l.includes('AUTH LOGIN PLAIN')), ehlo.join('|'));
    assert.ok(!ehlo.some((l) => l.includes('STARTTLS')), 'no STARTTLS on implicit TLS');
    const auth = Buffer.from('\0alice@example.com\0alice-pw').toString('base64');
    assert.match((await c.command(`AUTH PLAIN ${auth}`))[0], /^235 /);
    await c.command('MAIL FROM:<alice@example.com>');
    await c.command('RCPT TO:<alice@example.com>');
    await c.command('DATA');
    c.send('From: alice@example.com');
    c.send('Subject: implicit');
    c.send('');
    c.send('Secure from byte one.');
    c.send('.');
    assert.match(await c.next(), /^250 OK/);
    c.send('QUIT');
    c.socket.end();
  } finally {
    await smtps.close();
  }
});

test('IMAPS implicit TLS: no LOGINDISABLED, LOGIN works', async () => {
  const store = seedStore();
  const imaps = startImapServer({
    store, verifyPassword, port: 0, tls: TEST_TLS, implicitTls: true,
  });
  const port = await listenEphemeral(imaps);
  try {
    const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', rejectUnauthorized: false });
    socket.setEncoding('latin1');
    let buffer = '';
    const lines = [];
    const waiters = [];
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        lines.push(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
      }
      while (waiters.length && lines.length) waiters.shift()(lines.shift());
    });
    const next = () => (lines.length
      ? Promise.resolve(lines.shift())
      : new Promise((res) => waiters.push(res)));
    await new Promise((res) => socket.once('secureConnect', res));
    const greeting = await next();
    assert.match(greeting, /^\* OK \[CAPABILITY IMAP4rev1/);
    assert.ok(!greeting.includes('LOGINDISABLED'), greeting);
    socket.write('a1 LOGIN alice@example.com alice-pw\r\n');
    assert.match(await next(), /^a1 OK/);
    socket.write('a2 LOGOUT\r\n');
    socket.end();
  } finally {
    await imaps.close();
  }
});
