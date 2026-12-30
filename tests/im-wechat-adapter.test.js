'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTarget, queueOutbound } = require('../src/services/imGateway');
const { ensureWorkerSchema } = require('../src/services/imOutboxWorker');
const {
  API_ORIGIN, TOKEN_PATH, SEND_PATH, validOpenId, createWechatTransport,
} = require('../src/services/imWechatAdapter');
const { createConfiguredOutboxScheduler } = require('../src/services/imOutboxScheduler');

const APP_ID = 'wx1234567890abcdef';
const APP_SECRET = 'secret_1234567890_abcdef';
const ACCESS = 'access_token_1234567890_abcdef';
const OPEN_ID = 'oUser_1234567890_abcdef';

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

function account(overrides = {}) {
  return { appId: APP_ID, appSecret: APP_SECRET, openIds: [OPEN_ID], ...overrides };
}

function env(extra = {}) {
  return {
    IM_WECHAT_ACCOUNTS: JSON.stringify({ 'wechat-main': account() }),
    ...extra,
  };
}

function request(overrides = {}) {
  return {
    provider: 'wechat-main',
    platform: 'wechat',
    targetExternalId: OPEN_ID,
    payload: 'private wechat message',
    idempotencyKey: 'key',
    outboxId: 'o1',
    attempt: 1,
    ...overrides,
  };
}

function tokenResponse(token = ACCESS, expires = 7200) {
  return response({ access_token: token, expires_in: expires });
}

test('wechat validates provider, OpenID and UTF-8 payload before transport', async () => {
  assert.equal(validOpenId(OPEN_ID), true);
  assert.equal(validOpenId('../private'), false);
  let calls = 0;
  const transport = createWechatTransport({
    env: env(),
    fetchImpl: async () => { calls += 1; throw new Error('must not call'); },
  });
  assert.equal((await transport.send(request({ platform: 'wecom' }))).code, 'provider_mismatch');
  assert.equal((await transport.send(request({ targetExternalId: 'oNotAllowed12345' }))).code, 'target_not_allowed');
  assert.equal((await transport.send(request({ payload: '你'.repeat(700) }))).code, 'invalid_payload');
  assert.equal((await transport.send(request({ payload: 'line\0break' }))).code, 'invalid_payload');
  assert.equal(calls, 0);
});

test('wechat uses fixed official endpoints and customer-service text body', async () => {
  const calls = [];
  let clock = 1_000_000;
  const transport = createWechatTransport({
    env: env(),
    now: () => clock,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new URL(url).pathname === TOKEN_PATH
        ? tokenResponse()
        : response({ errcode: 0, errmsg: 'ok' });
    },
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(calls.length, 2);
  const tokenUrl = new URL(calls[0].url);
  assert.equal(tokenUrl.origin, API_ORIGIN);
  assert.equal(tokenUrl.pathname, TOKEN_PATH);
  assert.equal(tokenUrl.searchParams.get('grant_type'), 'client_credential');
  assert.equal(tokenUrl.searchParams.get('appid'), APP_ID);
  assert.equal(tokenUrl.searchParams.get('secret'), APP_SECRET);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'manual');
  const sendUrl = new URL(calls[1].url);
  assert.equal(sendUrl.origin, API_ORIGIN);
  assert.equal(sendUrl.pathname, SEND_PATH);
  assert.equal(sendUrl.searchParams.get('access_token'), ACCESS);
  assert.equal(calls[1].options.method, 'POST');
  assert.equal(calls[1].options.redirect, 'manual');
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    touser: OPEN_ID, msgtype: 'text', text: { content: 'private wechat message' },
  });
});

