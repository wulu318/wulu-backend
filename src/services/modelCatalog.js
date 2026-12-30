'use strict';

const MAX_MODELS = 256;
const FORBIDDEN_KEYS = new Set([
  'apikey', 'key', 'token', 'secret', 'password',
  'baseurl', 'url', 'endpoint', 'authorization', 'credential', 'credentials',
  'privatekey', 'accesskey', 'cookie', 'clientsecret', 'appsecret',
  'refreshtoken', 'accesstoken', 'signingsecret', 'sessionkey', 'passphrase',
]);
const MEDIA_FIELDS = new Set([
  'modelid', 'id', 'name', 'modelname', 'description', 'provider', 'providerlabel',
  'apiformat', 'supportsimage', 'supportsthinking', 'contextwindow', 'costmultiplier',
  'credits', 'price', 'unit', 'duration', 'resolution', 'enabled', 'displayorder',
]);

const safeLabel = (value, max = 80) => {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .trim()
    .slice(0, max);
};

// `wulu-server` is an OpenClaw routing alias, not a model vendor. Models ending
// in `-YoudaoInner` are fulfilled through NetEase Youdao's internal proxy.
// Keep this attribution out of administrator-editable labels so old or newly
// saved catalog rows cannot present that upstream as WULU's own Token Plan.
const YOUDAO_PROVIDER = 'youdaozhiyun';
const YOUDAO_PROVIDER_LABEL = '网易有道 · Youdao';
const YOUDAO_ALIAS_SUFFIX = /-youdaoinner$/i;
const YOUDAO_PROVIDER_ALIASES = new Set([
  'youdaozhiyun', 'youdaoinner', 'youdao-inner', 'youdao_inner',
]);

const isYoudaoInnerModel = (modelId) => YOUDAO_ALIAS_SUFFIX.test(modelId);

const toTextModel = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const modelId = String(raw.modelId || raw.id || '').trim();
  if (!modelId
    || modelId.length > 128
    || !/^[A-Za-z0-9_./:-]+$/.test(modelId)) return null;
  const rawProvider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const reservedPlaceholder = rawProvider.toLowerCase() === 'unverified';
  const normalizedProvider = reservedPlaceholder
    ? ''
    : rawProvider.toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 40);
  const explicitLabel = safeLabel(raw.providerLabel);
  const youdaoAlias = isYoudaoInnerModel(modelId);
  const knownYoudaoProvider = YOUDAO_PROVIDER_ALIASES.has(normalizedProvider);
  const canonicalYoudao = youdaoAlias || knownYoudaoProvider;
  const provider = canonicalYoudao
    ? YOUDAO_PROVIDER
    : (normalizedProvider || 'unverified');
  const attributed = Boolean(canonicalYoudao || normalizedProvider
    || (explicitLabel && explicitLabel !== '未标注来源'));
  const providerSource = youdaoAlias ? 'server-alias' : attributed ? 'catalog' : 'unverified';
  const providerLabel = canonicalYoudao
    ? YOUDAO_PROVIDER_LABEL
    : (explicitLabel && explicitLabel !== '未标注来源')
      ? explicitLabel
      : (normalizedProvider ? safeLabel(raw.provider) : '') || '未标注来源';
  const apiFormat = safeLabel(raw.apiFormat, 32) || 'openai';
  if (!/^[a-z0-9_-]+$/.test(apiFormat)) return null;
  const model = {
    modelId,
    modelName: safeLabel(raw.modelName) || safeLabel(raw.name) || modelId,
    provider,
    providerLabel,
    providerSource,
    apiFormat,
    supportsImage: Boolean(raw.supportsImage),
    supportsThinking: Boolean(raw.supportsThinking),
    explicitContextCache: Boolean(raw.explicitContextCache),
  };
  if (Number.isFinite(raw.contextWindow) && raw.contextWindow > 0) model.contextWindow = raw.contextWindow;
  if (Number.isFinite(raw.costMultiplier) && raw.costMultiplier > 0) model.costMultiplier = raw.costMultiplier;
  const description = safeLabel(raw.description, 500);
  if (description) model.description = description;
  return model;
};

function assertNoSecrets(value, depth = 0) {
  if (depth > 16) throw new Error('Model catalog nesting is too deep');
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    if (value.length > MAX_MODELS) throw new Error('Model catalog has too many entries');
    for (const item of value) assertNoSecrets(item, depth + 1);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (FORBIDDEN_KEYS.has(normalizedKey)) throw new Error('Model catalog cannot contain credentials or endpoints');
    assertNoSecrets(item, depth + 1);
  }
}

