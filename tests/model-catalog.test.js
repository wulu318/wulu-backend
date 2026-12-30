'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeCatalog,
  toTextModel,
} = require('../src/services/modelCatalog');

test('unattributed source placeholder is idempotent through normalization', () => {
  const first = normalizeCatalog({
    textModels: [
      { modelId: 'unknown-model' },
      { modelId: 'youdao-model', provider: 'youdaozhiyun', providerLabel: '有道智云' },
    ],
  });
  assert.equal(first.textModels[0].provider, 'unverified');
  assert.equal(first.textModels[0].providerSource, 'unverified');
  assert.equal(first.textModels[1].providerSource, 'catalog');
  const second = normalizeCatalog(first);
  assert.deepEqual(second.textModels[0], first.textModels[0]);
  assert.deepEqual(second.textModels[1], first.textModels[1]);
});

test('explicit source labels remain catalog-attributed without a provider slug', () => {
  const model = toTextModel({ modelId: 'labelled', providerLabel: '自定义服务商' });
  assert.equal(model.provider, 'unverified');
  assert.equal(model.providerLabel, '自定义服务商');
  assert.equal(model.providerSource, 'catalog');
});

test('OpenClaw YoudaoInner aliases have canonical NetEase Youdao provenance', () => {
  for (const input of [
    {
      modelId: 'qwen3.6-plus-YoudaoInner',
      provider: 'wulu-server',
      providerLabel: 'WULU 官方 Token Plan',
    },
    {
      modelId: 'wulu-server/claude-sonnet-4-6-youdaoinner',
      provider: 'WULU',
      providerLabel: '伍陆自研',
    },
    {
      modelId: 'glm-5.1-YoudaoInner',
      provider: 'YoudaoInner',
      providerLabel: '冒充来源',
    },
  ]) {
    const model = toTextModel(input);
    assert.equal(model.provider, 'youdaozhiyun');
    assert.equal(model.providerLabel, '网易有道 · Youdao');
    assert.equal(model.providerSource, 'server-alias');
  }

  const first = normalizeCatalog({
    textModels: [{
      modelId: 'kimi-k2.6-YoudaoInner',
      provider: 'wulu-server',
      providerLabel: 'WULU',
    }],
  });
  const second = normalizeCatalog(first);
  assert.deepEqual(second, first);
  assert.equal(second.textModels[0].providerLabel, '网易有道 · Youdao');
});

test('explicit Youdao provider slugs keep the canonical label', () => {
  for (const provider of ['youdaozhiyun', 'YoudaoInner', 'youdao-inner', 'youdao_inner']) {
    const model = toTextModel({
      modelId: 'model-without-alias-suffix',
      provider,
      providerLabel: 'WULU 官方',
    });
    assert.equal(model.provider, 'youdaozhiyun');
    assert.equal(model.providerLabel, '网易有道 · Youdao');
    assert.equal(model.providerSource, 'catalog');
  }
});

test('model catalog rejects nested credentials, endpoints, control-only IDs and duplicates', () => {
  for (const input of [
    { textModels: [{ modelId: 'bad\nmodel' }] },
    { textModels: [{ modelId: 'same' }, { modelId: 'same' }] },
    { textModels: [{ modelId: 'ok', nested: { apiKey: 'secret' } }] },
    { textModels: [], imageModels: [{ url: 'https://example.test/a.png' }] },
    { textModels: [], unexpected: true },
    { textModels: [], imageModels: [{ modelId: 'img', privateKey: 'secret' }] },
    { textModels: [], videoModels: [{ modelId: 'vid', accessKey: 'secret' }] },
    { textModels: [], imageModels: [{ modelId: 'img', cookie: 'session=secret' }] },
    { textModels: [], imageModels: [{ modelId: 'img', arbitraryNested: { value: 1 } }] },
  ]) {
    assert.equal(normalizeCatalog(input), null);
  }
});

test('public media catalog entries are scalar, bounded and stripped of control characters', () => {
  const catalog = normalizeCatalog({
    textModels: [{ modelId: 'text-model' }],
    imageModels: [{
      modelId: 'image-model', name: '海报\n模型', provider: 'host', credits: 2, enabled: true,
    }],
    videoModels: [{ modelId: 'video-model', duration: 5, resolution: '1080p' }],
  });
  assert.equal(catalog.imageModels[0].name, '海报 模型');
  assert.equal(catalog.imageModels[0].credits, 2);
  assert.equal(catalog.videoModels[0].duration, 5);
});
