import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import {
  aesCtsDecrypt, aesCtsEncrypt, handleKdcRequest, kdcTestClient,
  kerberosDecrypt, startKdcServer,
} from '../server/kerberosKdc.ts';
import { kerberosAes256Key } from '../server/novagateCore.ts';

const REALM = 'CYVERAX.COM';
const NOW = new Date('2026-12-29T15:00:00Z');

function makeStore() {
  const principals = new Map();
  const add = (principal, password) => principals.set(principal, {
    principal, realm: REALM,
    key: kerberosAes256Key(password, REALM, principal),
    kvno: 1, enabled: true,
  });
  add('gustavo', 'correct horse battery staple');
  add('host/server.cyverax.com', 'service secret password 123');
  return {
    principals,
    async getPrincipal(realm, principal) {
      return principals.get(principal) ?? null;
    },
    async ensureKrbtgt(realm) {
      if (!principals.has('krbtgt/' + realm)) {
        principals.set('krbtgt/' + realm, {
          principal: 'krbtgt/' + realm, realm,
          key: crypto.randomBytes(32), kvno: 1, enabled: true,
        });
      }
      return principals.get('krbtgt/' + realm);
    },
  };
}

function errorCode(buf) {
  const { node } = kdcTestClient.derParse(buf);
  assert.equal(node.cls, 1);
  if (node.tag !== 30) return null;
  return kdcTestClient.intValue(kdcTestClient.fieldInner(node.children[0], 6));
}

test('AES-CTS matches the RFC 3962 Appendix B vectors', () => {
  const key = Buffer.from('chicken teriyaki', 'ascii');
  const vectors = [
    ['I would like the ', 'c6353568f2bf8cb4d8a580362da7ff7f97'],
    ["I would like the General Gau's ", 'fc00783e0efdb2c1d445d4c8eff7ed2297687268d6ecccc0c07b25e25ecfe5'],
    ["I would like the General Gau's C", '39312523a78662d5be7fcbcc98ebf5a897687268d6ecccc0c07b25e25ecfe584'],
    ["I would like the General Gau's Chicken, please,", '97687268d6ecccc0c07b25e25ecfe584b3fffd940c16a18c1b5549d2f838029e39312523a78662d5be7fcbcc98ebf5'],
    ["I would like the General Gau's Chicken, please, and wonton soup.", '97687268d6ecccc0c07b25e25ecfe58439312523a78662d5be7fcbcc98ebf5a84807efe836ee89a526730dbc2f7bc8409dad8bbb96c4cdc03bc103e1a194bbd8'],
  ];
  for (const [plain, expectedHex] of vectors) {
    const cipher = aesCtsEncrypt(key, Buffer.from(plain, 'ascii'));
    assert.equal(cipher.toString('hex'), expectedHex, `encrypt ${plain.length} bytes`);
    assert.equal(aesCtsDecrypt(key, cipher).toString('ascii'), plain, `decrypt ${plain.length} bytes`);
  }
});

