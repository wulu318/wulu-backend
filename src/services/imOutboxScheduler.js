'use strict';

const { createOutboxWorker } = require('./imOutboxWorker');
const { createTelegramTransport } = require('./imTelegramAdapter');
const { createFeishuTransport } = require('./imFeishuAdapter');
const { createSlackTransport } = require('./imSlackAdapter');
const { createDingTalkTransport } = require('./imDingTalkAdapter');
const { createWecomTransport } = require('./imWecomAdapter');
const { createWechatTransport } = require('./imWechatAdapter');
const { createDiscordTransport } = require('./imDiscordAdapter');
const { createQqTransport } = require('./imQqAdapter');

function createOutboxScheduler({
  worker,
  intervalMs,
  onSummary = () => {},
  onError = () => {},
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}) {
  const enabled = Boolean(worker && worker.enabled);
  const delay = Number.isSafeInteger(intervalMs) && intervalMs >= 250 && intervalMs <= 60000
    ? intervalMs : worker?.pollMs;
  let timer = null;
  let running = false;
  let stopped = false;
  async function tick() {
    if (!enabled || running || stopped) return null;
    running = true;
    try {
      const summary = await worker.runOnce();
      onSummary(summary);
      return summary;
    } catch {
      onError({ code: 'outbox_worker_failed' });
      return null;
    } finally {
      running = false;
    }
  }
  function start() {
    if (!enabled || timer) return false;
    stopped = false;
    timer = setIntervalImpl(() => { void tick(); }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return true;
  }
  function stop() {
    stopped = true;
    if (timer) {
      clearIntervalImpl(timer);
      timer = null;
    }
  }
  return { enabled, intervalMs: delay || 0, start, stop, tick };
}

function createConfiguredTransport({
  env = process.env,
  fetchImpl = globalThis.fetch,
  secretResolver = null,
} = {}) {
  const telegram = createTelegramTransport({ env, fetchImpl, secretResolver });
  const feishu = createFeishuTransport({ env, fetchImpl, secretResolver });
  const slack = createSlackTransport({ env, fetchImpl, secretResolver });
  const dingtalk = createDingTalkTransport({ env, fetchImpl, secretResolver });
  const wecom = createWecomTransport({ env, fetchImpl, secretResolver });
  const wechat = createWechatTransport({ env, fetchImpl, secretResolver });
  const discord = createDiscordTransport({ env, fetchImpl, secretResolver });
  const qq = createQqTransport({ env, fetchImpl, secretResolver });
  return {
    async send(request) {
      if (request?.platform === 'telegram') return telegram.send(request);
      if (request?.platform === 'feishu' || request?.platform === 'lark') {
        return feishu.send(request);
      }
      if (request?.platform === 'slack') return slack.send(request);
      if (request?.platform === 'dingtalk') return dingtalk.send(request);
      if (request?.platform === 'wecom') return wecom.send(request);
      if (request?.platform === 'wechat') return wechat.send(request);
      if (request?.platform === 'discord') return discord.send(request);
      if (request?.platform === 'qq') return qq.send(request);
      return {
        ok: false, retryable: false, notDelivered: true, code: 'provider_not_configured',
      };
    },
  };
}

function createConfiguredOutboxScheduler({
  db,
  env = process.env,
  fetchImpl = globalThis.fetch,
  secretResolver = null,
  onSummary = () => {},
  onError = () => {},
  setIntervalImpl,
  clearIntervalImpl,
} = {}) {
  const transport = createConfiguredTransport({ env, fetchImpl, secretResolver });
  const worker = createOutboxWorker({ db, env, transport });
  if (!worker.enabled) {
    return createOutboxScheduler({ worker, onSummary, onError });
  }
  return createOutboxScheduler({
    worker,
    intervalMs: worker.pollMs,
    onSummary,
    onError,
    ...(setIntervalImpl ? { setIntervalImpl } : {}),
    ...(clearIntervalImpl ? { clearIntervalImpl } : {}),
  });
}

module.exports = {
  createOutboxScheduler,
  createConfiguredOutboxScheduler,
  createConfiguredTransport,
};
