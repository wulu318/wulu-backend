'use strict';

// Host-owned Telegram Bot API transport. It never follows redirects or logs
// credentials/message bodies, and it is only invoked by the disabled-by-default
// outbox worker when the host explicitly installs it.
const API_ORIGIN = 'https://api.telegram.org';
const MAX_RESPONSE = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function validProviderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

function validToken(value) {
  return typeof value === 'string' && /^[0-9]{1,20}:[A-Za-z0-9_-]{20,200}$/.test(value);
}

function validChatId(value) {
  return typeof value === 'string'
    && (/^-?[0-9]{1,20}$/.test(value) || /^@[A-Za-z0-9_]{5,64}$/.test(value));
}

function readTokenMap(env) {
  const result = new Map();
  try {
    const parsed = JSON.parse(env.IM_TELEGRAM_BOT_TOKENS || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    const entries = Object.entries(parsed);
    if (entries.length > 32) return result;
    for (const [provider, token] of entries) {
      if (!validProviderId(provider) || !validToken(token)) return new Map();
      result.set(provider, token);
    }
  } catch {
    return new Map();
  }
  return result;
}

async function resolveToken(providerId, env, secretResolver) {
  if (typeof secretResolver === 'function') {
    try {
      const value = await secretResolver(providerId);
      if (validToken(value)) return value;
    } catch {
      return null;
    }
  }
  const mapped = readTokenMap(env).get(providerId);
  if (validToken(mapped)) return mapped;
  if (providerId === 'telegram' && validToken(env.IM_TELEGRAM_BOT_TOKEN)) {
    return env.IM_TELEGRAM_BOT_TOKEN;
  }
  return null;
}

function bytesOf(response) {
  return Number(response?.headers?.get?.('content-length'));
}

async function readLimited(response) {
  const declared = bytesOf(response);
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

function permanent(code) {
  return { ok: false, retryable: false, notDelivered: true, code };
}

function uncertain(code = 'uncertain_outcome') {
  return { ok: false, retryable: false, notDelivered: false, code };
}

function createTelegramTransport({
  env = process.env,
  secretResolver = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000
    ? timeoutMs : DEFAULT_TIMEOUT_MS;
  return {
    async send(request) {
      if (!request || request.platform !== 'telegram' || !validProviderId(request.provider)) {
        return permanent('provider_mismatch');
      }
      if (!validChatId(request.targetExternalId)) return permanent('invalid_target');
      if (typeof request.payload !== 'string'
        || request.payload.length === 0
        || request.payload.length > 4096
        || request.payload.includes('\0')) return permanent('invalid_payload');
      const token = await resolveToken(request.provider, env, secretResolver);
      if (!token) return permanent('credential_unavailable');
      if (typeof fetchImpl !== 'function') return permanent('transport_unavailable');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      if (typeof timer.unref === 'function') timer.unref();
      let response;
      try {
        response = await fetchImpl(`${API_ORIGIN}/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chat_id: request.targetExternalId,
            text: request.payload,
            disable_web_page_preview: true,
          }),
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
      if (response.status === 429 || data?.error_code === 429) {
        return {
          ok: false, retryable: true, notDelivered: true, code: 'telegram_rate_limited',
        };
      }
      if (response.status >= 200 && response.status < 300
        && data?.ok === true
        && Number.isSafeInteger(data?.result?.message_id)
        && data.result.message_id > 0) {
        return { ok: true };
      }
      if (response.status >= 400 && response.status < 500) return permanent('telegram_rejected');
      if (response.status >= 500) return uncertain('telegram_server_uncertain');
      return uncertain();
    },
  };
}

module.exports = {
  API_ORIGIN, validToken, validChatId, readTokenMap,
  createTelegramTransport,
};
