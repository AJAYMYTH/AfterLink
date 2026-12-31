import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpus, release } from 'node:os';
import { Server, generateDevCerts } from '@ajaymyth/server';
import { Client } from '@ajaymyth/client';
import { SignJWT } from 'jose';
import { stats } from './stats.js';

const warmup = 100;
const iterations = 1000;
const { key, cert } = await generateDevCerts({ commonName: 'localhost' });
const secret = randomBytes(32).toString('base64url');
const issuer = 'local-benchmark';
const audience = 'benchmark-worker';
const token = await new SignJWT({ roles: ['job-api'] })
  .setProtectedHeader({ alg: 'HS256' })
  .setIssuer(issuer)
  .setAudience(audience)
  .setSubject('benchmark-api')
  .setIssuedAt()
  .setExpirationTime('2m')
  .sign(Buffer.from(secret));

const server = new Server({
  host: '127.0.0.1',
  port: 0,
  logger: false,
  tls: { enabled: true, key, cert },
  auth: { type: 'jwt', secret, issuer, audience },
  privateDeployment: { topics: { 'job.completed': ['job-api'] } },
  rateLimit: { enabled: true, requestsPerSecond: 1000, burstSize: 2000 },
});
server.on('job.submit', (req, res) => {
  const { seq } = req.body;
  res.send({ seq, status: 'accepted' });
  server.publish('job.completed', { seq, status: 'done' });
}, {
  type: 'object',
  properties: { seq: { type: 'integer' } },
  required: ['seq'],
}, { roles: ['job-api'] });

await server.listen();
const client = new Client(`afterlinks://127.0.0.1:${server.transport.address().port}`, { auth: token, tls: { ca: cert } });
let receiveEvent;
try {
  await client.connect();
  await client.subscribe('job.completed', (event) => receiveEvent?.(event));
  const latencies = [];
  for (let seq = 0; seq < warmup + iterations; seq++) {
    let timeout;
    const start = performance.now();
    const event = new Promise((resolve) => { receiveEvent = resolve; });
    try {
      const reply = await client.request('job.submit', { seq });
      const timeoutPromise = new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('No completion event received')), 5000);
      });
      const completion = await Promise.race([event, timeoutPromise]);
      assert.equal(reply.seq, seq);
      assert.equal(completion.seq, seq);
      if (seq >= warmup) latencies.push(performance.now() - start);
    } finally {
      receiveEvent = null;
      clearTimeout(timeout);
    }
  }

  console.log(JSON.stringify({
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    workingTreeChanges: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
    runtime: process.version,
    platform: `${process.platform} ${release()} ${process.arch}`,
    cpu: cpus()[0]?.model,
    workload: 'Sequential job request, response, and server event over one verified TLS loopback connection',
    rateLimit: { requestsPerSecond: 1000, burstSize: 2000 },
    warmup,
    iterations,
    latencyMs: stats(latencies),
  }, null, 2));
} finally {
  await client.disconnect();
  await server.close({ force: true });
}
