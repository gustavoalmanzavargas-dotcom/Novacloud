import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import {
  createMemoryMailStore, listenEphemeral, startPop3Server,
} from '../server/novamail.ts';

const verifyPassword = async (password, hash) => hash === `plain:${password}`;

async function seed() {
  const store = createMemoryMailStore({
    domains: ['example.com'],
    mailboxes: [
      { address: 'alice@example.com', passwordHash: 'plain:alice-pw' },
      { address: 'bob@example.com', passwordHash: 'plain:bob-pw' },
    ],
  });
  const alice = store.mailboxIdFor('alice@example.com');
  await store.deliver(alice, Buffer.from(
    'From: bob@example.com\r\nTo: alice@example.com\r\nSubject: One\r\n\r\nfirst body\r\n.line starting with dot\r\nlast\r\n',
  ), 'bob@example.com');
  await store.deliver(alice, Buffer.from(
    'From: bob@example.com\r\nTo: alice@example.com\r\nSubject: Two\r\n\r\nsecond\r\n',
  ), 'bob@example.com');
  return { store, alice };
}

function client(port, { secure = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false })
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
          const timer = setTimeout(() => rej(new Error('timed out waiting for POP3 line')), 10000);
          waiters.push((line) => { clearTimeout(timer); res(line); });
        });
      },
      async multiline() {
        const seen = [await this.next()];
        if (!seen[0].startsWith('+OK')) return seen;
        for (;;) {
          const line = await this.next();
          seen.push(line);
          if (line === '.') return seen;
        }
      },
      close() { socket.destroy(); },
    }));
  });
}

async function login(port, user = 'alice@example.com', pass = 'alice-pw', opts) {
  const c = await client(port, opts);
  assert.match(await c.next(), /^\+OK NovaMail POP3 ready/);
  c.send(`USER ${user}`);
  assert.match(await c.next(), /^\+OK/);
  c.send(`PASS ${pass}`);
  assert.match(await c.next(), /^\+OK Mailbox ready: 2 messages/);
  return c;
}

test('POP3: CAPA, auth failure, STAT/LIST/UIDL/RETR dot-stuffing/TOP', async () => {
  const { store, alice } = await seed();
  const handle = startPop3Server({ store, verifyPassword, port: 0 });
  const port = await listenEphemeral(handle);
  try {
    const c = await client(port);
    assert.match(await c.next(), /^\+OK/);
    c.send('STAT');
    assert.match(await c.next(), /^-ERR Authenticate/);
    c.send('CAPA');
    const capa = await c.multiline();
    assert.ok(capa.includes('TOP') && capa.includes('UIDL') && capa.includes('USER'));
    assert.ok(!capa.includes('STLS'), 'no STLS without TLS files');
    c.send('APOP alice digest');
    assert.match(await c.next(), /^-ERR Not supported/);
    c.send('USER alice@example.com');
    assert.match(await c.next(), /^\+OK/);
    c.send('PASS wrong');
    assert.match(await c.next(), /^-ERR Authentication failed/);
    c.send('USER alice@example.com');
    await c.next();
    c.send('PASS alice-pw');
    assert.match(await c.next(), /^\+OK Mailbox ready: 2 messages \(\d+ octets\)/);

    c.send('STAT');
    assert.match(await c.next(), /^\+OK 2 \d+$/);
    c.send('LIST');
    const list = await c.multiline();
    assert.match(list[1], /^1 \d+$/);
    assert.match(list[2], /^2 \d+$/);
    c.send('LIST 9');
    assert.match(await c.next(), /^-ERR No such message/);
    c.send('UIDL');
    const uidl = await c.multiline();
    assert.match(uidl[1], /^1 \d+-1$/);
    assert.match(uidl[2], /^2 \d+-2$/);
    c.send('UIDL 2');
    assert.equal(await c.next(), `+OK ${uidl[2]}`);

    c.send('RETR 1');
    const retr = await c.multiline();
    assert.ok(retr.includes('Subject: One'));
    assert.ok(retr.includes('..line starting with dot'), 'dot-stuffed on the wire');
    const after = await store.listMessages(alice, 'INBOX');
    assert.ok(after[0].flags.includes('\\Seen'), 'RETR marks \\Seen');

    c.send('TOP 1 1');
    const top = await c.multiline();
    assert.ok(top.includes('Subject: One'));
    assert.ok(top.includes('first body'));
    assert.ok(!top.some((l) => l.includes('line starting with dot')), 'TOP honours line count');
    c.send('TOP 1 -1');
    assert.match(await c.next(), /^-ERR/);
    c.send('QUIT');
    assert.match(await c.next(), /^\+OK NovaMail POP3 signing off$/);
    c.close();
  } finally { await handle.close(); }
});

