'use strict';

// Host-owned QQ official Bot API transport. Tokens stay in memory only.
const TOKEN_ORIGIN = 'https://bots.qq.com';
const API_ORIGIN = 'https://api.sgroup.qq.com';
const MAX_RESPONSE = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function validProviderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

function validTarget(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(value);
}

function validCredential(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && /^[0-9]{1,20}$/.test(String(value.appId || ''))
    && typeof value.clientSecret === 'string'
    && /^[A-Za-z0-9_-]{8,256}$/.test(value.clientSecret);
}

function parseApps(raw) {
  const result = new Map();
  try {
    const parsed = JSON.parse(raw || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    const entries = Object.entries(parsed);
    if (entries.length > 32) return result;
    for (const [provider, credential] of entries) {
      if (!validProviderId(provider) || !validCredential(credential)) return new Map();
      result.set(provider, { appId: String(credential.appId), clientSecret: credential.clientSecret });
    }
  } catch {
    return new Map();
  }
  return result;
}

async function resolveCredential(providerId, env, secretResolver) {
  if (typeof secretResolver === 'function') {
    try {
      let value = await secretResolver(providerId);
      if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { value = null; }
      }
      if (validCredential(value)) {
        return { appId: String(value.appId), clientSecret: value.clientSecret };
      }
    } catch {
      return null;
    }
  }
  const mapped = parseApps(env.IM_QQ_APPS).get(providerId);
  if (mapped) return mapped;
  if (providerId === 'qq') {
    const value = {
      appId: String(env.IM_QQ_APP_ID || ''),
      clientSecret: env.IM_QQ_CLIENT_SECRET,
    };
    if (validCredential(value)) return value;
  }
  return null;
}

function declaredTooLarge(response) {
  const value = Number(response?.headers?.get?.('content-length'));
  return Number.isFinite(value) && value > MAX_RESPONSE;
}

async function readLimited(response) {
  if (declaredTooLarge(response)) return null;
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

function createQqTransport({
  env = process.env,
  secretResolver = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000
    ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const tokenCache = new Map();

  async function request(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      return await fetchImpl(url, { ...init, redirect: 'manual', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function accessToken(providerId, credential) {
    const cached = tokenCache.get(providerId);
    if (cached && cached.expiresAt > now() + 30_000) return { token: cached.token, code: null };
    let response;
    try {
      response = await request(`${TOKEN_ORIGIN}/app/getAppAccessToken`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId: credential.appId, clientSecret: credential.clientSecret }),
      });
    } catch {
      return { token: null, retryable: true, code: 'credential_refresh_uncertain' };
    }
    if (!response || !Number.isSafeInteger(response.status)) {
      return { token: null, code: 'credential_refresh_uncertain' };
    }
    if (response.status >= 300 && response.status < 400) {
      return { token: null, code: 'qq_token_redirect_rejected' };
    }
    const raw = await readLimited(response);
    if (raw === null) return { token: null, code: 'qq_token_response_invalid' };
    let data;
    try { data = JSON.parse(raw); } catch { return { token: null, code: 'qq_token_response_invalid' }; }
    if (response.status === 429) {
      return { token: null, retryable: true, code: 'qq_token_rate_limited' };
    }
    if (response.status >= 500) {
      return { token: null, retryable: true, code: 'qq_token_temporarily_unavailable' };
    }
    if (response.status < 200 || response.status >= 300) {
      return { token: null, code: 'qq_credential_rejected' };
    }
    const token = data?.access_token;
    const expires = Number(data?.expires_in);
    if (typeof token !== 'string'
      || !/^[A-Za-z0-9_.-]{16,4096}$/.test(token)
      || !Number.isFinite(expires)
      || expires < 1
      || expires > 86400) {
      return { token: null, code: 'qq_token_response_invalid' };
    }
    tokenCache.set(providerId, { token, expiresAt: now() + expires * 1000 });
    return { token, code: null };
  }

  return {
    async send(job) {
      if (!job || job.platform !== 'qq' || !validProviderId(job.provider)) {
        return permanent('provider_mismatch');
      }
      if (!validTarget(job.targetExternalId)) return permanent('invalid_target');
      if (typeof job.payload !== 'string'
        || job.payload.length === 0
        || job.payload.length > 4096
        || job.payload.includes('\0')) return permanent('invalid_payload');
      const credential = await resolveCredential(job.provider, env, secretResolver);
      if (!credential) return permanent('credential_unavailable');
      if (typeof fetchImpl !== 'function') return permanent('transport_unavailable');
      const tokenResult = await accessToken(job.provider, credential);
      if (!tokenResult.token) {
        return {
          ok: false,
          retryable: tokenResult.retryable === true,
          notDelivered: true,
          code: tokenResult.code,
        };
      }
      let response;
      try {
        response = await request(
          `${API_ORIGIN}/v2/groups/${encodeURIComponent(job.targetExternalId)}/messages`,
          {
            method: 'POST',
            headers: {
              authorization: `QQBot ${tokenResult.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ content: job.payload, msg_type: 0 }),
          }
        );
      } catch {
        return uncertain('transport_outcome_uncertain');
      }
      if (!response || !Number.isSafeInteger(response.status)) return uncertain();
      if (response.status >= 300 && response.status < 400) return permanent('redirect_rejected');
      const raw = await readLimited(response);
      if (raw === null) return uncertain('response_too_large');
      let data;
      try { data = JSON.parse(raw); } catch { return uncertain(); }
      if (response.status === 429) {
        return { ok: false, retryable: true, notDelivered: true, code: 'qq_rate_limited' };
      }
      if (response.status >= 200 && response.status < 300
        && typeof data?.id === 'string' && data.id.length > 0) {
        return { ok: true };
      }
      if (response.status >= 400 && response.status < 500) return permanent('qq_rejected');
      if (response.status >= 500) return uncertain('qq_server_uncertain');
      return uncertain();
    },
  };
}

module.exports = {
  TOKEN_ORIGIN, API_ORIGIN, validProviderId, validTarget, validCredential,
  parseApps, createQqTransport,
};
