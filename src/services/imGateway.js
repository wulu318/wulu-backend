'use strict';

const crypto = require('node:crypto');

const PLATFORMS = new Set([
  'telegram', 'feishu', 'lark', 'dingtalk', 'discord',
  'wecom', 'wechat', 'qq', 'slack',
]);
const MAX_TEXT = 4096;
const TIMESTAMP_SKEW_SEC = 300;
const RECEIPT_RETENTION_SEC = 900;

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS im_targets (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      external_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_id, platform, external_id)
    );
    CREATE TABLE IF NOT EXISTS im_inbound (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      event_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      text TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','acked')),
      UNIQUE(user_id, channel_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS im_inbound_user_idx ON im_inbound(user_id, id);
    CREATE TABLE IF NOT EXISTS im_outbox (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES im_targets(id) ON DELETE RESTRICT,
      platform TEXT NOT NULL,
      payload TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sending','sent','failed','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      last_error_code TEXT,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_until INTEGER,
      last_attempt_at INTEGER,
      completed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(user_id, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS im_outbox_queue_idx ON im_outbox(status, created_at);
    CREATE TABLE IF NOT EXISTS im_webhook_receipts (
      channel_id TEXT NOT NULL,
      nonce TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      PRIMARY KEY(channel_id, nonce)
    );
  `);
}

function clean(value, max = 128) {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= max
    && !/[\u0000-\u001f\u007f]/.test(value)
    ? value.trim() : null;
}

function readChannels(env = process.env) {
  if (!env.IM_CHANNEL_SECRETS) return null;
  let raw;
  try { raw = JSON.parse(env.IM_CHANNEL_SECRETS); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > 64) return null;
  const channels = new Map();
  for (const [id, value] of entries) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const platform = clean(value.platform, 32)?.toLowerCase();
    const userId = clean(value.userId, 128);
    const secret = typeof value.secret === 'string' && value.secret.length >= 32 && value.secret.length <= 512
      ? value.secret : null;
    const senders = value.senders;
    if (!PLATFORMS.has(platform) || !userId || !secret || !Array.isArray(senders)
      || senders.length === 0 || senders.length > 256) return null;
    const allowed = new Set();
    for (const sender of senders) {
      const idValue = clean(sender, 128);
      if (!idValue) return null;
      allowed.add(idValue);
    }
    channels.set(id, { platform, userId, secret, senders: allowed });
  }
  return channels;
}

function readTargetAllowlist(env = process.env) {
  if (typeof env.IM_TARGET_ALLOWLIST !== 'string' || env.IM_TARGET_ALLOWLIST.length > 256 * 1024) {
    return null;
  }
  let raw;
  try { raw = JSON.parse(env.IM_TARGET_ALLOWLIST); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const users = Object.entries(raw);
  if (users.length === 0 || users.length > 256) return null;
  const result = new Map();
  for (const [userId, platforms] of users) {
    if (!clean(userId, 128) || !platforms || typeof platforms !== 'object' || Array.isArray(platforms)) {
      return null;
    }
    const perPlatform = new Map();
    for (const [platformKey, targets] of Object.entries(platforms)) {
      const platform = platformKey.toLowerCase();
      if (!PLATFORMS.has(platform) || !Array.isArray(targets)
        || targets.length === 0 || targets.length > 512) return null;
      const allowed = new Set();
      for (const target of targets) {
        const id = clean(target, 256);
        if (!id) return null;
        allowed.add(id);
      }
      perPlatform.set(platform, allowed);
    }
    if (perPlatform.size === 0) return null;
    result.set(userId, perPlatform);
  }
  return result;
}

function targetAllowed(allowlist, userId, platform, externalId) {
  if (allowlist === undefined) return true;
  if (!allowlist || typeof allowlist.get !== 'function') return false;
  return allowlist.get(userId)?.get(platform)?.has(externalId) === true;
}

function verifyWebhook({ channelId, platform, timestamp, nonce, signature, rawBody, channels, now }) {
  if (!channels) return { ok: false, status: 503, code: 'im_not_configured' };
  const channel = channels.get(channelId);
  if (!channel || channel.platform !== platform) return { ok: false, status: 403, code: 'channel_rejected' };
  if (!/^[a-f0-9]{64}$/.test(signature || '') || !/^[a-zA-Z0-9_-]{8,128}$/.test(nonce || '')
    || !/^[0-9]{10}$/.test(timestamp || '')) return { ok: false, status: 401, code: 'signature_invalid' };
  if (Math.abs(now - Number(timestamp)) > TIMESTAMP_SKEW_SEC) {
    return { ok: false, status: 403, code: 'timestamp_rejected' };
  }
  const expected = crypto.createHmac('sha256', channel.secret)
    .update(`${platform}.${channelId}.${timestamp}.${nonce}.`)
    .update(rawBody).digest();
  const actual = Buffer.from(signature, 'hex');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    return { ok: false, status: 401, code: 'signature_invalid' };
  }
  return { ok: true, channel };
}

function acceptInbound(db, input) {
  ensureSchema(db);
  const now = Math.floor(Date.now() / 1000);
  const parsed = JSON.parse(input.rawBody.toString('utf8'));
  const eventId = clean(parsed.eventId, 128);
  const senderId = clean(parsed.senderId, 128);
  const text = typeof parsed.text === 'string' && parsed.text.trim() && parsed.text.length <= MAX_TEXT
    && !parsed.text.includes('\0') ? parsed.text : null;
  if (!eventId || !senderId || !text || !input.channel.senders.has(senderId)) {
    return { ok: false, status: 403, code: 'message_rejected' };
  }
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM im_webhook_receipts WHERE received_at<?').run(now - RECEIPT_RETENTION_SEC);
    try {
      db.prepare('INSERT INTO im_webhook_receipts(channel_id,nonce,received_at) VALUES (?,?,?)')
        .run(input.channelId, input.nonce, now);
    } catch (error) {
      if (String(error.code).startsWith('SQLITE_CONSTRAINT')) return { replay: true };
      throw error;
    }
    const id = crypto.randomUUID();
    try {
      db.prepare(`INSERT INTO im_inbound(id,user_id,channel_id,platform,event_id,sender_id,text,received_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(id, input.channel.userId, input.channelId,
        input.channel.platform, eventId, senderId, text, now);
    } catch (error) {
      if (String(error.code).startsWith('SQLITE_CONSTRAINT')) return { duplicateEvent: true };
      throw error;
    }
    return { id };
  }).immediate();
  if (tx.replay || tx.duplicateEvent) return { ok: false, status: 409, code: 'duplicate_event' };
  return { ok: true, id: tx.id };
}

function createTarget(db, userId, input, now = Math.floor(Date.now() / 1000)) {
  ensureSchema(db);
  const platform = clean(input?.platform, 32)?.toLowerCase();
  const externalId = clean(input?.externalId, 256);
  const label = typeof input?.label === 'string' ? input.label.trim().slice(0, 80) : '';
  if (!PLATFORMS.has(platform) || !externalId) return null;
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO im_targets(id,user_id,platform,external_id,label,active,created_at,updated_at)
    VALUES (?,?,?,?,?,1,?,?) ON CONFLICT(user_id,platform,external_id) DO UPDATE SET
      label=excluded.label,active=1,updated_at=excluded.updated_at`)
    .run(id, userId, platform, externalId, label, now, now);
  return db.prepare('SELECT id,platform,external_id,label,active,created_at,updated_at FROM im_targets WHERE user_id=? AND platform=? AND external_id=?')
    .get(userId, platform, externalId);
}

function revokeTarget(db, userId, id, now = Math.floor(Date.now() / 1000)) {
  ensureSchema(db);
  return db.prepare('UPDATE im_targets SET active=0,updated_at=? WHERE id=? AND user_id=? AND active=1')
    .run(now, id, userId).changes === 1;
}

function queueOutbound(db, userId, input, now = Math.floor(Date.now() / 1000), allowlist = undefined) {
  ensureSchema(db);
  const targetId = clean(input?.targetId, 64);
  const key = clean(input?.idempotencyKey, 128);
  const text = typeof input?.text === 'string' && input.text.trim() && input.text.length <= MAX_TEXT
    && !input.text.includes('\0') ? input.text : null;
  if (!targetId || !key || !text) return { ok: false, status: 400, code: 'invalid_message' };
  return db.transaction(() => {
    const target = db.prepare('SELECT id,platform,external_id FROM im_targets WHERE id=? AND user_id=? AND active=1')
      .get(targetId, userId);
    if (!target) return { ok: false, status: 404, code: 'target_not_found' };
    if (!targetAllowed(allowlist, userId, target.platform, target.external_id)) {
      return { ok: false, status: 403, code: 'target_not_allowed' };
    }
    const existing = db.prepare('SELECT id,status FROM im_outbox WHERE user_id=? AND idempotency_key=?')
      .get(userId, key);
    if (existing) return { ok: true, id: existing.id, duplicate: true, status: existing.status };
    const id = crypto.randomUUID();
    db.prepare(`INSERT INTO im_outbox(id,user_id,target_id,platform,payload,idempotency_key,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,'queued',?,?)`).run(id, userId, targetId, target.platform, text, key, now, now);
    return { ok: true, id, duplicate: false, status: 'queued' };
  }).immediate();
}

function listInbound(db, userId, after = 0, limit = 50) {
  ensureSchema(db);
  const safeAfter = Number.isSafeInteger(after) && after >= 0 ? after : 0;
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 && limit <= 100 ? limit : 50;
  return db.prepare(`SELECT id,platform,event_id,sender_id,text,received_at,status
    FROM im_inbound WHERE user_id=? AND rowid>? ORDER BY rowid LIMIT ?`).all(userId, safeAfter, safeLimit);
}

function ackInbound(db, userId, id) {
  ensureSchema(db);
  return db.prepare("UPDATE im_inbound SET status='acked' WHERE id=? AND user_id=? AND status='queued'")
    .run(id, userId).changes === 1;
}

function listOutbound(db, userId, limit = 50) {
  ensureSchema(db);
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 && limit <= 100 ? limit : 50;
  return db.prepare(`SELECT id,platform,target_id,status,attempts,last_error_code,created_at,updated_at
    FROM im_outbox WHERE user_id=? ORDER BY created_at DESC LIMIT ?`).all(userId, safeLimit);
}

function createImRouter(env = process.env) {
  const express = require('express');
  const rateLimit = require('express-rate-limit');
  const { authMiddleware } = require('../middleware/auth');
  const { getDb } = require('../db/database');
  const router = express.Router();
  const targetAllowlist = readTargetAllowlist(env);
  const inboundLimit = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false });
  router.post('/inbound', inboundLimit, express.raw({ type: 'application/json', limit: '64kb' }), (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = verifyWebhook({
      channelId: req.get('x-wulu-channel') || '',
      platform: (req.get('x-wulu-platform') || '').toLowerCase(),
      timestamp: req.get('x-wulu-timestamp') || '',
      nonce: req.get('x-wulu-nonce') || '',
      signature: req.get('x-wulu-signature') || '',
      rawBody, channels: readChannels(env), now: Math.floor(Date.now() / 1000),
    });
    if (!result.ok) return res.status(result.status).json({ error: result.code });
    let accepted;
    try { accepted = acceptInbound(getDb(), { ...result, channelId: req.get('x-wulu-channel'), nonce: req.get('x-wulu-nonce'), rawBody }); }
    catch { return res.status(400).json({ error: 'message_rejected' }); }
    if (!accepted.ok) return res.status(accepted.status).json({ error: accepted.code });
    res.status(202).json({ accepted: true, id: accepted.id });
  });
  router.use(express.json({ limit: '64kb' }));
  router.get('/inbound', authMiddleware, (req, res) => {
    res.set('Cache-Control', 'private, no-store').json({ messages: listInbound(getDb(), req.user.sub,
      Number(req.query.after || 0), Number(req.query.limit || 50)) });
  });
  router.post('/inbound/:id/ack', authMiddleware, (req, res) => {
    if (!ackInbound(getDb(), req.user.sub, req.params.id)) return res.status(404).json({ error: 'message_not_found' });
    res.json({ acknowledged: true });
  });
  router.post('/targets', authMiddleware, (req, res) => {
    const platform = typeof req.body?.platform === 'string' ? req.body.platform.trim().toLowerCase() : '';
    const externalId = typeof req.body?.externalId === 'string' ? req.body.externalId.trim() : '';
    if (!targetAllowlist) return res.status(503).json({ error: 'im_targets_not_configured' });
    if (!targetAllowed(targetAllowlist, req.user.sub, platform, externalId)) {
      return res.status(403).json({ error: 'target_not_allowed' });
    }
    const target = createTarget(getDb(), req.user.sub, req.body);
    if (!target) return res.status(400).json({ error: 'invalid_target' });
    res.json({ target });
  });
  router.delete('/targets/:id', authMiddleware, (req, res) => {
    if (!revokeTarget(getDb(), req.user.sub, req.params.id)) return res.status(404).json({ error: 'target_not_found' });
    res.json({ revoked: true });
  });
  router.post('/outbox', authMiddleware, (req, res) => {
    const result = queueOutbound(getDb(), req.user.sub, req.body, Math.floor(Date.now() / 1000), targetAllowlist);
    if (!result.ok) return res.status(result.status).json({ error: result.code });
    res.status(result.duplicate ? 200 : 202).json({ id: result.id, status: result.status, duplicate: result.duplicate });
  });
  router.get('/outbox', authMiddleware, (req, res) => {
    res.set('Cache-Control', 'private, no-store').json({ messages: listOutbound(getDb(), req.user.sub,
      Number(req.query.limit || 50)) });
  });
  router.use((err, _req, res, _next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
    res.status(400).json({ error: 'invalid_request' });
  });
  return router;
}

module.exports = {
  ensureSchema, readChannels, verifyWebhook, acceptInbound, createTarget,
  readTargetAllowlist, targetAllowed, revokeTarget, queueOutbound,
  listInbound, ackInbound, listOutbound, createImRouter,
};