function normalizeMediaModels(value) {
  if (!Array.isArray(value) || value.length > MAX_MODELS) return null;
  const result = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const item = {};
    for (const [key, field] of Object.entries(raw)) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (FORBIDDEN_KEYS.has(normalizedKey) || !MEDIA_FIELDS.has(normalizedKey)) return null;
      if (typeof field === 'string') {
        if (field.length > 500) return null;
        item[key] = safeLabel(field, 500);
      } else if (typeof field === 'number') {
        if (!Number.isFinite(field)) return null;
        item[key] = field;
      } else if (typeof field === 'boolean' || field === null) {
        item[key] = field;
      } else {
        return null;
      }
    }
    result.push(item);
  }
  return result;
}

function normalizeCatalog(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const allowed = new Set(['textModels', 'imageModels', 'videoModels']);
  if (Object.keys(input).some((key) => !allowed.has(key))) return null;
  if (!Array.isArray(input.textModels) || input.textModels.length > MAX_MODELS) return null;
  const imageModels = normalizeMediaModels(input.imageModels === undefined ? [] : input.imageModels);
  const videoModels = normalizeMediaModels(input.videoModels === undefined ? [] : input.videoModels);
  if (!imageModels || !videoModels) return null;
  try {
    assertNoSecrets(input);
  } catch {
    return null;
  }
  const seen = new Set();
  const textModels = [];
  for (const raw of input.textModels) {
    const model = toTextModel(raw);
    if (!model || seen.has(model.modelId)) return null;
    seen.add(model.modelId);
    textModels.push(model);
  }
  if (JSON.stringify({ textModels, imageModels, videoModels }).length > 256 * 1024) return null;
  return { textModels, imageModels, videoModels };
}

function fallbackCatalog(db) {
  const ids = new Set();
  for (const plan of db.prepare('SELECT model_access FROM plans WHERE is_active = 1').all()) {
    try {
      for (const id of JSON.parse(plan.model_access || '[]')) {
        if (typeof id === 'string' && id && id !== '*') ids.add(id);
      }
    } catch {
      // Other valid plans still contribute.
    }
  }
  return {
    textModels: [...ids].map((id) => toTextModel({ modelId: id })).filter(Boolean),
    imageModels: [],
    videoModels: [],
  };
}

function catalogState(db) {
  const row = db.prepare("SELECT value FROM system_config WHERE key = 'MODEL_CATALOG'").get();
  if (row && row.value) {
    try {
      const parsed = normalizeCatalog(JSON.parse(row.value));
      if (parsed && parsed.textModels.length > 0) {
        return { catalog: parsed, source: 'configured', degraded: false };
      }
    } catch {
      // Invalid saved data must not become a grant or misattributed catalog.
    }
  }
  return {
    catalog: fallbackCatalog(db),
    source: 'fallback',
    degraded: Boolean(row && row.value),
  };
}

function readCatalog(db) {
  return catalogState(db).catalog;
}

function saveCatalog(db, input, actor = 'unknown') {
  const catalog = normalizeCatalog(input);
  if (!catalog || catalog.textModels.length === 0) return null;
  const value = JSON.stringify(catalog);
  const now = Math.floor(Date.now() / 1000);
  const safeActor = safeLabel(String(actor), 128) || 'unknown';
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS model_catalog_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      text_models INTEGER NOT NULL,
      image_models INTEGER NOT NULL,
      video_models INTEGER NOT NULL,
      changed_at INTEGER NOT NULL
    )`);
    db.prepare(`INSERT INTO system_config(key,value,updated_at) VALUES ('MODEL_CATALOG',?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .run(value, now);
    db.prepare(`INSERT INTO model_catalog_changes
      (actor,text_models,image_models,video_models,changed_at) VALUES (?,?,?,?,?)`)
      .run(safeActor, catalog.textModels.length, catalog.imageModels.length, catalog.videoModels.length, now);
  }).immediate();
  return catalog;
}

function history(db, limit = 20) {
  db.exec(`CREATE TABLE IF NOT EXISTS model_catalog_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor TEXT NOT NULL,
    text_models INTEGER NOT NULL,
    image_models INTEGER NOT NULL,
    video_models INTEGER NOT NULL,
    changed_at INTEGER NOT NULL
  )`);
  const safeLimit = Math.min(100, Math.max(1, Number.isSafeInteger(limit) ? limit : 20));
  return db.prepare(`SELECT id,actor,text_models AS textModels,image_models AS imageModels,
    video_models AS videoModels,changed_at AS changedAt
    FROM model_catalog_changes ORDER BY id DESC LIMIT ?`).all(safeLimit);
}

module.exports = {
  normalizeCatalog, catalogState, readCatalog, saveCatalog, history, toTextModel, safeLabel,
  YOUDAO_PROVIDER, YOUDAO_PROVIDER_LABEL,
};
