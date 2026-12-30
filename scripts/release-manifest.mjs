import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const options = { artifacts: [] };
for (let i = 0; i < args.length; i += 1) {
  const key = args[i];
  const value = args[i + 1];
  if (['--output', '--product', '--support'].includes(key) && value) {
    options[key.slice(2)] = value;
    i += 1;
  } else if (key === '--artifact' && value) {
    options.artifacts.push(value);
    i += 1;
  } else {
    throw new Error('invalid arguments');
  }
}
if (!options.output || !options.product || !options.support) {
  throw new Error('missing manifest options');
}

const command = (program, argv) => {
  const result = spawnSync(program, argv, { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
};
const artifacts = options.artifacts.map((entry) => {
  const split = entry.indexOf('=');
  if (split <= 0 || split === entry.length - 1) throw new Error('invalid artifact');
  const label = entry.slice(0, split);
  const path = resolve(root, entry.slice(split + 1));
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error('artifact is not a file');
  return {
    label,
    name: basename(path),
    size: stat.size,
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
  };
});
if (artifacts.length === 0) throw new Error('no artifacts');
const manifest = {
  schemaVersion: 1,
  product: options.product,
  support: options.support,
  generatedAt: new Date().toISOString(),
  source: {
    commit: command('git', ['rev-parse', 'HEAD']),
    branch: command('git', ['branch', '--show-current']),
    trackedChanges: command('git', ['status', '--porcelain', '--untracked-files=no']),
  },
  runtime: {
    os: process.platform,
    arch: process.arch,
    node: process.version,
    rustc: command('rustc', ['--version']),
    cargo: command('cargo', ['--version']),
    runnerOs: process.env.RUNNER_OS || null,
    runnerArch: process.env.RUNNER_ARCH || null,
    runId: process.env.GITHUB_RUN_ID || null,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT || null,
  },
  artifacts,
};
if (manifest.source.commit === null) manifest.source = { available: false };
const output = resolve(root, options.output);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({
  product: manifest.product,
  support: manifest.support,
  artifacts: manifest.artifacts.map(({ label, sha256 }) => ({ label, sha256 })),
}));
