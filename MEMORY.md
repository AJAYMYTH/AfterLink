# MEMORY.md — AfterLink Project Memory

> Central source of truth for AfterLink development context, architecture, verification status, and next steps.

---

## Project Overview

- **Purpose:** AfterLink is a custom binary application-layer communication protocol and multi-language SDK ecosystem designed for low-overhead request/response RPC, built-in pub/sub, streaming, schema validation, and persistent TCP/TLS or WebSocket connections.
- **Repository:** `https://github.com/AJAYMYTH/AfterLink` (active branch: `main`).
- **Latest Published Release:** `v2.0.3` (2026-10-17) across GitHub Releases, npm (`afterlink` and `@afterlink/*`), GitHub Packages (`@ajaymyth/*`), PyPI (`afterlink`), and pub.dev (`afterlink`).

---

## Technology Stack

- **Monorepo & JS/TS Tooling:** `pnpm@11` workspaces (`packages/*`, `benchmarks`, `examples/*`), Node.js `>=20` (CI matrix: Node `22`, `23`), CommonJS modules with `.d.ts` declarations, `vitest` (`v1.6.x`/`v2.1.x`), `husky` (`commit-msg` Conventional Commits hook).
- **JS Runtime Libraries:** `msgpackr` (`^1.10.0`), `ws` (`^8.17.0`/`^8.18.0`), `selfsigned` (`^5.5.0`), `ioredis` (`^5.3.0`), `commander` (`^12.0.2`), `zod`, `jose` (loaded via dynamic `import('jose')`), `esbuild`.
- **Web Demo UI (`examples/web-demo`):** Vanilla HTML/CSS/JS styled with Astryx design tokens (`@astryxdesign/core`, `@astryxdesign/theme-neutral`, `@astryxdesign/cli` `^0.7.1`).
- **Python SDK (`python/`):** Python `>=3.10`, `asyncio`, `msgpack` (`>=1.0.8`), `pydantic` (`>=2.0`), `hatchling` build backend, `pytest` (`pytest-asyncio`).
- **Dart SDK (`dart/`):** Dart `>=3.0.0 <4.0.0`, `msgpack_dart` (`^1.0.1`), `web_socket_channel` (`^3.0.0`), `lints`, `test`.
- **Offline AI Assistant (`packages/ai-assistant`):** `@langchain/community`, `@xenova/transformers`, `faiss-node`, `chalk` (standalone package; excluded from umbrella `afterlink`).

---

## Project Architecture

```text
AfterLink/
├── packages/
│   ├── core/          # Protocol codec (FrameV1 10B, FrameV2 16B, 19 FrameTypes), Serializer, compression, 22 error classes, TcpClient
│   ├── server/        # TCP/TLS Server, Connection, FrameAccumulator, Router, rate-limit, GracefulShutdown, /__health, /metrics, TracingManager, ws-bridge
│   ├── client/        # Node.js Client (TCP/TLS, PendingRequests, auto-reconnect, AL/2 negotiation)
│   ├── browser/       # BrowserClient over WebSocket bridge (esbuild dist + types)
│   ├── cli/           # `afterlink` CLI (ping, call, monitor, inspect, upgrade)
│   ├── cluster/       # Multi-process ClusterManager + Redis / Redis Cluster adapter + rolling restarts
│   ├── afterlink/     # Umbrella meta-package
│   └── ai-assistant/  # Offline RAG CLI (`afterlink-ai`)
├── python/            # Async client/server, sync wrapper, protocol codec, Pydantic validation
├── dart/              # Pure Dart/Flutter client (conditional TCP/WS transport) + `tool/e2e_check.dart`
├── examples/
│   └── web-demo/      # Live interactive AL/2 web demo & Astryx playground (`pnpm demo:web`)
├── docs/              # Static landing/docs site (`index.html`, markdown guides, assets)
├── test/              # Cross-SDK test vectors (`protocol-vectors.json`)
├── scripts/           # `check-changelog.js`, `prepare-npm-publish.js`, `init-branches.sh`
└── .github/workflows/ # `ci.yml`, `release.yml`, `publish-pypi.yml`, `publish-github-packages.yml`, `benchmarks.yml`
```

---

## Implemented Features

- **Protocol v1 & AL/2 (`packages/core`, `python/`, `dart/`):**
  - 10-byte v1 header and 16-byte v2 header supporting priority queues (`0–7`), routing keys (`0–255` bytes), and 19 frame types (`0x01`–`0x13`, including `ROUTE_REQUEST` and `PRIORITY_ACK`).
  - End-to-end `AL/2` negotiation across Node.js `Client`, `TcpClient`, `BrowserClient`, `Server`/`Connection`/`ws-bridge`, Python `Client`/`Server`, and Dart `AfterLinkClient`, with automatic v1 fallback (`HELLO` stays v1-framed; `HELLO_ACK` carries `accepted_protocol: 'v2' | 'v1'`).
- **Server & Observability (`packages/server`, `packages/cluster`):**
  - TLS (`afterlinks://` + `generateDevCerts()`), zlib/Brotli compression, token-bucket rate limiting, graceful shutdown (`SERVER_CLOSING`), JWT auth (`session.user`), `/__health` HTTP probes, Prometheus `/metrics`, Grafana dashboard JSON, OpenTelemetry `TracingManager`, and Redis / Redis Cluster multi-process clustering.
- **Multi-Language SDKs & Tooling:**
  - Node.js client, Browser WebSocket client, `TcpClient`, CLI (`ping`, `call`, `monitor`, `inspect`, `upgrade`), Python async/sync client & server (including pub/sub broker), Dart client, offline RAG assistant, and interactive `examples/web-demo` playground.

