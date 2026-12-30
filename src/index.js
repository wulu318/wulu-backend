'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');

const { initDb } = require('./db/database');
const { assertSecretsConfigured } = require('./config/secrets');
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/user');
const planRoutes = require('./routes/plan');
const modelProxyRoutes = require('./routes/model-proxy');
const memoryRoutes = require('./routes/memory');
const adminRoutes = require('./routes/admin');
const updateRoutes = require('./routes/update');
const skillStoreRoutes = require('./routes/skill-store');
const kitStoreRoutes = require('./routes/kit-store');
const mcpStoreRoutes = require('./routes/mcp-store');
const analyticsRoutes = require('./routes/analytics');
const clientConfigRoutes = require('./routes/client-config');
const verificationRoutes = require('./routes/verification');
const mediaRoutes = require('./routes/media');
const clientBannerRoutes = require('./routes/client-banners');
const modelRoutes = require('./routes/models');
const creditsCampaignRoutes = require('./routes/credits-campaign');
const htmlShareRoutes = require('./routes/html-shares');
const shareDeploymentRoutes = require('./routes/share-deployments');
const sharesPublicRoutes = require('./routes/shares-public');
const downloadRoutes = require('./routes/download');
const { createImRouter } = require('./services/imGateway');
const { createConfiguredOutboxScheduler } = require('./services/imOutboxScheduler');
const { createRustPolicyRuntime } = require('./services/rustPolicyRuntime');

const app = express();
const PORT = parseInt(process.env.PORT || '3001', 10);
const rustPolicyRuntime = createRustPolicyRuntime({
  env: process.env,
  cwd: path.join(__dirname, '..'),
});
let deployedCommit = '';
try { deployedCommit = require('fs').readFileSync(path.join(__dirname, '..', 'REVISION'), 'utf8').trim(); } catch { /* Development checkout */ }
app.set('trust proxy', 'loopback');

// ─── Security Middleware ───────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({
  origin: process.env.CORS_ORIGIN || 'https://ai.005656.xyz',
  credentials: true,
}));
// Raw-body webhook verification must run before the global JSON parser.
app.use('/api/im', createImRouter());
app.use(express.json({ limit: '10mb' }));

// Global rate limit: 100 req/min per IP
app.use(rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
}));

// Auth-specific rate limit: 5 req/min per IP (brute-force protection)
const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts, please try again later.' },
});

// ─── Admin Dashboard ──────────────────────────────────────────────
// SPA routing: serve index.html for hash-based routes under public
app.use(express.static(path.join(__dirname, '..', 'public')));

// ─── Health Check ────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', version: require('../package.json').version, commit: deployedCommit, updateProtocol: 2, timestamp: Date.now() });
});

// ─── API Routes ──────────────────────────────────────────────────
// Disabled by default. When explicitly enabled, only the two fixed public GET
// routes are served by the loopback Rust process; every failure falls through
// to the unchanged Express handlers below.
app.use(rustPolicyRuntime.middleware());
app.use('/api/auth/verification', authLimiter, verificationRoutes);
app.use('/api/auth', (req, res, next) => {
  if (['/login', '/register', '/portal-login', '/portal-register', '/change-password'].includes(req.path)) return authLimiter(req, res, next);
  next();
}, authRoutes);
app.use('/api/user', userRoutes);
app.use('/api/plans', planRoutes);
app.use('/api/v1', modelProxyRoutes);   // /api/v1/chat/completions etc.
app.use('/api/media', mediaRoutes);
app.use('/api/asr', mediaRoutes);
app.use('/api/memory', memoryRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/update', updateRoutes);
app.use('/api/skill-store', skillStoreRoutes);
app.use('/api/kit-store', kitStoreRoutes);
app.use('/api/mcp-store', mcpStoreRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/config', clientConfigRoutes);
app.use('/api/community', require('./routes/community'));
app.use('/api/client-banners', clientBannerRoutes);
app.use('/api/models', modelRoutes);
app.use('/api/credits-reset-campaign', creditsCampaignRoutes);
app.use('/api/html-shares', htmlShareRoutes);
app.use('/api/share-deployments', shareDeploymentRoutes);
app.use('/s', sharesPublicRoutes);
app.use('/api/download', downloadRoutes);

// ─── Error Handler ──────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('[ERROR]', err.message || err);
  const status = err.status || 500;
  res.status(status).json({ error: err.message || 'Internal server error' });
});

// ─── Bootstrap ──────────────────────────────────────────────────
async function main() {
  assertSecretsConfigured();
  const dbPath = rustPolicyRuntime.databasePath;
  const db = await initDb(dbPath);
  rustPolicyRuntime.start().catch(() => {
    console.error('[Rust policy] supervisor unavailable; using Express fallback');
  });
  const outboxScheduler = createConfiguredOutboxScheduler({
    db,
    env: process.env,
    onSummary(summary) {
      if (summary && (summary.sent || summary.failed)) {
        console.log('[WULU Backend] IM outbox cycle', JSON.stringify({
          sent: summary.sent || 0,
          retried: summary.retried || 0,
          failed: summary.failed || 0,
          cancelled: summary.cancelled || 0,
        }));
      }
    },
    onError() {
      console.error('[WULU Backend] IM outbox worker cycle failed');
    },
  });
  if (outboxScheduler.enabled) {
    outboxScheduler.start();
    console.log('[WULU Backend] IM outbox worker enabled');
  }
  const server = app.listen(PORT, () => {
    console.log(`[WULU Backend] Listening on port ${PORT}`);
    console.log(`[WULU Backend] CORS origin: ${process.env.CORS_ORIGIN || 'https://ai.005656.xyz'}`);
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    outboxScheduler.stop();
    await rustPolicyRuntime.stop();
    const deadline = setTimeout(() => process.exit(0), 3_000);
    if (typeof deadline.unref === 'function') deadline.unref();
    server.close(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
