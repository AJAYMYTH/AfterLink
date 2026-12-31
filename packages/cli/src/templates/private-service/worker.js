const { readFileSync } = require('node:fs');
const { Server } = require('@afterlink/server');

const jobSchema = {
  type: 'object',
  properties: { jobId: { type: 'string', minLength: 1, maxLength: 128 } },
  required: ['jobId'],
};

function createWorker({ host = '127.0.0.1', port, key, cert, secret, issuer, audience }) {
  const server = new Server({
    host,
    port,
    tls: { enabled: true, key, cert },
    auth: { type: 'jwt', secret, issuer, audience },
    privateDeployment: { topics: { 'job.completed': ['job-api'] } },
  });

  server.on('job.submit', (req, res) => {
    const { jobId } = req.body;
    res.send({ jobId, status: 'accepted' });
    // Replace this example with real work, then publish its completion.
    server.publish('job.completed', { jobId, status: 'done' });
  }, jobSchema, { roles: ['job-api'] });

  return server;
}

async function startWorker() {
  const server = createWorker({
    host: process.env.HOST,
    port: Number(process.env.PORT || 4000),
    key: readFileSync(process.env.AFTERLINK_TLS_KEY_FILE),
    cert: readFileSync(process.env.AFTERLINK_TLS_CERT_FILE),
    secret: process.env.AFTERLINK_JWT_SECRET,
    issuer: process.env.AFTERLINK_JWT_ISSUER,
    audience: process.env.AFTERLINK_JWT_AUDIENCE,
  });
  server.handleProcessSignals();
  await server.listen();
}

if (require.main === module) {
  startWorker().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { createWorker, startWorker };
