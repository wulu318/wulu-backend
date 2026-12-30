'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTarget, queueOutbound } = require('../src/services/imGateway');
const { ensureWorkerSchema } = require('../src/services/imOutboxWorker');
const {
  FEISHU_ORIGIN, LARK_ORIGIN, validAppId, validAppSecret, validChatId,
  createFeishuTransport,
} = require('../src/services/imFeishuAdapter');
const { createConfiguredOutboxScheduler } = require('../src/services/imOutboxScheduler');

const APP_ID = 'cli_a1b2c3d4e5f6';
const APP_SECRET = 'private-app-secret-value';
const TENANT = 't-abcdefghijklmnopqrstuvwxyz';
const CHAT = 'oc_1234567890abcdef';

function request(overrides = {}) {
  return {
    provider: 'feishu-main', platform: 'feishu', targetExternalId: CHAT,
    payload: 'private feishu message', idempotencyKey: 'key', outboxId: 'o1', attempt: 1,
    ...overrides,
  };
}

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

test('feishu identifiers and app credentials are validated strictly', () => {
  assert.equal(validAppId(APP_ID), true);
  assert.equal(validAppId('bad/../app'), false);
  assert.equal(validAppSecret(APP_SECRET), true);
  assert.equal(validAppSecret('short'), false);
  assert.equal(validAppSecret('has\ncontrol'), false);
  assert.equal(validChatId(CHAT), true);
  assert.equal(validChatId('ou_1234567890'), false);
  assert.equal(validChatId('../chat'), false);
});

