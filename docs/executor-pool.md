# Running explicit steps in a workspace

Open one `openWorkspaceWorker` (`src/workspace-worker.ts`) per workspace in trusted runtime code. The fifth argument configures the pool: `concurrency` (default 1), `leaseMs` (default 65000) and an optional `ModelProvider`. The fourth argument may be `undefined` to use the normal Docker transport. Opening a worker alone does not start consuming the queue. Start the pool once; do not start workers per HTTP request or client connection.

```js
const worker = openWorkspaceWorker(root, accessFile, workspace, undefined, {concurrency: 3, provider});
worker.start();
const agent = worker.bind(runId); // an accepted run in this workspace
const modelTask = agent.enqueueModel(request); // one billable attempt by default
const readTask = agent.delegate().enqueue('files.read', {path: 'README.md'}, 2);
const resultTask = agent.enqueueResult({answer: 42});
```

These are independent tasks, not a dependency chain. The worker polls for work and expired leases every 250 ms. For manual scheduling, `await worker.dispatchNext()` tries one step; it returns false if no assignment was available or its outcome was fenced. Manual dispatch and polling use the same slots. Call `await worker.close()` at shutdown. No client gets a claim or dispatch operation. The HTTP `generate` command remains a separate streaming path, outside this limit; it does not acquire a workspace worker lease.

## Step kinds and dispatch

`openWorkspaceWorker` builds a private registry for `tool`, `result` and `generate`. To add a kind, implement a `StepHandler` and add its entry there; `executeStep` does not change. Neither a bound agent nor an HTTP client can register a handler.

`executeStep` reads the payload from the current stored lease, not the caller's copy. The presence of a `tool` field selects the tool handler even if `type` is also present. Other steps use a string `type`; `type: 'tool'` alone is not a tool call. An unknown kind is rejected before dispatch with `Unknown step`. Each registered handler validates its own payload before performing work.

## Capacity, loss and retry

SQLite serializes lease expiry, counting live assignments and claiming the next queued task in one writer transaction. A lease held before a restart occupies capacity until it expires. The attempt number and deadline fence completion even if the previous executor returns later. A model or tool may ignore cancellation: the bound is on live runtime assignments, not on external services that continue work after losing their lease. Choose a lease long enough for a normal step; there is no heartbeat.

`maxAttempts` includes the first assignment and defaults to one on the bound handle. Pass a larger value only for repeatable work. A model retry can incur another charge. [Tool retry policy](tool-adapters.md) still governs external effects: a dispatched `never` tool is not retried, even with attempts left. Completing a result step records its JSON value privately. The [public journal](remote-api.md#inspect-task-outcomes) carries only the task summary. A run with free tasks alone stays open when the queue drains.

## Read usage without changing the public journal

`RunStore.tasks.usage(runId)` returns one row per recorded assignment in task and attempt order: `runId`, `taskId`, `attempt`, `elapsedMs` and `modelUsage`. A quota consumer can group rows by task or run, including failed and lost attempts. The ledger does not enforce quotas. [Coordinated runs](run-coordination.md) separately reserve output before submission and restrict concurrent assignments at claim time. Authorized clients can [read the recorded attempts over HTTP](remote-api.md#read-recorded-usage) without mutating the queue or journal.

Elapsed time measures wall-clock slot occupancy, not CPU time. It starts on claim, stops at completion, rejection, retry or cancellation, and is capped at the lease deadline for a lost attempt. Before termination, a read shows occupancy so far. Model usage merges the adapter's reported counters by field while a lease is current; repeated cumulative updates are not added twice. A null report or missing field is unknown, not zero. Unreported usage, including charges after expiry, cannot be reconstructed. The ledger is additive; assignments predating the upgrade have no invented measurements.
