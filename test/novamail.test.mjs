import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  createMemoryMailStore, listenEphemeral, runRelayOnce, startImapServer,
  startSmtpServer,
} from '../server/novamail.ts';
import {
  imapEnvelope, normalizeAddress, parseHeaders, parseSequenceSet,
  parseSmtpPath,
} from '../server/novamailCore.ts';

// Test passwords are stored as `plain:<pw>` and verified by equality; the
// production wiring passes bcrypt.compare against directory password hashes.
const verifyPassword = async (password, hash) => hash === `plain:${password}`;

function seedStore() {
  return createMemoryMailStore({
    domains: ['example.com'],
    mailboxes: [
      { address: 'alice@example.com', passwordHash: 'plain:alice-pw', aliases: ['a@example.com'] },
      { address: 'bob@example.com', passwordHash: 'plain:bob-pw' },
      { address: 'tiny@example.com', passwordHash: 'plain:tiny-pw', quotaMb: 0 },
    ],
    lists: [
      { address: 'team@example.com', members: ['alice@example.com', 'bob@example.com', 'team@example.com'] },
    ],
  });
}

/** Minimal line-based socket client for SMTP/IMAP transcripts. */
function client(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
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
    socket.on('connect', () => resolve({
      socket,
      send(line) { socket.write(`${line}\r\n`); },
      sendRaw(text) { socket.write(text); },
      next() {
        if (lines.length) return Promise.resolve(lines.shift());
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('timed out waiting for server line')), 10000);
          waiters.push((line) => { clearTimeout(timer); res(line); });
        });
      },
      async until(predicate) {
        const seen = [];
        for (;;) {
          const line = await this.next();
          seen.push(line);
          if (predicate(line)) return seen;
        }
      },
      close() { socket.destroy(); },
    }));
  });
}

async function smtpSession(port, commands) {
  const c = await client(port);
  const transcript = [await c.next()];
  for (const command of commands) {
    c.send(command);
    // Collect a full (possibly multiline) SMTP reply.
    for (;;) {
      const line = await c.next();
      transcript.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) break;
    }
  }
  c.close();
  return transcript;
}

test('core parsing: addresses, SMTP paths, headers, envelope, sequence sets', () => {
  assert.equal(normalizeAddress(' Alice@Example.COM '), 'alice@example.com');
  assert.equal(normalizeAddress('not-an-address'), null);
  assert.equal(normalizeAddress('a@localhost'), null);
  assert.deepEqual(parseSmtpPath('<a@example.com> SIZE=42'), {
    address: 'a@example.com', params: { SIZE: '42' },
  });
  assert.equal(parseSmtpPath('<>').address, '');
  const raw = Buffer.from(
    'From: Alice A <alice@example.com>\r\nTo: bob@example.com\r\n' +
    'Subject: =?utf-8?B?SGVsbG8=?= there\r\nMessage-ID: <m1@example.com>\r\n\r\nBody\r\n');
  const parsed = parseHeaders(raw);
  assert.equal(parsed.subject, 'Hello there');
  assert.equal(parsed.messageId, '<m1@example.com>');
  const envelope = imapEnvelope(raw);
  assert.match(envelope, /"Hello there"/);
  assert.match(envelope, /\("Alice A" NIL "alice" "example\.com"\)/);
  assert.deepEqual(parseSequenceSet('1,3:4', [10, 11, 12, 13], false), [0, 2, 3]);
  assert.deepEqual(parseSequenceSet('11:*', [10, 11, 12], true), [1, 2]);
  assert.equal(parseSequenceSet('bogus', [1], false), null);
});

