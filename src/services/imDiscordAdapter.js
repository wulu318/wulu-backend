'use strict';

// Host-owned Discord Bot API transport. Queue rows select only an already
// authorized target; credentials, endpoint, redirects and headers are fixed here.
const API_BASE = 'https://discord.com/api/v10';
const MAX_RESPONSE = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TEXT = 2000;

function validProviderId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value);
}

function validToken(value) {
  return typeof value === 'string'
    && value.length >= 40
    && value.length <= 512
    && /^[A-Za-z0-9._-]+$/.test(value);
}

function validChannelId(value) {
  return typeof value === 'string' && /^[0-9]{15,22}$/.test(value);
}

function parseConfig(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!validToken(raw.token) || !Array.isArray(raw.channels)) return null;
  if (raw.channels.length === 0 || raw.channels.length > 64) return null;
  const channels = new Set();
  for (const channel of raw.channels) {
    if (!validChannelId(channel)) return null;
    channels.add(channel);
  }
  return { token: raw.token, channels };
}

function readConfigMap(env) {
  const result = new Map();
  try {
    const parsed = JSON.parse(env.IM_DISCORD_BOTS || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
    const entries = Object.entries(parsed);
    if (entries.length > 32) return result;
    for (const [provider, value] of entries) {
      if (!validProviderId(provider)) return new Map();
      const config = parseConfig(value);
      if (!config) return new Map();
      result.set(provider, config);
    }
  } catch {
    return new Map();
  }
  return result;
}

async function resolveConfig(provider, env, secretResolver) {
  if (typeof secretResolver === 'function') {
    try {
      const config = parseConfig(await secretResolver(provider));
      if (config) return config;
    } catch {
      return null;
    }
  }
  const mapped = readConfigMap(env).get(provider);
  if (mapped) return mapped;
  if (provider === 'discord') {
    let channels;
    try { channels = JSON.parse(env.IM_DISCORD_CHANNELS || '[]'); } catch { return null; }
    return parseConfig({ token: env.IM_DISCORD_BOT_TOKEN, channels });
  }
  return null;
}

function permanent(code) {
  return { ok: false, retryable: false, notDelivered: true, code };
}

function retryBeforeSend(code) {
  return { ok: false, retryable: true, notDelivered: true, code };
}

function uncertain(code = 'uncertain_outcome') {
  return { ok: false, retryable: false, notDelivered: false, code };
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

function createDiscordTransport({
  env = process.env,
  secretResolver = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const timeout = Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 60000
    ? timeoutMs : DEFAULT_TIMEOUT_MS;
  return {
    async send(request) {
      if (!request || request.platform !== 'discord' || !validProviderId(request.provider)) {
        return permanent('provider_mismatch');
      }
      if (!validChannelId(request.targetExternalId)) return permanent('invalid_target');
      if (typeof request.payload !== 'string'
        || request.payload.length === 0
        || request.payload.length > MAX_TEXT
        || request.payload.includes('\0')) return permanent('invalid_payload');
      const config = await resolveConfig(request.provider, env, secretResolver);
      if (!config) return permanent('credential_unavailable');
      if (!config.channels.has(request.targetExternalId)) return permanent('target_not_allowed');
      if (typeof fetchImpl !== 'function') return permanent('transport_unavailable');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      if (typeof timer.unref === 'function') timer.unref();
      let response;
      let raw;
      try {
        response = await fetchImpl(`${API_BASE}/channels/${request.targetExternalId}/messages`, {
          method: 'POST',
          headers: {
            authorization: `Bot ${config.token}`,
            'content-type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({ content: request.payload }),
          redirect: 'manual',
          signal: controller.signal,
        });
        if (!response || !Number.isSafeInteger(response.status)) return uncertain();
        raw = await readLimited(response);
      } catch {
        return uncertain('transport_outcome_uncertain');
      } finally {
        clearTimeout(timer);
      }
      if (response.status >= 300 && response.status < 400) return permanent('redirect_rejected');
      if (raw === null) return uncertain('response_too_large');
      let data;
      try { data = JSON.parse(raw); } catch { return uncertain(); }
      if (response.status === 429) return retryBeforeSend('discord_rate_limited');
      if (response.status >= 200 && response.status < 300
        && typeof data?.id === 'string' && /^[0-9]{15,22}$/.test(data.id)
        && data?.channel_id === request.targetExternalId) {
        return { ok: true };
      }
      if (response.status >= 200 && response.status < 300) return uncertain('discord_malformed_success');
      if (response.status >= 400 && response.status < 500) return permanent('discord_rejected');
      if (response.status >= 500) return uncertain('discord_server_uncertain');
      return uncertain();
    },
  };
}

module.exports = {
  API_BASE, MAX_TEXT, validProviderId, validToken, validChannelId,
  parseConfig, createDiscordTransport,
};
