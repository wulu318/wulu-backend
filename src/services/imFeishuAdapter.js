'use strict';

// Host-owned Feishu/Lark Open Platform transport. Endpoints, credentials and
// redirects are fixed by the host; queued content never selects them.
const FEISHU_ORIGIN = 'https://open.feishu.cn';
const LARK_ORIGIN = 'https://open.larksuite.com';
const MAX_RESPONSE = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TEXT = 4096;

function validProviderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

function validPlatform(value) {
  return value === 'feishu' || value === 'lark';
}

function validAppId(value) {
  return typeof value === 'string' && /^cli_[A-Za-z0-9_-]{6,96}$/.test(value);
}

function validAppSecret(value) {
  return typeof value === 'string'
    && value.length >= 8
    && value.length <= 256
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validChatId(value) {
  return typeof value === 'string' && /^oc_[A-Za-z0-9_-]{6,128}$/.test(value);
}

function parseApp(value, expectedPlatform) {
  let raw = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const platform = raw.platform;
  if (!validPlatform(platform)
    || (expectedPlatform !== undefined && platform !== expectedPlatform)) return null;
  if (!validAppId(raw.appId) || !validAppSecret(raw.appSecret)) return null;
  return { platform, appId: raw.appId, appSecret: raw.appSecret };
}

function readAppMap(env) {
  const result = new Map();
  try {
    const parsed = JSON.parse(env.IM_FEISHU_APPS || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    const entries = Object.entries(parsed);
    if (entries.length > 32) return result;
    for (const [provider, config] of entries) {
      if (!validProviderId(provider)) return new Map();
      const app = parseApp(config);
      if (!app) return new Map();
      result.set(provider, app);
    }
  } catch {
    return new Map();
  }
  return result;
}

async function resolveApp(request, env, secretResolver) {
  if (typeof secretResolver === 'function') {
    try {
      const app = parseApp(await secretResolver(request.provider), request.platform);
      if (app) return app;
    } catch {
      return null;
    }
  }
  const mapped = readAppMap(env).get(request.provider);
  if (mapped && mapped.platform === request.platform) return mapped;
  if (request.provider === request.platform) {
    const prefix = request.platform === 'lark' ? 'IM_LARK' : 'IM_FEISHU';
    const app = {
      platform: request.platform,
      appId: env[`${prefix}_APP_ID`],
      appSecret: env[`${prefix}_APP_SECRET`],
    };
    if (validAppId(app.appId) && validAppSecret(app.appSecret)) return app;
  }
  return null;
}

function permanent(code) {
  return { ok: false, retryable: false, notDelivered: true, code };
}

function uncertain(code = 'uncertain_outcome') {
  return { ok: false, retryable: false, notDelivered: false, code };
}

function retryBeforeSend(code) {
  return { ok: false, retryable: true, notDelivered: true, code };
}

async function readLimitedAsync(response) {
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE) return null;
  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array) || total + value.byteLength > MAX_RESPONSE) {
          try { await reader.cancel(); } catch { /* already closed */ }
          return null;
        }
        chunks.push(Buffer.from(value));
        total += value.byteLength;
      }
    } catch {
      return null;
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  try {
    const text = await response.text();
    return Buffer.byteLength(text) <= MAX_RESPONSE ? text : null;
  } catch {
    return null;
  }
}

async function boundedFetch(fetchImpl, url, options, timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetchImpl(url, { ...options, redirect: 'manual', signal: controller.signal });
    if (!response || !Number.isSafeInteger(response.status)) return { response: null, limit: null };
    const raw = await readLimitedAsync(response);
    return { response, raw };
  } catch {
    return { response: null, limit: null };
  } finally {
    clearTimeout(timer);
  }
}

function createFeishuTransport({
  env = process.env,
  secretResolver = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000
    ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const tokens = new Map();

  async function tenantToken(app) {
    const cacheKey = `${app.platform}:${app.appId}`;
    const cached = tokens.get(cacheKey);
    if (cached && cached.expiresAt > now()) return { token: cached.token };
    if (typeof fetchImpl !== 'function') return { error: permanent('transport_unavailable') };
    const origin = app.platform === 'lark' ? LARK_ORIGIN : FEISHU_ORIGIN;
    const { response, raw } = await boundedFetch(fetchImpl, `${origin}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: app.appId, app_secret: app.appSecret }),
    }, timeout);
    if (!response) return { error: retryBeforeSend('feishu_token_unavailable') };
    if (response.status >= 300 && response.status < 400) {
      return { error: permanent('redirect_rejected') };
    }
    if (response.status >= 400 && response.status < 500) {
      return { error: permanent('credential_rejected') };
    }
    if (response.status !== 200 || raw === null) {
      return { error: retryBeforeSend('feishu_token_unavailable') };
    }
    let data;
    try { data = JSON.parse(raw); } catch {
      return { error: retryBeforeSend('feishu_token_unavailable') };
    }
    if (data?.code !== 0
      || typeof data?.tenant_access_token !== 'string'
      || !/^[A-Za-z0-9_.-]{8,2048}$/.test(data.tenant_access_token)) {
      return { error: retryBeforeSend('feishu_token_unavailable') };
    }
    const ttl = Number.isSafeInteger(data.expire) && data.expire > 60
      ? Math.min(data.expire - 30, 3600) * 1000
      : 60 * 1000;
    tokens.set(cacheKey, { token: data.tenant_access_token, expiresAt: now() + ttl });
    return { token: data.tenant_access_token };
  }

  return {
    async send(request) {
      if (!request || !validPlatform(request.platform) || !validProviderId(request.provider)) {
        return permanent('provider_mismatch');
      }
      if (!validChatId(request.targetExternalId)) return permanent('invalid_target');
      if (typeof request.payload !== 'string'
        || request.payload.length === 0
        || request.payload.length > MAX_TEXT
        || request.payload.includes('\0')) return permanent('invalid_payload');
      const app = await resolveApp(request, env, secretResolver);
      if (!app) return permanent('credential_unavailable');
      if (typeof fetchImpl !== 'function') return permanent('transport_unavailable');
      const auth = await tenantToken(app);
      if (!auth.token) return auth.error;
      const token = auth.token;
      const origin = app.platform === 'lark' ? LARK_ORIGIN : FEISHU_ORIGIN;
      const { response, raw } = await boundedFetch(fetchImpl, `${origin}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: request.targetExternalId,
          msg_type: 'text',
          content: JSON.stringify({ text: request.payload }),
        }),
      }, timeout);
      if (!response) return uncertain('transport_outcome_uncertain');
      if (response.status >= 300 && response.status < 400) return permanent('redirect_rejected');
      if (raw === null) return uncertain('response_too_large');
      let data;
      try { data = JSON.parse(raw); } catch { return uncertain(); }
      if (response.status === 429 || data?.code === 99991400) return retryBeforeSend('feishu_rate_limited');
      if (response.status >= 200 && response.status < 300
        && data?.code === 0
        && typeof data?.data?.message_id === 'string'
        && data.data.message_id.length > 0) return { ok: true };
      if (response.status >= 400 && response.status < 500) return permanent('feishu_rejected');
      if (response.status >= 500 || data?.code !== 0) return uncertain('feishu_server_uncertain');
      return uncertain();
    },
  };
}

module.exports = {
  FEISHU_ORIGIN, LARK_ORIGIN, validProviderId, validPlatform,
  validAppId, validAppSecret, validChatId, createFeishuTransport,
};
