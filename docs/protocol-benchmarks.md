# AfterLink Protocol Benchmarks

Use the protocol runner to measure plain loopback requests and the private service runner to measure the verified TLS job flow separately.

```bash
pnpm install --frozen-lockfile
pnpm --filter afterlink-benchmarks run run
pnpm --filter afterlink-benchmarks run private-service
```

## What each command measures

- **Plain request and response.** After 100 warmups, run 10,000 sequential loopback operations, with one request outstanding. The libraries use their own framing and serialization. The `ws` handler echoes its input. AfterLink and Socket.IO return their own pong responses. Each run prints average, p50, p95, and p99 latency in milliseconds and completed exchanges per second.
- **Payload sweep.** Each library echoes application payloads with 64, 256, 1,024, 4,096, and 16,384 ASCII bytes in the data field. Wire sizes also include each library's framing and serialization. Each size has 50 warmups and 5,000 measured exchanges.
- **Protected request and event.** After 100 warmups, measure 1,000 sequential operations on one reused, verified TLS connection. The client is already authenticated and subscribed. Each operation includes a schema-checked job request, the worker's response, and its completion event. This excludes connection setup and certificate generation. The benchmark uses a per-connection limit of 1,000 frames per second and a burst of 2,000.

Both runners record the source revision, working-tree state, Node.js version, operating system, and CPU. The [benchmark workflow](../.github/workflows/benchmarks.yml) saves the two results as downloadable artifacts. Capture results from a clean release-candidate checkout on the target environment before quoting them in the release notes.

## Local verification

This 2.1.0 candidate run used Node.js 22.23.4 on Linux x64 with an Intel Core i5-12450HX. The checkout was based on `cfbe490` with candidate changes in the working tree.

| Workload | p50 (ms) | p99 (ms) |
| --- | ---: | ---: |
| AfterLink plain request and response | 0.018 | 0.114 |
| WebSocket plain request and response | 0.014 | 0.063 |
| Socket.IO plain request and response | 0.024 | 0.093 |
| AfterLink verified TLS request, response, and event | 0.085 | 0.431 |

These workloads measure sequential loopback behavior. Use the mode, payload, and environment next to any comparison. [AI assistant evaluation](../BENCHMARKS.md)