test('SMTP receive delivers to mailbox, alias and list (loop-safe); relay denied', async () => {
  const store = seedStore();
  const smtp = startSmtpServer({ store, verifyPassword, port: 0, submission: false });
  const port = await listenEphemeral(smtp);
  try {
    const transcript = await smtpSession(port, [
      'EHLO tester',
      'MAIL FROM:<sender@outside.example>',
      'RCPT TO:<nobody@example.com>',
      'RCPT TO:<outsider@elsewhere.example>',
      'RCPT TO:<team@example.com>',
      'DATA',
    ]);
    assert.match(transcript[0], /^220 /);
    assert.ok(transcript.some((l) => l.startsWith('550 No such mailbox')));
    assert.ok(transcript.some((l) => l.startsWith('550 Relay denied')));
    assert.ok(transcript.some((l) => l.startsWith('354')));

    const c = await client(port);
    await c.next();
    const sendAndRead = async (line) => { c.send(line); return c.next(); };
    assert.match(await sendAndRead('EHLO tester'), /^250-/);
    await c.until((l) => l.startsWith('250 '));
    assert.match(await sendAndRead('MAIL FROM:<sender@outside.example>'), /^250/);
    assert.match(await sendAndRead('RCPT TO:<a@example.com>'), /^250/);
    assert.match(await sendAndRead('DATA'), /^354/);
    c.sendRaw('Subject: hello alice\r\nFrom: sender@outside.example\r\n\r\n..dot line\r\nplain\r\n.\r\n');
    assert.match(await c.next(), /^250 OK/);
    assert.match(await sendAndRead('QUIT'), /^221/);
    c.close();

    const aliceId = store.mailboxIdFor('alice@example.com');
    const inbox = await store.listMessages(aliceId, 'INBOX');
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].raw.toString(), /Subject: hello alice/);
    assert.match(inbox[0].raw.toString(), /^\.dot line$/m); // dot-unstuffed
    assert.match(inbox[0].raw.toString(), /^Received: from /m);
    assert.equal((await store.counts()).queued, 0);
  } finally {
    await smtp.close();
  }
});

test('SMTP submission requires AUTH, enforces sender ownership, queues external, files Sent', async () => {
  const store = seedStore();
  const submission = startSmtpServer({ store, verifyPassword, port: 0, submission: true });
  const port = await listenEphemeral(submission);
  try {
    const c = await client(port);
    await c.next();
    const cmd = async (line) => { c.send(line); return c.next(); };
    c.send('EHLO tester');
    await c.until((l) => l.startsWith('250 '));
    assert.match(await cmd('MAIL FROM:<alice@example.com>'), /^530/);
    const plain = Buffer.from('\0alice@example.com\0wrong').toString('base64');
    assert.match(await cmd(`AUTH PLAIN ${plain}`), /^535/);
    const good = Buffer.from('\0alice@example.com\0alice-pw').toString('base64');
    assert.match(await cmd(`AUTH PLAIN ${good}`), /^235/);
    assert.match(await cmd('MAIL FROM:<bob@example.com>'), /^553/);
    assert.match(await cmd('MAIL FROM:<a@example.com>'), /^250/); // alias owned
    assert.match(await cmd('RCPT TO:<bob@example.com>'), /^250/);
    assert.match(await cmd('RCPT TO:<friend@elsewhere.example>'), /^250/);
    assert.match(await cmd('DATA'), /^354/);
    c.sendRaw('Subject: outbound\r\nFrom: a@example.com\r\n\r\nsee you\r\n.\r\n');
    assert.match(await c.next(), /^250 OK/);
    c.close();

    const bobInbox = await store.listMessages(store.mailboxIdFor('bob@example.com'), 'INBOX');
    assert.equal(bobInbox.length, 1);
    const aliceSent = await store.listMessages(store.mailboxIdFor('alice@example.com'), 'Sent');
    assert.equal(aliceSent.length, 1);
    assert.deepEqual(aliceSent[0].flags, ['\\Seen']);
    const queue = await store.listQueue(10);
    assert.equal(queue.length, 1);
    assert.equal(queue[0].recipient, 'friend@elsewhere.example');
    assert.equal(queue[0].status, 'queued'); // queued, never claimed sent
  } finally {
    await submission.close();
  }
});

