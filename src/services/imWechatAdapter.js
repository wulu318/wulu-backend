'use strict';

// WeChat Official Account customer-service text transport. Host code owns the
// official origin, account credentials and allowed OpenID list.
const API_ORIGIN = 'https://api.weixin.qq.com';
const TOKEN_PATH = '/cgi-bin/token';
const SEND_PATH = '/cgi-bin/message/custom/send';
const MAX_RESPONSE = 64 * 1024;
const MAX_TEXT_BYTES = 2048;
const MAX_OPEN_IDS = 256;
const DEFAULT_TIMEOUT_MS = 10_000;
const TOKEN_SKEW_MS = 60_000;
const TOKEN_EXPIRED_CODES = new Set([40001, 40014, 42001]);
const RATE_LIMIT_CODES = new Set([45009, 45011]);

function validProviderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

function validAppId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(value);
}

function validAppSecret(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

function validOpenId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value);
}

function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!validAppId(raw.appId) || !validAppSecret(raw.appSecret)) return null;
  if (!Array.isArray(raw.openIds) || raw.openIds.length === 0 || raw.openIds.length > MAX_OPEN_IDS) {
    return null;
  }
  const openIds = new Set();
  for (const openId of raw.openIds) {
    if (!validOpenId(openId) || openIds.has(openId)) return null;
    openIds.add(openId);
  }
  return { appId: raw.appId, appSecret: raw.appSecret, openIds };
}

function parseJson(value) {
  if (typeof value !== 'string' || value.length > 32 * 1024) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function readAccountMap(env) {
  const parsed = parseJson(env.IM_WECHAT_ACCOUNTS || '{}');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.length > 32) return new Map();
  const result = new Map();
  for (const [provider, raw] of entries) {
    const account = normalizeAccount(raw);
    if (!validProviderId(provider) || !account) return new Map();
    result.set(provider, account);
  }
  return result;
}

function readDefaultOpenIds(env) {
  const raw = env.IM_WECHAT_OPENIDS;
  if (typeof raw !== 'string' || raw.length > 32 * 1024) return null;
  let values;
  if (raw.trim().startsWith('[')) {
    values = parseJson(raw);
  } else {
    values = raw.split(',').map((item) => item.trim()).filter(Boolean);
  }
  if (!Array.isArray(values) || values.length === 0 || values.length > MAX_OPEN_IDS) return null;
  const account = normalizeAccount({
    appId: env.IM_WECHAT_APP_ID,
    appSecret: env.IM_WECHAT_APP_SECRET,
    openIds: values,
  });
  return account ? account.openIds : null;
}

