'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const FIXED_ROUTES = new Set([
  '/api/plans',
  '/api/plans/policy',
  '/api/models/pricing-catalog',
]);
const NO_STORE_ROUTES = new Set([
  '/api/plans/policy',
  '/api/models/pricing-catalog',
]);
const DEFAULT_RESTART_DELAYS_MS = [100, 500, 2_000, 5_000, 15_000, 30_000];
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_STARTUP_LINE_BYTES = 4096;
const STOP_TIMEOUT_MS = 1500;

function parseEnabled(value) {
  return typeof value === 'string'
    && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function boundedInteger(value, fallback, minimum, maximum) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) return fallback;
  return parsed;
}

function defaultBinaryPath(cwd) {
  const name = process.platform === 'win32' ? 'wulu-policy.exe' : 'wulu-policy';
  return path.join(cwd, 'rust', 'policy', 'target', 'release', name);
}

function resolveRustPolicyConfig(env = process.env, cwd = process.cwd()) {
  const configuredBinary = env.WULU_RUST_POLICY_BIN;
  const database = env.DATABASE_PATH
    ? path.resolve(cwd, env.DATABASE_PATH)
    : path.resolve(cwd, 'data', 'wulu.db');
  return Object.freeze({
    enabled: parseEnabled(env.WULU_RUST_POLICY_ENABLED),
    binaryPath: configuredBinary
      ? path.resolve(cwd, configuredBinary)
      : defaultBinaryPath(cwd),
    databasePath: database,
    startupTimeoutMs: boundedInteger(env.WULU_RUST_POLICY_STARTUP_TIMEOUT_MS, 5_000, 100, 30_000),
    requestTimeoutMs: boundedInteger(env.WULU_RUST_POLICY_REQUEST_TIMEOUT_MS, 750, 50, 5_000),
  });
}

function safeChildEnvironment(env = process.env) {
  const child = {};
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR']) {
      if (typeof env[key] === 'string' && env[key].length <= 1024) child[key] = env[key];
    }
  }
  return child;
}

function validRestartDelays(value) {
  if (!Array.isArray(value)
    || value.length === 0
    || value.some(delay => !Number.isInteger(delay) || delay < 10 || delay > 60_000)) {
    return DEFAULT_RESTART_DELAYS_MS;
  }
  return value;
}

class RustPolicyRuntime {
  constructor(options = {}) {
    const env = options.env || process.env;
    const config = resolveRustPolicyConfig(env, options.cwd || process.cwd());
    this.enabled = options.enabled === undefined ? config.enabled : options.enabled === true;
    this.binaryPath = options.launch && options.launch.command
      ? path.resolve(options.launch.command)
      : config.binaryPath;
    this.prefixArgs = Array.isArray(options.launch && options.launch.prefixArgs)
      ? options.launch.prefixArgs.filter(value => typeof value === 'string')
      : [];
    this.databasePath = path.resolve(options.databasePath || config.databasePath);
    this.startupTimeoutMs = boundedInteger(
      options.startupTimeoutMs,
      config.startupTimeoutMs,
      100,
      30_000,
    );
    this.requestTimeoutMs = boundedInteger(
      options.requestTimeoutMs,
      config.requestTimeoutMs,
      50,
      5_000,
    );
    this.restartDelaysMs = validRestartDelays(options.restartDelaysMs);
    this.logger = options.logger || console;
    this._spawn = options.spawn || spawn;
    this._request = options.request || http.request;
    this._safeEnv = options.childEnv || safeChildEnvironment(env);
    this._child = null;
    this._port = null;
    this._ready = false;
    this._stopping = false;
    this._generation = 0;
    this._restarts = 0;
    this._restartIndex = 0;
    this._restartTimer = null;
    this._starting = null;
    this._lastFailure = null;
  }

  status() {
    return {
      enabled: this.enabled,
      ready: this._ready,
      restarts: this._restarts,
      lastFailure: this._lastFailure,
    };
  }

  start() {
    if (!this.enabled) return Promise.resolve(false);
    this._stopping = false;
    if (this._child && this._ready) return Promise.resolve(true);
    if (this._starting) return this._starting;
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    return this._launchOnce();
  }

  _launchOnce() {
    if (!this.enabled || this._stopping) return Promise.resolve(false);
    if (this._starting) return this._starting;
    const attempt = this._spawnAndWait()
      .then(ready => {
        if (!ready && !this._stopping) this._scheduleRestart();
        return ready;
      })
      .finally(() => {
        if (this._starting === attempt) this._starting = null;
      });
    this._starting = attempt;
    return attempt;
  }

