import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  buildRawMail, defaultMailTemplates, discoverMailSettings,
  effectiveRelayEnabled, mailSettingsFromEnv, mailSettingsState,
  publicMailSettings, renderMailTemplate, smartHostPassword,
  validateMailSettings,
} from '../server/mailSettings.ts';
import { deliverViaSmartHost } from '../server/novamail.ts';

const SECRET = 'test-session-secret';
const base = () => mailSettingsFromEnv({ NOVA_AUTH_MAIL_FROM: 'nova@example.com' });

test('env bootstrap: MX mode, relay follows env, honest state', () => {
  const s = base();
  assert.equal(s.mode, 'mx');
  assert.equal(s.fromAddress, 'nova@example.com');
  assert.equal(effectiveRelayEnabled(s, {}), false);
  assert.equal(effectiveRelayEnabled(s, { NOVAMAIL_RELAY: '1' }), true);
  assert.equal(mailSettingsState(s), 'configured_unverified');
  assert.equal(mailSettingsState(mailSettingsFromEnv({})), 'not_configured');
});

test('validation: smart-host rules, credentials never plaintext, link required', () => {
  const ok = validateMailSettings({
    mode: 'smarthost', host: 'smtp.example.com', port: 587, security: 'starttls',
    username: 'nova@example.com', password: 's3cret', fromName: 'NovaCloud',
    fromAddress: 'nova@example.com', relayEnabled: true,
  }, base(), SECRET);
  assert.equal(ok.ok, true);
  assert.ok(ok.settings.passwordEnc.startsWith('enc:v1:'));
  assert.equal(smartHostPassword(ok.settings, SECRET), 's3cret');
  // Public shape never carries password or ciphertext.
  const pub = publicMailSettings(ok.settings, {});
  assert.equal(pub.passwordSet, true);
  assert.equal('passwordEnc' in pub, false);
  assert.equal(JSON.stringify(pub).includes('s3cret'), false);
  // Empty password on re-save keeps the stored one.
  const again = validateMailSettings({
    mode: 'smarthost', host: 'smtp.example.com', port: 587, security: 'starttls',
    username: 'nova@example.com', fromAddress: 'nova@example.com',
  }, ok.settings, SECRET);
  assert.equal(again.settings.passwordEnc, ok.settings.passwordEnc);

  const plain = validateMailSettings({
    mode: 'smarthost', host: 'smtp.example.com', port: 25, security: 'none',
    username: 'nova@example.com', password: 'x', fromAddress: 'nova@example.com',
  }, base(), SECRET);
  assert.equal(plain.ok, false);
  assert.match(plain.errors.join(' '), /plaintext/);

  const noLink = validateMailSettings({
    mode: 'mx', fromAddress: 'nova@example.com',
    templates: { password_reset: { subject: 'Hi', body: 'no link here' } },
  }, base(), SECRET);
  assert.equal(noLink.ok, false);
  assert.match(noLink.errors.join(' '), /\{\{link\}\}/);
});

test('templates: NovaCloud branding, escaped vars, multipart raw', () => {
  const rendered = renderMailTemplate(defaultMailTemplates().password_reset, {
    name: '<script>alert(1)</script>',
    link: 'https://cloud.example/?resetToken=abc',
    expiry: 'This link expires in 30 minutes and can be used once.',
  }, 'NovaCloud infrastructure console');
  assert.equal(rendered.subject, 'Reset your NovaCloud password');
  assert.ok(rendered.text.includes('https://cloud.example/?resetToken=abc'));
  assert.ok(rendered.html.includes('NOVACLOUD'));
  assert.ok(!rendered.html.includes('<script>alert(1)</script>'));
  assert.ok(rendered.html.includes('&lt;script&gt;'));
  assert.ok(!rendered.html.includes('Nova Horizon'));
  const raw = buildRawMail({
    fromName: 'NovaCloud', fromAddress: 'nova@example.com', to: 'a@example.com',
    subject: rendered.subject, text: rendered.text, html: rendered.html,
  });
  assert.match(raw, /From: NovaCloud <nova@example\.com>/);
  assert.match(raw, /multipart\/alternative/);
  assert.match(raw, /text\/plain/);
  assert.match(raw, /text\/html/);
});