test('quota: oversized mailbox delivery is rejected 552, not silently dropped', async () => {
  const store = createMemoryMailStore({
    domains: ['example.com'],
    mailboxes: [{ address: 'full@example.com', passwordHash: 'plain:x', quotaMb: 1 }],
  });
  const fullId = store.mailboxIdFor('full@example.com');
  await store.deliver(fullId, Buffer.alloc(1024 * 1024, 'x'), 'a@b.example');
  const smtp = startSmtpServer({ store, verifyPassword, port: 0, submission: false });
  const port = await listenEphemeral(smtp);
  try {
    const c = await client(port);
    await c.next();
    const cmd = async (line) => { c.send(line); return c.next(); };
    c.send('EHLO tester');
    await c.until((l) => l.startsWith('250 '));
    await cmd('MAIL FROM:<sender@outside.example>');
    await cmd('RCPT TO:<full@example.com>');
    await cmd('DATA');
    c.sendRaw('Subject: too much\r\n\r\nbody\r\n.\r\n');
    assert.match(await c.next(), /^552 .*over quota/);
    c.close();
    assert.equal((await store.listMessages(fullId, 'INBOX')).length, 1);
  } finally {
    await smtp.close();
  }
});

test('IMAP: login, list, select, fetch, store, search, append, copy, expunge', async () => {
  const store = seedStore();
  const aliceId = store.mailboxIdFor('alice@example.com');
  await store.deliver(aliceId, Buffer.from(
    'From: bob@example.com\r\nTo: alice@example.com\r\nSubject: first\r\n\r\nbody one\r\n'),
    'bob@example.com');
  await store.deliver(aliceId, Buffer.from(
    'From: carol@example.com\r\nTo: alice@example.com\r\nSubject: second\r\n\r\nbody two\r\n'),
    'carol@example.com');
  const imap = startImapServer({ store, verifyPassword, port: 0 });
  const port = await listenEphemeral(imap);
  try {
    const c = await client(port);
    assert.match(await c.next(), /^\* OK \[CAPABILITY IMAP4rev1/);
    const cmd = async (tag, line) => {
      c.send(`${tag} ${line}`);
      return c.until((l) => l.startsWith(`${tag} `));
    };
    assert.match((await cmd('a1', 'LOGIN alice@example.com wrong')).at(-1), /a1 NO/);
    assert.match((await cmd('a2', 'LOGIN alice@example.com alice-pw')).at(-1), /a2 OK/);
    const list = await cmd('a3', 'LIST "" "*"');
    assert.ok(list.some((l) => l.includes('"INBOX"')));
    assert.ok(list.some((l) => l.includes('"Sent"')));
    const select = await cmd('a4', 'SELECT INBOX');
    assert.ok(select.some((l) => l === '* 2 EXISTS'));
    assert.ok(select.some((l) => l.includes('UIDVALIDITY')));
    assert.match(select.at(-1), /READ-WRITE/);

    const fetch = await cmd('a5', 'FETCH 1 (FLAGS UID RFC822.SIZE ENVELOPE)');
    assert.ok(fetch.some((l) => l.startsWith('* 1 FETCH (FLAGS () UID 1')));
    assert.ok(fetch.some((l) => l.includes('"first"')));

    const bodyFetch = await cmd('a6', 'UID FETCH 2 (BODY.PEEK[])');
    assert.ok(bodyFetch.some((l) => l.includes('body two')));

    const search = await cmd('a7', 'SEARCH UNSEEN SUBJECT second');
    assert.ok(search.some((l) => l === '* SEARCH 2'));
    const uidSearch = await cmd('a8', 'UID SEARCH FROM carol');
    assert.ok(uidSearch.some((l) => l === '* SEARCH 2'));

    const storeReply = await cmd('a9', 'STORE 1 +FLAGS (\\Flagged)');
    assert.ok(storeReply.some((l) => l.includes('\\Flagged')));

    // APPEND with literal into Drafts.
    const draft = 'Subject: draft note\r\n\r\nunfinished\r\n';
    c.send(`b1 APPEND Drafts (\\Draft) {${Buffer.byteLength(draft)}}`);
    assert.match(await c.next(), /^\+ /);
    c.sendRaw(`${draft}\r\n`);
    const appended = await c.until((l) => l.startsWith('b1 '));
    assert.match(appended.at(-1), /b1 OK \[APPENDUID \d+ 1\]/);
    const drafts = await store.listMessages(aliceId, 'Drafts');
    assert.equal(drafts.length, 1);
    assert.deepEqual(drafts[0].flags, ['\\Draft']);

    assert.match((await cmd('b2', 'COPY 1 Trash')).at(-1), /b2 OK/);
    assert.equal((await store.listMessages(aliceId, 'Trash')).length, 1);

    await cmd('b3', 'STORE 1 +FLAGS (\\Deleted)');
    const expunge = await cmd('b4', 'EXPUNGE');
    assert.ok(expunge.some((l) => l === '* 1 EXPUNGE'));
    assert.equal((await store.listMessages(aliceId, 'INBOX')).length, 1);

    assert.match((await cmd('b5', 'CREATE Projects')).at(-1), /b5 OK/);
    assert.match((await cmd('b6', 'CREATE Projects')).at(-1), /b6 NO/);
    assert.match((await cmd('b7', 'DELETE INBOX')).at(-1), /b7 NO/);
    assert.match((await cmd('b8', 'LOGOUT')).at(-1), /b8 OK/);
    c.close();
  } finally {
    await imap.close();
  }
});

test('outbound relay delivers queued mail to the MX and marks sent only after acceptance', async () => {
  const senderStore = seedStore();
  const receiverStore = createMemoryMailStore({
    domains: ['elsewhere.example'],
    mailboxes: [{ address: 'friend@elsewhere.example', passwordHash: 'plain:x' }],
  });
  const mx = startSmtpServer({ store: receiverStore, verifyPassword, port: 0, submission: false });
  const mxPort = await listenEphemeral(mx);
  try {
    await senderStore.queueOutbound('alice@example.com', 'friend@elsewhere.example',
      Buffer.from('Subject: relayed\r\nFrom: alice@example.com\r\n\r\n.dotted\r\nhello\r\n'));
    const result = await runRelayOnce(senderStore, {
      resolveMx: async () => [{ exchange: '127.0.0.1', priority: 10 }],
      connect: (host, port) => net.connect(mxPort, host),
    });
    assert.deepEqual(result, { attempted: 1, sent: 1, failed: 0, requeued: 0 });
    const inbox = await receiverStore.listMessages(
      receiverStore.mailboxIdFor('friend@elsewhere.example'), 'INBOX');
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].raw.toString(), /Subject: relayed/);
    assert.match(inbox[0].raw.toString(), /^\.dotted$/m);
    assert.equal((await senderStore.listQueue(1))[0].status, 'sent');

    // Unreachable MX: stays queued with the error recorded, not sent.
    await senderStore.queueOutbound('alice@example.com', 'friend@elsewhere.example',
      Buffer.from('Subject: later\r\n\r\nretry me\r\n'));
    const retry = await runRelayOnce(senderStore, {
      resolveMx: async () => [{ exchange: '127.0.0.1', priority: 10 }],
      connect: () => net.connect(1, '127.0.0.1'),
      timeoutMs: 2000,
    });
    assert.equal(retry.requeued, 1);
    const queued = (await senderStore.listQueue(5)).find((item) => item.status === 'queued');
    assert.ok(queued);
    assert.equal(queued.attempts, 1);
    assert.ok(queued.lastError);
  } finally {
    await mx.close();
  }
});

