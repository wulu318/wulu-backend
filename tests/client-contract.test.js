'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

// These tests pin the contract the desktop client depends on. The client calls these
// paths directly (see wulu-superagent src/main/main.ts), so a silent shape change
// breaks the app instead of failing a test.
test('client contract endpoints: banners, model catalog and credit campaigns', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wulu-contract-'));
  const crypto = require('crypto');
  const seedEnv = (name, bytes) => { process.env[name] = crypto.randomBytes(bytes).toString('hex'); };
  seedEnv('JWT_SECRET', 32);
  seedEnv('ADMIN_PASSWORD', 20);

  const { initDb } = require('../src/db/database');
  const db = await initDb(path.join(directory, 'test.db'));
  const { generateToken } = require('../src/middleware/auth');

  const admin = db.prepare("SELECT * FROM users WHERE role IN ('admin','superadmin')").get();
  const adminToken = generateToken({ id: admin.id, email: admin.email, role: admin.role });

  const user = { id: 'u-contract', email: 'c@example.com', role: 'user' };
  db.prepare('INSERT INTO users (id, email, password_hash, display_name, role, quota_remaining, quota_total, is_active) VALUES (?, ?, ?, ?, ?, 100, 100, 1)')
    .run(user.id, user.email, 'x', 'C', 'user');
  const userToken = generateToken(user);

  const app = express();
  app.use(express.json());
  app.use('/api/client-banners', require('../src/routes/client-banners'));
  app.use('/api/models', require('../src/routes/models'));
  app.use('/api/credits-reset-campaign', require('../src/routes/credits-campaign'));
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/admin', require('../src/routes/admin'));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

  // ─── Banners ────────────────────────────────────────────────
  let res = await fetch(`${base}/api/client-banners/active?placement=desktop_sidebar`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { code: 0, data: null });

  res = await fetch(`${base}/api/admin/client-banners`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ activityDescription: 'Spring promo', linkUrl: 'https://example.com/p', imageUrl: 'https://example.com/i.png', imageWidth: 320, imageHeight: 120 }),
  });
  assert.equal(res.status, 200);
  const bannerId = (await res.json()).id;

  const active = await (await fetch(`${base}/api/client-banners/active?placement=desktop_sidebar`)).json();
  assert.equal(active.code, 0);
  assert.equal(active.data.id, bannerId);
  assert.equal(active.data.activityDescription, 'Spring promo');
  assert.equal(active.data.imageWidth, 320);
  assert.ok(active.data.updatedAt);

  const list = await (await fetch(`${base}/api/client-banners/active-list?placement=desktop_sidebar`)).json();
  assert.equal(list.code, 0);
  assert.equal(list.data.length, 1);

  // A banner scheduled in the future must not show.
  await fetch(`${base}/api/admin/client-banners/${bannerId}`, {
    method: 'PUT', headers: adminHeaders,
    body: JSON.stringify({ startsAt: Math.floor(Date.now() / 1000) + 3600 }),
  });
  assert.equal((await (await fetch(`${base}/api/client-banners/active`)).json()).data, null);

  // Deactivating hides it too.
  await fetch(`${base}/api/admin/client-banners/${bannerId}`, { method: 'PUT', headers: adminHeaders, body: JSON.stringify({ startsAt: 0, isActive: false }) });
  assert.equal((await (await fetch(`${base}/api/client-banners/active`)).json()).data, null);

  // ─── Model catalog ──────────────────────────────────────────
  const fallbackResponse = await fetch(`${base}/api/models/pricing-catalog`);
  assert.equal(fallbackResponse.headers.get('cache-control'), 'no-store');
  const fallbackCatalog = await fallbackResponse.json();
  assert.equal(fallbackCatalog.catalogSource, 'fallback');
  assert.equal(fallbackCatalog.degraded, false);
  assert.ok(fallbackCatalog.data.textModels.length > 0);
  for (const model of fallbackCatalog.data.textModels) {
    assert.equal(model.provider, 'unverified');
    assert.equal(model.providerLabel, '未标注来源');
    assert.equal(model.providerSource, 'unverified');
  }
  db.prepare("INSERT OR REPLACE INTO system_config (key, value) VALUES ('MODEL_CATALOG', ?)").run('{broken');
  const degraded = await (await fetch(`${base}/api/models/pricing-catalog`)).json();
  assert.equal(degraded.catalogSource, 'fallback');
  assert.equal(degraded.degraded, true);
  assert.ok(degraded.data.textModels.length > 0);
  db.prepare("INSERT OR REPLACE INTO system_config (key, value) VALUES ('MODEL_CATALOG', ?)").run(JSON.stringify({
    textModels: [
      { modelId: 'gpt-4o-mini', modelName: 'GPT-4o mini', provider: 'openai', contextWindow: 128000 },
      { modelId: 'claude-3-5-sonnet', modelName: 'Claude 3.5 Sonnet', provider: 'anthropic', supportsImage: true },
    ],
    imageModels: [], videoModels: [],
  }));

  const catalog = await (await fetch(`${base}/api/models/pricing-catalog`)).json();
  assert.equal(catalog.code, 0);
  assert.equal(catalog.catalogSource, 'configured');
  assert.equal(catalog.degraded, false);
  assert.equal(catalog.data.textModels.length, 2);
  assert.equal(catalog.data.textModels[0].modelId, 'gpt-4o-mini');
  assert.equal(catalog.data.textModels[0].providerLabel, 'openai');
  assert.equal(catalog.data.textModels[0].providerSource, 'catalog');
  assert.deepEqual(catalog.data.imageModels, []);

  db.prepare("INSERT OR REPLACE INTO system_config (key, value) VALUES ('MODEL_CATALOG', ?)").run(JSON.stringify({
    textModels: [
      { modelId: 'youdao-test', provider: 'custom-label', providerLabel: '自定义服务商\n测试' },
      {
        modelId: 'qwen3.6-plus-YoudaoInner',
        provider: 'wulu-server',
        providerLabel: 'WULU 官方 Token Plan',
      },
      { modelId: 'unattributed' },
    ],
    imageModels: [], videoModels: [],
  }));
  const attributed = await (await fetch(`${base}/api/models/pricing-catalog`)).json();
  assert.equal(attributed.data.textModels[0].provider, 'custom-label');
  assert.equal(attributed.data.textModels[0].providerLabel, '自定义服务商 测试');
  assert.equal(attributed.data.textModels[0].providerSource, 'catalog');
  assert.equal(attributed.data.textModels[1].provider, 'youdaozhiyun');
  assert.equal(attributed.data.textModels[1].providerLabel, '网易有道 · Youdao');
  assert.equal(attributed.data.textModels[1].providerSource, 'server-alias');
  assert.equal(attributed.data.textModels[2].provider, 'unverified');
  assert.equal(attributed.data.textModels[2].providerLabel, '未标注来源');

  // Source attribution is maintained through an administrator-only catalog API.
  const managed = await fetch(`${base}/api/admin/model-catalog`, { headers: adminHeaders });
  assert.equal(managed.status, 200);
  assert.equal((await managed.json()).catalog.textModels.length, 3);
  const managedAgain = await (await fetch(`${base}/api/admin/model-catalog`, { headers: adminHeaders })).json();
  assert.equal(managedAgain.catalogSource, 'configured');
  assert.equal(managedAgain.degraded, false);
  assert.ok(Array.isArray(managedAgain.history));
  const secretCatalog = await fetch(`${base}/api/admin/model-catalog`, {
    method: 'PUT', headers: adminHeaders,
    body: JSON.stringify({ textModels: [{ modelId: 'secret-test', apiKey: 'must-not-store' }] }),
  });
  assert.equal(secretCatalog.status, 400);
  const duplicateCatalog = await fetch(`${base}/api/admin/model-catalog`, {
    method: 'PUT', headers: adminHeaders,
    body: JSON.stringify({ textModels: [{ modelId: 'same' }, { modelId: 'same' }] }),
  });
  assert.equal(duplicateCatalog.status, 400);
  const forbiddenUser = await fetch(`${base}/api/admin/model-catalog`, {
    method: 'PUT', headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ textModels: [{ modelId: 'denied' }] }),
  });
  assert.equal(forbiddenUser.status, 403);
  const savedCatalog = await fetch(`${base}/api/admin/model-catalog`, {
    method: 'PUT', headers: adminHeaders,
    body: JSON.stringify({
      textModels: [
        {
          modelId: 'glm-5.1-YoudaoInner',
          modelName: 'GLM 5.1',
          provider: 'wulu-server',
          providerLabel: '伍陆官方',
        },
        { modelId: 'source-unknown' },
      ],
    }),
  });
  assert.equal(savedCatalog.status, 200);
  const savedBody = await savedCatalog.json();
  assert.equal(savedBody.catalog.textModels[0].provider, 'youdaozhiyun');
  assert.equal(savedBody.catalog.textModels[0].providerLabel, '网易有道 · Youdao');
  assert.equal(savedBody.catalog.textModels[0].providerSource, 'server-alias');
  assert.equal(savedBody.catalog.textModels[1].providerSource, 'unverified');
  const afterSave = await (await fetch(`${base}/api/models/pricing-catalog`)).json();
  assert.equal(afterSave.data.textModels[0].providerLabel, '网易有道 · Youdao');
  assert.equal(afterSave.data.textModels[0].providerSource, 'server-alias');
  assert.equal(afterSave.data.textModels[1].providerLabel, '未标注来源');
  assert.equal(afterSave.data.textModels[1].providerSource, 'unverified');
  const rereadCatalog = await fetch(`${base}/api/admin/model-catalog`, { headers: adminHeaders });
  const rereadBody = await rereadCatalog.json();
  assert.equal(rereadBody.catalog.textModels[1].provider, 'unverified');
  assert.equal(rereadBody.catalog.textModels[1].providerSource, 'unverified');
  assert.equal(rereadBody.history.length, 1);
  assert.equal(rereadBody.history[0].actor, admin.id);
  assert.equal(rereadBody.history[0].textModels, 2);
  assert.ok(Number.isSafeInteger(rereadBody.history[0].changedAt));

  const available = await (await fetch(`${base}/api/models/available`, { headers: { Authorization: `Bearer ${userToken}` } })).json();
  assert.equal(available.code, 0);
  assert.ok(Array.isArray(available.data));
  assert.equal(available.entitlementSource, 'wulu-token-plan');

  // Unauthenticated access to /available is rejected.
  assert.equal((await fetch(`${base}/api/models/available`)).status, 401);

  // ─── Credit campaign ────────────────────────────────────────
  db.prepare("INSERT OR REPLACE INTO system_config (key, value) VALUES ('CREDIT_CAMPAIGNS', ?)")
    .run(JSON.stringify({ spring: { credits: 500, active: true, endsAt: 0 } }));

  const claim = (code, token = userToken) => fetch(`${base}/api/credits-reset-campaign/free-credits/claim`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ campaignCode: code }),
  });

  let r = await claim('spring');
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.code, 0);
  assert.equal(body.data.credits, 500);
  assert.equal(body.data.alreadyClaimed, false);
  assert.equal(db.prepare('SELECT quota_remaining AS q FROM users WHERE id = ?').get(user.id).q, 600);

  // Second claim is idempotent: no extra credits.
  r = await claim('spring');
  body = await r.json();
  assert.equal(body.data.alreadyClaimed, true);
  assert.equal(db.prepare('SELECT quota_remaining AS q FROM users WHERE id = ?').get(user.id).q, 600);

  assert.equal((await claim('does-not-exist')).status, 404);
  assert.equal((await claim('spring', '')).status, 401);

  // ─── Logout (called by the desktop app on sign-out) ─────────
  const logout = await fetch(`${base}/api/auth/logout`, {
    method: 'POST', headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
  });
  assert.equal(logout.status, 200);
  assert.equal((await logout.json()).code, 0);
});
