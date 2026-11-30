# Testing strategy

## Run the CLI during development

After `npm ci`, run `npm run dev` from the repository root. It loads
`src/cli.tsx` through `tsx` without building `dist/`. With no arguments the
command runs once; it does not watch for file changes.

## Run the checks

From a fresh checkout, use a supported Node.js version (22.13 or later on the
22.x line, or 24 and later) with npm:

```sh
npm ci
npm test
npm run lint
npm run typecheck
npm run build
node dist/cli.js
```

`npm ci` uses the checked-in lockfile. Lint checks TypeScript with ESLint and the
native and Responses API documents against the OpenAPI schema with `validate-api`. The last
command is a smoke check of the built entry point: it prints the ASCII Takuto
wordmark and ends with `takuto` and the version in `package.json`.

## Test discovery and TSX

`npm test` uses the native `node:test` runner and discovers `*.test.ts` and
`*.test.tsx` under `test/`. `node --import=tsx` loads TypeScript and TSX without a
prior build. Node's built-in type stripping cannot run TSX, and `tsx` does not
perform type checking.

`npm run typecheck` checks both production and test sources in strict mode.
`npm run build` runs `tsc` only on production sources, with the same Node module
resolution and React JSX settings from `tsconfig.json`. It emits JavaScript and
declarations to `dist/`; neither the built CLI nor npm consumers need `tsx`.

## CLI and npm distribution checks

`test/cli.test.tsx` invokes `npm --silent run dev` in a child process. It checks
that the command exits successfully and prints exactly the ASCII Takuto wordmark
and version footer. It uses real Ink rendering and React without mocks.

`test/distribution.test.ts` starts `serve` and sends an authenticated public API
request. It checks the npm pack file list offline and verifies that the manifest
has no install hooks. The pack dry run builds `dist/` but writes no archive.
For a release smoke test, follow the [local tarball install](self-hosting.md#install)
with an isolated npm global prefix, then launch the installed `takuto serve`.

## Remote API integration tests

`test/remote-api.test.ts` launches `serve-reference` in a child process on an
OS-assigned loopback port. It uses `fetch` and `eventsource-parser`, not Takuto
imports, to verify concurrent retries, recovery without the first response,
state after a disconnect, exclusive replay, live events, terminal stream closure
and invalid requests. Only the wire contract matters, not SSE field ordering or
HTTP chunk boundaries.

`test/generation.test.ts` exercises the HTTP-to-provider path offline. The child process uses the OpenRouter adapter with a controlled fetch stream: the test withholds the final fragment until the client has observed the first one. It checks the call count across retry and reconnect, cancellation, failure, crash recovery and replay of a pre-generation database. No provider billing or live credentials are tested.

`test/responses.test.ts` checks the text path of the Responses contract with the same child process and simulated upstream, including message translation, pre-admission failures, token scoping, cancellation and reads after restart.

`test/response-sessions.test.ts` checks durable conversation identity across restart, completed-only history, private agent context and admission errors. `test/response-continuation.test.ts` uses the official JavaScript SDK against the real loopback server with an offline provider. It verifies two-turn input ordering and the boundary between workspace-wide and native session-scoped retry keys.

`test/function-tools.test.ts` inspects the provider wire formats and unsupported combinations. `test/response-functions.test.ts` follows a client function call through the real server, restart, replay and result submission, and checks that no task, assignment or dispatch was recorded.

`test/response-stream.test.ts` checks the compatible SSE order, numbering, failure, cancellation, disconnect and full replay with generation disabled. A fixture changes the text in the SQLite write transaction to distinguish delivery of committed fragments from forwarding provider frames.

`test/generation-usage.test.ts` checks reported counters after restart, absent versus zero counts, retention across task cancellation, migration of version 1 response data and rejection of future journal versions.

`test/session-turns.test.ts` covers session-scoped retries, exclusive replay, terminal-only history, crash recovery and headless model requests including their stable prefix.

`test/run-monitoring.test.ts` checks listing across an upgrade, restart and concurrent arrivals between pages, status filtering, authorization and the public projection of recorded attempt usage.

## Core adapter tests

`test/model-adapters.test.ts` checks the offline provider, independent injection, message order and marker selection. `test/provider-wire.test.ts` checks native request shapes and streamed usage with offline UTF-8 fixtures. No model calls or credentials are necessary. `test/tool-adapters.test.ts` checks authorization, schema checks, timeout, lost outcomes, key reuse and the public review status using real SQLite volumes.

## Persistence and queue tests

The HTTP tests use isolated temporary volumes. `test/recovery.test.ts` kills the process after acknowledged writes, starts another against the same directory, and checks the key, snapshot and SSE replay. `test/store.test.ts` uses real SQLite connections and an adjustable clock to cover lease boundaries, attempt budgets and stale results without sleeps. Failure-injection triggers reject journal writes to verify rollback.

`test/executor-pool.test.ts` holds a provider stream open while multiple run handles submit steps. It checks capacity, autonomous retry, late output, persisted model usage and lease time. `test/pool-recovery.test.ts` checks outstanding capacity across a restart; `test/step-dispatch.test.ts` verifies that the stored payload selects the step handler.

`test/public-pool-journal.test.ts` verifies cross-process SSE replay, mixed generation and pool completion order, cancellation, restart and preservation of saved cursors across the journal migration.

`test/run-coordinator.test.ts` covers nested delegation, atomic admission, shared capacity across workers, deadline recovery, retained effects and terminal aggregation. Its offline end-to-end test follows the public SSE journal while two simulated model tasks execute. `test/child-tool-cancellation.test.ts` verifies that cancellation reaches an already dispatched tool without requiring its cooperation.

## Workspace security checks

The default suite verifies HTTP authorization, SQLite workspace partitioning, delegated dispatch, actual Git worktrees, the Docker invocation contract and cancellation using a simulated Docker transport. An additional integration test uses two **real** containers. With a local Linux Docker engine and a preloaded BusyBox-compatible image pinned by digest, run:

```sh
TAKUTO_TEST_IMAGE='busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec' node --import=tsx --test test/live-sandbox.ts
```

This check fails if the image or engine is unavailable; it does not use a host fallback.
