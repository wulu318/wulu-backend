'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { randomBytes } = require('node:crypto');

test('admin config redacts secrets, preserves blanks, clears explicitly and audits keys only', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wulu-config-'));
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  process.env.ADMIN_PASSWORD = randomBytes(24).toString('hex');
  const { initDb } = require('../src/db/database');
  const { generateToken } = require('../src/middleware/auth');
  const db = await initDb(path.join(directory, 'test.db'));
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
  });
  const base = `http://127.0.0.1:${server.address().port}/api/admin/config`;
  const admin = db.prepare("SELECT * FROM users WHERE role='superadmin'").get();
  const adminToken = generateToken(admin);
  db.prepare("INSERT INTO users(id,email,password_hash,role,is_active) VALUES ('plain-user','plain@example.invalid','x','user',1)").run();
  const userToken = generateToken({ id: 'plain-user', email: 'plain@example.invalid', role: 'user' });
  db.prepare("INSERT OR REPLACE INTO system_config(key,value) VALUES ('NEWAPI_BASE_URL','https://api.example.invalid'),('NEWAPI_API_KEY','first-fake-secret-123'),('CUSTOM_AUTH_TOKEN','second-fake-secret-456'),('PUBLIC_LABEL','visible')").run();

  const request = async (method, token, body) => fetch(base, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await request('GET', null)).status, 401);
  assert.equal((await request('GET', userToken)).status, 403);
  const first = await request('GET', adminToken);
  assert.equal(first.status, 200);
  assert.match(first.headers.get('cache-control'), /no-store/);
  const firstText = await first.text();
  assert.ok(!firstText.includes('first-fake-secret-123'));
  assert.ok(!firstText.includes('second-fake-secret-456'));
  const initial = JSON.parse(firstText);
  assert.equal(initial.config.NEWAPI_BASE_URL, 'https://api.example.invalid');
  assert.equal(initial.config.PUBLIC_LABEL, 'visible');
  assert.equal(initial.config.NEWAPI_API_KEY, undefined);
  assert.equal(initial.config.CUSTOM_AUTH_TOKEN, undefined);
  assert.equal(initial.secretStatus.NEWAPI_API_KEY.configured, true);
  assert.equal(initial.secretStatus.CUSTOM_AUTH_TOKEN.configured, true);

  const preserved = await request('PUT', adminToken, {
    NEWAPI_BASE_URL: 'https://new.example.invalid',
    NEWAPI_API_KEY: '',
  });
  assert.equal(preserved.status, 200);
  assert.equal(db.prepare("SELECT value FROM system_config WHERE key='NEWAPI_API_KEY'").get().value, 'first-fake-secret-123');
  assert.equal(db.prepare("SELECT value FROM system_config WHERE key='NEWAPI_BASE_URL'").get().value, 'https://new.example.invalid');

  const replaced = await request('PUT', adminToken, { NEWAPI_API_KEY: 'replacement-fake-789' });
  assert.equal(replaced.status, 200);
  const replacedText = await replaced.text();
  assert.ok(!replacedText.includes('replacement-fake-789'));
  assert.equal(db.prepare("SELECT value FROM system_config WHERE key='NEWAPI_API_KEY'").get().value, 'replacement-fake-789');

  const invalidClear = await request('PUT', adminToken, { __clearSecrets: ['PUBLIC_LABEL'] });
  assert.equal(invalidClear.status, 400);
  assert.equal(db.prepare("SELECT value FROM system_config WHERE key='PUBLIC_LABEL'").get().value, 'visible');
  const cleared = await request('PUT', adminToken, { __clearSecrets: ['NEWAPI_API_KEY'] });
  assert.equal(cleared.status, 200);
  const clearedBody = await cleared.json();
  assert.equal(clearedBody.secretStatus.NEWAPI_API_KEY.configured, false);
  assert.equal(db.prepare("SELECT value FROM system_config WHERE key='NEWAPI_API_KEY'").get(), undefined);

  const audits = db.prepare('SELECT actor,keys,cleared FROM admin_config_audit ORDER BY id').all();
  assert.equal(audits.length, 3);
  assert.ok(audits.every((row) => row.actor === admin.id));
  assert.ok(!JSON.stringify(audits).includes('fake-secret'));
  assert.equal(audits[0].keys, JSON.stringify(['NEWAPI_BASE_URL']));
  assert.equal(audits[1].keys, JSON.stringify(['NEWAPI_API_KEY']));
  assert.equal(audits[2].cleared, JSON.stringify(['NEWAPI_API_KEY']));
});

test('admin page never embeds saved API keys and parses with explicit clear action', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/admin.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match);
  assert.doesNotThrow(() => new vm.Script(match[1]));
  assert.doesNotMatch(html, /id="cfgNewApiKey"[^>]*value="\$\{config\.NEWAPI_API_KEY/);
  assert.match(match[1], /__clearSecrets: \['NEWAPI_API_KEY'\]/);
  assert.match(match[1], /secretStatus\.NEWAPI_API_KEY/);
});