async function resolveAccount(provider, env, secretResolver) {
  if (typeof secretResolver === 'function') {
    try {
      let value = await secretResolver(provider);
      if (typeof value === 'string') value = parseJson(value);
      if (value !== null && value !== undefined) return normalizeAccount(value);
    } catch {
      return null;
    }
  }
  const mapped = readAccountMap(env).get(provider);
  if (mapped) return mapped;
  if (provider === 'wechat') {
    const openIds = readDefaultOpenIds(env);
    if (!openIds) return null;
    return { appId: env.IM_WECHAT_APP_ID, appSecret: env.IM_WECHAT_APP_SECRET, openIds };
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

async function readLimited(response) {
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

function createWechatTransport({
  env = process.env,
  secretResolver = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000
    ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const tokenCache = new Map();

  function cacheKey(provider, account) {
    return `${provider}\u0000${account.appId}\u0000${account.appSecret}`;
  }

  async function request(url, options) {
    if (typeof fetchImpl !== 'function') return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      return await fetchImpl(url, { ...options, redirect: 'manual', signal: controller.signal });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function getToken(provider, account, force = false) {
    const key = cacheKey(provider, account);
    const current = tokenCache.get(key);
    const currentTime = Number(now());
    if (!force && current && Number.isFinite(currentTime) && current.expiresAt > currentTime + TOKEN_SKEW_MS) {
      return { ok: true, token: current.token };
    }
    tokenCache.delete(key);
    const query = new URLSearchParams({
      grant_type: 'client_credential',
      appid: account.appId,
      secret: account.appSecret,
    });
    const response = await request(`${API_ORIGIN}${TOKEN_PATH}?${query.toString()}`, { method: 'GET' });
    if (!response || !Number.isSafeInteger(response.status)) return retryBeforeSend('wechat_token_retry');
    if (response.status >= 300 && response.status < 400) return permanent('redirect_rejected');
    if (response.status === 429) return retryBeforeSend('wechat_rate_limited');
    if (response.status >= 500) return retryBeforeSend('wechat_token_retry');
    const raw = await readLimited(response);
    if (raw === null) return retryBeforeSend('wechat_token_retry');
    let data;
    try { data = JSON.parse(raw); } catch { return retryBeforeSend('wechat_token_retry'); }
    if (RATE_LIMIT_CODES.has(data?.errcode)) {
      return retryBeforeSend('wechat_rate_limited');
    }
    if (data?.errcode === -1) return retryBeforeSend('wechat_token_retry');
    if (response.status >= 400 && response.status < 500) return permanent('wechat_token_rejected');
    if (Number.isSafeInteger(data?.errcode) && data.errcode >= 40000 && data.errcode < 50000) {
      return permanent('wechat_token_rejected');
    }
    if (typeof data?.access_token !== 'string'
      || !/^[A-Za-z0-9._-]{16,512}$/.test(data.access_token)
      || !Number.isSafeInteger(data.expires_in)
      || data.expires_in < 1
      || data.expires_in > 7 * 24 * 3600) {
      return retryBeforeSend('wechat_token_retry');
    }
    const expiresAt = currentTime + data.expires_in * 1000;
    tokenCache.set(key, { token: data.access_token, expiresAt });
    return { ok: true, token: data.access_token };
  }

  async function sendMessage(provider, account, token, target, payload, retriedToken) {
    const response = await request(
      `${API_ORIGIN}${SEND_PATH}?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ touser: target, msgtype: 'text', text: { content: payload } }),
      },
    );
    if (!response || !Number.isSafeInteger(response.status)) return uncertain('transport_outcome_uncertain');
    if (response.status >= 300 && response.status < 400) return permanent('redirect_rejected');
    if (response.status === 429) return retryBeforeSend('wechat_rate_limited');
    const raw = await readLimited(response);
    if (raw === null) return uncertain('response_too_large');
    let data;
    try { data = JSON.parse(raw); } catch { return uncertain(); }
    const errcode = data?.errcode;
    if (TOKEN_EXPIRED_CODES.has(errcode)) {
      if (retriedToken) return permanent('wechat_token_rejected');
      return { tokenExpired: true };
    }
    if (RATE_LIMIT_CODES.has(errcode)) return retryBeforeSend('wechat_rate_limited');
    if (response.status >= 200 && response.status < 300 && errcode === 0) return { ok: true };
    if (response.status >= 400 && response.status < 500) return permanent('wechat_rejected');
    if (response.status >= 500) return uncertain('wechat_server_uncertain');
    if (errcode === -1) return uncertain('wechat_server_uncertain');
    if (Number.isSafeInteger(errcode) && errcode >= 40000 && errcode < 50000) {
      return permanent('wechat_rejected');
    }
    return uncertain();
  }

  return {
    async send(request) {
      if (!request || request.platform !== 'wechat' || !validProviderId(request.provider)) {
        return permanent('provider_mismatch');
      }
      if (typeof request.targetExternalId !== 'string' || !validOpenId(request.targetExternalId)) {
        return permanent('invalid_target');
      }
      if (typeof request.payload !== 'string'
        || request.payload.length === 0
        || request.payload.includes('\0')
        || Buffer.byteLength(request.payload, 'utf8') > MAX_TEXT_BYTES) {
        return permanent('invalid_payload');
      }
      const account = await resolveAccount(request.provider, env, secretResolver);
      if (!account) return permanent('credential_unavailable');
      if (!account.openIds.has(request.targetExternalId)) return permanent('target_not_allowed');
      if (typeof fetchImpl !== 'function') return permanent('transport_unavailable');
      let token = await getToken(request.provider, account);
      if (!token.ok) return token;
      let result = await sendMessage(
        request.provider, account, token.token, request.targetExternalId, request.payload, false,
      );
      if (result.tokenExpired === true) {
        tokenCache.delete(cacheKey(request.provider, account));
        token = await getToken(request.provider, account, true);
        if (!token.ok) return token;
        result = await sendMessage(
          request.provider, account, token.token, request.targetExternalId, request.payload, true,
        );
      }
      return result;
    },
  };
}

module.exports = {
  API_ORIGIN,
  TOKEN_PATH,
  SEND_PATH,
  MAX_TEXT_BYTES,
  validProviderId,
  validAppId,
  validAppSecret,
  validOpenId,
  readAccountMap,
  createWechatTransport,
};
