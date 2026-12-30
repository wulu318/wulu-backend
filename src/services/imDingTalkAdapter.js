'use strict';

// Host-owned DingTalk custom robot transport. Only the fixed official origin is
// reachable; credentials and queued content never enter logs or results.
const crypto = require('node:crypto');

const API_ORIGIN = 'https://oapi.dingtalk.com';
const SEND_PATH = '/robot/send';
const MAX_RESPONSE = 64 * 1024;
const MAX_TEXT = 4096;
const DEFAULT_TIMEOUT_MS = 10_000;

function validProviderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

function validCredentialPart(value) {
  return typeof value === 'string'
    && /^[A-Za-z0-9_-]{16,256}$/.test(value);
}

function validTarget(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

function parseCredentials(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const accessToken = raw.accessToken;
  const secret = raw.secret;
  if (!validCredentialPart(accessToken) || !validCredentialPart(secret)) return null;
  return { accessToken, secret };
}

function readCredentialsMap(env) {
  const result = new Map();
  try {
    const parsed = JSON.parse(env.IM_DINGTALK_ROBOTS || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    const entries = Object.entries(parsed);
    if (entries.length > 32) return result;
    for (const [provider, value] of entries) {
      if (!validProviderId(provider)) return new Map();
      const credentials = parseCredentials(value);
      if (!credentials) return new Map();
      result.set(provider, credentials);
    }
  } catch {
    return new Map();
  }
  return result;
}

async function resolveCredentials(providerId, env, secretResolver) {
  if (typeof secretResolver === 'function') {
    try {
      const value = parseCredentials(await secretResolver(providerId));
      if (value) return value;
    } catch {
      return null;
    }
  }
  const mapped = readCredentialsMap(env).get(providerId);
  if (mapped) return mapped;
  if (providerId === 'dingtalk') {
    const fallback = {
      accessToken: env.IM_DINGTALK_ACCESS_TOKEN,
      secret: env.IM_DINGTALK_SIGNING_SECRET,
    };
    if (validCredentialPart(fallback.accessToken) && validCredentialPart(fallback.secret)) {
      return fallback;
    }
  }
  return null;
}

function signature(secret, timestamp) {
  const stringToSign = `${timestamp}\n${secret}`;
  return crypto.createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
}

function permanent(code) {
  return { ok: false, retryable: false, notDelivered: true, code };
}

function retryable(code) {
  return { ok: false, retryable: true, notDelivered: true, code };
}

function uncertain(code = 'uncertain_outcome') {
  return { ok: false, retryable: false, notDelivered: false, code };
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

function createDingTalkTransport({
  env = process.env,
  secretResolver = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000
    ? timeoutMs : DEFAULT_TIMEOUT_MS;
  return {
    async send(request) {
      if (!request || request.platform !== 'dingtalk' || !validProviderId(request.provider)) {
        return permanent('provider_mismatch');
      }
      if (!validTarget(request.targetExternalId)) return permanent('invalid_target');
      if (typeof request.payload !== 'string'
        || request.payload.length === 0
        || request.payload.length > MAX_TEXT
        || request.payload.includes('\0')) return permanent('invalid_payload');
      const credentials = await resolveCredentials(request.provider, env, secretResolver);
      if (!credentials) return permanent('credential_unavailable');
      if (typeof fetchImpl !== 'function') return permanent('transport_unavailable');
      const timestamp = Number(now());
      if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
        return permanent('clock_unavailable');
      }
      const url = new URL(SEND_PATH, API_ORIGIN);
      url.searchParams.set('access_token', credentials.accessToken);
      url.searchParams.set('timestamp', String(timestamp));
      url.searchParams.set('sign', signature(credentials.secret, timestamp));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      if (typeof timer.unref === 'function') timer.unref();
      let response;
      try {
        response = await fetchImpl(url.toString(), {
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
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || !Number.isSafeInteger(data.errcode)) return uncertain();
      if (response.status === 429 || data.errcode === 130101) {
        return retryable('dingtalk_rate_limited');
      }
      if (response.status >= 200 && response.status < 300 && data.errcode === 0) {
        return { ok: true };
      }
      if (response.status >= 400 && response.status < 500) {
        return permanent('dingtalk_rejected');
      }
      if (response.status >= 200 && response.status < 300 && data.errcode !== 0) {
        return permanent('dingtalk_rejected');
      }
      if (response.status >= 500) return uncertain('dingtalk_server_uncertain');
      return uncertain();
    },
  };
}

module.exports = {
  API_ORIGIN, SEND_PATH, validProviderId, validCredentialPart, validTarget,
  parseCredentials, signature, createDingTalkTransport,
};
