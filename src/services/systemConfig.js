'use strict';

const KNOWN_SECRET_KEYS = ['NEWAPI_API_KEY'];
const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/;
const MAX_ENTRIES = 200;

function normalizedKey(key) {
  return String(key).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function isSensitiveKey(key) {
  const name = normalizedKey(key);
  return [
    'APIKEY', 'SECRET', 'PASSWORD', 'PASSWD', 'TOKEN', 'AUTHORIZATION',
    'CREDENTIAL', 'PRIVATEKEY', 'ACCESSKEY', 'COOKIE',
  ].some((part) => name.includes(part));
}

function safeConfig(db) {
  const config = {};
  const secretStatus = Object.fromEntries(
    KNOWN_SECRET_KEYS.map((key) => [key, { configured: false }]),
  );
  for (const row of db.prepare('SELECT key, value FROM system_config').all()) {
    if (isSensitiveKey(row.key)) {
      secretStatus[row.key] = { configured: String(row.value || '').length > 0 };
    } else {
      config[row.key] = row.value;
    }
  }
  return { config, secretStatus };
}

function updateConfig(db, actor, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input);
  if (entries.length > MAX_ENTRIES) return null;
  const updates = [];
  let clearSecrets = [];
  for (const [key, value] of entries) {
    if (key === '__clearSecrets') {
      if (!Array.isArray(value) || value.length > 50
        || value.some((item) => typeof item !== 'string' || !KEY_PATTERN.test(item) || !isSensitiveKey(item))) {
        return null;
      }
      clearSecrets = [...new Set(value)];
      continue;
    }
    if (!KEY_PATTERN.test(key)) return null;
    if (!['string', 'number', 'boolean'].includes(typeof value)) return null;
    const text = String(value);
    if (isSensitiveKey(key) && text.length === 0) continue;
    updates.push([key, text]);
  }
  const nowTs = Math.floor(Date.now() / 1000);
  return db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS admin_config_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      keys TEXT NOT NULL,
      cleared TEXT NOT NULL,
      changed_at INTEGER NOT NULL
    )`);
    const stmt = db.prepare(`INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
    for (const [key, value] of updates) stmt.run(key, value, nowTs);
    const remove = db.prepare('DELETE FROM system_config WHERE key = ?');
    for (const key of clearSecrets) remove.run(key);
    if (updates.length || clearSecrets.length) {
      db.prepare('INSERT INTO admin_config_audit (actor, keys, cleared, changed_at) VALUES (?, ?, ?, ?)')
        .run(actor, JSON.stringify(updates.map(([key]) => key)), JSON.stringify(clearSecrets), nowTs);
    }
    return safeConfig(db);
  }).immediate();
}

module.exports = {
  isSensitiveKey,
  safeConfig,
  updateConfig,
};
