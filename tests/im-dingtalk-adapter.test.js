'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTarget, queueOutbound } = require('../src/services/imGateway');
const { ensureWorkerSchema } = require('../src/services/imOutboxWorker');
const {
  API_ORIGIN, SEND_PATH, validTarget, signature, createDingTalkTransport,
} = require('../src/services/imDingTalkAdapter');
const { createConfiguredOutboxScheduler } = require('../src/services/imOutboxScheduler');

const TOKEN = 'access_token_1234567890';
const SECRET = 'SEC0123456789abcdef';
const TIMESTAMP = 1700000000000;
const EXPECTED_SIGNATURE = 'TSZbRFUuvaSQaRKUpF970OPCb2/LcQAP3wOvwZIzBZk=';

function request(overrides = {}) {
  return {
    provider: 'ding-main', platform: 'dingtalk', targetExternalId: 'group-ops',
    payload: 'private DingTalk message', idempotencyKey: 'key', outboxId: 'o1', attempt: 1,
    ...overrides,
  };
}

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

function transport(fetchImpl, overrides = {}) {
  return createDingTalkTransport({
    env: {
      IM_DINGTALK_ROBOTS: JSON.stringify({ 'ding-main': { accessToken: TOKEN, secret: SECRET } }),
    },
    fetchImpl,
    now: () => TIMESTAMP,
    ...overrides,
  });
}

test('dingtalk signature matches timestamp-newline-secret HMAC-SHA256 and target validation is strict', () => {
  assert.equal(signature(SECRET, TIMESTAMP), EXPECTED_SIGNATURE);
  assert.equal(validTarget('group-ops'), true);
  assert.equal(validTarget('../private'), false);
  assert.equal(validTarget(''), false);
});

test('dingtalk transport uses official origin, signed query and fixed text body', async () => {
  const calls = [];
  const result = await transport(async (url, options) => {
    calls.push({ url, options });
    return response({ errcode: 0, errmsg: 'ok' });
  }).send(request());
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.origin, API_ORIGIN);
  assert.equal(url.pathname, SEND_PATH);
  assert.equal(url.searchParams.get('access_token'), TOKEN);
  assert.equal(url.searchParams.get('timestamp'), String(TIMESTAMP));
  assert.equal(url.searchParams.get('sign'), EXPECTED_SIGNATURE);
  assert.equal(calls[0].url.includes(SECRET), false);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.deepEqual(Object.keys(calls[0].options.headers), ['content-type']);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    msgtype: 'text', text: { content: 'private DingTalk message' },
  });
});

test('dingtalk supports host secret resolver and never exposes credentials in results', async () => {
  let requested = null;
  const ok = createDingTalkTransport({
    env: {},
    secretResolver: async (provider) => {
      requested = provider;
      return { accessToken: TOKEN, secret: SECRET };
    },
    fetchImpl: async () => response({ errcode: 0 }),
    now: () => TIMESTAMP,
  });
  assert.deepEqual(await ok.send(request()), { ok: true });
  assert.equal(requested, 'ding-main');

  let called = false;
  const denied = createDingTalkTransport({
    env: {},
    secretResolver: async () => { throw new Error(`secret ${SECRET}`); },
    fetchImpl: async () => { called = true; throw new Error('must not call'); },
  });
  const result = await denied.send(request());
  assert.deepEqual(result, {
    ok: false, retryable: false, notDelivered: true, code: 'credential_unavailable',
  });
  assert.equal(called, false);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test('dingtalk classifies rate limits, permanent rejection and uncertain outcomes', async () => {
  const cases = [
    [async () => response({ errcode: 130101 }, 429), 'dingtalk_rate_limited', true, true],
    [async () => response({ errcode: 130101 }, 200), 'dingtalk_rate_limited', true, true],
    [async () => response({ errcode: 310000, errmsg: `bad sign ${SECRET}` }, 200), 'dingtalk_rejected', false, true],
    [async () => response({ errcode: 310000 }, 400), 'dingtalk_rejected', false, true],
    [async () => response({ errcode: 0 }, 302), 'redirect_rejected', false, true],
    [async () => response({ errcode: 500, errmsg: `server ${TOKEN}` }, 500), 'dingtalk_server_uncertain', false, false],
    [async () => response('not json'), 'uncertain_outcome', false, false],
    [async () => response({ errcode: 0 }, 200, { 'content-length': String(128 * 1024) }), 'response_too_large', false, false],
  ];
  for (const [mock, code, retryable, notDelivered] of cases) {
    const result = await transport(mock).send(request());
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.equal(result.retryable, retryable);
    assert.equal(result.notDelivered, notDelivered);
    const encoded = JSON.stringify(result);
    assert.equal(encoded.includes(TOKEN), false);
    assert.equal(encoded.includes(SECRET), false);
  }

  const failed = await transport(async () => { throw new Error(`${TOKEN}:${SECRET}`); }).send(request());
  assert.deepEqual(failed, {
    ok: false, retryable: false, notDelivered: false, code: 'transport_outcome_uncertain',
  });
});

test('dingtalk rejects wrong platform, target or payload before fetch', async () => {
  let calls = 0;
  const client = transport(async () => { calls += 1; throw new Error('must not call'); });
  assert.equal((await client.send(request({ platform: 'telegram' }))).code, 'provider_mismatch');
  assert.equal((await client.send(request({ targetExternalId: '../private' }))).code, 'invalid_target');
  assert.equal((await client.send(request({ payload: 'x'.repeat(4097) }))).code, 'invalid_payload');
  assert.equal(calls, 0);
});

test('configured scheduler runs dingtalk queue item once through mock API without storing secrets or body', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1');`);
  ensureWorkerSchema(db);
  const target = createTarget(db, 'u1', {
    platform: 'dingtalk', externalId: 'group-ops', label: '钉钉运维群',
  }, 900);
  const queued = queueOutbound(db, 'u1', {
    targetId: target.id, idempotencyKey: 'ding-key', text: 'PRIVATE DINGTALK BODY',
  }, 900);
  assert.equal(queued.ok, true);
  const calls = [];
  const scheduler = createConfiguredOutboxScheduler({
    db,
    env: {
      IM_OUTBOX_WORKER_ENABLED: 'true',
      IM_TARGET_ALLOWLIST: JSON.stringify({ u1: { dingtalk: ['group-ops'] } }),
      IM_OUTBOX_PROVIDERS: JSON.stringify({
        dingtalk: { id: 'ding-main', maxAttempts: 3, leaseSeconds: 30, baseDelaySeconds: 5, maxDelaySeconds: 60 },
      }),
      IM_DINGTALK_ROBOTS: JSON.stringify({ 'ding-main': { accessToken: TOKEN, secret: SECRET } }),
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response({ errcode: 0, errmsg: 'ok' });
    },
    now: () => TIMESTAMP,
  });
  const summary = await scheduler.tick();
  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).origin, API_ORIGIN);
  const stored = JSON.stringify(db.prepare('SELECT * FROM im_outbox').all());
  const attempts = JSON.stringify(db.prepare('SELECT * FROM im_delivery_attempts').all());
  assert.equal(stored.includes(TOKEN), false);
  assert.equal(stored.includes(SECRET), false);
  assert.equal(attempts.includes(TOKEN), false);
  assert.equal(attempts.includes(SECRET), false);
  assert.equal(attempts.includes('PRIVATE DINGTALK BODY'), false);
  db.close();
});
