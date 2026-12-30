'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTarget, queueOutbound, readTargetAllowlist } = require('../src/services/imGateway');
const {
  ensureWorkerSchema, readWorkerConfig, runOnce, createOutboxWorker,
} = require('../src/services/imOutboxWorker');

function fixture(platform = 'telegram') {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);
    INSERT INTO users VALUES ('u1');`);
  ensureWorkerSchema(db);
  const target = createTarget(db, 'u1', { platform, externalId: 'chat-1', label: 'Private target' }, 900);
  const queued = queueOutbound(db, 'u1', {
    targetId: target.id, idempotencyKey: 'same-key', text: 'PRIVATE PAYLOAD',
  }, 900);
  assert.equal(queued.ok, true);
  return { db, target, outboxId: queued.id };
}

function providers(overrides = {}) {
  return {
    telegram: {
      id: 'mock', maxAttempts: 3, leaseSeconds: 30,
      baseDelaySeconds: 5, maxDelaySeconds: 60, ...overrides,
    },
  };
}

test('worker denies queued targets not explicitly allowed by the host', async () => {
  for (const targetAllowlist of [null, readTargetAllowlist({}), readTargetAllowlist({
    IM_TARGET_ALLOWLIST: JSON.stringify({ u1: { telegram: ['another-chat'] } }),
  })]) {
    const { db, outboxId } = fixture();
    let calls = 0;
    const transport = { async send() { calls += 1; return { ok: true }; } };
    assert.equal((await runOnce(db, {
      transport, providers: providers(), owner: 'worker', now: 1000, targetAllowlist,
    })).claimed, 0);
    assert.equal(calls, 0);
    assert.equal(db.prepare('SELECT status FROM im_outbox WHERE id=?').get(outboxId).status, 'failed');
    db.close();
  }
});

test('worker is disabled by default and config is strict', async () => {
  assert.deepEqual(readWorkerConfig({}), { enabled: false, providers: new Map(), pollMs: 0 });
  const disabled = createOutboxWorker({ db: {}, env: {}, transport: null });
  assert.equal(disabled.enabled, false);
  assert.equal((await disabled.runOnce()).claimed, 0);
  const invalid = readWorkerConfig({ IM_OUTBOX_WORKER_ENABLED: 'true', IM_OUTBOX_PROVIDERS: '{}' });
  assert.equal(invalid.enabled, false);
  assert.equal(invalid.invalid, true);
});

test('worker schema upgrades an existing outbox without rewriting queued rows', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);
    INSERT INTO users VALUES ('u1');
    CREATE TABLE im_outbox (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, target_id TEXT NOT NULL, platform TEXT NOT NULL,
      payload TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sending','sent','failed','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0, last_error_code TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(user_id,idempotency_key)
    );
    INSERT INTO im_outbox VALUES ('old','u1','target','telegram','PRIVATE','key','queued',0,NULL,1,1);`);
  ensureWorkerSchema(db);
  const columns = new Set(db.prepare('PRAGMA table_info(im_outbox)').all().map((row) => row.name));
  for (const name of ['max_attempts', 'next_attempt_at', 'lease_owner', 'lease_until', 'last_attempt_at', 'completed_at']) {
    assert.ok(columns.has(name), name);
  }
  const row = db.prepare("SELECT status,payload,max_attempts,next_attempt_at FROM im_outbox WHERE id='old'").get();
  assert.deepEqual(row, { status: 'queued', payload: 'PRIVATE', max_attempts: 5, next_attempt_at: 0 });
});

