# Remote runs API v1

[OpenAPI specification 1.0.0](openapi-v1.yaml) defines the public wire contract. A run belongs to the server, not its connection. Clients, including a future interactive CLI, use the same HTTP commands and UTF-8 Server-Sent Events (SSE); they do not import runtime code. A run is a unit of work, not a model completion. This is not an OpenAI-compatible API.

## Start the self-hosted reference

First [provision a client token and set `TAKUTO_ACCESS_FILE`](workspace-security.md#configure-the-server). From the repository root with a supported Node.js version:

```sh
npm ci
npm run build
node dist/cli.js serve-reference
```

Use the base URL printed by the command (default `http://127.0.0.1:3000/v1`; `TAKUTO_PORT=0` selects an available port). The reference binds only to IPv4 loopback. It is for local interoperability tests: it records opaque commands without executing them. Only an explicit `generate` command invokes the configured model. Each request needs a Bearer token and an authorized workspace. A run ID is not a credential. The server persists acknowledged runs, keys and events in `TAKUTO_DATA_DIR` (default `.takuto` in the working directory). Mount that directory on a single local volume and reuse it on restart; SQLite manages its WAL files there. Do not expose the server to an untrusted network.

## Try a disconnection (POSIX shell and curl)

In the client shell set `TAKUTO_TOKEN` from your secret manager and define this helper for all examples below. Do not use verbose HTTP tracing with credentials.

```sh
request() { curl -H "Authorization: Bearer $TAKUTO_TOKEN" -H "X-Takuto-Workspace: demo" "$@"; }
```

```sh
api=http://127.0.0.1:3000/v1
request -i "$api/runs" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-001' -d '{"task":"example"}'
```

The first response is `201`. Repeat the command to simulate retry after a timeout: `200`, the same ID and the **current** state. Use a fresh key for another intended run. Reusing a key with a different command returns `409`.

```sh
id='<copy the id from the response>'
request -N "$api/runs/$id/events"
```

After receiving `id: 1` (`run.accepted`), interrupt **curl**, not the server. Now cancel while no observer is connected, read the current snapshot and replay from the client's saved cursor:

```sh
request -X POST "$api/runs/$id/cancel"
request "$api/runs/$id"
request -N -H 'Last-Event-ID: 1' "$api/runs/$id/events"
```

The replay contains only event 2 (`run.cancelled`) and ends. Retrying cancel adds no event. Reconnecting with cursor 2 now returns `204`; stop reconnecting. Without a cursor the whole journal is replayed. For a nonterminal run the same stream switches from history to live events without a gap.

## Stream a model response

Configure a [server-side model adapter](model-adapters.md#server-configuration) before starting the server. This example sends the supplied text to that provider and may incur charges. With generation disabled, a new valid request returns `503` without reserving its key.

```sh
api=http://127.0.0.1:3000/v1
request -i "$api/runs" -H 'Content-Type: application/json' -H 'Idempotency-Key: hello-001' \
  -d '{"type":"generate","request":{"messages":[{"role":"user","text":"Say hello"}],"maxOutputTokens":32}}'
id='<id from the response>'
request -N "$api/runs/$id/events"
```

The stream starts with `run.accepted`. For each `assistant.delta`, append its JSON `text` to the displayed answer and save its event ID. Text fragments are not necessarily words or tokens. Disconnecting stops observation, not generation. Reconnect with `Last-Event-ID` to receive only missing fragments. The snapshot reports status and cursor, not the answer: replay from 0 to rebuild it. The public stream carries no prompt, provider frames, reasoning fields or usage metrics.

`run.completed` marks the end of the answer. Cancellation, upstream failure or a server restart can leave a partial answer; the journal retains it followed by `run.cancelled` or `run.failed`. Recovery does not retry the provider. Cancellation cannot reverse work already billed. Only use a new start key when you intend another generation.

## Inspect task outcomes

`GET /runs/{id}/tasks` returns task summaries in enqueue order (`id`, `status`, `attempt`), or `404` for an unknown run. A run without explicit tasks returns `[]`. No worker identity, arguments, keys or result bodies are exposed. `needs_review` means a non-repeatable tool may already have acted: reconcile with the service rather than issuing a new call. A trusted worker can [coordinate tasks](run-coordination.md) on an accepted run. For those runs, `completed` means at least one child succeeded, not necessarily all; only the private aggregate contains the individual results. This is a read-only view, not a worker or a review-resolution command. Task transitions do not advance the run SSE cursor.

## Cursor or snapshot?

Persist the last **processed** event ID separately for each run. After a disconnect, send that ID, not the latest ID from a newly fetched snapshot: using the latter deliberately skips the events covered by that snapshot. To bootstrap a state-only view, start with `GET /runs/{id}` and follow from its `lastEventId`. For history, start at 0. If a client crashes before saving its cursor it can see an event again; deduplicate by `(run ID, event ID)` where needed. The server guarantees ordered replay, not exactly-once processing by the consumer.

## Implementation choice

`src/reference-server.ts` uses Hono routing, body limits and its SSE writer on the official Node adapter. This keeps HTTP framing out of the run logic. The SQLite run journal is the single source for snapshots, historical replay and live delivery; a notification only wakes a reader, it never substitutes for an event. There is no second client-facing path to the store.
