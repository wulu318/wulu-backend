'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const publicDir = path.join(__dirname, '../public');
const read = (name) => fs.readFileSync(path.join(publicDir, name), 'utf8');

function luminance(hex) {
  const channels = [1, 3, 5]
    .map((index) => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(first, second) {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('shared WULU web theme stays accessible and respects motion preferences', () => {
  const css = read('web-ui.css');
  assert.match(css, /--wulu-bg: #070b12/);
  assert.match(css, /--wulu-accent: #79adff/);
  assert.ok(contrast('#f4f7fc', '#070b12') >= 7);
  assert.ok(contrast('#c8d3e4', '#111a2a') >= 7);
  assert.ok(contrast('#91a0b7', '#111a2a') >= 4.5);
  assert.ok(contrast('#79adff', '#070b12') >= 4.5);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.match(css, /\.page-heading/);
  assert.match(css, /\.plan-assurances/);
});

test('home, portal and admin load the shared theme after their base stylesheet', () => {
  for (const [page, base] of [
    ['index.html', '/wulu.css'],
    ['portal/index.html', '/console.css'],
    ['admin.html', '/console.css'],
  ]) {
    const html = read(page);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1(?:\.0)?">/, `${page} needs a viewport`);
    assert.match(html, /<meta name="theme-color" content="#070b12">/);
    const baseAt = html.indexOf(base);
    const sharedAt = html.indexOf('/web-ui.css');
    assert.ok(baseAt >= 0 && sharedAt > baseAt, `${page} must load web-ui.css after ${base}`);
  }
});

test('admin shell exposes live loading state, grouped navigation and parseable behavior', () => {
  const html = read('admin.html');
  assert.doesNotMatch(html, /--gold:#FFD700/);
  assert.match(html, /class="admin-presence"/);
  assert.match(html, /class="nav-label"/);
  assert.match(html, /main\.setAttribute\('aria-busy', 'true'\)/);
  assert.match(html, /document\.title = `\$\{titles\[tab\]/);
  assert.match(html, /<header class="page-heading">/);
  const script = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(script);
  assert.doesNotThrow(() => new vm.Script(script[1]));
});

test('account portal exposes accessible feedback and no stale gold-only theme', () => {
  const html = read('portal/index.html');
  assert.doesNotMatch(html, /--gold:#FFD700/);
  assert.match(html, /id="loginError" role="alert" aria-live="assertive"/);
  assert.match(html, /id="regSuccess" role="status" aria-live="polite"/);
  assert.match(html, /role="progressbar" aria-label="密码强度"/);
  assert.match(html, /aria-valuenow/);
  assert.match(html, /class="portal-kicker"/);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new vm.Script(scripts[0][1]));
});

test('home examples cover agent work and Token Plan remains informational', () => {
  const html = read('index.html');
  const home = read('home.js');
  const plan = read('portal/plan.js');
  assert.equal((html.match(/aria-pressed="(?:true|false)"/g) || []).length, 4);
  assert.match(home, /代码交付|失败测试/);
  assert.match(plan, /model\.providerLabel/);
  assert.match(plan, /无需付款/);
  assert.match(plan, /aria-busy="true"/);
  assert.doesNotMatch(plan, /checkout|支付宝|微信支付|购买套餐/i);
});
