# Connect two Node.js services

The protected starter connects an API service to a worker on a private network. The API calls `job.submit` and listens on `job.completed`. The worker validates the request, responds, and publishes the completion event. Use Node.js 22.18 or later.

## Try the same flow locally

These commands create and run the starter after 2.1.0 is published.

```bash
npm exec --yes --package=@afterlink/cli@2.1.0 -- afterlink init jobs --template private-service
cd jobs
npm install
npm run demo
```

The demo prints an accepted response and a completion event.

```text
Response { jobId: 'demo-job', status: 'accepted' }
Event { jobId: 'demo-job', status: 'done' }
```

The demo uses a loopback listener, a fresh signing secret, a short-lived token, and a temporary certificate trusted by the demo client. To verify the unpublished candidate from a source checkout, install workspace dependencies and run `pnpm test:npm-release`. It packs the public packages in a temporary directory and runs this demo from a clean npm install.

## Deploy on a private network

1. Bind the worker to its private interface and restrict which workloads can reach its port. Point a private DNS name at the worker. Give the worker a certificate and key for that DNS name.
2. Set the worker's `HOST`, `PORT`, `AFTERLINK_TLS_KEY_FILE`, and `AFTERLINK_TLS_CERT_FILE`. Use the private interface address for `HOST` and PEM files for the certificate chain and key.
3. Set `AFTERLINK_JWT_ISSUER`, `AFTERLINK_JWT_AUDIENCE`, and `AFTERLINK_JWT_SECRET` on the worker. Use an independently generated signing secret of at least 32 random bytes and keep it in the issuer and worker's secret stores. Start the worker with `npm start`.
4. Issue the API a service token for the worker's audience. The token uses HS256 and includes the expected issuer, a service subject, issue time, expiry, and `roles: ['job-api']`. Tokens expire at most 15 minutes after issue. Give the API the token through `AFTERLINK_TOKEN` and the worker's private `afterlinks://` URL through `AFTERLINK_URL`. If the worker uses a private certificate authority, set `AFTERLINK_CA_FILE` to its trusted CA certificate.
5. Run `npm run submit -- job-123`. The client verifies the worker's certificate, authenticates, and waits for the subscription acknowledgment before submitting the job.

The `.env.example` lists the environment variables for both processes. Supply each process only the settings it needs. After disconnect or credential expiry, obtain a fresh credential, connect, and wait for a new subscription acknowledgment. Events are live and best effort. Persist job status separately if consumers need to recover results after a disconnect. [Node.js TLS client options](https://nodejs.org/api/tls.html#tlsconnectoptions-callback)

## Migrate an existing Node.js service

Keep your current connection URL and authorization policy until both service configurations are ready. Add the protected configuration to a private listener and migrate a client after it can complete the job flow:

```js
const { Server } = require('@afterlink/server');

const server = new Server({
  host: privateBindAddress,
  port: 4443,
  tls: { enabled: true, key, cert },
  auth: { type: 'jwt', secret, issuer, audience },
  privateDeployment: {
    topics: { 'job.completed': ['job-api'] },
  },
});

server.on('job.submit', handleJob, jobSchema, { roles: ['job-api'] });
```

In `handleJob`, publish `server.publish('job.completed', event)` once the job completes. Topic names are exact and each route and topic has its own role list. Requests and subscriptions without permission are denied. All permitted subscribers for a topic receive its events, so choose topics that match the services allowed to see the data. Publishing over a client connection is disabled in this configuration.

The protected listener defaults to loopback, 128 connections, a five-second request timeout, and 100 inbound frames per second with a burst of 200. It supports uncompressed requests and server-published events. The connection buffer is capped at 1 MiB. The browser bridge, compression, streaming, and health and metrics endpoints are outside this configuration. Existing servers opt in by setting `privateDeployment`.

Check that your API gets a response and one completion event with the new credentials before retiring the old listener. See the [security policy](../SECURITY.md) for supported versions and reporting.
