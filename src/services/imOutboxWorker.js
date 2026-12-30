'use strict';

const crypto = require('node:crypto');
const { ensureSchema, readTargetAllowlist, targetAllowed } = require('./imGateway');

const PLATFORMS = new Set([
  'telegram', 'feishu', 'lark', 'dingtalk', 'discord',
  'wecom', 'wechat', 'qq', 'slack',
]);
const MAX_BATCH = 100;

function positiveInt(value, fallback, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function safeProviderId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(value) ? value : null;
}

function normalizeProviders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > PLATFORMS.size * 2) return null;
  const result = new Map();
  for (const [platformRaw, value] of entries) {
    const platform = String(platformRaw).toLowerCase();
    if (!PLATFORMS.has(platform) || !value || typeof value !== 'object' || Array.isArray(value)) return null;
    const providerId = safeProviderId(value.id);
    if (!providerId) return null;
    const maxAttempts = positiveInt(value.maxAttempts, 5, 1, 20);
    const leaseSeconds = positiveInt(value.leaseSeconds, 60, 5, 300);
    const baseDelaySeconds = positiveInt(value.baseDelaySeconds, 5, 1, 3600);
    const maxDelaySeconds = positiveInt(value.maxDelaySeconds, 3600, baseDelaySeconds, 86400);
    result.set(platform, {
      id: providerId, maxAttempts, leaseSeconds, baseDelaySeconds, maxDelaySeconds,
    });
  }
  return result;
}