test('worker claims once, sends exact target and never repeats an acknowledged row', async () => {
  const { db, target, outboxId } = fixture();
  const calls = [];
  const transport = {
    async send(request) {
      calls.push(request);
      return { ok: true };
    },
  };
  const result = await runOnce(db, { transport, providers: providers(), owner: 'worker_1', now: 1000 });
  assert.deepEqual(result, { expired: 0, claimed: 1, sent: 1, retried: 0, failed: 0, cancelled: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, 'mock');
  assert.equal(calls[0].targetExternalId, target.external_id);
  assert.equal(calls[0].payload, 'PRIVATE PAYLOAD');
  assert.equal(calls[0].idempotencyKey, 'same-key');
  assert.equal(calls[0].outboxId, outboxId);
  const row = db.prepare('SELECT status,attempts,lease_owner,completed_at FROM im_outbox WHERE id=?').get(outboxId);
  assert.deepEqual(row, { status: 'sent', attempts: 1, lease_owner: null, completed_at: 1000 });
  const again = await runOnce(db, { transport, providers: providers(), owner: 'worker_1', now: 1001 });
  assert.equal(again.claimed, 0);
  assert.equal(calls.length, 1);
});

test('only explicit not-delivered retryable responses back off and retry', async () => {
  const { db, outboxId } = fixture();
  let shouldSend = false;
  const transport = {
    async send() {
      return shouldSend ? { ok: true } : {
        ok: false, retryable: true, notDelivered: true, code: 'rate_limited',
      };
    },
  };
  const first = await runOnce(db, { transport, providers: providers(), owner: 'worker_a', now: 1000 });
  assert.equal(first.retried, 1);
  let row = db.prepare('SELECT status,attempts,next_attempt_at,last_error_code FROM im_outbox WHERE id=?').get(outboxId);
  assert.deepEqual(row, { status: 'queued', attempts: 1, next_attempt_at: 1005, last_error_code: 'rate_limited' });
  const early = await runOnce(db, { transport, providers: providers(), owner: 'worker_a', now: 1004 });
  assert.equal(early.claimed, 0);
  shouldSend = true;
  const second = await runOnce(db, { transport, providers: providers(), owner: 'worker_a', now: 1005 });
  assert.equal(second.sent, 1);
  row = db.prepare('SELECT status,attempts FROM im_outbox WHERE id=?').get(outboxId);
  assert.deepEqual(row, { status: 'sent', attempts: 2 });
  const outcomes = db.prepare('SELECT outcome,error_code FROM im_delivery_attempts ORDER BY attempt_no').all();
  assert.deepEqual(outcomes, [
    { outcome: 'retry', error_code: 'rate_limited' },
    { outcome: 'sent', error_code: null },
  ]);
});

test('exceptions and ambiguous responses fail closed without automatic resend', async () => {
  for (const transport of [
    { async send() { throw new Error('PRIVATE PAYLOAD secret'); } },
    { async send() { return { ok: false, retryable: true, notDelivered: false, code: 'PRIVATE secret' }; } },
  ]) {
    const { db, outboxId } = fixture();
    const result = await runOnce(db, { transport, providers: providers(), owner: 'worker', now: 1000 });
    assert.equal(result.failed, 1);
    const row = db.prepare('SELECT status,attempts,last_error_code FROM im_outbox WHERE id=?').get(outboxId);
    assert.equal(row.status, 'failed');
    assert.equal(row.attempts, 1);
    assert.match(row.last_error_code, /^[a-z_]+$/);
    assert.ok(!row.last_error_code.includes('PRIVATE'));
    const history = JSON.stringify(db.prepare('SELECT * FROM im_delivery_attempts').all());
    assert.ok(!history.includes('PRIVATE'));
  }
});

test('maximum attempts becomes terminal and no further claim occurs', async () => {
  const { db, outboxId } = fixture();
  let calls = 0;
  const transport = {
    async send() {
      calls += 1;
      return { ok: false, retryable: true, notDelivered: true, code: 'temporary' };
    },
  };
  assert.equal((await runOnce(db, {
    transport, providers: providers({ maxAttempts: 2 }), owner: 'worker', now: 1000,
  })).retried, 1);
  assert.equal((await runOnce(db, {
    transport, providers: providers({ maxAttempts: 2 }), owner: 'worker', now: 1005,
  })).failed, 1);
  const row = db.prepare('SELECT status,attempts,last_error_code FROM im_outbox WHERE id=?').get(outboxId);
  assert.deepEqual(row, { status: 'failed', attempts: 2, last_error_code: 'max_attempts' });
  assert.equal((await runOnce(db, {
    transport, providers: providers({ maxAttempts: 2 }), owner: 'worker', now: 2000,
  })).claimed, 0);
  assert.equal(calls, 2);
});

test('revoked targets and unconfigured providers are rejected without transport calls', async () => {
  let calls = 0;
  const transport = { async send() { calls += 1; return { ok: true }; } };
  const first = fixture();
  dbRevoke(first.db, first.target.id);
  const cancelled = await runOnce(first.db, { transport, providers: providers(), owner: 'worker', now: 1000 });
  assert.equal(cancelled.cancelled, 1);
  assert.equal(first.db.prepare('SELECT status,last_error_code FROM im_outbox WHERE id=?').get(first.outboxId).status, 'cancelled');

  const second = fixture('discord');
  const rejected = await runOnce(second.db, { transport, providers: providers(), owner: 'worker', now: 1000 });
  assert.equal(rejected.claimed, 0);
  const row = second.db.prepare('SELECT status,last_error_code FROM im_outbox WHERE id=?').get(second.outboxId);
  assert.deepEqual(row, { status: 'failed', last_error_code: 'provider_not_configured' });
  assert.equal(calls, 0);
});

function dbRevoke(db, targetId) {
  db.prepare('UPDATE im_targets SET active=0 WHERE id=?').run(targetId);
}

test('expired sending lease is failed, never replayed', async () => {
  const { db, outboxId } = fixture();
  db.prepare(`UPDATE im_outbox SET status='sending',attempts=1,lease_owner='dead',lease_until=1000 WHERE id=?`)
    .run(outboxId);
  db.prepare(`INSERT INTO im_delivery_attempts(outbox_id,attempt_no,started_at,outcome)
    VALUES (?,1,900,'sending')`).run(outboxId);
  let calls = 0;
  const result = await runOnce(db, {
    transport: { async send() { calls += 1; return { ok: true }; } },
    providers: providers(), owner: 'new-worker', now: 1000,
  });
  assert.equal(result.expired, 1);
  assert.equal(result.claimed, 0);
  assert.equal(calls, 0);
  const row = db.prepare('SELECT status,last_error_code,lease_owner FROM im_outbox WHERE id=?').get(outboxId);
  assert.deepEqual(row, { status: 'failed', last_error_code: 'lease_expired', lease_owner: null });
  assert.equal(db.prepare('SELECT outcome,error_code FROM im_delivery_attempts WHERE outbox_id=?').get(outboxId).outcome, 'failed');
});

test('concurrent workers cannot claim the same in-flight row', async () => {
  const { db, outboxId } = fixture();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const transport = {
    async send() {
      calls += 1;
      await gate;
      return { ok: true };
    },
  };
  const first = runOnce(db, { transport, providers: providers(), owner: 'worker_a', now: 1000 });
  const second = runOnce(db, { transport, providers: providers(), owner: 'worker_b', now: 1000 });
  assert.equal((await second).claimed, 0);
  release();
  assert.equal((await first).sent, 1);
  assert.equal(calls, 1);
  assert.equal(db.prepare('SELECT status,attempts FROM im_outbox WHERE id=?').get(outboxId).attempts, 1);
});
