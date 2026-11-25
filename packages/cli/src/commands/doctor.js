const { Command } = require('commander');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { Client } = require('@ajaymyth/client');

async function runDoctor({ cwd = process.cwd(), url = null, tls = false, auth = null, timeout = 3000 } = {}) {
  const checks = [];

  const majorNode = parseInt(process.versions.node.split('.')[0], 10);
  checks.push({
    name: 'node_version',
    ok: majorNode >= 20,
    detail: `v${process.versions.node} (requires >=20)`,
  });

  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const afterlinkDeps = Object.keys(allDeps).filter((d) => d.includes('afterlink') || d.startsWith('@ajaymyth/'));
    checks.push({
      name: 'package_json',
      ok: true,
      detail: `${pkg.name || 'unnamed'} (${afterlinkDeps.length} AfterLink deps)`,
    });
  } else {
    checks.push({ name: 'package_json', ok: false, detail: 'No package.json in current directory' });
  }

  const envExamplePath = path.join(cwd, '.env.example');
  const envPath = path.join(cwd, '.env');
  if (fs.existsSync(envExamplePath)) {
    const exampleKeys = fs.readFileSync(envExamplePath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => l.split('=')[0].trim());
    const envExists = fs.existsSync(envPath);
    checks.push({
      name: 'env_config',
      ok: envExists || exampleKeys.length === 0,
      detail: envExists
        ? `.env present (${exampleKeys.length} documented keys in .env.example)`
        : `.env missing (${exampleKeys.length} keys defined in .env.example)`,
    });
  }

  if (url) {
    const fullUrl = url.includes('://') ? url : `${tls ? 'afterlinks' : 'tcp'}://${url}`;
    const parsed = new URL(fullUrl);
    const client = new Client(fullUrl, {
      connectTimeout: timeout,
      timeout,
      auth,
      tls: parsed.protocol === 'afterlinks:' ? { rejectUnauthorized: false } : undefined,
    });
    const start = Date.now();
    try {
      const ack = await client.connect();
      checks.push({
        name: 'server_connectivity',
        ok: true,
        detail: `${fullUrl} connected in ${Date.now() - start}ms (${client.getProtocolVersion() === 2 ? 'AL/2' : 'AL/1.1'}, server=${ack?.server_version || 'unknown'})`,
      });
      await client.disconnect();
    } catch (err) {
      checks.push({
        name: 'server_connectivity',
        ok: false,
        detail: `${fullUrl} failed: ${err.message}`,
      });
    }

    if (parsed.protocol !== 'afterlinks:') {
      const healthResult = await new Promise((resolve) => {
        const req = http.get(
          {
            hostname: parsed.hostname,
            port: parseInt(parsed.port, 10) || 4000,
            path: '/__health',
            timeout: 1500,
          },
          (res) => {
            let body = '';
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode, body }));
          }
        );
        req.on('error', (err) => resolve({ ok: false, error: err.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
      });
      checks.push({
        name: 'health_probe',
        ok: healthResult.ok,
        detail: healthResult.ok ? `/__health HTTP 200` : `/__health unreachable (${healthResult.status || healthResult.error})`,
      });
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

const doctorCommand = new Command('doctor')
  .description('Diagnose project setup, environment config, and live AfterLink server health')
  .argument('[url]', 'Optional server URL or host:port to probe')
  .option('--tls', 'Use TLS (afterlinks://)', false)
  .option('--auth <token>', 'JWT token for handshake probe')
  .option('-t, --timeout <ms>', 'Probe timeout (ms)', '3000')
  .option('-j, --json', 'Output diagnostics as JSON', false)
  .action(async (url, options) => {
    const report = await runDoctor({
      cwd: process.cwd(),
      url: url || null,
      tls: options.tls,
      auth: options.auth || null,
      timeout: parseInt(options.timeout, 10) || 3000,
    });

    if (options.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      process.stdout.write('\nAfterLink Doctor\n\n');
      for (const c of report.checks) {
        const icon = c.ok ? '[PASS]' : '[FAIL]';
        process.stdout.write(`  ${icon} ${c.name}: ${c.detail}\n`);
      }
      process.stdout.write('\n');
    }

    process.exit(report.ok ? 0 : 1);
  });

module.exports = { doctorCommand, runDoctor };
