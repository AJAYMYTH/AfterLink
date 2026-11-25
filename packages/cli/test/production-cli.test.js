import { describe, it, expect, afterEach } from 'vitest';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Server } from '@ajaymyth/server';

const CLI_PATH = path.join(__dirname, '..', 'bin', 'afterlink.js');

function runCli(args, options = {}) {
  return new Promise((resolve) => {
    execFile('node', [CLI_PATH, ...args], { timeout: 10000, ...options }, (err, stdout, stderr) => {
      resolve({ exitCode: err ? err.code : 0, stdout, stderr: stderr || '' });
    });
  });
}

describe('CLI Production Commands (init, doctor, mcp)', () => {
  const tempDirs = [];
  const servers = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      try { await s.close({ force: true }); } catch {}
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scaffolds microservice and mcp-server templates via afterlink init', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'afterlink-init-'));
    tempDirs.push(tmpBase);

    const svcDir = path.join(tmpBase, 'orders-svc');
    const res1 = await runCli(['init', svcDir, '--template', 'microservice', '--port', '4200']);
    expect(res1.exitCode).toBe(0);
    expect(fs.existsSync(path.join(svcDir, 'package.json'))).toBe(true);
    expect(fs.existsSync(path.join(svcDir, 'src', 'index.js'))).toBe(true);
    expect(fs.existsSync(path.join(svcDir, 'Dockerfile'))).toBe(true);
    expect(fs.existsSync(path.join(svcDir, '.env.example'))).toBe(true);

    const mcpDir = path.join(tmpBase, 'tools-mcp');
    const res2 = await runCli(['init', mcpDir, '--template', 'mcp-server', '--ts', '--no-docker']);
    expect(res2.exitCode).toBe(0);
    expect(fs.existsSync(path.join(mcpDir, 'src', 'index.ts'))).toBe(true);
    expect(fs.existsSync(path.join(mcpDir, 'tsconfig.json'))).toBe(true);
    expect(fs.existsSync(path.join(mcpDir, 'Dockerfile'))).toBe(false);
  });

  it('runs afterlink doctor --json against a running server', async () => {
    const server = new Server({ port: 0, host: '127.0.0.1', logger: false, health: { enabled: true } });
    servers.push(server);
    await server.listen(0);
    const port = server.transport.address().port;

    const { exitCode, stdout } = await runCli(['doctor', `tcp://127.0.0.1:${port}`, '--json']);
    expect(exitCode).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.name === 'server_connectivity').ok).toBe(true);
    expect(report.checks.find((c) => c.name === 'health_probe').ok).toBe(true);
  });

  it('exposes mcp dev and mcp bridge subcommands', async () => {
    const { exitCode, stdout } = await runCli(['mcp', '--help']);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('dev');
    expect(stdout).toContain('bridge');
  });
});
