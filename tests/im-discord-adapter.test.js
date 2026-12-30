'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTarget, queueOutbound } = require('../src/services/imGateway');
const { ensureWorkerSchema } = require('../src/services/imOutboxWorker');
const {
  API_BASE, MAX_TEXT, validToken, validChannelId, parseConfig, createDiscordTransport,
} = require('../src/services/imDiscordAdapter');
const { createConfiguredOutboxScheduler } = require('../src/services/imOutboxScheduler');

const TOKEN = 'discord_bot_token_abcdefghijklmnopqrstuvwxyz_1234567890';
const CHANNEL = '123456789012345678';
const SECOND_CHANNEL = '987654321098765432';

function request(overrides = {}) {
  return {
    provider: 'discord-main', platform: 'discord', targetExternalId: CHANNEL,
    payload: 'private discord message', idempotencyKey: 'key', outboxId: 'o1', attempt: 1,
    ...overrides,
  };
}

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

function env() {
  return {
    IM_DISCORD_BOTS: JSON.stringify({
      'discord-main': { token: TOKEN, channels: [CHANNEL, SECOND_CHANNEL] },
    }),
  };
}

function success(channel = CHANNEL) {
  return { id: '111111111111111111', channel_id: channel };
}

test('discord identifiers, token and explicit channel allowlist are validated', () => {
  assert.equal(validToken(TOKEN), true);
  assert.equal(validToken('short'), false);
  assert.equal(validToken(`${TOKEN}\r\n`), false);
  assert.equal(validChannelId(CHANNEL), true);
  assert.equal(validChannelId('#general'), false);
  assert.equal(validChannelId('../channel'), false);
  assert.ok(parseConfig({ token: TOKEN, channels: [CHANNEL] }));
  assert.equal(parseConfig({ token: TOKEN, channels: [] }), null);
  assert.equal(parseConfig({ token: TOKEN, channels: [CHANNEL, 'bad'] }), null);
});

test('discord transport uses official v10 endpoint, manual redirects and Bot header only', async () => {
  const calls = [];
  const transport = createDiscordTransport({
    env: env(),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(success());
    },
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API_BASE}/channels/${CHANNEL}/messages`);
  assert.equal(API_BASE, 'https://discord.com/api/v10');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.equal(calls[0].options.headers.authorization, `Bot ${TOKEN}`);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    content: 'private discord message',
  });
  assert.ok(!calls[0].options.body.includes(TOKEN));
});

test('discord resolver supplies token and channel allowlist without leaking secrets', async () => {
  const calls = [];
  let requested = null;
  const transport = createDiscordTransport({
    env: {},
    secretResolver: async (provider) => {
      requested = provider;
      return { token: TOKEN, channels: [CHANNEL, SECOND_CHANNEL] };
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(success(SECOND_CHANNEL));
    },
  });
  assert.deepEqual(
    await transport.send(request({ targetExternalId: SECOND_CHANNEL })),
    { ok: true },
  );
  assert.equal(requested, 'discord-main');
  const denied = await transport.send(request({ targetExternalId: '100000000000000000' }));
  assert.equal(denied.code, 'target_not_allowed');
  assert.ok(!JSON.stringify(denied).includes(TOKEN));
  assert.equal(calls.length, 1);
});

test('discord outcomes separate safe retry, refusal and uncertain delivery', async () => {
  for (const [mock, expected] of [
    [async () => response({ message: 'rate limited' }, 429), ['discord_rate_limited', true, true]],
    [async () => response({ code: 50013 }, 403), ['discord_rejected', false, true]],
    [async () => response({ message: 'server' }, 503), ['discord_server_uncertain', false, false]],
    [async () => response({ unexpected: true }), ['discord_malformed_success', false, false]],
    [async () => response(success(SECOND_CHANNEL)), ['discord_malformed_success', false, false]],
    [async () => response('not json', 500), ['uncertain_outcome', false, false]],
    [async () => response({}, 302), ['redirect_rejected', false, true]],
    [async () => { throw new Error(`network ${TOKEN}`); }, ['transport_outcome_uncertain', false, false]],
  ]) {
    const transport = createDiscordTransport({ env: env(), fetchImpl: mock });
    const result = await transport.send(request());
    assert.equal(result.code, expected[0]);
    assert.equal(result.retryable, expected[1]);
    assert.equal(result.notDelivered, expected[2]);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  }
});

test('discord transport rejects mismatch, target outside allowlist and invalid payload before fetch', async () => {
  let calls = 0;
  const transport = createDiscordTransport({
    env: env(),
    fetchImpl: async () => { calls += 1; throw new Error('must not call'); },
  });
  assert.equal((await transport.send(request({ platform: 'slack' }))).code, 'provider_mismatch');
  assert.equal((await transport.send(request({ targetExternalId: 'general' }))).code, 'invalid_target');
  assert.equal((await transport.send(request({ targetExternalId: '100000000000000000' }))).code, 'target_not_allowed');
  assert.equal((await transport.send(request({ payload: 'x'.repeat(MAX_TEXT + 1) }))).code, 'invalid_payload');
  const missing = createDiscordTransport({ env: {}, fetchImpl: async () => response(success()) });
  assert.equal((await missing.send(request())).code, 'credential_unavailable');
  assert.equal(calls, 0);
});

test('configured scheduler delivers a discord outbox item and keeps token out of storage', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1');`);
  ensureWorkerSchema(db);
  const target = createTarget(db, 'u1', {
    platform: 'discord', externalId: CHANNEL, label: 'Discord channel',
  }, 900);
  const queued = queueOutbound(db, 'u1', {
    targetId: target.id, idempotencyKey: 'discord-key', text: 'PRIVATE DISCORD BODY',
  }, 900);
  assert.equal(queued.ok, true);
  const calls = [];
  const scheduler = createConfiguredOutboxScheduler({
    db,
    env: {
      ...env(),
      IM_OUTBOX_WORKER_ENABLED: 'true',
      IM_TARGET_ALLOWLIST: JSON.stringify({ u1: { discord: [CHANNEL] } }),
      IM_OUTBOX_PROVIDERS: JSON.stringify({
        discord: { id: 'discord-main', maxAttempts: 3, leaseSeconds: 30, baseDelaySeconds: 5, maxDelaySeconds: 60 },
      }),
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(success());
    },
  });
  assert.equal(scheduler.enabled, true);
  const summary = await scheduler.tick();
  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API_BASE}/channels/${CHANNEL}/messages`);
  const stored = JSON.stringify(db.prepare('SELECT * FROM im_outbox').all());
  const attempts = JSON.stringify(db.prepare('SELECT * FROM im_delivery_attempts').all());
  assert.ok(!stored.includes(TOKEN));
  assert.ok(!attempts.includes(TOKEN));
  assert.ok(!attempts.includes('PRIVATE DISCORD BODY'));
  db.close();
});