test('POP3: DELE applies only on QUIT; RSET and dropped connection delete nothing', async () => {
  const { store, alice } = await seed();
  // A pre-existing IMAP \Deleted flag must survive a POP3 UPDATE of another uid.
  await store.setFlags(alice, 'INBOX', [2], 'add', ['\\Deleted']);
  const handle = startPop3Server({ store, verifyPassword, port: 0 });
  const port = await listenEphemeral(handle);
  try {
    let c = await login(port);
    c.send('DELE 1');
    assert.match(await c.next(), /^\+OK Message 1 marked/);
    c.send('STAT');
    assert.match(await c.next(), /^\+OK 1 /);
    c.send('RETR 1');
    assert.match(await c.next(), /^-ERR No such message/);
    c.send('RSET');
    assert.match(await c.next(), /^\+OK 2 /);
    c.send('DELE 1');
    await c.next();
    c.close(); // drop without QUIT: nothing deleted, lock released
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await store.listMessages(alice, 'INBOX')).length, 2);

    c = await login(port);
    // Second concurrent session for same mailbox is locked out.
    const other = await client(port);
    await other.next();
    other.send('USER alice@example.com');
    await other.next();
    other.send('PASS alice-pw');
    assert.match(await other.next(), /^-ERR Mailbox is locked/);
    other.close();

    c.send('DELE 1');
    await c.next();
    c.send('QUIT');
    assert.match(await c.next(), /signing off \(1 message deleted\)/);
    c.close();
    const remaining = await store.listMessages(alice, 'INBOX');
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].uid, 2, 'only the DELE-marked uid was deleted');
    assert.ok(remaining[0].flags.includes('\\Deleted'), 'IMAP flag untouched');
  } finally { await handle.close(); }
});

test('POP3: STLS required before USER when TLS configured; POP3S implicit TLS works', async () => {
  const { store } = await seed();
  const plain = startPop3Server({ store, verifyPassword, port: 0, tls: TEST_TLS });
  const plainPort = await listenEphemeral(plain);
  const secureHandle = startPop3Server({
    store, verifyPassword, port: 0, tls: TEST_TLS, implicitTls: true,
  });
  const securePort = await listenEphemeral(secureHandle);
  try {
    const c = await client(plainPort);
    await c.next();
    c.send('CAPA');
    assert.ok((await c.multiline()).includes('STLS'));
    c.send('USER alice@example.com');
    assert.match(await c.next(), /^-ERR STLS required/);
    c.send('STLS');
    assert.match(await c.next(), /^\+OK Begin TLS/);
    // Upgrade the same socket and finish the session over TLS.
    const upgraded = tls.connect({
      socket: c.socket, servername: 'localhost', rejectUnauthorized: false,
    });
    await new Promise((resolve, reject) => {
      upgraded.once('secureConnect', resolve);
      upgraded.once('error', reject);
    });
    const lines = [];
    upgraded.setEncoding('latin1');
    let buffer = '';
    const waiters = [];
    upgraded.on('data', (chunk) => {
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
    upgraded.write('USER alice@example.com\r\n');
    assert.match(await next(), /^\+OK/);
    upgraded.write('PASS alice-pw\r\n');
    assert.match(await next(), /^\+OK Mailbox ready: 2/);
    upgraded.write('QUIT\r\n');
    assert.match(await next(), /^\+OK/);
    upgraded.destroy();

    const s = await login(securePort, 'alice@example.com', 'alice-pw', { secure: true });
    s.send('STAT');
    assert.match(await s.next(), /^\+OK 2 /);
    s.send('QUIT');
    await s.next();
    s.close();
  } finally {
    await plain.close();
    await secureHandle.close();
  }
});


// Throwaway self-signed localhost pair for tests only (same fixture as
// novamail.test.mjs); production TLS comes from operator env files.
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