function ensureWorkerSchema(db) {
  ensureSchema(db);
  const columns = new Set(db.prepare('PRAGMA table_info(im_outbox)').all().map((row) => row.name));
  const migrations = [
    ['max_attempts', 'INTEGER NOT NULL DEFAULT 5'],
    ['next_attempt_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['lease_owner', 'TEXT'],
    ['lease_until', 'INTEGER'],
    ['last_attempt_at', 'INTEGER'],
    ['completed_at', 'INTEGER'],
  ];
  for (const [name, definition] of migrations) {
    if (!columns.has(name)) db.exec(`ALTER TABLE im_outbox ADD COLUMN ${name} ${definition}`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS im_outbox_claim_idx ON im_outbox(status, next_attempt_at, created_at);
    CREATE INDEX IF NOT EXISTS im_outbox_lease_idx ON im_outbox(status, lease_until);
    CREATE TABLE IF NOT EXISTS im_delivery_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      outbox_id TEXT NOT NULL REFERENCES im_outbox(id) ON DELETE CASCADE,
      attempt_no INTEGER NOT NULL CHECK(attempt_no > 0),
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      outcome TEXT NOT NULL CHECK(outcome IN ('sending','sent','retry','failed','cancelled','rejected','lease_lost')),
      error_code TEXT,
      UNIQUE(outbox_id, attempt_no)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS im_delivery_attempts_outbox_idx
      ON im_delivery_attempts(outbox_id, attempt_no DESC);
  `);
}

function readWorkerConfig(env = process.env) {
  const enabled = env.IM_OUTBOX_WORKER_ENABLED === 'true';
  if (!enabled) return { enabled: false, providers: new Map(), pollMs: 0 };
  let parsed;
  try { parsed = JSON.parse(env.IM_OUTBOX_PROVIDERS || ''); } catch { parsed = null; }
  const providers = normalizeProviders(parsed);
  if (!providers) return { enabled: false, invalid: true, providers: new Map(), pollMs: 0 };
  return {
    enabled: true,
    providers,
    pollMs: positiveInt(Number(env.IM_OUTBOX_POLL_MS), 2000, 250, 60000),
  };
}

function cleanErrorCode(value, fallback = 'delivery_failed') {
  return typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value) ? value : fallback;
}

function seconds(options) {
  const value = typeof options.now === 'function' ? options.now() : options.now;
  if (value === undefined) return Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid clock');
  return value;
}

function recoverExpiredLeases(db, now) {
  return db.transaction(() => {
    const rows = db.prepare(`SELECT id,lease_owner FROM im_outbox
      WHERE status='sending' AND lease_until IS NOT NULL AND lease_until<=?`).all(now);
    for (const row of rows) {
      const last = db.prepare('SELECT max(attempt_no) AS n FROM im_delivery_attempts WHERE outbox_id=?').get(row.id);
      db.prepare(`UPDATE im_outbox SET status='failed',last_error_code='lease_expired',
        lease_owner=NULL,lease_until=NULL,completed_at=?,updated_at=?
        WHERE id=? AND status='sending' AND lease_owner IS ?`).run(now, now, row.id, row.lease_owner);
      if (last?.n) db.prepare(`UPDATE im_delivery_attempts SET finished_at=?,outcome='failed',error_code='lease_expired'
        WHERE outbox_id=? AND attempt_no=? AND outcome='sending'`).run(now, row.id, last.n);
    }
    return rows.length;
  }).immediate();
}

function claimOne(db, owner, providers, now, targetAllowlist) {
  return db.transaction(() => {
    for (;;) {
      const row = db.prepare(`SELECT o.id,o.user_id,o.platform,o.payload,o.idempotency_key,o.attempts,
        o.max_attempts,o.created_at,t.external_id,t.active
        FROM im_outbox o JOIN im_targets t ON t.id=o.target_id
        WHERE o.status='queued' AND o.next_attempt_at<=?
        ORDER BY o.created_at,o.id LIMIT 1`).get(now);
      if (!row) return null;
      const provider = providers.get(row.platform) || null;
      if (!row.active) {
        db.prepare(`UPDATE im_outbox SET status='cancelled',last_error_code='target_revoked',
          completed_at=?,updated_at=? WHERE id=? AND status='queued'`).run(now, now, row.id);
        return { terminal: 'cancelled' };
      }
      if (!targetAllowed(targetAllowlist, row.user_id, row.platform, row.external_id)) {
        db.prepare(`UPDATE im_outbox SET status='failed',last_error_code='target_not_allowed',
          completed_at=?,updated_at=? WHERE id=? AND status='queued'`).run(now, now, row.id);
        db.prepare(`INSERT INTO im_delivery_attempts(outbox_id,attempt_no,started_at,finished_at,outcome,error_code)
          VALUES (?,?,?,?, 'rejected','target_not_allowed')`)
          .run(row.id, Math.max(1, row.attempts + 1), now, now);
        return { terminal: 'rejected' };
      }
      if (!provider) {
        db.prepare(`UPDATE im_outbox SET status='failed',last_error_code='provider_not_configured',
          completed_at=?,updated_at=? WHERE id=? AND status='queued'`).run(now, now, row.id);
        db.prepare(`INSERT INTO im_delivery_attempts(outbox_id,attempt_no,started_at,finished_at,outcome,error_code)
          VALUES (?,?,?,?, 'rejected','provider_not_configured')`)
          .run(row.id, Math.max(1, row.attempts + 1), now, now);
        return { terminal: 'rejected' };
      }
      const attempts = row.attempts + 1;
      const changed = db.prepare(`UPDATE im_outbox SET status='sending',attempts=?,
        lease_owner=?,lease_until=?,last_attempt_at=?,updated_at=?
        WHERE id=? AND status='queued'`).run(attempts, owner, now + provider.leaseSeconds, now, now, row.id).changes;
      if (changed !== 1) continue;
      db.prepare(`INSERT INTO im_delivery_attempts(outbox_id,attempt_no,started_at,outcome)
        VALUES (?,?,?,'sending')`).run(row.id, attempts, now);
      return { ...row, attempts, provider };
    }
  }).immediate();
}

function nextDelay(provider, attempt) {
  const exponent = Math.max(0, Math.min(20, attempt - 1));
  return Math.min(provider.maxDelaySeconds, provider.baseDelaySeconds * (2 ** exponent));
}

async function runOnce(db, options) {
  ensureWorkerSchema(db);
  const providers = normalizeProviders(Object.fromEntries(options.providers instanceof Map
    ? options.providers : Object.entries(options.providers || {})));
  if (!providers) throw new Error('Invalid providers');
  if (!options.transport || typeof options.transport.send !== 'function') throw new Error('Transport required');
  const owner = safeProviderId(options.owner) || crypto.randomUUID();
  const maxItems = positiveInt(options.maxItems, 20, 1, MAX_BATCH);
  const now = seconds(options);
  const summary = {
    expired: recoverExpiredLeases(db, now),
    claimed: 0, sent: 0, retried: 0, failed: 0, cancelled: 0,
  };
  for (let i = 0; i < maxItems; i += 1) {
    const claim = claimOne(db, owner, providers, now, options.targetAllowlist);
    if (!claim) break;
    if (claim.terminal === 'cancelled') {
      summary.cancelled += 1;
      continue;
    }
    if (claim.terminal === 'rejected') {
      summary.failed += 1;
      continue;
    }
    const job = claim;
    summary.claimed += 1;
    let result;
    try {
      result = await options.transport.send({
        provider: job.provider.id,
        platform: job.platform,
        targetExternalId: job.external_id,
        payload: job.payload,
        idempotencyKey: job.idempotency_key,
        outboxId: job.id,
        attempt: job.attempts,
      });
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        result = { ok: false, retryable: false, notDelivered: false, code: 'uncertain_outcome' };
      }
    } catch {
      result = { ok: false, retryable: false, notDelivered: false, code: 'uncertain_outcome' };
    }
    const leaseActive = db.prepare("SELECT (status='sending' AND lease_owner=?) AS active FROM im_outbox WHERE id=?")
      .get(owner, job.id)?.active === 1;
    if (!leaseActive) {
      db.prepare(`UPDATE im_delivery_attempts SET finished_at=?,outcome='lease_lost',error_code='lease_lost'
        WHERE outbox_id=? AND attempt_no=? AND outcome='sending'`).run(now, job.id, job.attempts);
      continue;
    }
    if (result.ok === true) {
      db.prepare(`UPDATE im_outbox SET status='sent',last_error_code=NULL,
        lease_owner=NULL,lease_until=NULL,completed_at=?,updated_at=? WHERE id=? AND lease_owner=?`)
        .run(now, now, job.id, owner);
      db.prepare(`UPDATE im_delivery_attempts SET finished_at=?,outcome='sent',error_code=NULL
        WHERE outbox_id=? AND attempt_no=?`).run(now, job.id, job.attempts);
      summary.sent += 1;
      continue;
    }
    const code = cleanErrorCode(result.code, result.notDelivered === true && result.retryable === true
      ? 'delivery_retryable' : 'uncertain_outcome');
    const maxAttempts = Math.min(job.max_attempts, job.provider.maxAttempts);
    if (result.retryable === true && result.notDelivered === true && job.attempts < maxAttempts) {
      const delay = nextDelay(job.provider, job.attempts);
      db.prepare(`UPDATE im_outbox SET status='queued',last_error_code=?,next_attempt_at=?,
        lease_owner=NULL,lease_until=NULL,updated_at=? WHERE id=? AND lease_owner=?`)
        .run(code, now + delay, now, job.id, owner);
      db.prepare(`UPDATE im_delivery_attempts SET finished_at=?,outcome='retry',error_code=?
        WHERE outbox_id=? AND attempt_no=?`).run(now, code, job.id, job.attempts);
      summary.retried += 1;
    } else {
      const finalCode = result.retryable === true && result.notDelivered === true && job.attempts >= maxAttempts
        ? 'max_attempts' : code;
      db.prepare(`UPDATE im_outbox SET status='failed',last_error_code=?,
        lease_owner=NULL,lease_until=NULL,completed_at=?,updated_at=? WHERE id=? AND lease_owner=?`)
        .run(finalCode, now, now, job.id, owner);
      db.prepare(`UPDATE im_delivery_attempts SET finished_at=?,outcome='failed',error_code=?
        WHERE outbox_id=? AND attempt_no=?`).run(now, finalCode, job.id, job.attempts);
      summary.failed += 1;
    }
  }
  return summary;
}

function createOutboxWorker({ db, env = process.env, transport, owner }) {
  const config = readWorkerConfig(env);
  if (!config.enabled) {
    return { enabled: false, invalid: Boolean(config.invalid), async runOnce() { return { enabled: false, claimed: 0 }; } };
  }
  if (!transport || typeof transport.send !== 'function') throw new Error('Transport required');
  return {
    enabled: true,
    pollMs: config.pollMs,
    runOnce(options = {}) {
      return runOnce(db, {
        transport,
        providers: config.providers,
        owner,
        targetAllowlist: readTargetAllowlist(env),
        ...options,
      });
    },
  };
}

module.exports = {
  ensureWorkerSchema, readWorkerConfig, normalizeProviders,
  recoverExpiredLeases, runOnce, createOutboxWorker,
};
