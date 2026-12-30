'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTarget, queueOutbound } = require('../src/services/imGateway');
const { ensureWorkerSchema } = require('../src/services/imOutboxWorker');
const {
  API_URL, MAX_TEXT, validToken, validChannelId, parseConfig, createSlackTransport,
} = require('../src/services/imSlackAdapter');
const { createConfiguredOutboxScheduler } = require('../src/services/imOutboxScheduler');

// Kept as fragments so source scanning does not mistake this synthetic fixture
// for a committed Slack credential; runtime validation still sees the format.
const TOKEN = ['xoxb', '1234567890', 'abcdefghijklmnop'].join('-');
const CHANNEL = 'C0123456789';
const SECOND_CHANNEL = 'G9876543210';

function request(overrides = {}) {
  return {
    provider: 'slack-main', platform: 'slack', targetExternalId: CHANNEL,
    payload: 'private slack message', idempotencyKey: 'key', outboxId: 'o1', attempt: 1,
    ...overrides,
  };
}

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

function env() {
  return {
    IM_SLACK_APPS: JSON.stringify({
      'slack-main': { token: TOKEN, channels: [CHANNEL, SECOND_CHANNEL] },
    }),
  };
}

test('slack identifiers, token and explicit channel allowlist are validated', () => {
  assert.equal(validToken(TOKEN), true);
  assert.equal(validToken('not-a-token'), false);
  assert.equal(validChannelId(CHANNEL), true);
  assert.equal(validChannelId('#general'), false);
  assert.equal(validChannelId('../channel'), false);
  assert.ok(parseConfig({ token: TOKEN, channels: [CHANNEL] }));
  assert.equal(parseConfig({ token: TOKEN, channels: [] }), null);
  assert.equal(parseConfig({ token: TOKEN, channels: [CHANNEL, 'bad'] }), null);
});

test('slack transport uses official Web API, manual redirects and bearer only in header', async () => {
  const calls = [];
  const transport = createSlackTransport({
    env: env(),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response({ ok: true, channel: CHANNEL, ts: '1700000000.000100' });
    },
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, API_URL);
  assert.equal(API_URL, 'https://slack.com/api/chat.postMessage');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.equal(calls[0].options.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    channel: CHANNEL, text: 'private slack message',
  });
  assert.ok(!calls[0].options.body.includes(TOKEN));
});

test('slack resolver supplies token and channel allowlist without leaking secrets', async () => {
  const calls = [];
  let requested = null;
  const transport = createSlackTransport({
    env: {},
    secretResolver: async (provider) => {
      requested = provider;
      return { token: TOKEN, channels: [CHANNEL, SECOND_CHANNEL] };
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response({ ok: true, ts: '1700000000.000200' });
    },
  });
  assert.deepEqual(await transport.send(request({ targetExternalId: SECOND_CHANNEL })), { ok: true });
  assert.equal(requested, 'slack-main');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, API_URL);
  assert.ok(!JSON.stringify(await transport.send(request({ targetExternalId: 'C0000000000' }))).includes(TOKEN));
});

test('slack message outcomes separate safe retry, refusal and uncertain delivery', async () => {
  for (const [mock, expected] of [
    [async () => response({ ok: false, error: 'ratelimited' }, 429), ['slack_rate_limited', true, true]],
    [async () => response({ ok: false, error: 'ratelimited' }), ['slack_rate_limited', true, true]],
    [async () => response({ ok: false, error: 'channel_not_found' }, 400), ['slack_rejected', false, true]],
    [async () => response({ ok: false, error: 'internal_error' }, 500), ['slack_server_uncertain', false, false]],
    [async () => response({ ok: false, error: 'internal_error' }), ['slack_server_uncertain', false, false]],
    [async () => response('not json', 500), ['uncertain_outcome', false, false]],
    [async () => response({}, 302), ['redirect_rejected', false, true]],
    [async () => { throw new Error(`network ${TOKEN}`); }, ['transport_outcome_uncertain', false, false]],
  ]) {
    const transport = createSlackTransport({ env: env(), fetchImpl: mock });
    const result = await transport.send(request());
    assert.equal(result.code, expected[0]);
    assert.equal(result.retryable, expected[1]);
    assert.equal(result.notDelivered, expected[2]);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  }
});

test('slack transport rejects mismatch, target outside allowlist and invalid payload before fetch', async () => {
  let calls = 0;
  const transport = createSlackTransport({
    env: env(),
    fetchImpl: async () => { calls += 1; throw new Error('must not call'); },
  });
  assert.equal((await transport.send(request({ platform: 'telegram' }))).code, 'provider_mismatch');
  assert.equal((await transport.send(request({ targetExternalId: '#general' }))).code, 'invalid_target');
  assert.equal((await transport.send(request({ targetExternalId: 'C0000000000' }))).code, 'target_not_allowed');
  assert.equal((await transport.send(request({ payload: 'x'.repeat(MAX_TEXT + 1) }))).code, 'invalid_payload');
  const missing = createSlackTransport({ env: {}, fetchImpl: async () => response({ ok: true, ts: '1.2' }) });
  assert.equal((await missing.send(request())).code, 'credential_unavailable');
  assert.equal(calls, 0);
});

test('configured scheduler delivers a slack outbox item and keeps token out of storage', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1');`);
  ensureWorkerSchema(db);
  const target = createTarget(db, 'u1', {
    platform: 'slack', externalId: CHANNEL, label: 'Slack channel',
  }, 900);
  const queued = queueOutbound(db, 'u1', {
    targetId: target.id, idempotencyKey: 'slack-key', text: 'PRIVATE SLACK BODY',
  }, 900);
  assert.equal(queued.ok, true);
  const calls = [];
  const scheduler = createConfiguredOutboxScheduler({
    db,
    env: {
      ...env(),
      IM_OUTBOX_WORKER_ENABLED: 'true',
      IM_TARGET_ALLOWLIST: JSON.stringify({ u1: { slack: [CHANNEL] } }),
      IM_OUTBOX_PROVIDERS: JSON.stringify({
        slack: { id: 'slack-main', maxAttempts: 3, leaseSeconds: 30, baseDelaySeconds: 5, maxDelaySeconds: 60 },
      }),
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response({ ok: true, channel: CHANNEL, ts: '1700000000.000300' });
    },
  });
  assert.equal(scheduler.enabled, true);
  const summary = await scheduler.tick();
  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, API_URL);
  const stored = JSON.stringify(db.prepare('SELECT * FROM im_outbox').all());
  const attempts = JSON.stringify(db.prepare('SELECT * FROM im_delivery_attempts').all());
  assert.ok(!stored.includes(TOKEN));
  assert.ok(!attempts.includes(TOKEN));
  assert.ok(!attempts.includes('PRIVATE SLACK BODY'));
  db.close();
});
