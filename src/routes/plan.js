'use strict';

const express = require('express');
const tokenPlan = require('../services/tokenPlan');
const { v4: uuidv4 } = require('uuid');
const { getDb } = require('../db/database');
const { authMiddleware } = require('../middleware/auth');

const router = express.Router();

router.get('/policy', (_req, res) => {
  res.set('Cache-Control','no-store').json({ code: 0, data: tokenPlan.describe(getDb()) });
});

router.get('/', (req, res) => {
  const db = getDb();
  const plans = db.prepare('SELECT * FROM plans WHERE is_active = 1 ORDER BY sort_order').all();
  res.json({ code: 0, data: plans.map(p => ({
    ...p,
    features: JSON.parse(p.features || '{}'),
    modelAccess: JSON.parse(p.model_access || '[]'),
  })) });
});

router.get('/my-subscription', authMiddleware, (req, res) => {
  const db = getDb();
  res.set('Cache-Control','no-store');
  const access = tokenPlan.findUser(db,req.user.sub);
  if (!access) return res.status(403).json({error:'Account inactive'});
  if (access.planUnavailable) return res.status(503).json({error:'Token Plan unavailable'});
  if (access.grant) {
    const plan = db.prepare('SELECT * FROM plans WHERE id=?').get(access.plan_id);
    return res.json({active:true, planId:plan.id, planName:plan.name, source:'grant',
      features:JSON.parse(plan.features), modelAccess:tokenPlan.modelAccess(db,access),
      quotaMonthly:plan.quota_monthly, expiresAt:null, paymentConfigured:false});
  }
  const sub = db.prepare(`
    SELECT s.*, p.name as plan_name, p.features, p.model_access, p.quota_monthly
    FROM subscriptions s
    LEFT JOIN plans p ON s.plan_id = p.id
    WHERE s.user_id = ? AND s.status = 'active'
    ORDER BY s.created_at DESC LIMIT 1
  `).get(req.user.sub);

  if (!sub) {
    const user = db.prepare('SELECT plan_id FROM users WHERE id = ?').get(req.user.sub);
    const plan = user?.plan_id ? db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(user.plan_id) : null;
    if (!plan) return res.json({ active: false, planName: 'Free', paymentConfigured: false });
    return res.json({
      active: true,
      planId: plan.id,
      planName: plan.name,
      features: JSON.parse(plan.features || '{}'),
      modelAccess: JSON.parse(plan.model_access || '[]'),
      quotaMonthly: plan.quota_monthly,
      expiresAt: null,
      paymentConfigured: false,
    });
  }

  if (!sub.plan_name) {
    return res.json({
      active: true,
      id: sub.id,
      planName: 'Unknown Plan',
      features: {},
      modelAccess: [],
      quotaMonthly: 0,
      startedAt: sub.started_at,
      expiresAt: sub.expires_at,
    });
  }

  res.json({
    active: true,
    id: sub.id,
    planName: sub.plan_name,
    features: JSON.parse(sub.features || '{}'),
    modelAccess: JSON.parse(sub.model_access || '[]'),
    quotaMonthly: sub.quota_monthly,
    startedAt: sub.started_at,
    expiresAt: sub.expires_at,
    paymentConfigured: false,
  });
});

router.get('/:id', (req, res) => {
  const db = getDb();
  const plan = db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(req.params.id);
  if (!plan) return res.status(404).json({ error: 'Plan not found' });
  res.json({ ...plan, features: JSON.parse(plan.features || '{}'), modelAccess: JSON.parse(plan.model_access || '[]') });
});

router.post('/subscribe', authMiddleware, (req, res) => {
  const { planId } = req.body;
  if (!planId) return res.status(400).json({ error: 'planId required' });

  const db = getDb();
  const plan = db.prepare('SELECT * FROM plans WHERE id = ? AND is_active = 1').get(planId);
  if (!plan) return res.status(404).json({ error: 'Plan not found' });

  if (plan.price_monthly > 0 || plan.price_yearly > 0) {
    return res.status(503).json({ error: 'Paid plan checkout is not configured. Contact the administrator.' });
  }

  if (tokenPlan.policy(db).mode !== 'personal') {
    return res.status(409).json({ error: 'Global Token Plan active. Personal subscription unchanged.' });
  }
  const existing = db.prepare('SELECT * FROM subscriptions WHERE user_id = ? AND status = ?').get(req.user.sub, 'active');
  if (existing) {
    db.prepare('UPDATE subscriptions SET status = ?, cancelled_at = ? WHERE id = ?')
      .run('canceled', Math.floor(Date.now() / 1000), existing.id);
  }

  const subId = uuidv4();
  const expiresAt = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  db.prepare(`INSERT INTO subscriptions (id, user_id, plan_id, status, expires_at) VALUES (?, ?, ?, 'active', ?)`)
    .run(subId, req.user.sub, planId, expiresAt);

  db.prepare('UPDATE users SET plan_id = ?, quota_remaining = ?, quota_total = ?, updated_at = ? WHERE id = ?')
    .run(planId, plan.quota_monthly, plan.quota_monthly, Math.floor(Date.now() / 1000), req.user.sub);

  res.json({ success: true, subscriptionId: subId, expiresAt });
});

module.exports = router;
