'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

test('IM gateway verifies webhooks, rejects replay and queues idempotent outbound', async (t) => {
  const random = () => crypto.randomBytes(32).toString('hex');
  process.env.JWT_SECRET = random();
  process.env.ADMIN_PASSWORD = random();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wulu-im-'));
  const { initDb } = require('../src/db/database');
  const db = await initDb(path.join(dir, 'im.db'));
  const { generateToken } = require('../src/middleware/auth');
  const secret = random();
  const env = {
    IM_CHANNEL_SECRETS: JSON.stringify({
      'support-1': { platform: 'telegram', userId: 'im-user', secret, senders: ['sender-allowed'] },
    }),
    IM_TARGET_ALLOWLIST: JSON.stringify({
      'im-user': { telegram: ['chat-42'] },
    }),
  };
  const { createImRouter } = require('../src/services/imGateway');
  const admin = db.prepare("SELECT * FROM users WHERE role='superadmin'").get();
  const token = generateToken(admin);
  db.prepare(`INSERT INTO users(id,email,password_hash,display_name,role,is_active)
    VALUES ('im-user','im@example.com','x','IM User','user',1)`).run();
  db.prepare(`INSERT INTO users(id,email,password_hash,display_name,role,is_active)
    VALUES ('other-user','other@example.com','x','Other','user',1)`).run();
  const userToken = generateToken({ id: 'im-user', email: 'im@example.com', role: 'user' });
  const otherToken = generateToken({ id: 'other-user', email: 'other@example.com', role: 'user' });

  const app = express();
  app.use('/api/im', createImRouter(env));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const now = () => String(Math.floor(Date.now() / 1000));
  const sign = (raw, timestamp, nonce, channel = 'support-1', platform = 'telegram') =>
    crypto.createHmac('sha256', secret)
      .update(`${platform}.${channel}.${timestamp}.${nonce}.`).update(raw).digest('hex');
  const webhook = (raw, overrides = {}) => {
    const timestamp = overrides.timestamp || now();
    const nonce = overrides.nonce || crypto.randomBytes(12).toString('hex');
    const channel = overrides.channel || 'support-1';
    const platform = overrides.platform || 'telegram';
    const signature = overrides.signature || sign(raw, timestamp, nonce, channel, platform);
    return fetch(`${base}/api/im/inbound`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-wulu-channel': channel,
        'x-wulu-platform': platform,
        'x-wulu-timestamp': timestamp,
        'x-wulu-nonce': nonce,
        'x-wulu-signature': signature,
      },
      body: raw,
    });
  };
  const payload = JSON.stringify({ eventId: 'event-1', senderId: 'sender-allowed', text: 'private inbound text' });

  assert.equal((await webhook(payload, { signature: '0'.repeat(64) })).status, 401);
  assert.equal((await webhook(payload, { timestamp: String(Number(now()) - 301) })).status, 403);
  assert.equal((await webhook(payload, { platform: 'discord' })).status, 403);
  const tooLarge = JSON.stringify({ eventId: 'big', senderId: 'sender-allowed', text: 'x'.repeat(70 * 1024) });
  assert.equal((await webhook(tooLarge)).status, 413);

  const nonce = crypto.randomBytes(12).toString('hex');
  const accepted = await webhook(payload, { nonce });
  assert.equal(accepted.status, 202);
  const acceptedBody = await accepted.json();
  assert.equal(acceptedBody.accepted, true);
  assert.ok(acceptedBody.id);
  const responseText = JSON.stringify(acceptedBody);
  assert.ok(!responseText.includes('private inbound text'));
  assert.ok(!responseText.includes(secret));
  assert.equal((await webhook(payload, { nonce })).status, 409);
  assert.equal((await webhook(payload)).status, 409);
  assert.equal((await webhook(JSON.stringify({ eventId: 'event-2', senderId: 'sender-denied', text: 'x' }))).status, 403);

  assert.equal((await fetch(`${base}/api/im/inbound`)).status, 401);
  const inbox = await fetch(`${base}/api/im/inbound`, { headers: { Authorization: `Bearer ${userToken}` } });
  assert.equal(inbox.status, 200);
  assert.match(inbox.headers.get('cache-control'), /no-store/);
  const messages = (await inbox.json()).messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, 'private inbound text');
  assert.equal((await fetch(`${base}/api/im/inbound/${messages[0].id}/ack`, {
    method: 'POST', headers: { Authorization: `Bearer ${otherToken}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 404);
  assert.equal((await fetch(`${base}/api/im/inbound/${messages[0].id}/ack`, {
    method: 'POST', headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 200);
  assert.equal((await fetch(`${base}/api/im/inbound/${messages[0].id}/ack`, {
    method: 'POST', headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status, 404);

  const targetResponse = await fetch(`${base}/api/im/targets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'telegram', externalId: 'chat-42', label: 'My chat' }),
  });
  assert.equal(targetResponse.status, 200);
  const target = (await targetResponse.json()).target;
  assert.ok(target.id);
  const forbiddenTarget = await fetch(`${base}/api/im/targets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${otherToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'telegram', externalId: 'chat-42', label: 'not mine' }),
  });
  assert.equal(forbiddenTarget.status, 403);
  const outboundBody = JSON.stringify({ targetId: target.id, idempotencyKey: 'once-1', text: 'private outbound text' });
  const queued = await fetch(`${base}/api/im/outbox`, {
    method: 'POST', headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' }, body: outboundBody,
  });
  assert.equal(queued.status, 202);
  const queueResult = await queued.json();
  assert.equal(queueResult.duplicate, false);
  const duplicate = await fetch(`${base}/api/im/outbox`, {
    method: 'POST', headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' }, body: outboundBody,
  });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).id, queueResult.id);

  const outbox = await (await fetch(`${base}/api/im/outbox`, {
    headers: { Authorization: `Bearer ${userToken}` },
  })).json();
  assert.equal(outbox.messages.length, 1);
  assert.ok(!JSON.stringify(outbox).includes('private outbound text'));
  assert.equal((await (await fetch(`${base}/api/im/outbox`, {
    headers: { Authorization: `Bearer ${otherToken}` },
  })).json()).messages.length, 0);
  assert.equal((await fetch(`${base}/api/im/outbox`, {
    method: 'POST', headers: { Authorization: `Bearer ${otherToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetId: target.id, idempotencyKey: 'steal', text: 'x' }),
  })).status, 404);
  assert.equal((await fetch(`${base}/api/im/targets/${target.id}`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${userToken}` },
  })).status, 200);
  assert.equal((await fetch(`${base}/api/im/outbox`, {
    method: 'POST', headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetId: target.id, idempotencyKey: 'revoked', text: 'x' }),
  })).status, 404);

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'im_%'").all();
  const persisted = JSON.stringify(tables.map(({ name }) => db.prepare(`SELECT * FROM ${name}`).all()));
  assert.ok(!persisted.includes(secret));
});
