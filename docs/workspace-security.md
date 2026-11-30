# Workspace security and run sandboxes

## First-release trust decision

Takuto supports one trusted team on one self-hosted node. The operator, server account, worker, local filesystem and Docker daemon are trusted. Clients still need explicit workspace membership. Repository contents, agent arguments and programs executed inside a run are not trusted. This is **not** mutually untrusted tenant hosting: containers share a kernel, and there are no per-tenant quotas or protection from aggregate resource exhaustion. Put remote access behind authenticated TLS transport or an SSH tunnel; the HTTP listener stays on loopback.

## Configure the server

Set `TAKUTO_ACCESS_FILE` to a private JSON file outside repositories and run checkouts. Provision a distinct high-entropy random Bearer token (at least 32 random bytes) per client through a secret manager. Store only the lowercase SHA-256 hex digest of the exact token string in the file. Do not log tokens, put them in URLs, or reuse provider keys as client tokens. Example shape (replace the placeholder before starting):

```json
{
  "clients": [{"tokenSha256": "<64 hex digits>", "workspaces": ["demo"]}],
  "workspaces": {"demo": {"responsesAgentId": "writer", "permissions": ["files.read", "files.write", "command.execute"]}}
}
```

The optional nonblank `responsesAgentId` binds new [Responses conversations](remote-api.md#use-the-openai-responses-sdk) in this workspace. Omitting it disables new conversations on that surface, not continuation of existing ones or native runs.

Names start with a lowercase ASCII letter or digit and contain up to 63 lowercase letters, digits or hyphens. Both server and worker load policy at startup: restart both to revoke credentials/grants and close existing streams. All clients granted a workspace may see and cancel its runs and read its conversation histories. Omitted tool permissions grant nothing. Provider keys remain in the server environment; never bake credentials into runner images, source trees, prompts or commands. The built-in file and command tools need no service secrets. Do not install untrusted adapters into the server process.

Each request supplies `Authorization: Bearer <token>`. Native endpoints also require `X-Takuto-Workspace: demo`. Only the [Responses surface](openapi-openai-compat.yaml) can infer the workspace when the selector is absent and the authenticated token has exactly one workspace. An explicit but unauthorized selector never falls back to that grant. Invalid credentials return `401`; an unresolved or unauthorized workspace returns `403`. Inside an authorized workspace, an unknown or foreign ID returns the same `404`, including for SSE and cancellation. Authenticated responses disable HTTP caching. Idempotency keys are workspace-local. The old top-level database is never opened by the HTTP server. To assign a legacy volume, stop all writers, back it up, and restore its SQLite database **with its WAL files** to a new, empty workspace directory only after verifying that every run belongs there. Never merge or overwrite existing databases.

## Git and the execution image

For file or command tools, configure `image` as one operator-approved local Linux image reference pinned by `@sha256:<64 lowercase hex digits>`. Preload it on the single-node Docker daemon. The runtime never pulls, builds a Dockerfile or infers a language. The image must contain `/bin/sleep`, `sh`, `cat`, `tar` and the project toolchain; use an image without embedded credentials or declared writable volumes. Use a trusted PATH and local Docker context for the worker. `repository` is optional: a trusted absolute local repository path or a credential-free HTTPS Git URL. For private sources, provision a private local mirror separately. Never accept the repository, image, mounts or Docker flags from an agent.

No Docker or Git operation occurs on HTTP run creation. The first authorized file or command tool creates a private bare clone per workspace (if configured) and a detached Git worktree for the run at the clone's HEAD. The mirror is not automatically refreshed. Hooks and global/system Git configuration are disabled. Git archives the pinned commit; submodules are not recursively cloned. Only that archive, not the host worktree, `.git`, database or Docker socket, enters the sandbox. Without a repository, the runner starts empty. Missing image or failed startup never falls back to host execution.

Each run gets one non-root container with no external network, dropped capabilities, no new privileges, a read-only root, 1 CPU, 512 MiB memory, 64 processes and bounded tmpfs storage. Reads, writes and commands all operate on `/workspace` there. Edits are ephemeral; they do **not** update the host worktree or get committed or pushed. Decide what output to retain before cancellation. Host Git operations and container calls are bounded by time and output size. An untrusted command can affect subsequent steps of **its own** run.

## Trusted worker integration

`openWorkspaceWorker` in `src/workspace-worker.ts` takes the same data root, access file and workspace name as the HTTP server. Run one worker per workspace. This is a programmatic integration, not an HTTP command-execution endpoint or an automatic model/tool loop. For an accepted run, trusted orchestration calls `worker.bind(runId)` and passes only that capability to its agent. `agent.delegate()` returns a handle for the same run; neither handle accepts a workspace, run ID or grant override. For example:

```js
const agent = worker.bind(runId);
const taskId = agent.delegate().enqueue('files.read', {path: 'README.md'});
await worker.dispatchNext(); // claim the next queued step, not necessarily taskId
```

`files.write` accepts `{path, text}` and `command.execute` accepts `{argv}`. The worker also handles explicit model and result steps. See [the executor pool](executor-pool.md) to configure capacity, run it continuously, and read attempt usage. Authorization checks the persisted task's run, status and each required permission immediately before dispatch. Task bodies and results remain private to the server; HTTP exposes only task summaries. Always `await worker.close()` at shutdown.

The worker watches active sandboxes for terminal runs (250 ms polling), removes them on shutdown, and sets a one-hour lifetime. A failed or lost session is not silently restored from the starting checkout. An abrupt worker crash can leave a container until its entrypoint exits or an operator removes it. Reconcile interrupted non-repeatable work rather than replaying it. Retained server-side worktrees are private starting snapshots, not results. During maintenance, stop the worker and use `git worktree list` / `git worktree remove` against the workspace mirror to retire confirmed terminal checkouts. Keep the data root private and monitor disk usage.
