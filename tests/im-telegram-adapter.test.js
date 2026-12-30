'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTarget, queueOutbound } = require('../src/services/imGateway');
const { ensureWorkerSchema } = require('../src/services/imOutboxWorker');
const {
  API_ORIGIN, validToken, validChatId, createTelegramTransport,
} = require('../src/services/imTelegramAdapter');
const {
  createOutboxScheduler, createConfiguredOutboxScheduler,
} = require('../src/services/imOutboxScheduler');

const TOKEN = '123456:abcdefghijklmnopqrstuvwxyzABCDE_123';

function request(overrides = {}) {
  return {
    provider: 'tg-main', platform: 'telegram', targetExternalId: '-100123456',
    payload: 'private message', idempotencyKey: 'key', outboxId: 'o1', attempt: 1,
    ...overrides,
  };
}

function response(body, status = 200, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
}

test('telegram token and chat id validation stays strict', () => {
  assert.equal(validToken(TOKEN), true);
  assert.equal(validToken('bad:value'), false);
  assert.equal(validChatId('-100123456'), true);
  assert.equal(validChatId('@wulu_channel'), true);
  assert.equal(validChatId('../private'), false);
  assert.equal(validChatId('0; DROP TABLE'), false);
});

test('telegram transport uses only official origin, manual redirects and fixed body', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return response({ ok: true, result: { message_id: 7 } });
  };
  const transport = createTelegramTransport({
    env: { IM_TELEGRAM_BOT_TOKENS: JSON.stringify({ 'tg-main': TOKEN }) },
    fetchImpl,
  });
  const result = await transport.send(request());
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${API_ORIGIN}/bot${TOKEN}/sendMessage`);
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.deepEqual(Object.keys(calls[0].options.headers), ['content-type']);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    chat_id: '-100123456', text: 'private message', disable_web_page_preview: true,
  });
});

test('telegram transport supports host resolver without exposing credentials', async () => {
  let requestedProvider = null;
  const transport = createTelegramTransport({
    env: {},
    secretResolver: async (provider) => { requestedProvider = provider; return TOKEN; },
    fetchImpl: async () => response({ ok: true, result: { message_id: 1 } }),
  });
  assert.deepEqual(await transport.send(request()), { ok: true });
  assert.equal(requestedProvider, 'tg-main');

  const denied = createTelegramTransport({ env: {}, fetchImpl: async () => { throw new Error('must not call'); } });
  const result = await denied.send(request());
  assert.deepEqual(result, {
    ok: false, retryable: false, notDelivered: true, code: 'credential_unavailable',
  });
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test('telegram rate limits are explicit non-delivery retries while ambiguous failures never retry', async () => {
  const limited = createTelegramTransport({
    env: { IM_TELEGRAM_BOT_TOKENS: JSON.stringify({ 'tg-main': TOKEN }) },
    fetchImpl: async () => response({ ok: false, error_code: 429 }, 429),
  });
  assert.deepEqual(await limited.send(request()), {
    ok: false, retryable: true, notDelivered: true, code: 'telegram_rate_limited',
  });

  for (const [mock, expected, expectedNotDelivered] of [
    [async () => response({ ok: false, error_code: 400 }, 400), 'telegram_rejected', true],
    [async () => response({ ok: true, result: { message_id: 1 } }, 302), 'redirect_rejected', true],
    [async () => response({ ok: false, error_code: 500 }, 500), 'telegram_server_uncertain', false],
    [async () => response('not json'), 'uncertain_outcome', false],
    [async () => response({ ok: false }, 200, { 'content-length': String(128 * 1024) }), 'response_too_large', false],
  ]) {
    const transport = createTelegramTransport({
      env: { IM_TELEGRAM_BOT_TOKENS: JSON.stringify({ 'tg-main': TOKEN }) },
      fetchImpl: mock,
    });
    const result = await transport.send(request());
    assert.equal(result.ok, false);
    assert.equal(result.code, expected);
    assert.equal(result.retryable, false);
    assert.equal(result.notDelivered, expectedNotDelivered);
  }
  const timeout = createTelegramTransport({
    env: { IM_TELEGRAM_BOT_TOKENS: JSON.stringify({ 'tg-main': TOKEN }) },
    timeoutMs: 100,
    fetchImpl: () => { throw new Error(`network ${TOKEN}`); },
  });
  const failed = await timeout.send(request());
  assert.equal(failed.code, 'transport_outcome_uncertain');
  assert.equal(failed.retryable, false);
});

test('telegram transport rejects wrong platform, target or payload before fetch', async () => {
  let calls = 0;
  const transport = createTelegramTransport({
    env: { IM_TELEGRAM_BOT_TOKENS: JSON.stringify({ 'tg-main': TOKEN }) },
    fetchImpl: async () => { calls += 1; throw new Error('must not call'); },
  });
  assert.equal((await transport.send(request({ platform: 'discord' }))).code, 'provider_mismatch');
  assert.equal((await transport.send(request({ targetExternalId: '../x' }))).code, 'invalid_target');
  assert.equal((await transport.send(request({ payload: 'x'.repeat(4097) }))).code, 'invalid_payload');
  assert.equal(calls, 0);
});

test('scheduler is disabled by default, prevents overlap and exposes only safe errors', async () => {
  const disabled = createConfiguredOutboxScheduler({ db: {}, env: {} });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.start(), false);

  let release;
  let calls = 0;
  const worker = {
    enabled: true,
    pollMs: 250,
    async runOnce() {
      calls += 1;
      await new Promise((resolve) => { release = resolve; });
      return { sent: 1 };
    },
  };
  const intervals = [];
  let unref = false;
  let cleared = null;
  const scheduler = createOutboxScheduler({
    worker,
    intervalMs: 250,
    onSummary: () => {},
    onError: () => {},
    setIntervalImpl: (fn, ms) => {
      const timer = { unref() { unref = true; } };
      intervals.push({ fn, ms, timer });
      return timer;
    },
    clearIntervalImpl: (timer) => { cleared = timer; },
  });
  assert.equal(scheduler.start(), true);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, 250);
  assert.equal(unref, true);
  const first = scheduler.tick();
  assert.equal(await scheduler.tick(), null);
  release();
  assert.deepEqual(await first, { sent: 1 });
  assert.equal(calls, 1);
  scheduler.stop();
  assert.equal(cleared, intervals[0].timer);
  assert.equal(await scheduler.tick(), null);

  const errors = [];
  const failed = createOutboxScheduler({
    worker: { enabled: true, pollMs: 250, async runOnce() { throw new Error('secret payload'); } },
    onError: (error) => errors.push(error),
  });
  await failed.tick();
  assert.deepEqual(errors, [{ code: 'outbox_worker_failed' }]);
});

test('configured Telegram scheduler runs queued messages once through the real adapter boundary', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES ('u1');`);
  ensureWorkerSchema(db);
  const target = createTarget(db, 'u1', {
    platform: 'telegram', externalId: '-100777', label: 'Telegram private chat',
  }, 900);
  const queued = queueOutbound(db, 'u1', {
    targetId: target.id, idempotencyKey: 'tg-key', text: 'PRIVATE TELEGRAM BODY',
  }, 900);
  assert.equal(queued.ok, true);
  const calls = [];
  const scheduler = createConfiguredOutboxScheduler({
    db,
    env: {
      IM_OUTBOX_WORKER_ENABLED: 'true',
      IM_OUTBOX_PROVIDERS: JSON.stringify({
        telegram: { id: 'tg-main', maxAttempts: 3, leaseSeconds: 30, baseDelaySeconds: 5, maxDelaySeconds: 60 },
      }),
      IM_TELEGRAM_BOT_TOKENS: JSON.stringify({ 'tg-main': TOKEN }),
      IM_TARGET_ALLOWLIST: JSON.stringify({ u1: { telegram: ['-100777'] } }),
    },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response({ ok: true, result: { message_id: 42 } });
    },
  });
  assert.equal(scheduler.enabled, true);
  const summary = await scheduler.tick();
  assert.equal(summary.sent, 1);
  assert.equal(calls.length, 1);
  const stored = JSON.stringify(db.prepare('SELECT * FROM im_outbox').all());
  const attempts = JSON.stringify(db.prepare('SELECT * FROM im_delivery_attempts').all());
  assert.ok(!stored.includes(TOKEN));
  assert.ok(!attempts.includes(TOKEN));
  assert.ok(!attempts.includes('PRIVATE TELEGRAM BODY'));
  db.close();
});
