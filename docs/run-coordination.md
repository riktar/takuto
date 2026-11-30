# Coordinate independent child tasks

Trusted runtime code calls `worker.coordinate(runId, limits, children)` on an accepted workspace run with no existing tasks or active HTTP generation. Coordination is an alternative to submitting individual steps through `worker.bind`, not an HTTP command or an autonomous agent conversation. One transaction validates the plan, reserves the requested output for every model leaf, enqueues the leaves and seals the run against additional tasks. If admission throws, no part of that plan is queued. A second submission cannot replace the first.

## Offline example

Use an existing workspace and accepted run ID. No Docker image, provider credentials or external service is needed for these model steps. After building, import `openWorkspaceWorker` from `dist/workspace-worker.js` and `simulatedProvider` from `dist/model.js`.

```js
const provider = simulatedProvider(['example answer']);
const worker = openWorkspaceWorker(root, accessFile, workspace, undefined, {provider, concurrency: 2});
try {
  worker.coordinate(runId, {maxDepth: 1, parallelism: 2, timeoutMs: 30000, maxOutputTokens: 64}, [
    {objective: 'Summarize the first note.', input: firstNote, maxOutputTokens: 32},
    {objective: 'Summarize the second note.', input: secondNote, maxOutputTokens: 32},
  ]);
  // For this example the workspace queue contains only these two steps.
  await Promise.all([worker.dispatchNext(), worker.dispatchNext()]);
  const result = worker.result(runId);
  // result.status === 'succeeded'; result.children contains both answers.
} finally { await worker.close(); }
```

A group `{objective, children}` delegates to another level without consuming a worker slot. A model leaf receives exactly its own objective (system message) and input (user message), not a parent's history, tools or worker handle. A tool leaf `{objective, tool, args}` authorizes only that planned invocation, still subject to normal workspace permissions and parameter checks. Groups are structural: only executable leaves appear in the aggregate, in depth-first declaration order regardless of completion order. Branches do not depend on each other's outputs.

## Run-wide limits

- `maxDepth` counts delegation edges from the root. Direct children are depth one.
- `parallelism` bounds live assignments for this run across worker connections. The workspace pool can impose a lower bound on available slots. A full run does not block another eligible run.
- `timeoutMs` measures wall time from admission, including queue wait. SQLite stores one absolute deadline, which caps every lease. The next claim retires overdue work and records `reason: 'deadline'`; keep the worker pool running or continue manual dispatch to drive recovery. An overdue attempt cannot commit a result even before the next claim.
- `maxOutputTokens` is the sum available to the entire tree, not a per-agent allowance. Each scheduled model call reserves its full requested maximum once, before any execution. Coordinated leaves get one attempt, including across restart. Unused reservations are not reclaimed. Zero allows tool-only plans. This bounds authorized output, not actual billing, input tokens or external work after an adapter ignores abort.

## Completion and cancellation

`worker.result(runId)` is private to the workspace runtime. It returns `undefined` for unfinished or uncoordinated runs. A terminal result survives reopening the volume and includes each leaf's objective, task ID, attempt count, status and recorded result. Tool error envelopes and nonzero command exit codes are failures even when the queue successfully recorded the response. Exhausted attempts also fail; one failed child does not cancel its independent siblings.

| Private outcome | Meaning | Public v1 status |
| --- | --- | --- |
| `succeeded` | All leaves succeeded. | `completed` |
| `partial` | At least one leaf succeeded and at least one did not. | `completed` |
| `failed` | No leaf succeeded. | `failed` |
| `cancelled` | Explicit cancellation won before final completion. | `cancelled` |

The final transition and journal append commit together. Existing HTTP snapshot and SSE clients see the public terminal state, not child prompts, tool results or a new event type. The usual cancel endpoint fences queued and leased work immediately; the worker signals active steps when it observes cancellation. An attempt count of zero means the child was never assigned. Completed effects are preserved; a stopped non-repeatable dispatch is `needs_review`, not proof of rollback. Started model work may already have incurred charges. An offline runtime does not execute, expire or retry work until a worker resumes.