  _scheduleRestart() {
    if (!this.enabled || this._stopping || this._restartTimer) return;
    const delay = this.restartDelaysMs[
      Math.min(this._restartIndex, this.restartDelaysMs.length - 1)
    ];
    this._restartIndex += 1;
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      this._restarts += 1;
      this._launchOnce();
    }, delay);
    if (typeof this._restartTimer.unref === 'function') this._restartTimer.unref();
  }

  _failStartup(child, code, settle) {
    if (this._child === child) {
      this._child = null;
      this._ready = false;
      this._port = null;
      this._lastFailure = code;
    }
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      // The startup timeout/error already made this attempt unavailable.
    }
    settle(false);
  }

  _spawnAndWait() {
    return new Promise(resolve => {
      try {
        if (!fs.statSync(this.binaryPath).isFile()) {
          this._lastFailure = 'binary_not_file';
          this.logger.error('[Rust policy] startup failed: binary_not_file');
          resolve(false);
          return;
        }
      } catch {
        this._lastFailure = 'binary_missing';
        this.logger.error('[Rust policy] startup failed: binary_missing');
        resolve(false);
        return;
      }

      let child;
      try {
        child = this._spawn(
          this.binaryPath,
          [...this.prefixArgs, this.databasePath, '0'],
          {
            env: this._safeEnv,
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
      } catch {
        this._lastFailure = 'spawn_failed';
        this.logger.error('[Rust policy] startup failed: spawn_failed');
        resolve(false);
        return;
      }

      this._child = child;
      this._ready = false;
      this._port = null;
      let settled = false;
      let output = '';
      let timer = null;
      const settle = value => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      const fail = code => {
        if (settled) return;
        this._lastFailure = code;
        this.logger.error(`[Rust policy] startup failed: ${code}`);
        this._failStartup(child, code, settle);
      };

      timer = setTimeout(() => fail('startup_timeout'), this.startupTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      child.once('error', () => fail('spawn_error'));
      child.once('exit', (code, signal) => {
        if (!settled) {
          fail('exited_before_ready');
          return;
        }
        if (this._child !== child) return;
        this._child = null;
        this._ready = false;
        this._port = null;
        this._lastFailure = signal ? 'runtime_signaled' : 'runtime_exited';
        this.logger.error('[Rust policy] runtime became unavailable; using Express fallback');
        if (!this._stopping) this._scheduleRestart();
      });
      if (child.stdout) {
        child.stdout.on('data', chunk => {
          if (settled) return;
          output += chunk.toString('utf8');
          const newline = output.indexOf('\n');
          if (newline < 0) {
            if (Buffer.byteLength(output, 'utf8') > MAX_STARTUP_LINE_BYTES) {
              fail('startup_line_too_large');
            }
            return;
          }
          const line = output.slice(0, newline).trim();
          const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(line);
          const port = match ? Number(match[1]) : 0;
          if (!match || port < 1 || port > 65_535) {
            fail('invalid_startup_address');
            return;
          }
          this._ready = true;
          this._port = port;
          this._generation += 1;
          this._restartIndex = 0;
          this._lastFailure = null;
          this.logger.log(`[Rust policy] ready on 127.0.0.1:${port}`);
          settle(true);
        });
      } else {
        fail('missing_stdout');
      }
      if (child.stderr) child.stderr.resume();
    });
  }

  middleware() {
    return (req, res, next) => {
      if (!this.enabled
        || req.method !== 'GET'
        || typeof req.path !== 'string'
        || !FIXED_ROUTES.has(req.path)
        || !this._ready
        || !this._port
        || !this._child
        || this._child.exitCode !== null
        || this._child.signalCode !== null) {
        next();
        return;
      }
      this._forward(req.path, this._generation, res, next);
    };
  }

  _forward(route, generation, res, next) {
    let settled = false;
    let request;
    const completeFallback = () => {
      if (settled) return;
      settled = true;
      next();
    };
    try {
      request = this._request({
        hostname: '127.0.0.1',
        port: this._port,
        path: route,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-store',
        },
        agent: false,
      }, response => {
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          if (settled) return;
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            response.destroy();
            this._retire(generation, 'response_too_large');
            completeFallback();
            return;
          }
          chunks.push(chunk);
        });
        response.once('error', () => {
          if (settled) return;
          this._retire(generation, 'response_error');
          completeFallback();
        });
        response.once('end', () => {
          if (settled) return;
          const contentType = String(response.headers['content-type'] || '').toLowerCase();
          const cacheControl = String(response.headers['cache-control'] || '').toLowerCase();
          const body = Buffer.concat(chunks);
          let validJson = false;
          const noStoreValid = !NO_STORE_ROUTES.has(route)
            || cacheControl.split(',').some(value => value.trim() === 'no-store');
          if (response.statusCode === 200
            && contentType.startsWith('application/json')
            && noStoreValid) {
            try {
              JSON.parse(body.toString('utf8'));
              validJson = true;
            } catch {
              validJson = false;
            }
          }
          if (!validJson) {
            // 503 is a valid upstream response. Keep the supervisor alive and
            // let Express try the same SQLite read before claiming failure.
            if (response.statusCode !== 503) this._retire(generation, 'invalid_response');
            completeFallback();
            return;
          }
          settled = true;
          res.status(200);
          res.set('Content-Type', 'application/json; charset=utf-8');
          if (NO_STORE_ROUTES.has(route)) res.set('Cache-Control', 'no-store');
          res.end(body);
        });
      });
    } catch {
      this._retire(generation, 'request_failed');
      completeFallback();
      return;
    }
    request.once('error', () => {
      if (settled) return;
      this._retire(generation, 'transport_error');
      completeFallback();
    });
    request.setTimeout(this.requestTimeoutMs, () => {
      if (settled) return;
      request.destroy();
      this._retire(generation, 'request_timeout');
      completeFallback();
    });
    request.end();
  }

  _retire(generation, code) {
    if (generation !== this._generation || !this._child) return;
    const child = this._child;
    this._child = null;
    this._ready = false;
    this._port = null;
    this._lastFailure = code;
    this.logger.error(`[Rust policy] request path failed: ${code}; using Express fallback`);
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      // The process is already unavailable; Express remains the fallback.
    }
    if (!this._stopping) this._scheduleRestart();
  }

  async stop() {
    this._stopping = true;
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    const child = this._child;
    this._child = null;
    this._ready = false;
    this._port = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        } catch {
          // The process is already being reaped.
        }
        finish();
      }, STOP_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      child.once('exit', finish);
      try {
        child.kill();
      } catch {
        finish();
      }
    });
  }
}

function createRustPolicyRuntime(options = {}) {
  return new RustPolicyRuntime(options);
}

module.exports = {
  FIXED_ROUTES,
  RustPolicyRuntime,
  createRustPolicyRuntime,
  resolveRustPolicyConfig,
};
