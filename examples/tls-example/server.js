const { Server, generateDevCerts } = require('@ajaymyth/server');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

async function main() {
  console.log('🔐 Generating development certificates...');
  const { key, cert } = await generateDevCerts({
    commonName: 'localhost',
  });
  console.log('✅ Dev certificates generated');

  const server = new Server({
    port: 4443,
    host: '127.0.0.1',
    tls: {
      enabled: true,
      key,
      cert,
    },
  });

  server.on('ping', async (req, res) => {
    console.log(`[TLS] Received ping from ${req.connection?.remoteAddress || 'unknown'}`);
    res.send({ message: 'pong', encrypted: true, timestamp: Date.now() });
  });

  server.on('echo', async (req, res) => {
    res.send({ echo: req.body, encrypted: true });
  });

  await server.listen();
  const certificateFile = join(mkdtempSync(join(tmpdir(), 'afterlink-tls-')), 'localhost.pem');
  writeFileSync(certificateFile, cert);
  console.log('🔒 TLS Server running on afterlinks://127.0.0.1:4443');
  console.log(`Start the client with the trusted certificate: node client.js "${certificateFile}"`);
  console.log('Press Ctrl+C to stop');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
