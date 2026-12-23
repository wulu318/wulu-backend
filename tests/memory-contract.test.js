'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const express = require('express');
const Database = require('better-sqlite3');

// Exercise the existing HTTP handlers, migrations and WAL in a fresh fixture.
test('memory API preserves tenant boundaries, diary links, delivery and restorable SQLite snapshots', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wulu-contract-memory-'));
  const original = {};
  for (const key of ['JWT_SECRET', 'ADMIN_PASSWORD']) {
    original[key] = process.env[key];
    process.env[key] = randomBytes(32).toString('hex');
  }
  let db, server, restored;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    restored?.close();
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  db = await require('../src/db/database').initDb(path.join(dir, 'fixture.db'));
  const app = express();
  app.use(express.json());
  app.use('/api/memory', require('../src/routes/memory'));
  server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const tokens = new Map();
  for (const id of ['alice', 'bob']) {
    const email = id + '@example.invalid';
    db.prepare("INSERT INTO users(id,email,password_hash,display_name,role) VALUES (?,?,'x',?,'user')").run(id, email, id);
    tokens.set(id, require('../src/middleware/auth').generateToken({ id, email, role: 'user' }));
  }
  async function request(user, route, method = 'GET', body, expected = 200) {
    const headers = { 'Content-Type': 'application/json' };
    if (user) headers.Authorization = 'Bearer ' + tokens.get(user);
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/memory/' + route,
      { method, headers, body: JSON.stringify(body) });
    assert.equal(res.status, expected, method + ' ' + route);
    return (await res.json()).data;
  }
  await request(null, 'entries', 'GET', undefined, 401);
  const metadata = { source: { kind: 'import' }, trust: 'untrusted', extension: ['v2'] };
  const { id } = await request('alice', 'entries', 'POST',
    { layer: 'core', content: '合成', tags: ['db'], metadata }, 201);
  await request('bob', 'entries/' + id, 'PUT', { content: 'cross-user' }, 404);
  await request('bob', 'entries/' + id, 'DELETE', undefined, 404);
  assert.deepEqual(await request('bob', 'entries'), []);
  await request('alice', 'entries/' + id, 'PUT', { content: 'updated' });
  const [entry] = await request('alice', 'entries?tag=db&layer=core');
  assert.deepEqual(entry.metadata, metadata);
  assert.equal(entry.content, 'updated');
  assert.deepEqual(entry.tags, ['db']);
  assert.ok(entry.updated_at < 1e11); // Unix seconds, not desktop milliseconds
  const diary = await request('alice', 'diary', 'POST',
    { date: '2025-01-02', content: 'diary', tags: ['db'] }, 201);
  const [index] = await request('alice', 'entries?layer=diary-index');
  assert.equal(index.metadata.diaryId, diary.id);
  assert.equal((await request('alice', 'diary?date=2025-01-02'))[0].id, diary.id);
  assert.deepEqual(await request('bob', 'diary'), []);
  assert.deepEqual((await request('bob', 'tags')).tags, []);
  const due = await request('alice', 'future-messages', 'POST', { content: 'due', deliverAfter: 1 }, 201);
  await request('alice', 'future-messages', 'POST', { content: 'later', deliverAfter: 4102444800 }, 201);
  await request('bob', 'future-messages/' + due.id + '/delivered', 'POST');
  assert.deepEqual((await request('alice', 'future-messages')).map(m => m.id), [due.id]);
  assert.deepEqual(await request('bob', 'future-messages'), []);
  const snapshot = path.join(dir, 'before.db');
  await db.backup(snapshot);
  await request('alice', 'future-messages/' + due.id + '/delivered', 'POST');
  assert.deepEqual(await request('alice', 'future-messages'), []);
  await request('alice', 'entries/' + id, 'DELETE');
  assert.equal(db.prepare('SELECT id FROM memory_entries WHERE id=?').get(id), undefined);
  restored = new Database(snapshot, { readonly: true, fileMustExist: true });
  assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(restored.pragma('foreign_key_check'), []);
  assert.equal(restored.prepare('SELECT content FROM memory_entries WHERE id=?').get(id).content, 'updated');
  assert.equal(restored.prepare('SELECT is_delivered FROM future_messages WHERE id=?').get(due.id).is_delivered, 0);
  assert.throws(() => restored.exec('DELETE FROM memory_entries'), /readonly/i);
});
