# Single-node storage and task leases

## Keep one local volume

`serve-reference` creates `workspaces/ws-<name>/takuto.sqlite` for each configured workspace under `TAKUTO_DATA_DIR` (default: `.takuto` relative to the working directory). Set this to the same absolute directory on every launch. Mount the **directory**, not just the database file: SQLite also manages `-wal` and `-shm` files alongside it. Use a local filesystem that supports SQLite locking, restrict volume access to the server account, and run only one HTTP server per volume. Unassigned legacy databases are not opened; see [workspace security](workspace-security.md). Commands, keys and results are stored on disk without application-level encryption.

Node's built-in SQLite driver uses write-ahead logging (WAL) with full synchronization. No Redis service, message broker or recovery command is needed. Startup reopens the journal; it does not rebuild runs from connected clients. For a cold backup, stop the server and all queue users before copying the directory. Do not delete the WAL or copy only the main file while writers are active.

## What commits together

`RunStore.start` (`src/run-store.ts`) commits the idempotency key, original command, run identity and acceptance event before returning. A run snapshot is its latest journal row, not a second mutable copy. Run event IDs and replay cursors are per run. A SQLite trigger appends a public `task.progress` reference to the immutable internal task event, in the same statement that records the transition. Replay projects only task ID, status and attempt from that transition, not the current task or its private result. Cancellation also fences queued and leased work in the run's transaction.

## Generation recovery

For a Responses request or a generate or turn command the acceptance transaction also marks the generation active. Each assistant text fragment commits before SSE readers are notified. The run journal combines the original acceptance/cancellation rows and the new generation events without renumbering existing cursors. Finishing a generation removes its active marker and records its outcome atomically, fencing late model output. The public terminal event commits with the last outstanding work; a finished generation waiting for tasks is not restarted.

At HTTP startup, only generations still marked active are marked failed. A crash can happen on either side of a billable provider call, so recovery preserves the confirmed prefix and never reissues the request. Older opaque commands have no marker and are never interpreted as unfinished generation.

The Responses admission also records the configured model and creation timestamp in `response_info` under the same transaction. Its output is a projection of committed assistant deltas and completed function calls. The additive `response_calls` table stores the ordered calls atomically with the generation outcome. Partial argument fragments are not recoverable calls. The run ID also identifies its row in `session_turns`; this is the response-to-session mapping. The immutable Responses command contains the original body for workspace-wide retry comparison and the normalized final user text for history, or the non-system input messages when forwarding function results. Resolved agent context is not part of that command. Native-only runs have no response metadata. Pre-session responses keep their metadata but have no session binding; upgrades do not invent one.

## Conversation sessions

Session admission uses the same SQLite writer lock as run acceptance. It binds a new session to an agent or checks that the last run in the existing session is terminal. The session binding, turn position, scoped retry key, generation marker and acceptance event commit together. Retries are checked before model availability or session occupancy. Concurrent requests cannot both append against the same prefix.

History is a projection, not a second journal. For ordinary text turns, each completed run supplies the original user text from its immutable command and the joined assistant deltas in event order, including an empty answer if no text was emitted. Reading only runs with a committed completion event also handles generations awaiting worker tasks: failure or cancellation can never expose half a pair. Prompt and memory resolved for the model are not stored as conversation turns.

On first upgraded open, existing keys are copied to the workspace scope of `run_keys` under the schema lock. No public ID, command, event or cursor is rewritten. All writers must use the upgraded version; an old server does not understand the scoped keys. Back up the volume before upgrading, and restore the backup rather than downgrading in place.

## Upgrade the public journal

Stop the server and workers together, take a cold backup, and upgrade both before reopening the volume. `installJournal` (`src/run-journal.ts`) widens the event-kind constraint and replaces the journal view under one SQLite writer lock. It copies existing public rows with their original IDs and text; it does not backfill historical task transitions. Saved cursors remain valid. New progress starts with the next per-run ID. Do not run older binaries against the upgraded volume; restore the pre-upgrade backup to roll back.

The current journal has `PRAGMA user_version=2`. Under the same schema lock, version 0 first receives the version 1 journal described above. The 1-to-2 migration adds `generation_usage`, keyed by run ID, without rewriting events, changing cursors or backfilling usage. A version 2 journal reopens without migration; unknown versions are rejected.

Finishing a successful provider stream commits its normalized report, if any, in the same transaction as the generation outcome. Only the latest reported value per field is kept, not individual frames. Old generations, interrupted streams and providers that report nothing have no usage row. The report stays with the run on the workspace volume across restarts and cancellation of any remaining tasks; there is no separate expiry. It is not an executor assignment or a public SSE event.

## Runtime queue contract

`RunStore.tasks` exposes `TaskQueue` in `src/task-queue.ts`. Task summaries and recorded attempt usage are readable over HTTP; queue mutation is internal. The run listing uses `run_order`, initialized once from legacy insertion order under the schema writer lock. Each subsequent acceptance appends an immutable position in the same transaction via a trigger; status and event cursors are still read from the journal. Accepting a command does not enqueue a task. The public HTTP generation command runs separately from this queue; model steps explicitly enqueued by the workspace worker do not.

1. `enqueue(runId, payload, maxAttempts)` records a JSON step for an accepted run. The positive integer budget includes the first assignment. Use one attempt for a step that must not be automatically repeated.
2. `claim(worker, leaseMs, capacity)` returns either no work or a task ID, run ID, payload, attempt number and absolute expiry in milliseconds. The caller supplies a positive lease duration. A writer lock serializes expiry, the capacity check and assignment. Each new assignment also starts its durable [usage record](executor-pool.md#read-usage-without-changing-the-public-journal). On the next claim, expired leases are reassigned within budget unless a non-repeatable tool dispatch is already recorded; no background timer is required.
3. `complete(taskId, attempt, result)` returns true only for the current, unexpired lease. At the exact deadline it returns false, even if there is no new owner yet. Keep the attempt number returned by **that assignment**; it fences older writers. Never replace it with one read from a later assignment.
4. `history(taskId)` reads the committed transitions in order, including lease owners, attempt numbers, deadlines and the winning JSON result. Reopening the volume does not reset attempts or extend leases. Deadlines use the single host's wall clock across process restarts.

For a [coordinated run](run-coordination.md), plan admission commits all leaves and seals the run in one transaction. Claims enforce the stored run capacity and cap new leases at its absolute deadline. The final task transition records the aggregate status. If HTTP generation is still active, the run terminal event waits for its outcome. Never run an older worker against a coordinated volume: it does not enforce these claim limits.

Fencing protects database results, not external effects. The additive `tool_dispatches` table records the retry contract before each tool invocation. The scheduler stops a dispatched non-repeatable attempt on uncertainty. History and summaries project a stopped (exhausted or cancelled) attempt with that dispatch record as `needs_review`, without rewriting existing journals. See [tool dispatch](tool-adapters.md) for retry and permission guarantees. Do not run older worker binaries against a volume used for tool dispatch: they do not enforce this policy.
