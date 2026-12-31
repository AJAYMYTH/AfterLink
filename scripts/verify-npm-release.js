const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const { version } = require('../package.json');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'afterlink-release-'));
const stage = path.join(temporary, 'workspace');
const artifacts = path.join(temporary, 'packages');
const starter = path.join(temporary, 'starter');
const consumer = path.join(temporary, 'consumer');
const packages = ['afterlink', 'core', 'server', 'client', 'app', 'mcp', 'cli', 'cluster', 'browser'];

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 120000,
  });
}

function install(cwd, tarballs) {
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', '--package-lock=false', ...tarballs], cwd);
}

try {
  fs.mkdirSync(path.join(stage, 'scripts'), { recursive: true });
  fs.mkdirSync(artifacts);
  fs.mkdirSync(consumer);

  for (const file of ['package.json', 'pnpm-workspace.yaml', 'scripts/prepare-npm-publish.js']) {
    fs.copyFileSync(path.join(root, file), path.join(stage, file));
  }
  fs.cpSync(path.join(root, 'packages'), path.join(stage, 'packages'), {
    recursive: true,
    filter: (source) => !['node_modules', 'coverage'].includes(path.basename(source)),
  });

  run(process.execPath, ['scripts/prepare-npm-publish.js'], stage);
  const filters = packages.flatMap((name) => ['--filter', `./packages/${name}`]);
  run('pnpm', [...filters, 'pack', '--pack-destination', artifacts], stage);
  const tarballs = packages.map((name) => {
    const basename = name === 'afterlink' ? name : `afterlink-${name}`;
    return path.join(artifacts, `${basename}-${version}.tgz`);
  });
  for (const file of tarballs) assert.ok(fs.existsSync(file), `Missing artifact: ${file}`);

  fs.writeFileSync(path.join(consumer, 'package.json'), '{"private":true}\n');
  install(consumer, tarballs);
  run(process.execPath, ['-e', "const { Server, Client } = require('afterlink'); if (!Server || !Client) process.exit(1);"], consumer);
  run('npm', ['exec', '--no', '--', 'afterlink', 'init', starter, '--name', 'release-smoke', '--template', 'private-service', '--no-docker'], consumer);
  install(starter, tarballs);
  const output = run('npm', ['run', 'demo'], starter);
  assert.match(output, /Response.*demo-job.*accepted/);
  assert.match(output, /Event.*demo-job.*done/);
  const revision = run('git', ['rev-parse', 'HEAD'], root).trim();
  const changed = Boolean(run('git', ['status', '--porcelain'], root).trim());
  process.stdout.write(output);
  console.log(`Verified AfterLink ${version} package candidate from ${revision}${changed ? ' plus working tree changes' : ''}.`);
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  throw error;
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
