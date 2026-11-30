# Takuto

**Start a run. Reconnect without starting over.**

Takuto is an early-stage project for developers building clients that start, watch, and cancel remote runs. A run belongs to the server, not to the connection watching it. If your client disconnects, it can check the run's current state or replay the events it missed when it comes back.

### What you can try today

- **Retry without creating a duplicate.** If a create request times out, resend the same request with the same idempotency key to recover the original run and its current state.
- **Pick up the stream where you left off.** Save the last event ID you processed. On reconnect, Takuto replays the events after that ID and streams new ones as they arrive.
- **Bring your own client.** Use plain HTTP and Server-Sent Events from a script or an app. The [OpenAPI v1 contract](docs/openapi-v1.yaml) is the interface; your client doesn't need to import Takuto code.

### Install and start Takuto

See the [self-hosting guide](docs/self-hosting.md) to install the npm executable or try a local tarball before publication. After configuring access, start the server explicitly with `takuto serve`. It needs only a local persistent directory, not an external database or broker.

From a source checkout, [configure client access](docs/workspace-security.md#configure-the-server) and export `TAKUTO_ACCESS_FILE`. With npm and Node.js 22.13+ on the 22.x line or Node.js 24+, run:

```sh
npm ci
npm run build
node dist/cli.js serve
```

The server prints its API URL, `http://127.0.0.1:3000/v1` by default. Follow the [disconnect-and-replay walkthrough](docs/remote-api.md#try-a-disconnection-posix-shell-and-curl) to start watching a run, disconnect, cancel it, and reconnect to see the event you missed.

**Current scope:** The reference server is for local integration tests. With a server-configured provider, the [generate command](docs/remote-api.md#stream-a-model-response) streams assistant text as it is produced. The [turn command](docs/remote-api.md#open-and-continue-a-conversation) uses server-stored history to continue a conversation. Other commands are recorded without execution. Model generation is disabled by default; the HTTP server does not consume worker tasks. A separately started [workspace executor pool](docs/executor-pool.md) runs explicit model, tool and result steps with bounded concurrency. Trusted code can [coordinate a run](docs/run-coordination.md) to collect child results under one deadline and output budget. Runs and events survive restarts on the same SQLite volume. Set `TAKUTO_DATA_DIR` to choose its directory (default `.takuto`). It binds to loopback and checks a client Bearer token and workspace membership on every request. The [OpenAI Responses endpoint for text and client functions](docs/remote-api.md#use-the-openai-responses-sdk) can infer the workspace for a single-workspace token; native endpoints still require the selector. Don't expose it to an untrusted network.

For programmatic model steps, the core includes [OpenAI, Anthropic, Gemini, OpenRouter and an offline simulator](docs/model-adapters.md). [Server-side tool dispatch](docs/tool-adapters.md) is separate from the public command endpoint.

[Project documentation](docs/README.md) · [Testing and development](docs/testing-strategy.md) · [MIT license](LICENSE)
