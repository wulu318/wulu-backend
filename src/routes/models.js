'use strict';

// Model catalog for the desktop client.
// The catalog is admin-editable through system_config (MODEL_CATALOG) so the client
// never depends on a hard-coded list. When it is empty we derive it from the plans'
// model_access so a fresh install still shows something usable.
const express = require('express');
const tokenPlan = require('../services/tokenPlan');
const modelCatalog = require('../services/modelCatalog');
const { getDb } = require('../db/database');
const { authMiddleware } = require('../middleware/auth');

const router = express.Router();

router.get('/pricing-catalog', (_req, res) => {
  const state = modelCatalog.catalogState(getDb());
  res.set('Cache-Control','no-store').json({
    code: 0,
    data: state.catalog,
    catalogSource: state.source,
    degraded: state.degraded,
  });
});

router.get('/available', authMiddleware, (req, res) => {
  const db = getDb();
  res.set('Cache-Control','private, no-store');
  const user = tokenPlan.findUser(db, req.user.sub);
  if (!user) return res.status(403).json({error:'Account inactive'});
  const allowed = tokenPlan.modelAccess(db, user);
  const state = modelCatalog.catalogState(db);
  const data = state.catalog.textModels.filter(model =>
    allowed.includes('*') || allowed.includes(model.modelId));
  res.json({
    code: 0,
    data,
    catalogSource: state.source,
    degraded: state.degraded,
    entitlementSource: user.grant ? 'wulu-token-plan' : 'personal-plan',
    ...(req.user.nativeDigest ? { accountId: user.id } : {}),
  });
});

module.exports = router;
