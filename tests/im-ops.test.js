'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { randomBytes } = require('node:crypto');

test('IM operations require admin, expose aggregates only and cancel queued work once', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wulu-im-ops-'));
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.ADMIN_PASSWORD = randomBytes(24).toString('hex');
  process.env.IM_OUTBOX_WORKER_ENABLED = 'true';
  process.env.IM_OUTBOX_PROVIDERS = JSON.stringify({
    telegram: {
      id: 'ops-bot', maxAttempts: 3, leaseSeconds: 30,
      baseDelaySeconds: 5, maxDelaySeconds: 60,
    },
  });
  const oldTelegram = process.env.IM_TELEGRAM_BOT_TOKEN;
  process.env.IM_TELEGRAM_BOT_TOKEN = 'fake-telegram-secret-never-return';

  const { initDb } = require('../src/db/database');
  const { generateToken } = require('../src/middleware/auth');
  const imOps = require('../src/services/imOps');
  const db = await initDb(path.join(directory, 'test.db'));
  imOps.ensureOpsSchema(db);
  const app = express();
  app.use(express.json());
  app.use('/api/admin', require('../src/routes/admin'));
  const server = await new Promise((resolve) => {
    const value = app.listen(0, '127.0.0.1', () => resolve(value));
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
    if (oldTelegram === undefined) delete process.env.IM_TELEGRAM_BOT_TOKEN;
    else process.env.IM_TELEGRAM_BOT_TOKEN = oldTelegram;
    delete process.env.IM_OUTBOX_WORKER_ENABLED;
    delete process.env.IM_OUTBOX_PROVIDERS;
  });

  const admin = db.prepare("SELECT * FROM users WHERE role='superadmin'").get();
  const adminToken = generateToken(admin);
  db.prepare(`INSERT INTO users(id,email,password_hash,display_name,role,is_active)
    VALUES ('im-user','im@example.invalid','x','IM user','user',1)`).run();
  const userToken = generateToken({ id: 'im-user', email: 'im@example.invalid', role: 'user' });
  db.prepare(`INSERT INTO im_targets(id,user_id,platform,external_id,label,active,created_at,updated_at)
    VALUES ('target-1','im-user','telegram','external-secret-target','private label',1,100,100)`).run();

  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare(`INSERT INTO im_outbox
    (id,user_id,target_id,platform,payload,idempotency_key,status,attempts,max_attempts,
     last_error_code,next_attempt_at,lease_owner,lease_until,last_attempt_at,completed_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run('queued-1', 'im-user', 'target-1', 'telegram', 'TOP-SECRET-BODY', 'key-1', 'queued', 1, 3,
    'rate_limited', now + 100, null, null, now - 10, null, now - 20, now - 10);
  insert.run('sending-1', 'im-user', 'target-1', 'telegram', 'BODY-SENDING', 'key-2', 'sending', 1, 3,
    null, 0, 'worker-a', now - 10, now - 5, null, now - 30, now - 5);
  insert.run('sent-1', 'im-user', 'target-1', 'telegram', 'BODY-SENT', 'key-3', 'sent', 1, 3,
    null, 0, null, null, now - 5, now - 5, now - 30, now - 5);
  insert.run('failed-1', 'im-user', 'target-1', 'telegram', 'BODY-FAILED', 'key-4', 'failed', 3, 3,
    'max_attempts', 0, null, null, now - 5, now - 5, now - 30, now - 5);

  const base = `http://127.0.0.1:${server.address().port}/api/admin/im`;
  const call = async (method, route, token, body) => fetch(base + route, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  assert.equal((await call('GET', '/status')).status, 401);
  assert.equal((await call('GET', '/status', userToken)).status, 403);
  const stateResponse = await call('GET', '/status', adminToken);
  assert.equal(stateResponse.status, 200);
  assert.match(stateResponse.headers.get('cache-control'), /no-store/);
  const stateText = await stateResponse.text();
  for (const forbidden of [
    'TOP-SECRET-BODY', 'BODY-SENDING', 'BODY-SENT', 'BODY-FAILED',
    'external-secret-target', 'fake-telegram-secret-never-return', 'private label',
  ]) assert.ok(!stateText.includes(forbidden), forbidden);
  const state = JSON.parse(stateText).status;
  assert.equal(state.worker.enabled, true);
  assert.deepEqual(state.worker.providers.map((provider) => ({
    platform: provider.platform, providerId: provider.providerId, maxAttempts: provider.maxAttempts,
  })), [{ platform: 'telegram', providerId: 'ops-bot', maxAttempts: 3 }]);
  assert.deepEqual(state.counts, { queued: 1, sending: 1, sent: 1, failed: 1, cancelled: 0 });
  assert.equal(state.derived.delayedRetries, 1);
  assert.equal(state.derived.expiredLeases, 1);

  assert.equal((await call('POST', '/outbox/queued-1/cancel', userToken, { confirm: true })).status, 403);
  assert.equal((await call('POST', '/outbox/queued-1/cancel', adminToken, {})).status, 400);
  assert.equal(db.prepare("SELECT status FROM im_outbox WHERE id='queued-1'").get().status, 'queued');

  const first = await call('POST', '/outbox/queued-1/cancel', adminToken, { confirm: true });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { cancelled: true, alreadyCancelled: false, status: 'cancelled' });
  const row = db.prepare(`SELECT status,last_error_code,completed_at,payload FROM im_outbox WHERE id='queued-1'`).get();
  assert.equal(row.status, 'cancelled');
  assert.equal(row.last_error_code, 'admin_cancelled');
  assert.ok(Number.isSafeInteger(row.completed_at) && row.completed_at >= now);
  assert.equal(row.payload, 'TOP-SECRET-BODY');

  const repeated = await call('POST', '/outbox/queued-1/cancel', adminToken, { confirm: true });
  assert.deepEqual(await repeated.json(), {
    cancelled: false, alreadyCancelled: true, status: 'cancelled',
  });
  assert.equal((await call('POST', '/outbox/sending-1/cancel', adminToken, { confirm: true })).status, 409);
  assert.equal((await call('POST', '/outbox/sent-1/cancel', adminToken, { confirm: true })).status, 409);
  assert.equal((await call('POST', '/outbox/missing/cancel', adminToken, { confirm: true })).status, 404);
  assert.equal(db.prepare("SELECT status FROM im_outbox WHERE id='sending-1'").get().status, 'sending');
  assert.equal(db.prepare("SELECT status FROM im_outbox WHERE id='sent-1'").get().status, 'sent');

  const audits = db.prepare('SELECT actor,outbox_id,action,result FROM im_admin_audit').all();
  assert.deepEqual(audits, [{
    actor: admin.id, outbox_id: 'queued-1', action: 'cancel', result: 'cancelled',
  }]);
  assert.ok(!JSON.stringify(audits).includes('TOP-SECRET'));

  process.env.IM_OUTBOX_PROVIDERS = '{invalid';
  const invalid = await call('GET', '/status', adminToken);
  assert.equal(invalid.status, 200);
  const invalidText = await invalid.text();
  assert.ok(!invalidText.includes('{invalid'));
  const invalidState = JSON.parse(invalidText).status;
  assert.equal(invalidState.worker.enabled, false);
  assert.equal(invalidState.worker.invalid, true);
  assert.deepEqual(invalidState.worker.providers, []);
});