test('AS exchange: preauth required, then a real TGT is issued', async () => {
  const store = makeStore();
  const clientKey = store.principals.get('gustavo').key;
  // No preauth -> KRB-ERROR 25 with PA-ETYPE-INFO2 salt.
  const noPreauth = await handleKdcRequest(store, { realm: REALM, now: () => NOW },
    kdcTestClient.buildAsReq({ realm: REALM, cname: ['gustavo'], nonce: 42, now: NOW }));
  assert.equal(errorCode(noPreauth), 25);
  assert.ok(noPreauth.includes(Buffer.from('CYVERAX.COMgustavo', 'ascii')), 'salt in e-data');
  // Wrong password key -> PREAUTH_FAILED 24.
  const wrongKey = kerberosAes256Key('wrong password entirely', REALM, 'gustavo');
  const badPreauth = await handleKdcRequest(store, { realm: REALM, now: () => NOW },
    kdcTestClient.buildAsReq({ realm: REALM, cname: ['gustavo'], clientKey: wrongKey, nonce: 42, now: NOW }));
  assert.equal(errorCode(badPreauth), 24);
  // Unknown principal -> 6.
  const unknown = await handleKdcRequest(store, { realm: REALM, now: () => NOW },
    kdcTestClient.buildAsReq({ realm: REALM, cname: ['nobody'], clientKey, nonce: 1, now: NOW }));
  assert.equal(errorCode(unknown), 6);
  // Good preauth -> AS-REP whose enc-part decrypts with the client key
  // (usage 3) and whose ticket decrypts with the krbtgt key (usage 2),
  // carrying the same session key.
  const asRep = await handleKdcRequest(store, { realm: REALM, now: () => NOW },
    kdcTestClient.buildAsReq({ realm: REALM, cname: ['gustavo'], clientKey, nonce: 424242, now: NOW }));
  const { node } = kdcTestClient.derParse(asRep);
  assert.equal(node.tag, 11, 'AS-REP application tag');
  const inner = node.children[0];
  const encPart = kdcTestClient.parseEncryptedData(kdcTestClient.fieldInner(inner, 6));
  const encRep = kdcTestClient.derParse(kerberosDecrypt(clientKey, 3, encPart.cipher)).node;
  assert.equal(encRep.tag, 25, 'EncASRepPart');
  const encInner = encRep.children[0];
  assert.equal(kdcTestClient.intValue(kdcTestClient.fieldInner(encInner, 2)), 424242, 'nonce echoed');
  const sessionKeyNode = kdcTestClient.fieldInner(encInner, 0);
  const sessionKey = kdcTestClient.fieldInner(sessionKeyNode, 1).content;
  assert.equal(sessionKey.length, 32);
  const ticketNode = kdcTestClient.fieldInner(inner, 5);
  const ticketEnc = kdcTestClient.parseEncryptedData(
    kdcTestClient.fieldInner(ticketNode.children[0], 3));
  const krbtgtKey = store.principals.get('krbtgt/' + REALM).key;
  const encTicket = kdcTestClient.derParse(kerberosDecrypt(krbtgtKey, 2, ticketEnc.cipher)).node;
  assert.equal(encTicket.tag, 3, 'EncTicketPart');
  const ticketKey = kdcTestClient.fieldInner(
    kdcTestClient.fieldInner(encTicket.children[0], 1), 1).content;
  assert.deepEqual(ticketKey, sessionKey, 'ticket and enc-part carry the same session key');
});

