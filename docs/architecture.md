# Command-line and reference server architecture

Takuto is a Node.js command-line package written in TypeScript. With no arguments
it prints the ASCII Takuto wordmark followed by `takuto <version>` and exits.
`serve` (also available as `serve-reference`) starts the loopback-only HTTP reference server instead. The CLI only calls the server entry point; clients use the public HTTP API. The HTTP server does not start a queue consumer. Trusted worker processes can start a [bounded pool](executor-pool.md) for explicit workspace tasks. The [workspace worker](workspace-security.md) provisions a sandbox lazily for file and command tools. For a new `generate` or conversational `turn` command, `src/generation.ts` consumes the configured provider stream and persists assistant text before notifying observers. The text-only `src/responses.ts` routes share generation admission, cancellation and the workspace journal with the native API; they expose a separate wire format, not a second provider path. The SSE route only reads the journal. Tool dispatch is separate; other public commands do not schedule work.

## Repository boundaries

- `src/` contains the production sources. `src/cli.tsx` is the entry point.
- `src/reference-server.ts` defines the reference server. `serveReference` owns
  one SQLite connection per configured workspace and mounts the v1 routes with Hono.
  `src/run-store.ts` owns run state; `src/task-queue.ts` implements explicit runtime
  tasks on the same volume. See [persistence](persistence.md) for their invariants.
  See the [remote API](remote-api.md) for the contract, limitations and examples.
- `src/model.ts` defines the streaming provider interface, model-step runner and offline simulator. Built-in [model adapters](model-adapters.md) are selected outside that runner. `src/tools.ts` dispatches explicit, permission-checked [tool steps](tool-adapters.md).
- `src/run-coordinator.ts` admits a fixed delegation tree on a fresh run. The [run coordinator](run-coordination.md) shares limits across leaves and commits the aggregate outcome with the final task transition.
- `test/` contains tests and is not part of the production build or npm package.
- `templates/` is reserved for files intended for users' workspaces, not runtime
  modules. It contains only a placeholder and is not packaged.
- `dist/` is generated. `npm run build` emits executable JavaScript and TypeScript
  declarations here. The `takuto` package binary points to `dist/cli.js`.

## Packaging

The `prepack` hook builds the CLI when a maintainer creates a tarball. Building at
pack time rather than install time keeps compilers out of consumer installs. The
package includes `dist/`, selected documentation, the manifest, the root README,
and the MIT license. It has no install hooks. See [installation and self-hosting](self-hosting.md)
for the operator workflow.

## Startup

The entry point reads the name and version from the package manifest relative to
its own location, so the footer does not depend on the working directory.
`src/splash-art.ts` stores the outlined Takuto wordmark in ASCII. It needs no
image asset, font download, or color support.

On the no-argument path, the `Bootstrap` component renders the wordmark with the
version footer on its own line and then requests exit; there is no animation or
delay. Ink uses non-interactive rendering so the final frame is printed once,
without cursor controls, to terminals and pipes alike. This path does not load
the Hono server or open a listening socket.
