'use strict';

// A server-side grant overlays the personal subscription. Never rewrite a user's
// purchased plan or personal credits when an administrator toggles access.
function initTokenPlan(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS token_plan_policy (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      mode TEXT NOT NULL CHECK(mode IN ('highest','fixed','personal')),
      plan_id TEXT, revision INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO token_plan_policy VALUES (1,'highest',NULL,1);
    CREATE TABLE IF NOT EXISTS token_plan_usage (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      period TEXT NOT NULL, used INTEGER NOT NULL CHECK(used>=0),
      PRIMARY KEY(user_id,period)
    );
    CREATE TABLE IF NOT EXISTS token_plan_changes (
      revision INTEGER PRIMARY KEY, actor TEXT NOT NULL, mode TEXT NOT NULL,
      plan_id TEXT, changed_at INTEGER NOT NULL
    );
  `);
}

function policy(db) {
  const row = db.prepare('SELECT mode, plan_id AS planId, revision FROM token_plan_policy WHERE singleton=1').get();
  if (!row) throw new Error('Missing Token Plan policy');
  const plan = row.mode === 'highest'
    ? db.prepare('SELECT * FROM plans WHERE is_active=1 ORDER BY sort_order DESC, quota_monthly DESC, id LIMIT 1').get()
    : row.mode === 'fixed' ? db.prepare('SELECT * FROM plans WHERE id=? AND is_active=1').get(row.planId) : null;
  if (row.mode !== 'personal' && !plan) return { ...row, unavailable: true, plan: null };
  return { ...row, unavailable: false, plan };
}

function describe(db) {
  const { mode, revision, plan, unavailable } = policy(db);
  return { mode, revision, unavailable, paymentConfigured: false,
    plan: plan ? { id: plan.id, name: plan.name, quotaMonthly: plan.quota_monthly,
      maxContextTokens: plan.max_context_tokens } : null };
}

function updatePolicy(db, actor, input) {
  return db.transaction(() => {
    const { mode, planId, revision } = input || {};
    if (!['highest','fixed','personal'].includes(mode) || !Number.isSafeInteger(revision)
      || (mode === 'fixed' && (typeof planId !== 'string' || !planId))) return null;
    const before = policy(db);
    if (revision !== before.revision) return false;
    const target = mode === 'fixed' ? planId : null;
    if (mode === 'fixed' && !db.prepare('SELECT 1 FROM plans WHERE id=? AND is_active=1').get(target)) return null;
    db.prepare('UPDATE token_plan_policy SET mode=?, plan_id=?, revision=revision+1 WHERE singleton=1').run(mode, target);
    const next = describe(db);
    db.prepare('INSERT INTO token_plan_changes VALUES (?,?,?,?,?)')
      .run(next.revision, actor, mode, next.plan?.id || null, Math.floor(Date.now()/1000));
    return next;
  }).immediate();
}

function effectiveUser(db, user) {
  if (!user || !user.is_active) return null;
  const { plan, unavailable } = policy(db);
  // Keep account and administration endpoints reachable while no grant exists.
  // An unavailable grant cannot fall through to an unrestricted personal account.
  if (unavailable) return { ...user, plan_id:null, quota_remaining:0, quota_total:0, planUnavailable:true };
  if (!plan) return user;
  const period = new Date().toISOString().slice(0,7);
  const used = db.prepare('SELECT used FROM token_plan_usage WHERE user_id=? AND period=?').get(user.id, period)?.used || 0;
  const limit = plan.quota_monthly;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid plan quota');
  return { ...user, plan_id: plan.id, quota_total: limit, quota_remaining: Math.max(0,limit-used),
    grant: { period, limit } };
}

function findUser(db, id) {
  return effectiveUser(db, db.prepare('SELECT * FROM users WHERE id=?').get(id));
}

// Pin the grant at request admission so an in-flight response can never debit
// the personal balance if the policy changes while the upstream is running.
function chargeGrant(db, userId, tokens, { period, limit }) {
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('Invalid usage');
  return db.transaction(() => {
    const used = db.prepare('SELECT used FROM token_plan_usage WHERE user_id=? AND period=?').get(userId,period)?.used || 0;
    const amount = Math.min(tokens, Math.max(0, limit-used));
    db.prepare(`INSERT INTO token_plan_usage(user_id,period,used) VALUES (?,?,?)
      ON CONFLICT(user_id,period) DO UPDATE SET used=used+excluded.used`).run(userId,period,amount);
    return amount;
  }).immediate();
}

function modelAccess(db,user) {
  if (user.planUnavailable) return [];
  if (!user.plan_id) return ['*']; // legacy personal accounts without a plan
  const p=db.prepare('SELECT model_access FROM plans WHERE id=? AND is_active=1').get(user.plan_id);
  if (!p) return [];
  try {
    const ids=JSON.parse(p.model_access);
    if (!Array.isArray(ids) || !ids.every(id=>typeof id==='string' && id.trim())) return [];
    return !user.grant && !ids.length ? ['*'] : ids;
  } catch { return []; }
}

module.exports = {initTokenPlan,policy,describe,updatePolicy,effectiveUser,findUser,chargeGrant,modelAccess};