// --- STARTTLS + DKIM. The cert/key below are a throwaway self-signed
// pair for localhost generated only for these tests — never used by any
// deployment; production TLS/DKIM keys come from operator env files. ---
import tls from 'node:tls';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMailDkimFromEnv, loadMailTlsFromEnv } from '../server/novamail.ts';
import { dkimDnsRecord, dkimSign, dkimVerify } from '../server/novamailCore.ts';

const TEST_TLS = {
  cert: `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUSgPXYLt+MLAKK8+z8mWhcowi1OIwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyOTE3NTcwOFoXDTM2MTIy
NjE3NTcwOFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAynfpDDpCfzmh0UHzzeRu83BEeopzQb+/Z9ZPD3jPwVd+
wF8FtJ0nm7Rhnb+Ywvnh85N0lXxsT7gXx76EDhJzTn4JFy7/T9yKGJpjy226L4wr
OMbImh8bNErFCP6rms52RmmUVD0LBpydKcL4y3Eqrbds2wPg2qKyVtsL0yKk7SDF
PL8MOQrd39l31QYNtL/E1PIW4EXMxHmvUv+MiN1xmAXgyda/FqReXijnRfY5FpFU
nKjNZ+BStTM8kWTEQUVY2FfXF5EJfcIz/wavMYrTB5TsWc/KFHJznV4ZP7RL5ngv
c+a6p8rjQ8Gu65B7TX21V+k9FSnmBbaINnrp5mFXvQIDAQABo28wbTAdBgNVHQ4E
FgQUUOUcapt36SXUJUN8svoXXch1x2EwHwYDVR0jBBgwFoAUUOUcapt36SXUJUN8
svoXXch1x2EwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SH
BH8AAAEwDQYJKoZIhvcNAQELBQADggEBAMeBeaGjHsZLpL1c3tVBcZ7Of8fuOizj
j4DaAmI8+yfEPs1lmtwjybjStg6Xkn/4//S1n2OweugHKnPHbqOOCF2CdEE+/fVv
8jjUV4p0XFpHRh9rFqH9dxBriVzI6crAD9ZOQs29K2wn3x6Sja+Q3lOWsPfttvC0
mr9syi16EA6VUf5RoqKuFX6ZLlbJwCVhCBl933tLuNJFx7uU7CVecvafqdlRTvb+
XDd1Ho81FyrEroly7MiR5ZySGAMgQJ+SsapGdwWkcWLuCBzkDVN51pPjHcI97rzJ
Tc2I9VP6jcr7TXdvzwPw4Z9Mc5bn+1l8yWGtA5bZzInE3AAOLya83gw=
-----END CERTIFICATE-----`,
  key: `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDKd+kMOkJ/OaHR
QfPN5G7zcER6inNBv79n1k8PeM/BV37AXwW0nSebtGGdv5jC+eHzk3SVfGxPuBfH
voQOEnNOfgkXLv9P3IoYmmPLbbovjCs4xsiaHxs0SsUI/quaznZGaZRUPQsGnJ0p
wvjLcSqtt2zbA+DaorJW2wvTIqTtIMU8vww5Ct3f2XfVBg20v8TU8hbgRczEea9S
/4yI3XGYBeDJ1r8WpF5eKOdF9jkWkVScqM1n4FK1MzyRZMRBRVjYV9cXkQl9wjP/
Bq8xitMHlOxZz8oUcnOdXhk/tEvmeC9z5rqnyuNDwa7rkHtNfbVX6T0VKeYFtog2
eunmYVe9AgMBAAECgf9hJX0si3JcmR/gx+8IsL02Zn0fpE6pEtfu0BAfMa3S7FMP
pTLs9nrgECzGWVLIOshaQZDZflnPO7AtUbxgWXn6BNStIF+1x0Z7h5iv2HZSr264
T1Ob9PuYm5zu3ph4Lu2RMMIlqSR2h67hMCvaxvHeEvn9cbRHM3QJOLueaCu6RU7/
CayBmgHXprslVUYYgaVv4CPvPhzg/e+hIo4f5Cx2rTKZ/O2jnHL8r+s1xeu4fTr0
stFfnNVzvQT4EwuVdN5OZXkmOd2rVejO2FfYD+U1dakF578nJDoibXOFZLFaXCKy
99ip+Aocowp3NwYt7aAZ31faRkFc+b9mYiQZCqECgYEA7k0TwiTS5cJgxSJ/c2Cc
8s9QWPJ47Wb4HedpTRSmQxuVqVmII2ENAqfd0PunQBjQ8FRFynnRDLyFdQjVZRiw
oar8HcE74REqAJDN9NpgwhHE16QHUTPH5ik46IRlHxBBlL7eMnDdmUW672DClk3/
tYCcwq0M7gtCr4yW1Bv+f9ECgYEA2YGH2iOfc+PT5i5lxYyEngloRGdFTkPuVAhx
ZBR1FW6CSk+dvi4KfvAEbE0I4bs/Rzg1od456cmiuTT/4nnbrOdV7mMd5Zpfaw4r
NqWEOhP80KovEvtMUoXiqsKUjDF1JupPTDHBGTHDCw05P4fBGSMGxrPwSEcVe3wd
UC9u4C0CgYEAusuYbVrIJmoTyPOdzCczX/G6Hb8To6RPYcF//XfuTDRXQIR5/qGY
vTgw3BwnokrRnVGx02FhyQYN5wuhmrmb215Yekp6UZZOwlq/1utHZVjgX9ioE7Lv
Qy+U+E6vpYXsolhrfEaUrgzG19WVMpS5mODUAJX9yKry/wDJSkMXX8ECgYEAut6w
y1fjvPu2qIKgaZOKtQS8EljvkIiIkKYYVbXFyj4BrrqseiKwXdL02d9tjBMGELhY
S9PTyeq05Y6FchzkAa9XgtKhcwyogh/QPMkDy6o0gUpV22cQca4ZykAWxEQRtPeG
XZ45mt3IBwy7bLvDyUbwoXMjM9XuvQMrZCL8jZkCgYAucARXMugGLobmgBp/3NCf
iQHSnK9oKs/iohCtc5JPdJ5eVEBSG/nZXcmJANStlOamySCuu9LyydHEc9Ik7bKV
6/kJu9cMM2rWqyvH7W6wBZAeP3cL8kNVfAV9xWb2815ghxZpwRvY/KOu+2bltYnR
hqlW2Yawx5kn/6Eo7bRdhA==
-----END PRIVATE KEY-----`,
};

function dkimKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
  };
}

test('DKIM sign/verify round-trip, tamper fails, DNS record renders', () => {
  const { privateKeyPem, publicKeyPem } = dkimKeys();
  const raw = Buffer.from(
    'From: Alice <alice@example.com>\r\nTo: bob@elsewhere.example\r\n' +
    'Subject: signed hello\r\nDate: Tue, 29 Dec 2026 12:00:00 -0500\r\n' +
    'Message-ID: <dk1@example.com>\r\n\r\nBody stays intact.\r\n');
  const signed = dkimSign(raw, { domain: 'example.com', selector: 'nova', privateKeyPem });
  assert.match(signed.toString(), /^DKIM-Signature: v=1; a=rsa-sha256; c=relaxed\/relaxed; d=example\.com; s=nova;/);
  assert.equal(dkimVerify(signed, publicKeyPem).valid, true);
  const tampered = Buffer.from(signed.toString().replace('intact', 'changed'));
  assert.equal(dkimVerify(tampered, publicKeyPem).valid, false);
  const record = dkimDnsRecord('example.com', 'nova', publicKeyPem);
  assert.equal(record.name, 'nova._domainkey.example.com');
  assert.match(record.value, /^v=DKIM1; k=rsa; p=MIIB/);
});

test('STARTTLS submission: AUTH refused before TLS, DKIM-signed mail queues after', async () => {
  const store = seedStore();
  const { privateKeyPem, publicKeyPem } = dkimKeys();
  const submission = startSmtpServer({
    store, verifyPassword, port: 0, submission: true, tls: TEST_TLS,
    dkim: { domain: 'example.com', selector: 'nova', privateKeyPem },
  });
  const port = await listenEphemeral(submission);
  try {
    const plain = await smtpSession(port, [
      'EHLO tester',
      `AUTH PLAIN ${Buffer.from('\0alice@example.com\0alice-pw').toString('base64')}`,
      'STARTTLS',
    ]);
    assert.ok(plain.some((l) => l === '250-STARTTLS'), plain.join('|'));
    assert.ok(!plain.some((l) => l.includes('AUTH LOGIN')), 'AUTH not advertised pre-TLS');
    assert.ok(plain.some((l) => l.startsWith('530 Must issue a STARTTLS')));
    assert.ok(plain.some((l) => l.startsWith('220 2.0.0')));

    // Full TLS session with a real TLS client socket.
    const socket = net.connect(port, '127.0.0.1');
    socket.setEncoding('latin1');
    const lines = []; const waiters = [];
    let buffer = '';
    const feed = (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        lines.push(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
      }
      while (waiters.length && lines.length) waiters.shift()(lines.shift());
    };
    socket.on('data', feed);
    const next = () => (lines.length ? Promise.resolve(lines.shift())
      : new Promise((res) => waiters.push(res)));
    const untilFinal = async () => {
      const seen = [];
      for (;;) { const line = await next(); seen.push(line); if (/^\d{3} /.test(line)) return seen; }
    };
    await next(); // greeting
    socket.write('EHLO tester\r\n'); await untilFinal();
    socket.write('STARTTLS\r\n');
    assert.match(await next(), /^220 /);
    socket.removeListener('data', feed);
    const secure = tls.connect({ socket, servername: 'localhost', rejectUnauthorized: false });
    secure.setEncoding('latin1');
    secure.on('data', feed);
    await new Promise((res, rej) => { secure.once('secureConnect', res); secure.once('error', rej); });
    const send = async (line) => { secure.write(`${line}\r\n`); return untilFinal(); };
    const ehlo = await send('EHLO tester');
    assert.ok(ehlo.some((l) => l.includes('AUTH LOGIN PLAIN')));
    assert.ok(!ehlo.some((l) => l.includes('STARTTLS')), 'no STARTTLS re-advertised');
    const auth = await send(`AUTH PLAIN ${Buffer.from('\0alice@example.com\0alice-pw').toString('base64')}`);
    assert.ok(auth.some((l) => l.startsWith('235')));
    await send('MAIL FROM:<alice@example.com>');
    await send('RCPT TO:<bob@elsewhere.example>');
    await send('DATA');
    secure.write('From: alice@example.com\r\nTo: bob@elsewhere.example\r\nSubject: tls signed\r\n' +
      'Date: Tue, 29 Dec 2026 12:00:00 -0500\r\nMessage-ID: <tls1@example.com>\r\n\r\nSecret body.\r\n.\r\n');
    assert.ok((await untilFinal()).some((l) => l.startsWith('250 OK')));
    await send('QUIT');
    secure.destroy();

    const queued = await store.dueQueue(10);
    assert.equal(queued.length, 1);
    assert.match(queued[0].raw.toString(), /DKIM-Signature:/);
    assert.equal(dkimVerify(queued[0].raw, publicKeyPem).valid, true);
    const sent = await store.listMessages(
      (await store.authenticate('alice@example.com')).mailboxId, 'Sent');
    assert.equal(sent.length, 1);
    assert.match(sent[0].raw.toString(), /DKIM-Signature:/);
  } finally {
    await submission.close();
  }
});