test('discovery: SRV discovered, provider preset, guesses labelled', async () => {
  const srv = await discoverMailSettings('ops@corp.example', {
    resolveSrv: async (name) => name.startsWith('_submission')
      ? [{ name: 'submit.corp.example.', port: 587, priority: 0 }]
      : Promise.reject(new Error('NXDOMAIN')),
    resolveMx: async () => [{ exchange: 'mx.corp.example', priority: 0 }],
  });
  const smtp = srv.candidates.find((c) => c.protocol === 'smtp');
  assert.equal(smtp.host, 'submit.corp.example');
  assert.equal(smtp.source, 'discovered');
  assert.ok(srv.candidates.some((c) => c.protocol === 'imap' && c.source === 'guessed'));

  const google = await discoverMailSettings('ops@corp.example', {
    resolveSrv: async () => { throw new Error('NXDOMAIN'); },
    resolveMx: async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }],
  });
  assert.ok(google.candidates.some((c) => c.host === 'smtp.gmail.com' && c.source === 'provider-preset'));
  assert.ok(google.candidates.some((c) => c.host === 'imap.gmail.com'));

  const unknown = await discoverMailSettings('ops@unknown.example', {
    resolveSrv: async () => { throw new Error('NXDOMAIN'); },
    resolveMx: async () => { throw new Error('NXDOMAIN'); },
  });
  assert.ok(unknown.candidates.every((c) => c.source === 'guessed'));
  await assert.rejects(() => discoverMailSettings('not-an-email'), /valid email/);
});

function fakeSmartHost({ advertiseStarttls = false } = {}) {
  const received = { auth: null, mailFrom: null, rcpt: null, data: '' };
  const server = net.createServer((socket) => {
    socket.setEncoding('latin1');
    socket.write('220 fake.example ESMTP\r\n');
    let buffer = '';
    let inData = false;
    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (inData) {
          if (line === '.') { inData = false; socket.write('250 queued\r\n'); }
          else received.data += line + '\n';
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          socket.write(advertiseStarttls
            ? '250-fake.example\r\n250 STARTTLS\r\n'
            : '250 fake.example\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          received.auth = line;
          socket.write('235 authenticated\r\n');
        } else if (upper.startsWith('MAIL FROM')) {
          received.mailFrom = line; socket.write('250 ok\r\n');
        } else if (upper.startsWith('RCPT TO')) {
          received.rcpt = line; socket.write('250 ok\r\n');
        } else if (upper === 'DATA') {
          inData = true; socket.write('354 go\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 bye\r\n'); socket.end();
        } else socket.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port, received, close: () => server.close(),
    }));
  });
}

const queuedItem = () => ({
  id: '1', envelopeFrom: 'nova@example.com', recipient: 'a@example.com',
  raw: Buffer.from('From: nova@example.com\r\nTo: a@example.com\r\nSubject: Hi\r\n\r\nbody\r\n'),
  status: 'queued', attempts: 0, lastError: null,
  nextAttemptAt: new Date(), createdAt: new Date(),
});

test('smart-host delivery: AUTH + DATA over the configured host', async () => {
  const fake = await fakeSmartHost();
  try {
    // security=ssl with an injected transport stands in for the
    // implicit-TLS socket; AUTH must be sent and accepted.
    await deliverViaSmartHost(queuedItem(), {
      host: '127.0.0.1', port: fake.port, security: 'ssl',
      username: 'nova@example.com', password: 's3cret',
    }, { connect: (host, port) => net.connect(port, host) });
    assert.match(fake.received.auth, /^AUTH PLAIN /);
    assert.match(fake.received.mailFrom, /nova@example\.com/);
    assert.match(fake.received.data, /Subject: Hi/);
  } finally { fake.close(); }
});

test('smart-host starttls fails closed when not advertised', async () => {
  const fake = await fakeSmartHost({ advertiseStarttls: false });
  try {
    await assert.rejects(
      () => deliverViaSmartHost(queuedItem(), {
        host: '127.0.0.1', port: fake.port, security: 'starttls',
        username: 'nova@example.com', password: 's3cret',
      }, {}),
      /STARTTLS/);
    assert.equal(fake.received.auth, null); // credentials never sent plaintext
  } finally { fake.close(); }
});