---

## Development Progress

- **Completed & Verified (`2026-11-26`):**
  - Synced local `main` to `origin/main` at `1da49b4` (reconciling deletion of `AfterLink-v2.0.0-Phase3-PRD (1).md`).
  - Verified live registries (`v2.0.3` published on npm, GitHub Packages, PyPI, and pub.dev; weekly `Benchmarks` and `CI` GitHub Actions green).
  - Ran full workspace test suites:
    - JS (`pnpm test`): **138/138 passed** (`core`: 75, `server`: 26, `browser`: 12, `client`: 11, `cli`: 8, `cluster`: 6).
    - Python (`pytest`): **7/7 passed**.
    - Dart (`dart analyze && dart test`): **0 analyzer issues, 4/4 passed**.
  - Updated `.gitignore` to ignore local `scratch/` scripts/screenshots and unreferenced SVG drafts (`docs/assets/afterlink-architecture.svg`, `docs/assets/identity-card.svg`) without deleting them from disk.
  - Updated `README.md`, `dart/README.md`, `CHANGELOG.md`, and `docs/index.html` to reflect `v2.0.3`+ state; indexed repository in `codebase-memory-mcp` (`C-Users-javal-Videos-AfterLink`) and stored ADR via `manage_adr`.

---

## Technical Decisions

- **Dual-Registry Scope Convention (`@ajaymyth/*` -> `@afterlink/*`):** Source files on `main` use `@ajaymyth/*` for GitHub Packages (`publish-github-packages.yml`); `scripts/prepare-npm-publish.js` rewrites scopes to `@afterlink/*` and removes registry overrides during `release.yml` before OIDC-authenticated `pnpm -r publish` to npm.
- **v1-Framed `HELLO` for AL/2 Negotiation:** Keeping `HELLO` in 10-byte v1 framing guarantees legacy v1 servers can decode it without frame-parse errors, while v2 servers inspect `version` and upgrade the session via `HELLO_ACK.accepted_protocol`.
- **Astryx Design System Plain-CSS Integration (`examples/web-demo`):** `server.js` copies `@astryxdesign/core` and `@astryxdesign/theme-neutral` CSS into gitignored `public/astryx/` and builds `public/sdk.js` via `esbuild` from workspace sources so the demo always runs live workspace code with token-only CSS (`AGENTS.md`).
- **Standalone AI Assistant Packaging:** `@afterlink/ai-assistant` is excluded from `packages/afterlink` default dependencies so standard installs stay minimal without pulling `faiss-node` / `@xenova/transformers` / `protobufjs`.
- **Local Scratch & Draft Assets Exclusion:** `scratch/` and unreferenced draft SVGs (`docs/assets/afterlink-architecture.svg`, `docs/assets/identity-card.svg`) are kept locally on disk and ignored via `.gitignore` rather than committed.

---

## Dependencies & Configuration

- **Workspace Overrides (`pnpm-workspace.yaml`):** `esbuild >=0.24.3`, `vite >=6.4.2`, `protobufjs >=7.2.4`; `allowBuilds` enabled for `@astryxdesign/cli`, `@astryxdesign/core`, `esbuild`, `faiss-node`, `msgpackr-extract`, `protobufjs`, `sharp`.
- **Environment Variables (Server / Demo / CI — no secrets stored):**
  - Runtime: `AFTERLINK_PORT`, `AFTERLINK_HOST`, `AFTERLINK_MAX_CONNECTIONS`, `AFTERLINK_JWT_SECRET`, `AFTERLINK_TLS_CERT`, `AFTERLINK_TLS_KEY`, `NODE_ENV`.
  - Web Demo: `DEMO_PORT` (`8080`), `DEMO_TCP_PORT` (`4400`), `DEMO_WS_PORT` (`4401`).
  - CI Secrets/OIDC: npm & PyPI use GitHub Actions OIDC trusted publishing (`id-token: write`); optional `NPM_TOKEN` fallback and `DISCORD_WEBHOOK` in `release.yml`.

---

## Known Issues & Limitations

- **Docs Static Site Sync:** `docs/index.html` was updated for `v2.0.3` metadata, stats, timeline, and roadmap, though `docs/js/main.js` presets still show `@ajaymyth/*` examples and `docs/errors.md` / `docs/health.md` still mention `v1.2.0` intro copy.
- **Parse-Partial Files in Knowledge Graph:** `codebase-memory-mcp` reports minor best-effort `parse_partial` ranges in `docs/index.html`, `install.ps1`, and `scratch/make-brand-assets.ps1` (excluded via `.gitignore` afterward).
- **Web Demo Browser Smoke Test:** Headless `examples/web-demo/smoke-test.js` was not re-run in this session (last verified in commit `af6b143`).

---

## Pending Tasks

- [ ] Review and commit (or push) the new `v2.0.3`+ documentation, `.gitignore`, and `MEMORY.md` updates on `main`.
- [ ] Decide on next feature/milestone beyond `v2.0.3` (e.g., Phase 4 / `v2.1.0`, updating `docs/errors.md` / `docs/health.md` / `docs/js/main.js` versions, or running `examples/web-demo/smoke-test.js` after doc changes).

---

## Next Steps

1. Review `git diff` across `.gitignore`, `CHANGELOG.md`, `README.md`, `dart/README.md`, `docs/index.html`, and `MEMORY.md`.
2. Commit with a Conventional Commit message (enforced by `.husky/commit-msg`, e.g., `docs: align docs with v2.0.3, add MEMORY.md, and ignore scratch artifacts`).
3. Start planning the next development milestone (`v2.1.0` / post-`v2.0.3` features).
