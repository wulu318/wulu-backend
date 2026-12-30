'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { once } = require('node:events');

const {
  createRustPolicyRuntime,
  resolveRustPolicyConfig,
} = require('../src/services/rustPolicyRuntime');

const fixture = path.join(__dirname, 'fixtures', 'fakePolicyRuntime.js');
const silentLogger = { log() {}, error() {} };

function launchFixture(prefixArgs = []) {
  return { command: process.execPath, prefixArgs: [fixture, ...prefixArgs] };
}

async function waitFor(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('condition timed out');
}

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function closeServer(server) {
  return new Promise(resolve => server.close(resolve));
}

test('Rust policy runtime is disabled by default and parse failures stay bounded', () => {
  assert.deepEqual(resolveRustPolicyConfig({}, '/tmp/wulu').enabled, false);
  assert.equal(resolveRustPolicyConfig({
    WULU_RUST_POLICY_ENABLED: 'TRUE',
    WULU_RUST_POLICY_STARTUP_TIMEOUT_MS: '20',
    WULU_RUST_POLICY_REQUEST_TIMEOUT_MS: '999999',
  }, '/tmp/wulu').startupTimeoutMs, 5_000);
  assert.equal(resolveRustPolicyConfig({
    WULU_RUST_POLICY_ENABLED: 'on',
    WULU_RUST_POLICY_REQUEST_TIMEOUT_MS: '250',
  }, '/tmp/wulu').requestTimeoutMs, 250);
  assert.equal(resolveRustPolicyConfig({
    WULU_RUST_POLICY_ENABLED: 'arbitrary',
  }, '/tmp/wulu').enabled, false);
});

test('disabled runtime never spawns and leaves Express responses untouched', async t => {
  let spawned = false;
  const runtime = createRustPolicyRuntime({
    enabled: false,
    databasePath: path.join(os.tmpdir(), 'not-opened'),
    logger: silentLogger,
    spawn() {
      spawned = true;
      throw new Error('must not spawn');
    },
  });
  const app = express();
  app.use(runtime.middleware());
  app.get('/api/plans/policy', (_req, res) => res.set('Cache-Control', 'no-store').json({ express: true }));
  const server = await listen(app);
  t.after(async () => {
    await runtime.stop();
    await closeServer(server);
  });
  assert.equal(await runtime.start(), false);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/plans/policy`);
  assert.deepEqual(await response.json(), { express: true });
  assert.equal(spawned, false);
});

test('supervisor proxies only fixed GETs, falls back on timeout and restarts a crashed child', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wulu-rust-runtime-'));
  const mode = path.join(dir, 'mode');
  fs.writeFileSync(mode, 'normal');
  const runtime = createRustPolicyRuntime({
    enabled: true,
    launch: launchFixture(),
    databasePath: mode,
    startupTimeoutMs: 1_000,
    requestTimeoutMs: 80,
    restartDelaysMs: [20, 30],
    logger: silentLogger,
  });
  const app = express();
  app.use(runtime.middleware());
  app.get('/api/plans/policy', (_req, res) => res.set('Cache-Control', 'no-store').json({ express: true }));
  app.put('/api/plans/policy', (_req, res) => res.status(209).json({ expressWrite: true }));
  const server = await listen(app);
  t.after(async () => {
    await runtime.stop();
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(await runtime.start(), true);
  assert.equal(await runtime.start(), true);
  assert.equal(runtime.status().ready, true);

  const origin = `http://127.0.0.1:${server.address().port}`;
  const proxied = await fetch(`${origin}/api/plans/policy?secret=must-not-forward`, {
    headers: { Authorization: 'Bearer must-not-forward', Cookie: 'session=must-not-forward' },
  });
  assert.equal(proxied.status, 200);
  assert.equal(proxied.headers.get('cache-control'), 'no-store');
  const proxiedPayload = await proxied.json();
  assert.equal(proxiedPayload.data.source, 'rust-fixture');
  assert.equal(proxiedPayload.data.receivedUrl, '/api/plans/policy');
  assert.equal(proxiedPayload.data.headersForwarded, false);

  const proxiedPlans = await fetch(`${origin}/api/plans?secret=must-not-forward`, {
    headers: { Authorization: 'Bearer must-not-forward', Cookie: 'session=must-not-forward' },
  });
  assert.equal(proxiedPlans.status, 200);
  assert.equal(proxiedPlans.headers.get('cache-control'), null);
  assert.deepEqual(await proxiedPlans.json(), {
    code: 0,
    data: [{
      id: 'plan-fixture',
      name: 'Fixture Plan',
      features: { fixture: true },
      modelAccess: ['model-fixture'],
    }],
  });

  const write = await fetch(`${origin}/api/plans/policy`, { method: 'PUT' });
  assert.equal(write.status, 209);
  assert.deepEqual(await write.json(), { expressWrite: true });

  fs.writeFileSync(mode, 'slow-response');
  const fallback = await fetch(`${origin}/api/plans/policy`);
  assert.equal(fallback.status, 200);
  assert.deepEqual(await fallback.json(), { express: true });
  await waitFor(() => runtime.status().lastFailure === 'request_timeout');

  fs.writeFileSync(mode, 'normal');
  await waitFor(() => runtime.status().ready === true);
  assert.ok(runtime.status().restarts >= 1);

  fs.writeFileSync(mode, 'crash-after-response');
  assert.equal((await fetch(`${origin}/api/plans/policy`)).status, 200);
  await waitFor(() => runtime.status().ready === false);
  fs.writeFileSync(mode, 'normal');
  await waitFor(() => runtime.status().ready === true);
  assert.ok(runtime.status().restarts >= 2);
});