test('wechat caches access token in memory and refreshes before expiry', async () => {
  const calls = [];
  let clock = 1_000_000;
  let issued = 0;
  const transport = createWechatTransport({
    env: env(),
    now: () => clock,
    fetchImpl: async (url) => {
      calls.push(url);
      if (new URL(url).pathname === TOKEN_PATH) {
        issued += 1;
        return tokenResponse(issued === 1 ? ACCESS : 'access_token_second_abcdefghij');
      }
      return response({ errcode: 0, errmsg: 'ok' });
    },
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(calls.filter((url) => new URL(url).pathname === TOKEN_PATH).length, 1);
  clock += 7200 * 1000;
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(calls.filter((url) => new URL(url).pathname === TOKEN_PATH).length, 2);
});

test('wechat refreshes an explicitly expired token once and never loops', async () => {
  const calls = [];
  let tokenCalls = 0;
  let sendCalls = 0;
  let finalCode = 0;
  const transport = createWechatTransport({
    env: env(),
    fetchImpl: async (url) => {
      calls.push(url);
      if (new URL(url).pathname === TOKEN_PATH) {
        tokenCalls += 1;
        return tokenResponse(`access_token_${tokenCalls}_abcdefghijkl`);
      }
      sendCalls += 1;
      if (sendCalls === 1) return response({ errcode: 42001, errmsg: 'expired' });
      return response({ errcode: finalCode, errmsg: finalCode === 0 ? 'ok' : 'rejected' });
    },
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(tokenCalls, 2);
  assert.equal(sendCalls, 2);
  assert.equal(calls.length, 4);

  finalCode = 40001;
  tokenCalls = 0;
  sendCalls = 0;
  const denied = await transport.send(request());
  assert.equal(denied.code, 'wechat_token_rejected');
  assert.equal(tokenCalls, 1);
  assert.equal(sendCalls, 2);
});

test('wechat uses host resolver and never returns or stores credentials', async () => {
  let resolved = null;
  const transport = createWechatTransport({
    env: {},
    secretResolver: async (provider) => {
      resolved = provider;
      return account();
    },
    fetchImpl: async (url) => new URL(url).pathname === TOKEN_PATH
      ? tokenResponse()
      : response({ errcode: 0, errmsg: 'ok' }),
  });
  const result = await transport.send(request());
  assert.deepEqual(result, { ok: true });
  assert.equal(resolved, 'wechat-main');
  assert.ok(!JSON.stringify(result).includes(APP_SECRET));
  assert.ok(!JSON.stringify(result).includes(ACCESS));
});

test('wechat classifies token and message outcomes without replaying uncertainty', async () => {
  const tokenFailure = createWechatTransport({
    env: env(),
    fetchImpl: async () => { throw new Error(`secret ${APP_SECRET}`); },
  });
  assert.deepEqual(await tokenFailure.send(request()), {
    ok: false, retryable: true, notDelivered: true, code: 'wechat_token_retry',
  });
  const badConfig = createWechatTransport({
    env: env(),
    fetchImpl: async () => response({ errcode: 40013, errmsg: `bad ${APP_SECRET}` }),
  });
  const rejectedToken = await badConfig.send(request());
  assert.equal(rejectedToken.code, 'wechat_token_rejected');
  assert.ok(!JSON.stringify(rejectedToken).includes(APP_SECRET));

  const cases = [
    [response({ errcode: 45011, errmsg: 'limited' }), true, true, 'wechat_rate_limited'],
    [response({ errcode: 45009, errmsg: 'limited' }), true, true, 'wechat_rate_limited'],
    [response({ errcode: 40013, errmsg: 'bad account' }), false, true, 'wechat_rejected'],
    [response({ errcode: -1, errmsg: 'busy' }), false, false, 'wechat_server_uncertain'],
    [response({ errcode: 0, errmsg: 'ok' }, 500), false, false, 'wechat_server_uncertain'],
    [response('not json'), false, false, 'uncertain_outcome'],
    [response({ errcode: 0, errmsg: 'ok' }, 302), false, true, 'redirect_rejected'],
    [response({ errcode: 0, errmsg: 'ok' }, 200, { 'content-length': String(128 * 1024) }),
      false, false, 'response_too_large'],
  ];
  for (const [messageResponse, retryable, notDelivered, code] of cases) {
    const transport = createWechatTransport({
      env: env(),
      fetchImpl: async (url) => new URL(url).pathname === TOKEN_PATH
        ? tokenResponse()
        : messageResponse,
    });
    const result = await transport.send(request());
    assert.equal(result.ok, false);
    assert.equal(result.retryable, retryable, code);
    assert.equal(result.notDelivered, notDelivered, code);
    assert.equal(result.code, code);
  }
});

test('configured scheduler delivers a queued wechat message once without storing credentials', async () => {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1');");
  ensureWorkerSchema(db);
  const target = createTarget(db, 'u1', {
    platform: 'wechat', externalId: OPEN_ID, label: 'WeChat private user',
  }, 900);
  const queued = queueOutbound(db, 'u1', {
    targetId: target.id, idempotencyKey: 'wechat-key', text: 'PRIVATE WECHAT BODY',
  }, 900);
  assert.equal(queued.ok, true);
  const calls = [];
  const scheduler = createConfiguredOutboxScheduler({
    db,
    env: env({
      IM_OUTBOX_WORKER_ENABLED: 'true',
      IM_TARGET_ALLOWLIST: JSON.stringify({ u1: { wechat: [OPEN_ID] } }),
      IM_OUTBOX_PROVIDERS: JSON.stringify({
        wechat: { id: 'wechat-main', maxAttempts: 3, leaseSeconds: 30, baseDelaySeconds: 5, maxDelaySeconds: 60 },
      }),
    }),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new URL(url).pathname === TOKEN_PATH
        ? tokenResponse()
        : response({ errcode: 0, errmsg: 'ok' });
    },
  });
  assert.equal(scheduler.enabled, true);
  const summary = await scheduler.tick();
  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 2);
  const stored = JSON.stringify(db.prepare('SELECT * FROM im_outbox').all());
  const attempts = JSON.stringify(db.prepare('SELECT * FROM im_delivery_attempts').all());
  assert.ok(!stored.includes(APP_SECRET));
  assert.ok(!stored.includes(ACCESS));
  assert.ok(!attempts.includes(APP_SECRET));
  assert.ok(!attempts.includes(ACCESS));
  assert.ok(!attempts.includes('PRIVATE WECHAT BODY'));
  db.close();
});
