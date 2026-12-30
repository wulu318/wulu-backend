'use strict';

const { ensureWorkerSchema, readWorkerConfig } = require('./imOutboxWorker');

const STATUSES = ['queued', 'sending', 'sent', 'failed', 'cancelled'];

function safeNow(value) {
  if (value === undefined) return Math.floor(Date.now() / 1000);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function ensureOpsSchema(db) {
  ensureWorkerSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS im_admin_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      outbox_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('cancel')),
      result TEXT NOT NULL CHECK(result IN ('cancelled','already_cancelled')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS im_admin_audit_created_idx
      ON im_admin_audit(created_at DESC, id DESC);
  `);
}

function summarizeConfig(env) {
  const config = readWorkerConfig(env);
  const providers = [];
  if (config.enabled && !config.invalid) {
    for (const [platform, value] of [...config.providers.entries()].sort()) {
      providers.push({
        platform,
        providerId: value.id,
        maxAttempts: value.maxAttempts,
        leaseSeconds: value.leaseSeconds,
        baseDelaySeconds: value.baseDelaySeconds,
        maxDelaySeconds: value.maxDelaySeconds,
      });
    }
  }
  return {
    enabled: Boolean(config.enabled),
    invalid: Boolean(config.invalid),
    pollMs: config.enabled && !config.invalid ? config.pollMs : 0,
    providers,
  };
}

function status(db, env = process.env, now = undefined) {
  const at = safeNow(now);
  if (at === null) throw new Error('Invalid clock');
  ensureOpsSchema(db);
  const counts = Object.fromEntries(STATUSES.map((name) => [name, 0]));
  const rows = db.prepare(`SELECT status,count(*) AS n FROM im_outbox
    GROUP BY status ORDER BY status`).all();
  for (const row of rows) {
    if (STATUSES.includes(row.status) && Number.isSafeInteger(row.n) && row.n >= 0) {
      counts[row.status] = row.n;
    }
  }
  const delayed = db.prepare(`SELECT count(*) AS n FROM im_outbox
    WHERE status='queued' AND next_attempt_at>?`).get(at).n;
  const expiredLeases = db.prepare(`SELECT count(*) AS n FROM im_outbox
    WHERE status='sending' AND lease_until IS NOT NULL AND lease_until<=?`).get(at).n;
  const recentActions = db.prepare(`SELECT id,outbox_id,action,result,created_at
    FROM im_admin_audit ORDER BY created_at DESC,id DESC LIMIT 20`).all()
    .map((row) => ({
      id: row.id,
      outboxId: row.outbox_id,
      action: row.action,
      result: row.result,
      createdAt: row.created_at,
    }));
  return {
    worker: summarizeConfig(env),
    counts,
    derived: {
      delayedRetries: delayed,
      expiredLeases,
      terminalFailures: counts.failed,
    },
    recentActions,
  };
}

function cancelOutbox(db, id, actor, confirmation, now = undefined) {
  if (confirmation !== true) return { ok: false, status: 400, code: 'confirmation_required' };
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)
    || typeof actor !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(actor)) {
    return { ok: false, status: 400, code: 'invalid_cancel_request' };
  }
  const at = safeNow(now);
  if (at === null) return { ok: false, status: 400, code: 'invalid_clock' };
  ensureOpsSchema(db);
  return db.transaction(() => {
    const row = db.prepare('SELECT status FROM im_outbox WHERE id=?').get(id);
    if (!row) return { ok: false, status: 404, code: 'outbox_not_found' };
    if (row.status === 'cancelled') {
      return { ok: true, alreadyCancelled: true, status: 'cancelled' };
    }
    if (row.status !== 'queued') {
      return { ok: false, status: 409, code: 'not_cancellable', currentStatus: row.status };
    }
    const changed = db.prepare(`UPDATE im_outbox SET status='cancelled',last_error_code='admin_cancelled',
      lease_owner=NULL,lease_until=NULL,completed_at=?,updated_at=?
      WHERE id=? AND status='queued'`).run(at, at, id).changes;
    if (changed !== 1) return { ok: false, status: 409, code: 'not_cancellable' };
    db.prepare(`INSERT INTO im_admin_audit(actor,outbox_id,action,result,created_at)
      VALUES (?,?,?,'cancelled',?)`).run(actor, id, 'cancel', at);
    return { ok: true, alreadyCancelled: false, status: 'cancelled' };
  }).immediate();
}

module.exports = { ensureOpsSchema, summarizeConfig, status, cancelOutbox };
