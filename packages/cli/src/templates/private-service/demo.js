const { randomBytes } = require('node:crypto');
const { generateDevCerts } = require('@afterlink/server');
const { createWorker } = require('./worker');
const { submitJob } = require('./api');

async function main() {
  const { SignJWT } = await import('jose');
  const { key, cert } = await generateDevCerts({ commonName: 'localhost' });
  const secret = randomBytes(32).toString('base64url');
  const issuer = 'afterlink-local-demo';
  const audience = 'job-worker';
  const token = await new SignJWT({ roles: ['job-api'] })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject('local-job-api')
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(Buffer.from(secret));

  const worker = createWorker({ host: '127.0.0.1', port: 0, key, cert, secret, issuer, audience });
  await worker.listen();
  try {
    const result = await submitJob({
      url: `afterlinks://127.0.0.1:${worker.transport.address().port}`,
      token,
      ca: cert,
      jobId: 'demo-job',
    });
    console.log('Response', result.response);
    console.log('Event', result.event);
  } finally {
    await worker.close({ force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
