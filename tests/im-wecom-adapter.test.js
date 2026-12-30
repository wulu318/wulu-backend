'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTarget, queueOutbound } = require('../src/services/imGateway');
const { ensureWorkerSchema } = require('../src/services/imOutboxWorker');
const {
  API_ORIGIN, WEBHOOK_PATH, validWebhookKey, validTarget, createWecomTransport,
} = require('../src/services/imWecomAdapter');
const { createConfiguredOutboxScheduler } = require('../src/services/imOutboxScheduler');

const KEY = '12345678-1234-1234-1234-123456789abc';

function request(overrides = {}) {
  return {
    provider: 'wecom-main',
    platform: 'wecom',
    targetExternalId: 'wh_private_group',
    payload: 'private group message',
    idempotencyKey: 'key',
    outboxId: 'o1',
    attempt: 1,
    ...overrides,
  };
}

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

function env() {
  return { IM_WECOM_WEBHOOK_KEYS: JSON.stringify({ 'wecom-main': KEY }) };
}

test('wecom webhook key and target validation stays strict', () => {
  assert.equal(validWebhookKey(KEY), true);
  assert.equal(validWebhookKey('short'), false);
  assert.equal(validWebhookKey(`${KEY}\n`), false);
  assert.equal(validTarget('wh_private_group'), true);
  assert.equal(validTarget('../private'), false);
  assert.equal(validTarget('https://example.com'), false);
});

test('wecom transport uses only official origin, manual redirects and fixed text body', async () => {
  const calls = [];
  const transport = createWecomTransport({
    env: env(),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response({ errcode: 0, errmsg: 'ok' });
    },
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API_ORIGIN}${WEBHOOK_PATH}?key=${KEY}`);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.deepEqual(Object.keys(calls[0].options.headers), ['content-type']);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    msgtype: 'text', text: { content: 'private group message' },
  });
});

test('wecom transport uses host resolver and never returns credentials', async () => {
  let resolvedProvider = null;
  const transport = createWecomTransport({
    env: {},
    secretResolver: async (provider) => {
      resolvedProvider = provider;
      return KEY;
    },
    fetchImpl: async () => response({ errcode: 0, errmsg: 'ok' }),
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(resolvedProvider, 'wecom-main');
  const denied = createWecomTransport({ env: {}, fetchImpl: async () => {
    throw new Error('must not call');
  } });
  const result = await denied.send(request());
  assert.deepEqual(result, {
    ok: false, retryable: false, notDelivered: true, code: 'credential_unavailable',
  });
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test('wecom result classification never retries uncertain sends', async () => {
  const cases = [
    [async () => response({ errcode: 45009, errmsg: 'rate' }), true, true, 'wecom_rate_limited'],
    [async () => response({ errcode: 40001, errmsg: 'bad key' }), false, true, 'wecom_rejected'],
    [async () => response({ errcode: -1, errmsg: 'busy' }, 500), false, false, 'wecom_server_uncertain'],
    [async () => response({ errcode: 93000, errmsg: 'unknown' }), false, false, 'uncertain_outcome'],
    [async () => response('not json'), false, false, 'uncertain_outcome'],
    [async () => response({ errcode: 0 }, 200, { 'content-length': String(128 * 1024) }), false, false, 'response_too_large'],
    [async () => response({ errcode: 0, errmsg: 'ok' }, 302), false, true, 'redirect_rejected'],
  ];
  for (const [mock, retryable, notDelivered, code] of cases) {
    const transport = createWecomTransport({ env: env(), fetchImpl: mock });
    const result = await transport.send(request());
    assert.equal(result.ok, false);
    assert.equal(result.retryable, retryable);
    assert.equal(result.notDelivered, notDelivered);
    assert.equal(result.code, code);
  }
  const failed = createWecomTransport({
    env: env(),
    fetchImpl: async () => { throw new Error(`secret ${KEY}`); },
  });
  const result = await failed.send(request());
  assert.deepEqual(result, {
    ok: false, retryable: false, notDelivered: false, code: 'transport_outcome_uncertain',
  });
});

test('wecom rejects wrong platform, target and over-limit UTF-8 payload before fetch', async () => {
  let calls = 0;
  const transport = createWecomTransport({
    env: env(),
    fetchImpl: async () => { calls += 1; throw new Error('must not call'); },
  });
  assert.equal((await transport.send(request({ platform: 'telegram' }))).code, 'provider_mismatch');
  assert.equal((await transport.send(request({ targetExternalId: 'https://example.com' }))).code, 'invalid_target');
  assert.equal((await transport.send(request({ payload: '你'.repeat(700) }))).code, 'invalid_payload');
  assert.equal(calls, 0);
});

test('configured scheduler delivers a queued wecom message once and stores no credential/body', async () => {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1');");
  ensureWorkerSchema(db);
  const target = createTarget(db, 'u1', {
    platform: 'wecom', externalId: 'wh_private_group', label: 'WeCom private group',
  }, 900);
  const queued = queueOutbound(db, 'u1', {
    targetId: target.id, idempotencyKey: 'wecom-key', text: 'PRIVATE WECOM BODY',
  }, 900);
  assert.equal(queued.ok, true);
  const calls = [];
  const scheduler = createConfiguredOutboxScheduler({
    db,
    env: {
      IM_OUTBOX_WORKER_ENABLED: 'true',
      IM_TARGET_ALLOWLIST: JSON.stringify({ u1: { wecom: ['wh_private_group'] } }),
      IM_OUTBOX_PROVIDERS: JSON.stringify({
        wecom: { id: 'wecom-main', maxAttempts: 3, leaseSeconds: 30, baseDelaySeconds: 5, maxDelaySeconds: 60 },
      }),
      IM_WECOM_WEBHOOK_KEYS: JSON.stringify({ 'wecom-main': KEY }),
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response({ errcode: 0, errmsg: 'ok' });
    },
  });
  assert.equal(scheduler.enabled, true);
  const summary = await scheduler.tick();
  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 1);
  const stored = JSON.stringify(db.prepare('SELECT * FROM im_outbox').all());
  const attempts = JSON.stringify(db.prepare('SELECT * FROM im_delivery_attempts').all());
  assert.ok(!stored.includes(KEY));
  assert.ok(!attempts.includes(KEY));
  assert.ok(!attempts.includes('PRIVATE WECOM BODY'));
  db.close();
});