test('TGS exchange: service ticket issued, replay and tamper rejected', async () => {
  const store = makeStore();
  const clientKey = store.principals.get('gustavo').key;
  const asRep = await handleKdcRequest(store, { realm: REALM, now: () => NOW },
    kdcTestClient.buildAsReq({ realm: REALM, cname: ['gustavo'], clientKey, nonce: 7, now: NOW }));
  const asInner = kdcTestClient.derParse(asRep).node.children[0];
  const ticket = kdcTestClient.fieldInner(asInner, 5).raw;
  const encPart = kdcTestClient.parseEncryptedData(kdcTestClient.fieldInner(asInner, 6));
  const encRep = kdcTestClient.derParse(kerberosDecrypt(clientKey, 3, encPart.cipher)).node;
  const tgtSessionKey = kdcTestClient.fieldInner(
    kdcTestClient.fieldInner(encRep.children[0], 0), 1).content;

  const replayCache = new Map();
  const tgsReq = kdcTestClient.buildTgsReq({
    realm: REALM, cname: ['gustavo'], sname: ['host', 'server.cyverax.com'],
    ticket, tgtSessionKey, nonce: 99, now: NOW,
  });
  const tgsRep = await handleKdcRequest(store, { realm: REALM, now: () => NOW, replayCache }, tgsReq);
  const tgsNode = kdcTestClient.derParse(tgsRep).node;
  assert.equal(tgsNode.tag, 13, 'TGS-REP application tag');
  const tgsInner = tgsNode.children[0];
  // Enc-part decrypts with the TGT session key (usage 9), nonce echoed.
  const tgsEnc = kdcTestClient.parseEncryptedData(kdcTestClient.fieldInner(tgsInner, 6));
  const encTgs = kdcTestClient.derParse(kerberosDecrypt(tgtSessionKey, 9, tgsEnc.cipher)).node;
  assert.equal(encTgs.tag, 26, 'EncTGSRepPart');
  assert.equal(kdcTestClient.intValue(kdcTestClient.fieldInner(encTgs.children[0], 2)), 99);
  const serviceSessionKey = kdcTestClient.fieldInner(
    kdcTestClient.fieldInner(encTgs.children[0], 0), 1).content;
  // Service ticket decrypts with the service long-term key (usage 2)
  // and carries the same session key — the service can now accept AP-REQ.
  const svcTicketNode = kdcTestClient.fieldInner(tgsInner, 5);
  const svcEnc = kdcTestClient.parseEncryptedData(
    kdcTestClient.fieldInner(svcTicketNode.children[0], 3));
  const serviceKey = store.principals.get('host/server.cyverax.com').key;
  const svcTicket = kdcTestClient.derParse(kerberosDecrypt(serviceKey, 2, svcEnc.cipher)).node;
  const svcKeyInTicket = kdcTestClient.fieldInner(
    kdcTestClient.fieldInner(svcTicket.children[0], 1), 1).content;
  assert.deepEqual(svcKeyInTicket, serviceSessionKey);
  // Replay of the same authenticator is rejected.
  const replay = await handleKdcRequest(store, { realm: REALM, now: () => NOW, replayCache }, tgsReq);
  assert.equal(errorCode(replay), 31);
  // Unknown service -> 7.
  const unknownSvc = await handleKdcRequest(store, { realm: REALM, now: () => NOW, replayCache: new Map() },
    kdcTestClient.buildTgsReq({
      realm: REALM, cname: ['gustavo'], sname: ['host', 'nope.cyverax.com'],
      ticket, tgtSessionKey, nonce: 100, now: NOW,
    }));
  assert.equal(errorCode(unknownSvc), 7);
  // Tampered ticket bytes -> integrity failure, never a ticket.
  const tampered = Buffer.from(ticket);
  tampered[tampered.length - 5] ^= 0xff;
  const badTicket = await handleKdcRequest(store, { realm: REALM, now: () => NOW, replayCache: new Map() },
    kdcTestClient.buildTgsReq({
      realm: REALM, cname: ['gustavo'], sname: ['host', 'server.cyverax.com'],
      ticket: tampered, tgtSessionKey, nonce: 101, now: NOW,
    }));
  assert.equal(errorCode(badTicket), 31);
});

test('KDC answers on TCP when NOVAGATE_KDC_PORT is set', async () => {
  // UDP shares the same answer() path; the sandbox blocks UDP send
  // (EPERM), so the listener proof here is the TCP framing real
  // clients also use. UDP on a deployed host remains to be proven.
  const store = makeStore();
  process.env.NOVAGATE_KDC_PORT = '18888';
  process.env.NOVAGATE_KDC_HOST = '127.0.0.1';
  const handle = startKdcServer(store, REALM);
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(handle.listening, true);
    const clientKey = store.principals.get('gustavo').key;
    const request = kdcTestClient.buildAsReq({
      realm: REALM, cname: ['gustavo'], clientKey, nonce: 5, now: new Date(),
    });
    const response = await new Promise((resolve, reject) => {
      const socket = net.createConnection(18888, '127.0.0.1');
      const timer = setTimeout(() => reject(new Error('KDC TCP timeout')), 3000);
      let buffer = Buffer.alloc(0);
      socket.on('connect', () => {
        const framed = Buffer.alloc(4 + request.length);
        framed.writeUInt32BE(request.length, 0);
        request.copy(framed, 4);
        socket.write(framed);
      });
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (buffer.length < 4 + length) return;
        clearTimeout(timer);
        socket.end();
        resolve(buffer.subarray(4, 4 + length));
      });
      socket.on('error', reject);
    });
    assert.equal(kdcTestClient.derParse(response).node.tag, 11, 'AS-REP over TCP');
  } finally {
    handle.close();
    delete process.env.NOVAGATE_KDC_PORT;
    delete process.env.NOVAGATE_KDC_HOST;
  }
});