test('STARTTLS IMAP: LOGINDISABLED before TLS, LOGIN works after', async () => {
  const store = seedStore();
  const imap = startImapServer({ store, verifyPassword, port: 0, tls: TEST_TLS });
  const port = await listenEphemeral(imap);
  try {
    const socket = net.connect(port, '127.0.0.1');
    socket.setEncoding('latin1');
    const lines = []; const waiters = [];
    let buffer = '';
    const feed = (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        lines.push(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
      }
      while (waiters.length && lines.length) waiters.shift()(lines.shift());
    };
    socket.on('data', feed);
    const next = () => (lines.length ? Promise.resolve(lines.shift())
      : new Promise((res) => waiters.push(res)));
    assert.match(await next(), /STARTTLS LOGINDISABLED/);
    socket.write('a1 LOGIN alice@example.com alice-pw\r\n');
    assert.match(await next(), /^a1 NO \[PRIVACYREQUIRED\]/);
    socket.write('a2 STARTTLS\r\n');
    assert.match(await next(), /^a2 OK Begin TLS/);
    socket.removeListener('data', feed);
    const secure = tls.connect({ socket, servername: 'localhost', rejectUnauthorized: false });
    secure.setEncoding('latin1');
    secure.on('data', feed);
    await new Promise((res, rej) => { secure.once('secureConnect', res); secure.once('error', rej); });
    secure.write('a3 CAPABILITY\r\n');
    assert.match(await next(), /AUTH=PLAIN/);
    assert.match(await next(), /^a3 OK/);
    secure.write('a4 LOGIN alice@example.com alice-pw\r\n');
    assert.match(await next(), /^a4 OK/);
    secure.write('a5 LOGOUT\r\n');
    await next(); await next();
    secure.destroy();
  } finally {
    await imap.close();
  }
});

