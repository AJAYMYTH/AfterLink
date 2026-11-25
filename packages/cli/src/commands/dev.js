const { Command } = require('commander');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function resolveEntry(entryArg) {
  if (entryArg) return path.resolve(entryArg);
  const pkgPath = path.resolve('package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.main && fs.existsSync(path.resolve(pkg.main))) {
        return path.resolve(pkg.main);
      }
    } catch {
      // Ignore malformed package.json
    }
  }
  for (const candidate of ['src/index.js', 'index.js', 'server.js']) {
    if (fs.existsSync(path.resolve(candidate))) {
      return path.resolve(candidate);
    }
  }
  return null;
}

const devCommand = new Command('dev')
  .description('Run an AfterLink application with automatic restart on file changes')
  .argument('[entry]', 'Entrypoint file (defaults to package.json main or src/index.js)')
  .option('-w, --watch <dir>', 'Directory to watch for changes', '.')
  .option('--debounce <ms>', 'Restart debounce delay (ms)', '150')
  .action((entryArg, options) => {
    const entry = resolveEntry(entryArg);
    if (!entry) {
      console.error('Could not find an entrypoint file. Pass one explicitly: afterlink dev src/index.js');
      process.exit(1);
    }

    const watchRoot = path.resolve(options.watch);
    const debounceMs = parseInt(options.debounce, 10) || 150;
    let child = null;
    let restarting = false;
    let timer = null;

    const startChild = () => {
      process.stdout.write(`[afterlink dev] Starting ${path.relative(process.cwd(), entry)}\n`);
      child = spawn(process.execPath, [entry], {
        stdio: 'inherit',
        env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'development' },
      });
      child.on('exit', (code) => {
        if (!restarting && code !== 0 && code !== null) {
          process.stdout.write(`[afterlink dev] Process exited with code ${code}. Waiting for file changes...\n`);
        }
      });
    };

    const restartChild = () => {
      if (restarting) return;
      restarting = true;
      if (child && !child.killed) {
        child.once('exit', () => {
          restarting = false;
          startChild();
        });
        child.kill('SIGTERM');
      } else {
        restarting = false;
        startChild();
      }
    };

    startChild();

    let watcher;
    try {
      watcher = fs.watch(watchRoot, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        if (filename.includes('node_modules') || filename.includes('.git')) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          process.stdout.write(`[afterlink dev] Change detected (${filename}), restarting...\n`);
          restartChild();
        }, debounceMs);
      });
    } catch {
      process.stderr.write('[afterlink dev] Recursive file watching unavailable on this platform; running without hot reload.\n');
    }

    const shutdown = () => {
      if (watcher) watcher.close();
      if (child && !child.killed) child.kill('SIGTERM');
      process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

module.exports = { devCommand, resolveEntry };
