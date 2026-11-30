# Server-side tool dispatch

The dispatch contract below applies to **server-owned steps only**. A function in a Responses request is a description for the model, not a registered server tool. Even a matching name does not enqueue a task, invoke a workspace worker, or confer a permission. The client decides whether to execute it and sends a string result identified by the call ID. See [model adapters](model-adapters.md#client-side-function-calling).

A server tool is trusted server code, not a command accepted from a client. Construct `ToolRuntime` (`src/tools.ts`) with `RunStore.tasks`, tool definitions and a server-owned `(runId, permission) => boolean` authorization check. Each definition supplies a unique name, synchronous JSON Schema (Ajv draft-07), required permissions, a positive timeout in milliseconds, a retry policy and an invocation function. Use a versioned tool name when changing its meaning or external idempotency scope.

`runtime.enqueue(runId, name, args, maxAttempts)` validates the arguments and persists the step. A worker claims the lease, then calls `runtime.execute(lease)`. Immediately before every dispatch the runtime rereads the stored run and arguments, validates them again, and requires a positive server decision for every declared permission. No grants come from the task payload. A pre-dispatch rejection records an error result without contacting the service. The worker supplies its cancellation signal to `runtime.execute(lease, signal)`. An abort interrupts the wait and reaches the tool along with its own timeout. Signals are cooperative: aborting a caller does not undo an effect.

| Retry policy | Obligation and recovery |
| --- | --- |
| `safe` | Repeating the same operation is safe, including concurrent or late completion. Retry within the task budget. |
| `keyed` | The adapter must send `context.idempotencyKey` to the actual service on every attempt. This is the persistent task ID, not the attempt or run ID. Use only when the service deduplicates that operation for the entire retry window. A retry may make another HTTP request, but must reuse the key. |
| `never` | Once dispatch is recorded, an exception, timeout or lost completion is uncertain. Stop the scheduler and expose `needs_review` rather than trying again, regardless of remaining attempts. |

Before invoking code, SQLite commits one dispatch record per task and attempt, fenced by the lease. If the process dies after that commit but before contacting the service, `never` still requires review: this conservative false positive avoids duplicate effects. If it dies before the dispatch record, no call started and the lease can be recovered within budget. Expired leases are processed by the next queue claim. A lost database acknowledgement must not trigger a direct second invocation.

`GET /v1/runs/{id}/tasks` lists task IDs, attempts and statuses without revealing arguments or results. `needs_review` describes a task, not a new run status or SSE event. Reconcile with the external service before deciding what to do; there is no automatic resume endpoint or exactly-once guarantee. There is no plugin loader. The [workspace worker](workspace-security.md) runs untrusted commands and file operations in a per-run Docker sandbox; custom in-process adapter implementations are trusted server code.
