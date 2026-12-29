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