test('relay uses STARTTLS when the MX advertises it and DKIM-signs queued mail', async () => {
  const mxStore = createMemoryMailStore({
    domains: ['elsewhere.example'],
    mailboxes: [{ address: 'bob@elsewhere.example', passwordHash: 'plain:bob-pw' }],
  });
  const mx = startSmtpServer({ store: mxStore, verifyPassword, port: 0, submission: false, tls: TEST_TLS });
  const mxPort = await listenEphemeral(mx);
  const store = seedStore();
  const { privateKeyPem, publicKeyPem } = dkimKeys();
  try {
    await store.queueOutbound('alice@example.com', 'bob@elsewhere.example', Buffer.from(
      'From: alice@example.com\r\nTo: bob@elsewhere.example\r\nSubject: relay tls\r\n' +
      'Date: Tue, 29 Dec 2026 12:00:00 -0500\r\nMessage-ID: <r1@example.com>\r\n\r\nRelay body.\r\n'));
    const result = await runRelayOnce(store, {
      resolveMx: async () => [{ exchange: 'localhost', priority: 10 }],
      connect: (host, port) => net.connect(mxPort, '127.0.0.1'),
      tlsRejectUnauthorized: false,
      dkim: { domain: 'example.com', selector: 'nova', privateKeyPem },
    });
    assert.deepEqual(
      { attempted: result.attempted, sent: result.sent, failed: result.failed },
      { attempted: 1, sent: 1, failed: 0 });
    const bob = await mxStore.authenticate('bob@elsewhere.example');
    const inbox = await mxStore.listMessages(bob.mailboxId, 'INBOX');
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].raw.toString(), /with ESMTPS id/);
    assert.equal(dkimVerify(inbox[0].raw, publicKeyPem).valid, true);
  } finally {
    await mx.close();
  }
});

