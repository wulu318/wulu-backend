'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TOKEN_ORIGIN, API_ORIGIN, createQqTransport, validTarget,
} = require('../src/services/imQqAdapter');
const { createConfiguredTransport } = require('../src/services/imOutboxScheduler');

const SECRET = 'qq-client-secret-value';
const TOKEN = 'qq-access-token-12345';
const TARGET = 'GROUP_OPENID_123';

function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const request = (overrides = {}) => ({
  platform: 'qq', provider: 'qq', targetExternalId: TARGET,
  payload: 'hello qq', ...overrides,
});

function transport(responses, options = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = responses[calls.length - 1];
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(url, init);
    return next;
  };
  return {
    calls,
    client: createQqTransport({
      env: { IM_QQ_APP_ID: '123456', IM_QQ_CLIENT_SECRET: SECRET },
      fetchImpl,
      ...options,
    }),
  };
}

test('QQ token and group message use fixed official endpoints without leaking credentials', async () => {
  const { client, calls } = transport([
    reply(200, { access_token: TOKEN, expires_in: 7200 }),
    reply(200, { id: 'message-1' }),
  ]);
  assert.deepEqual(await client.send(request()), { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, `${TOKEN_ORIGIN}/app/getAppAccessToken`);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    appId: '123456', clientSecret: SECRET,
  });
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[1].url, `${API_ORIGIN}/v2/groups/${TARGET}/messages`);
  assert.equal(calls[1].init.headers.authorization, `QQBot ${TOKEN}`);
  assert.equal(calls[1].init.redirect, 'manual');
  const messageBody = JSON.parse(calls[1].init.body);
  assert.deepEqual(messageBody, { content: 'hello qq', msg_type: 0 });
  assert.ok(!JSON.stringify(messageBody).includes(SECRET));
  assert.ok(!calls[1].init.headers.authorization.includes(SECRET));
});

test('QQ access token is cached in memory per provider', async () => {
  let clock = 1_000;
  const { client, calls } = transport([
    reply(200, { access_token: TOKEN, expires_in: 3600 }),
    reply(200, { id: 'm1' }),
    reply(200, { id: 'm2' }),
  ], { now: () => clock });
  assert.equal((await client.send(request())).ok, true);
  clock += 60_000;
  assert.equal((await client.send(request({ payload: 'second' }))).ok, true);
  assert.equal(calls.length, 3);
  assert.equal(calls.filter((call) => call.url.includes('/app/getAppAccessToken')).length, 1);
});

test('QQ credential resolver accepts object and JSON without exposing secret', async () => {
  for (const value of [
    { appId: '987654', clientSecret: SECRET },
    JSON.stringify({ appId: '987654', clientSecret: SECRET }),
  ]) {
    let asked = 0;
    const { client, calls } = transport([
      reply(200, { access_token: TOKEN, expires_in: 7200 }),
      reply(200, { id: 'm' }),
    ], {
      env: {},
      secretResolver: async (provider) => {
        assert.equal(provider, 'qq'); asked += 1; return value;
      },
    });
    assert.equal((await client.send(request())).ok, true);
    assert.equal(asked, 1);
    assert.equal(JSON.parse(calls[0].init.body).appId, '987654');
  }
});

test('QQ adapter rejects missing credentials and invalid inputs before network', async () => {
  const { client, calls } = transport([], { env: {} });
  assert.deepEqual(await client.send(request()), {
    ok: false, retryable: false, notDelivered: true, code: 'credential_unavailable',
  });
  assert.equal(calls.length, 0);
  assert.equal(validTarget('abc'), false);
  assert.equal(validTarget('GROUP_OPENID_123'), true);
});

test('QQ token failures are safely classified before any message send', async () => {
  for (const [response, retryable, code] of [
    [reply(429, {}), true, 'qq_token_rate_limited'],
    [reply(503, {}), true, 'qq_token_temporarily_unavailable'],
    [new Error('secret network detail'), true, 'credential_refresh_uncertain'],
    [reply(400, {}), false, 'qq_credential_rejected'],
  ]) {
    const { client, calls } = transport([response]);
    const result = await client.send(request());
    assert.equal(result.ok, false);
    assert.equal(result.notDelivered, true);
    assert.equal(result.retryable, retryable);
    assert.equal(result.code, code);
    assert.equal(calls.length, 1);
    assert.ok(!JSON.stringify(result).includes(SECRET));
  }
});

test('QQ send results distinguish retryable, permanent and uncertain outcomes', async () => {
  const cases = [
    [reply(429, {}), { ok: false, retryable: true, notDelivered: true, code: 'qq_rate_limited' }],
    [reply(400, { message: 'private provider text' }), { ok: false, retryable: false, notDelivered: true, code: 'qq_rejected' }],
    [reply(302, {}), { ok: false, retryable: false, notDelivered: true, code: 'redirect_rejected' }],
    [reply(503, {}), { ok: false, retryable: false, notDelivered: false, code: 'qq_server_uncertain' }],
    [reply(200, {}), { ok: false, retryable: false, notDelivered: false, code: 'uncertain_outcome' }],
    [new Error('private provider network text'), { ok: false, retryable: false, notDelivered: false, code: 'transport_outcome_uncertain' }],
  ];
  for (const [sendResponse, expected] of cases) {
    const { client } = transport([
      reply(200, { access_token: TOKEN, expires_in: 7200 }),
      sendResponse,
    ]);
    const result = await client.send(request());
    assert.deepEqual(result, expected);
    assert.ok(!JSON.stringify(result).includes('private'));
    assert.ok(!JSON.stringify(result).includes(SECRET));
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  }
});

test('configured scheduler transport routes QQ jobs to the official adapter', async () => {
  const calls = [];
  const configured = createConfiguredTransport({
    env: { IM_QQ_APP_ID: '123456', IM_QQ_CLIENT_SECRET: SECRET },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return calls.length === 1
        ? reply(200, { access_token: TOKEN, expires_in: 7200 })
        : reply(200, { id: 'm-registry' });
    },
  });
  assert.deepEqual(await configured.send(request()), { ok: true });
  assert.equal(calls[0].url, `${TOKEN_ORIGIN}/app/getAppAccessToken`);
  assert.equal(calls[1].url, `${API_ORIGIN}/v2/groups/${TARGET}/messages`);
});