test('startup failure and protocol failure expose stable fallback without leaking child output', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wulu-rust-fallback-'));
  const mode = path.join(dir, 'mode');
  fs.writeFileSync(mode, 'fail-start');
  const messages = [];
  const runtime = createRustPolicyRuntime({
    enabled: true,
    launch: launchFixture(),
    databasePath: mode,
    startupTimeoutMs: 3_000,
    requestTimeoutMs: 100,
    restartDelaysMs: [500],
    logger: { log(value) { messages.push(value); }, error(value) { messages.push(value); } },
  });
  const app = express();
  app.use(runtime.middleware());
  app.get('/api/plans/policy', (_req, res) => res.json({ express: true }));
  const server = await listen(app);
  t.after(async () => {
    await runtime.stop();
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(await runtime.start(), false);
  assert.equal(runtime.status().lastFailure, 'exited_before_ready');
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await (await fetch(`${origin}/api/plans/policy`)).json(), { express: true });

  fs.writeFileSync(mode, 'normal');
  await waitFor(() => runtime.status().ready === true);
  fs.writeFileSync(mode, 'bad-json');
  assert.deepEqual(await (await fetch(`${origin}/api/plans/policy`)).json(), { express: true });
  await waitFor(() => runtime.status().lastFailure === 'invalid_response');
  assert.ok(messages.every(message => !message.includes(mode)));
});

test('real Rust policy binary can be supervised when explicitly provided', async t => {
  const binary = process.env.WULU_RUST_POLICY_TEST_BIN;
  if (!binary || !fs.existsSync(binary)) {
    t.skip('set WULU_RUST_POLICY_TEST_BIN to run the compiled Rust supervisor test');
    return;
  }
  const { randomBytes } = require('node:crypto');
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.ADMIN_PASSWORD = randomBytes(32).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wulu-rust-real-'));
  const database = path.join(dir, 'policy.db');
  const { initDb } = require('../src/db/database');
  const db = await initDb(database);
  const policy = require('../src/services/tokenPlan');
  const runtime = createRustPolicyRuntime({
    enabled: true,
    launch: { command: binary, prefixArgs: [] },
    databasePath: database,
    startupTimeoutMs: 3_000,
    requestTimeoutMs: 1_000,
    restartDelaysMs: [30],
    logger: silentLogger,
  });
  const actual = express();
  actual.use(runtime.middleware());
  actual.use('/api/plans', require('../src/routes/plan'));
  actual.use('/api/models', require('../src/routes/models'));
  const expected = express();
  expected.use('/api/plans', require('../src/routes/plan'));
  expected.use('/api/models', require('../src/routes/models'));
  const actualServer = await listen(actual);
  const expectedServer = await listen(expected);
  t.after(async () => {
    await runtime.stop();
    await closeServer(actualServer);
    await closeServer(expectedServer);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(await runtime.start(), true);
  const origin = `http://127.0.0.1:${actualServer.address().port}`;
  const baselineOrigin = `http://127.0.0.1:${expectedServer.address().port}`;
  for (const route of ['/api/plans', '/api/plans/policy', '/api/models/pricing-catalog']) {
    const actualResponse = await fetch(origin + route, {
      headers: { Authorization: 'Bearer ignored', Cookie: 'ignored=true' },
    });
    const expectedResponse = await fetch(baselineOrigin + route);
    assert.equal(actualResponse.status, 200);
    if (route === '/api/plans') {
      assert.equal(actualResponse.headers.get('cache-control'), null);
    } else {
      assert.equal(actualResponse.headers.get('cache-control'), 'no-store');
    }
    assert.deepEqual(await actualResponse.json(), await expectedResponse.json());
  }
  const publicPlan = db.prepare(
    "SELECT id,features FROM plans WHERE is_active=1 ORDER BY sort_order LIMIT 1",
  ).get();
  db.prepare('UPDATE plans SET features=? WHERE id=?').run('{broken', publicPlan.id);
  assert.equal((await fetch(`${origin}/api/plans`)).status, 500);
  assert.equal(runtime.status().ready, true);
  db.prepare('UPDATE plans SET features=? WHERE id=?').run(publicPlan.features, publicPlan.id);
  assert.deepEqual(
    await (await fetch(`${origin}/api/plans`)).json(),
    await (await fetch(`${baselineOrigin}/api/plans`)).json(),
  );
  const free = db.prepare("SELECT id FROM plans WHERE name='Free'").get();
  const before = (await (await fetch(`${origin}/api/plans/policy`)).json()).data.revision;
  assert(policy.updatePolicy(db, 'runtime-test', {
    mode: 'fixed',
    planId: free.id,
    revision: before,
  }));
  assert.equal(
    (await (await fetch(`${origin}/api/plans/policy`)).json()).data.revision,
    before + 1,
  );
  const write = await fetch(`${origin}/api/plans/policy`, { method: 'PUT' });
  assert.notEqual(write.status, 209);
});
