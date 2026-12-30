'use strict';

// Host-owned WeCom group robot webhook transport. The endpoint origin, target
// mapping and credentials are fixed by the host; queued data cannot choose them.
const API_ORIGIN = 'https://qyapi.weixin.qq.com';
const WEBHOOK_PATH = '/cgi-bin/webhook/send';
const MAX_RESPONSE = 64 * 1024;
const MAX_TEXT_BYTES = 2048;
const DEFAULT_TIMEOUT_MS = 10_000;

function validProviderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

function validWebhookKey(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

function validTarget(value) {
  return typeof value === 'string' && /^wh_[A-Za-z0-9_-]{1,64}$/.test(value);
}

function readKeyMap(env) {
  const result = new Map();
  try {
    const parsed = JSON.parse(env.IM_WECOM_WEBHOOK_KEYS || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    const entries = Object.entries(parsed);
    if (entries.length > 32) return result;
    for (const [provider, key] of entries) {
      if (!validProviderId(provider) || !validWebhookKey(key)) return new Map();
      result.set(provider, key);
    }
  } catch {
    return new Map();
  }
  return result;
}

async function resolveKey(provider, env, secretResolver) {
  if (typeof secretResolver === 'function') {
    try {
      const value = await secretResolver(provider);
      if (validWebhookKey(value)) return value;
    } catch {
      return null;
    }
  }
  const mapped = readKeyMap(env).get(provider);
  if (validWebhookKey(mapped)) return mapped;
  if (provider === 'wecom' && validWebhookKey(env.IM_WECOM_WEBHOOK_KEY)) {
    return env.IM_WECOM_WEBHOOK_KEY;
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

function createWecomTransport({
  env = process.env,
  secretResolver = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000
    ? timeoutMs : DEFAULT_TIMEOUT_MS;
  return {
    async send(request) {
      if (!request || request.platform !== 'wecom' || !validProviderId(request.provider)) {
        return permanent('provider_mismatch');
      }
      if (!validTarget(request.targetExternalId)) return permanent('invalid_target');
      if (typeof request.payload !== 'string'
        || request.payload.length === 0
        || request.payload.includes('\0')
        || Buffer.byteLength(request.payload, 'utf8') > MAX_TEXT_BYTES) {
        return permanent('invalid_payload');
      }
      const key = await resolveKey(request.provider, env, secretResolver);
      if (!key) return permanent('credential_unavailable');
      if (typeof fetchImpl !== 'function') return permanent('transport_unavailable');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      if (typeof timer.unref === 'function') timer.unref();
      let response;
      try {
        response = await fetchImpl(`${API_ORIGIN}${WEBHOOK_PATH}?key=${encodeURIComponent(key)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ msgtype: 'text', text: { content: request.payload } }),
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        return uncertain('transport_outcome_uncertain');
      } finally {
        clearTimeout(timer);
      }
      if (!response || !Number.isSafeInteger(response.status)) return uncertain();
      if (response.status >= 300 && response.status < 400) return permanent('redirect_rejected');
      const raw = await readLimited(response);
      if (raw === null) return uncertain('response_too_large');
      let data;
      try { data = JSON.parse(raw); } catch { return uncertain(); }
      const errcode = data?.errcode;
      if (response.status === 429 || errcode === 45009) {
        return retryBeforeSend('wecom_rate_limited');
      }
      if (response.status >= 200 && response.status < 300
        && errcode === 0
        && typeof data?.errmsg === 'string') {
        return { ok: true };
      }
      if (response.status >= 400 && response.status < 500) return permanent('wecom_rejected');
      if (response.status >= 500) return uncertain('wecom_server_uncertain');
      if (Number.isSafeInteger(errcode) && errcode >= 40000 && errcode < 50000) {
        return permanent('wecom_rejected');
      }
      return uncertain();
    },
  };
}

module.exports = {
  API_ORIGIN,
  WEBHOOK_PATH,
  MAX_TEXT_BYTES,
  validProviderId,
  validWebhookKey,
  validTarget,
  readKeyMap,
  createWecomTransport,
};
