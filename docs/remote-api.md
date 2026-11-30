# Remote runs API v1

[OpenAPI specification 1.2.0](openapi-v1.yaml) defines the native runs wire contract. A run belongs to the server, not its connection. Clients, including a future interactive CLI, use the same HTTP commands and UTF-8 Server-Sent Events (SSE); they do not import runtime code. A run is a unit of work, not a model completion. For text generation with an OpenAI SDK, use the separate [Responses subset](#use-the-openai-responses-sdk).

## Start the self-hosted reference

First [provision a client token and set `TAKUTO_ACCESS_FILE`](workspace-security.md#configure-the-server). From the repository root with a supported Node.js version:

```sh
npm ci
npm run build
node dist/cli.js serve-reference
```

Use the base URL printed by the command (default `http://127.0.0.1:3000/v1`; `TAKUTO_PORT=0` selects an available port). The reference binds only to IPv4 loopback. It is for local interoperability tests: it records opaque commands without executing them. The native `generate` and `turn` commands and the Responses create endpoint invoke the configured model. Each request needs a Bearer token and an authorized workspace. A run ID is not a credential. The server persists acknowledged runs, keys and events in `TAKUTO_DATA_DIR` (default `.takuto` in the working directory). Mount that directory on a single local volume and reuse it on restart; SQLite manages its WAL files there. Do not expose the server to an untrusted network.

## Use the OpenAI Responses SDK

Configure a [server-side model](model-adapters.md#server-configuration) and set `workspaces.demo.responsesAgentId` in `TAKUTO_ACCESS_FILE` to the agent ID for new conversations. Without a configured agent, opening a conversation returns 503. Existing sessions keep their original agent, even if this setting changes or is removed. The client cannot set `agentId`. In a client with the official JavaScript `openai` package installed:

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:3000/v1',
  apiKey: process.env.TAKUTO_TOKEN, // client token, not the provider credential
  defaultHeaders: {'X-Takuto-Workspace': 'demo'},
});
const result = await client.responses.create({
  model: process.env.TAKUTO_MODEL, // exact model ID configured by the operator
  input: 'Say hello',
});
const next = await client.responses.create({
  model: process.env.TAKUTO_MODEL,
  previous_response_id: result.id, // response ID, not conversation.id
  input: 'Say it in Italian',
});
console.log(next.output_text);
```

By default `POST /responses` waits for a terminal run and returns JSON. `input` can instead be an ordered array of text messages; `instructions` becomes the leading system message. `max_output_tokens` defaults to 1,024. Omit the workspace header only if the token has exactly one grant. If retrying a create after a timeout, send the same `Idempotency-Key` and JSON body; omitting the key requests a new run.

`store` defaults to `true`: each new response is one Takuto session turn. `store: false` returns 400 `invalid_request_error` (unpersisted responses are not supported), without a run or key reservation. The returned `conversation.id` identifies the stored session for `GET /sessions/{id}`. Use the **response** `id` as the next `previous_response_id`; the response echoes the supplied parent ID, or `null` on opening. The mapping survives a restart on the same volume.

A previous ID selects a linear session, not a branch or a transcript frozen at that ID. Only completed exchanges enter subsequent requests. All input messages are sent in order for the current request, and a text-only exchange stores the last user text and completed answer. A function result can take the place of user input; its non-system input history and the completed assistant turn are retained so later calls stay correlated. Request instructions are not carried forward. The resolved agent prompt and memory are model inputs, not response or session fields.

A new turn while the session is busy returns 409; retry with the same key after the active turn settles. Unknown, foreign, native-only and pre-session response IDs cannot be continued (404 `previous_response_not_found`). Pre-session responses remain readable with `conversation: null`. Omitting the previous ID starts a new session unless replaying an existing key.

To request a client function, send `tools: [{type: 'function', name, description, parameters}]`, where `parameters` is a JSON Schema of type object. On a completed response, inspect **all** output items. For each `function_call`, validate its name and parsed arguments under your own local permissions. Return all results in the next create, for example:

```js
await client.responses.create({
  model, previous_response_id: result.id, tools,
  input: [{type: 'function_call_output', call_id: call.call_id, output: localResultString}],
});
```

Resend the declarations if the model may request more functions. Without a previous ID, include the assistant call items in the input before their results. Takuto never invokes a function itself. Streamed argument events are emitted from the durable, complete call as one delta followed by done; a failed or cancelled response exposes no callable items. Use the response ID and call ID to avoid repeating local effects on replay.

For live text, set `stream: true` and iterate over the result:

```js
const events = await client.responses.create({model: process.env.TAKUTO_MODEL, input: 'Say hello', stream: true});
for await (const event of events) {
  if (event.type === 'response.created') console.log(event.response.id);
  if (event.type === 'response.output_text.delta') process.stdout.write(event.delta);
}
```

A disconnect ends observation only. Retrieve the ID from `response.created` to read the current response, or repeat the same body and idempotency key to replay the **whole** stream. Sequence numbers start at zero; `Last-Event-ID` cannot resume a Responses stream. Treat `response.completed` as success and `response.failed` as failure. On EOF without either event, retrieve the response: cancellation closes the stream without inventing a cancellation event.

`GET /responses/{id}` returns committed output, even after restart. `POST /responses/{id}/cancel` cancels active work and returns terminal state; repeating it leaves that state unchanged. Response IDs are also native run IDs. Native-only, unknown and foreign IDs yield the same 404 on Responses. A failed or cancelled generation may contain partial text; check `status` before treating it as a completed answer.

See the [Responses OpenAPI contract](openapi-openai-compat.yaml) for the accepted fields. The optional `usage` object contains only reported token counters: `input_tokens`, `output_tokens`, `total_tokens` and `input_tokens_details.cached_tokens`. A missing counter is unknown; a reported zero is returned as zero. There is no separate Conversations API, hosted tools, structured output or sampling control here, and no `/chat/completions` route. Unsupported fields return 400 with `error.param`; a different model returns `404 model_not_found`. HTTP errors here use `{error:{message,type,param,code}}`, and every response carries `x-request-id`. Native endpoints retain their original error format.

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

`run.completed` marks the end of the run. If a worker also submitted tasks, the terminal event waits for them. Cancellation, upstream failure or a server restart can leave a partial answer; the journal retains it followed by `run.cancelled` or `run.failed`. Recovery does not retry the provider. Cancellation cannot reverse work already billed. Only use a new start key when you intend another generation.

## Open and continue a conversation

Post a turn to `POST /runs` with the same authorization, JSON content type and idempotency header as above. Open a session and accept its first turn together:

~~~json
{"type":"turn","session":{"mode":"new","agentId":"writer"},"text":"Suggest a title.","maxOutputTokens":64}
~~~

Save both IDs from the response: `id` identifies this run and its SSE cursor; `sessionId` identifies the conversation. Read `GET /sessions/{sessionId}` for its immutable agent reference and ordered `messages` (including tool results and assistant calls from Responses). To continue, send a fresh turn key:

~~~json
{"type":"turn","session":{"mode":"continue","sessionId":"<sessionId>"},"text":"Make it shorter.","maxOutputTokens":32}
~~~

**There is no default session mode.** Missing selection, client-supplied history, agent override on continuation or cache hints return 400. The server builds the request from the agent's system prompt and memory (if configured), every completed pair, and the new text. Only the preceding prefix is marked stable. There is no automatic truncation or summarization. A missing or foreign session returns 404 inside an authorized workspace.

The opening key is workspace-wide so a client can recover a lost session ID. Each turn key is reserved within its session; the same continuation key can be used in different sessions. Retrying an identical start returns 200 with the original run and its current state, even if generation is now disabled. Changing a command under its key returns 409. Another distinct turn in the same session also returns 409 while the previous run is nonterminal: wait for its terminal event, then retry. A rejected new turn does not consume its key.

Turn streams use the existing run events and exclusive cursor. Only `run.completed` makes the pair visible in history. Cancelled, failed or interrupted runs retain their streamed fragments in the journal but contribute neither message to later turns. Session history does not expose agent prompt or memory. Workspace members can read the conversation; do not include credentials in messages.

### Start a turn without a client

A trusted scheduling callback can call `Generations.startTurn(key, command, provider)` in the workspace runtime with the same command object. Reuse a stable key per scheduled occurrence. It returns the admission immediately; keep the runtime and store alive while the provider streams. No observer or HTTP round-trip is required. Configure its synchronous, workspace-local agent resolver as the fourth constructor argument; it returns optional `systemPrompt` and `memoryContext` strings. For an embedded HTTP server, `serveReference(resolveAgent)` passes the selected workspace and bound agent ID to the resolver. The CLI has no resolver configured and uses conversation history alone. Agent definitions and a wall-clock scheduler are not included.

## List runs and resume polling

`GET /runs?limit=50` returns `{runs, nextCursor}` for the selected workspace, oldest acceptance first. Each entry contains only `id`, `status` and `lastEventId`, the same snapshot as `GET /runs/{id}`. Use `status=accepted`, `cancelled`, `completed` or `failed` to filter. The default page size is 50; the permitted range is 1 through 100.

Pass the last nonempty page's `nextCursor` as `cursor` (URL-encoded) to continue strictly after its last run. Treat it as opaque. Every nonempty page has a cursor, even at the current end. An empty page has `nextCursor: null`; retain the previous cursor to poll for later acceptances. New runs are appended, not inserted ahead of that position. A cursor from an unknown run or another workspace returns `400`.

The listing is not a frozen snapshot or a feed of status changes. A status filter uses the current state on each request. To find older runs that have since entered the selected state, start a fresh scan; to track a known run, follow its events using `lastEventId`, not the page cursor.

## Read recorded usage

`GET /runs/{id}/usage` returns one row per recorded executor assignment in task and attempt order, including failed and expired attempts. `elapsedMs` is wall-clock time occupying a slot, not CPU time. A missing model report is `modelUsage: null`; in a partial report, missing token counters or `costUsd` are `null`. A reported zero stays zero. An empty array means no assignments were recorded, not that the run was free. Direct HTTP generation does not acquire an executor slot and is not accounted for here. Unknown and foreign runs both return `404`.

```json
[{"runId":"example-id","taskId":"example-task","attempt":1,"elapsedMs":73,"modelUsage":{"inputTokens":8,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":null,"costUsd":null}}]
```

## Inspect task outcomes

`GET /runs/{id}/tasks` returns task summaries in enqueue order (`id`, `status`, `attempt`), or `404` for an unknown run. A run without explicit tasks returns `[]`. No worker identity, arguments, keys or result bodies are exposed. `needs_review` means a non-repeatable tool may already have acted: reconcile with the service rather than issuing a new call. A trusted worker can [coordinate tasks](run-coordination.md) on an accepted run. For those runs, `completed` means at least one child succeeded, not necessarily all; only the private aggregate contains the individual results. This is a read-only view, not a worker or a review-resolution command. Each new queue transition advances the same per-run SSE cursor as assistant text. A `task.progress` event has this shape:

```json
{"id":"run-id","lastEventId":4,"task":{"id":"task-id","status":"completed","attempt":1}}
```

Update the task by ID, then save the cursor. The status belongs to the task, not the run; keep reading until the run terminal event. Free tasks alone do not close a run when the queue drains. With a generation or a sealed plan, the run waits for both the generation and all queued or leased work. A failed generation or wholly failed plan yields `run.failed`; explicit cancellation publishes stopped task summaries before `run.cancelled`.

## Cursor or snapshot?

Persist the last **processed** event ID separately for each run. After a disconnect, send that ID, not the latest ID from a newly fetched snapshot: using the latter deliberately skips the events covered by that snapshot. To bootstrap a state-only view, start with `GET /runs/{id}` and follow from its `lastEventId`. For history, start at 0. If a client crashes before saving its cursor it can see an event again; deduplicate by `(run ID, event ID)` where needed. The server guarantees ordered replay, not exactly-once processing by the consumer.

## Implementation choice

`src/reference-server.ts` uses Hono routing, body limits and its SSE writer on the official Node adapter. This keeps HTTP framing out of the run logic. The SQLite run journal is the single source for snapshots, historical replay and live delivery; a notification only wakes a reader, it never substitutes for an event. There is no second client-facing path to the store.