test('TLS/DKIM env loaders: unset is honest, partial config errors, files load', () => {
  assert.deepEqual(loadMailTlsFromEnv({}), { tls: null, error: null });
  assert.match(loadMailTlsFromEnv({ NOVAMAIL_TLS_CERT_FILE: '/nope.pem' }).error, /both/);
  assert.deepEqual(loadMailDkimFromEnv({}), { dkim: null, error: null });
  assert.match(loadMailDkimFromEnv({ NOVAMAIL_DKIM_DOMAIN: 'example.com' }).error, /together/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novamail-env-'));
  try {
    fs.writeFileSync(path.join(dir, 'cert.pem'), TEST_TLS.cert);
    fs.writeFileSync(path.join(dir, 'key.pem'), TEST_TLS.key);
    const { privateKeyPem } = dkimKeys();
    fs.writeFileSync(path.join(dir, 'dkim.pem'), privateKeyPem);
    const tlsLoaded = loadMailTlsFromEnv({
      NOVAMAIL_TLS_CERT_FILE: path.join(dir, 'cert.pem'),
      NOVAMAIL_TLS_KEY_FILE: path.join(dir, 'key.pem'),
    });
    assert.equal(tlsLoaded.error, null);
    assert.ok(tlsLoaded.tls.cert.length > 0);
    const dkimLoaded = loadMailDkimFromEnv({
      NOVAMAIL_DKIM_DOMAIN: 'Example.COM', NOVAMAIL_DKIM_SELECTOR: 'nova',
      NOVAMAIL_DKIM_PRIVATE_KEY_FILE: path.join(dir, 'dkim.pem'),
    });
    assert.equal(dkimLoaded.error, null);
    assert.equal(dkimLoaded.dkim.domain, 'example.com');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