test('feishu transport uses official endpoints, fixed chat payload and bearer tenant token', async () => {
  const calls = [];
  let clock = 1000;
  const transport = createFeishuTransport({
    env: { IM_FEISHU_APPS: JSON.stringify({ 'feishu-main': { platform: 'feishu', appId: APP_ID, appSecret: APP_SECRET } }) },
    now: () => clock,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (calls.length === 1) {
        return response({ code: 0, tenant_access_token: TENANT, expire: 7200 });
      }
      return response({ code: 0, data: { message_id: 'om_123' } });
    },
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${FEISHU_ORIGIN}/open-apis/auth/v3/tenant_access_token/internal`);
  assert.equal(calls[0].options.redirect, 'manual');
  assert.deepEqual(JSON.parse(calls[0].options.body), { app_id: APP_ID, app_secret: APP_SECRET });
  assert.equal(calls[1].url, `${FEISHU_ORIGIN}/open-apis/im/v1/messages?receive_id_type=chat_id`);
  assert.equal(calls[1].options.redirect, 'manual');
  assert.equal(calls[1].options.headers.authorization, `Bearer ${TENANT}`);
  const body = JSON.parse(calls[1].options.body);
  assert.equal(body.receive_id, CHAT);
  assert.equal(body.msg_type, 'text');
  assert.deepEqual(JSON.parse(body.content), { text: 'private feishu message' });
  assert.ok(!JSON.stringify(body).includes(APP_SECRET));
  assert.ok(!JSON.stringify(body).includes(TENANT));

  clock += 10_000;
  assert.deepEqual(await transport.send(request({ idempotencyKey: 'second' })), { ok: true });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, calls[1].url);
});

test('lark platform selects lark official origin and resolver credentials', async () => {
  const calls = [];
  let requested = null;
  const transport = createFeishuTransport({
    env: {},
    secretResolver: async (provider) => {
      requested = provider;
      return { platform: 'lark', appId: APP_ID, appSecret: APP_SECRET };
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return calls.length === 1
        ? response({ code: 0, tenant_access_token: TENANT, expire: 7200 })
        : response({ code: 0, data: { message_id: 'om_lark' } });
    },
  });
  assert.deepEqual(await transport.send(request({ provider: 'lark-main', platform: 'lark' })), { ok: true });
  assert.equal(requested, 'lark-main');
  assert.ok(calls.every((call) => call.url.startsWith(`${LARK_ORIGIN}/open-apis/`)));
});

test('feishu token acquisition separates credential refusal from safe retry', async () => {
  const env = { IM_FEISHU_APPS: JSON.stringify({ 'feishu-main': { platform: 'feishu', appId: APP_ID, appSecret: APP_SECRET } }) };
  const refused = createFeishuTransport({
    env, fetchImpl: async () => response({ code: 10003 }, 401),
  });
  assert.deepEqual(await refused.send(request()), {
    ok: false, retryable: false, notDelivered: true, code: 'credential_rejected',
  });
  const retry = createFeishuTransport({
    env, fetchImpl: async () => { throw new Error(APP_SECRET); },
  });
  const result = await retry.send(request());
  assert.deepEqual(result, {
    ok: false, retryable: true, notDelivered: true, code: 'feishu_token_unavailable',
  });
  assert.ok(!JSON.stringify(result).includes(APP_SECRET));
});

test('feishu message errors are classified without retrying ambiguous delivery', async () => {
  const env = { IM_FEISHU_APPS: JSON.stringify({ 'feishu-main': { platform: 'feishu', appId: APP_ID, appSecret: APP_SECRET } }) };
  for (const [mock, expected, retryable, notDelivered] of [
    [async () => response({ code: 99991400 }, 429), 'feishu_rate_limited', true, true],
    [async () => response({ code: 230001 }, 400), 'feishu_rejected', false, true],
    [async () => response({ code: 500 }, 500), 'feishu_server_uncertain', false, false],
    [async () => response('not json'), 'uncertain_outcome', false, false],
    [async () => response('{}', 302), 'redirect_rejected', false, true],
    [async () => { throw new Error(`network ${TENANT}`); }, 'transport_outcome_uncertain', false, false],
  ]) {
    let call = 0;
    const transport = createFeishuTransport({
      env,
      fetchImpl: async (...args) => {
        call += 1;
        return call === 1
          ? response({ code: 0, tenant_access_token: TENANT, expire: 7200 })
          : mock(...args);
      },
    });
    const result = await transport.send(request());
    assert.equal(result.code, expected);
    assert.equal(result.retryable, retryable);
    assert.equal(result.notDelivered, notDelivered);
    assert.ok(!JSON.stringify(result).includes(TENANT));
  }
});

test('feishu transport rejects wrong platform, target or payload before fetch', async () => {
  let calls = 0;
  const transport = createFeishuTransport({
    env: { IM_FEISHU_APPS: JSON.stringify({ 'feishu-main': { platform: 'feishu', appId: APP_ID, appSecret: APP_SECRET } }) },
    fetchImpl: async () => { calls += 1; throw new Error('must not call'); },
  });
  assert.equal((await transport.send(request({ platform: 'telegram' }))).code, 'provider_mismatch');
  assert.equal((await transport.send(request({ targetExternalId: '../chat' }))).code, 'invalid_target');
  assert.equal((await transport.send(request({ payload: 'x'.repeat(4097) }))).code, 'invalid_payload');
  assert.equal(calls, 0);
});

test('configured scheduler delivers a feishu outbox item and keeps secrets out of storage', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1');`);
  ensureWorkerSchema(db);
  const target = createTarget(db, 'u1', {
    platform: 'feishu', externalId: CHAT, label: 'Feishu group',
  }, 900);
  const queued = queueOutbound(db, 'u1', {
    targetId: target.id, idempotencyKey: 'feishu-key', text: 'PRIVATE FEISHU BODY',
  }, 900);
  assert.equal(queued.ok, true);
  const calls = [];
  const scheduler = createConfiguredOutboxScheduler({
    db,
    env: {
      IM_OUTBOX_WORKER_ENABLED: 'true',
      IM_OUTBOX_PROVIDERS: JSON.stringify({
        feishu: { id: 'feishu-main', maxAttempts: 3, leaseSeconds: 30, baseDelaySeconds: 5, maxDelaySeconds: 60 },
      }),
      IM_TARGET_ALLOWLIST: JSON.stringify({ u1: { feishu: [CHAT] } }),
      IM_FEISHU_APPS: JSON.stringify({
        'feishu-main': { platform: 'feishu', appId: APP_ID, appSecret: APP_SECRET },
      }),
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return calls.length === 1
        ? response({ code: 0, tenant_access_token: TENANT, expire: 7200 })
        : response({ code: 0, data: { message_id: 'om_42' } });
    },
  });
  assert.equal(scheduler.enabled, true);
  const summary = await scheduler.tick();
  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 2);
  const stored = JSON.stringify(db.prepare('SELECT * FROM im_outbox').all());
  const attempts = JSON.stringify(db.prepare('SELECT * FROM im_delivery_attempts').all());
  for (const secret of [APP_SECRET, TENANT]) {
    assert.ok(!stored.includes(secret));
    assert.ok(!attempts.includes(secret));
  }
  assert.ok(!attempts.includes('PRIVATE FEISHU BODY'));
  db.close();
});
