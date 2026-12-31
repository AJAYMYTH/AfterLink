const fs = require('node:fs');
const path = require('node:path');
const { version } = require('../../package.json');

function buildPrivateServiceFiles({ name, port, ts, docker }) {
  const manifest = {
    name,
    version: '0.1.0',
    private: true,
    main: 'src/worker.js',
    engines: { node: '>=22.18.0' },
    scripts: {
      demo: 'node src/demo.js',
      start: 'node --env-file-if-exists=.env src/worker.js',
      submit: 'node --env-file-if-exists=.env src/api.js',
    },
    dependencies: {
      '@afterlink/server': version,
      '@afterlink/client': version,
      jose: '^6.3.1',
    },
  };

  const files = {
    'package.json': JSON.stringify(manifest, null, 2) + '\n',
    '.gitignore': 'node_modules/\n.env\n*.pem\n',
    '.env.example': `# Worker settings. Supply the key and signing secret through your deployment.
HOST=127.0.0.1
PORT=${port}
AFTERLINK_TLS_KEY_FILE=
AFTERLINK_TLS_CERT_FILE=
AFTERLINK_JWT_SECRET=
AFTERLINK_JWT_ISSUER=
AFTERLINK_JWT_AUDIENCE=

# API settings. The CA file is optional when Node.js already trusts the issuer.
AFTERLINK_URL=afterlinks://localhost:${port}
AFTERLINK_CA_FILE=
AFTERLINK_TOKEN=
`,
    'README.md': `# ${name}

Run \`npm install\` and \`npm run demo\` on Node.js 22 or later. The demo generates short-lived credentials in memory and listens on loopback. It prints an accepted response and a completion event for \`demo-job\`.

For a private deployment, configure the worker with a certificate and key for its private DNS name, plus the token issuer, audience, and signing secret. Start it with \`npm start\`.

Configure the API with the worker's \`afterlinks://\` URL, its trusted CA if needed, and a short-lived service token issued with the \`job-api\` role. Run \`npm run submit -- job-123\`. With Docker, mount the certificate files and bind to the worker's private interface.

See the [private deployment guide](https://github.com/AJAYMYTH/AfterLink/blob/main/docs/private-deployment.md) for credential requirements, migration, and reconnect behavior.
`,
  };

  for (const filename of ['worker.js', 'api.js', 'demo.js']) {
    files[`src/${filename}`] = fs.readFileSync(path.join(__dirname, '..', 'templates', 'private-service', filename), 'utf8');
  }
  if (ts) {
    manifest.scripts.start = 'node --env-file-if-exists=.env src/index.ts';
    manifest.main = 'src/index.ts';
    files['package.json'] = JSON.stringify(manifest, null, 2) + '\n';
    files['src/index.ts'] = `const { startWorker } = require('./worker.js');

startWorker().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
`;
  }
  if (docker) {
    files.Dockerfile = `FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src/ src/
USER node
EXPOSE ${port}
CMD ["npm", "start"]
`;
  }
  return files;
}

module.exports = { buildPrivateServiceFiles };
