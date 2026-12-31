# Security Policy

## Supported Versions

| Version | Status |
| --- | --- |
| 2.1.x | Release candidate in this repository |
| 2.0.x | Current published Node.js release line |
| 1.2.x | Supported |
| 1.1.x | Supported |
| 1.0.x | End of life |

## Reporting a Vulnerability

Email contact.javaliajayakumar@gmail.com to report a security problem privately. You should receive a response within 48 hours. Follow up by email if you do not hear back. Include the affected package and version, the configuration involved, and the impact. Leave credentials and private data out of the report. Use the private contact for security reports and GitHub issues for ordinary bugs.

## Deploying AfterLink

The [private Node.js deployment guide](./docs/private-deployment.md) shows how to use the protected server configuration. It requires TLS and a short-lived service identity, checks caller roles for each route, and checks subscriber roles for each topic. The server publishes completion events from trusted application code. The starter uses a private bind, request timeouts, connection and frame rate limits, and bounded buffers.

Use a certificate that matches the worker's private DNS name and a client that trusts its certificate authority. Restrict access at the network boundary, inject credentials from a secret store, and use fresh service credentials when reconnecting. Run services with the permissions they need.

## Dependency and Release Checks

CI audits production dependencies and runs the workspace tests. The npm release check packs the public-form candidate, installs it in a new project, and runs the protected starter. Maintainers can run the checks locally:

```bash
pnpm audit --prod
pnpm test:npm-release
```

Use the npm package version and source revision when you share a check result. See the [changelog](./CHANGELOG.md) for changes in each release.
