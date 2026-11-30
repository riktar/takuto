# Takuto documentation

This directory is the project memory: it explains what Takuto is, how it is built,
which decisions were made and why, and how to run things. It is written to be read by
contributors and by AI agents as their primary context.

New to Takuto? Start with the [project overview and quickstart](../README.md).

Rules for contributing to this documentation are in [`../AGENTS.md`](../AGENTS.md),
see mainly Rule 3 (documentation as LLM context) and Rule 4 (a finished change
updates docs and tests).

## How documents are organized
- One topic per file, self-contained, written for a reader with no prior context.
- Descriptive file names in lowercase kebab-case, for example `architecture.md`,
  `testing-strategy.md`, `decisions/0001-<decision>.md`.
- Reference code by path and symbol instead of pasting it.
- Every document is linked from the index below.

## Index

- [Installation and self-hosting](self-hosting.md) — npm installation, client access, and single-node startup.
- [Workspace security](workspace-security.md) ? trust model, client access, Git and run sandbox lifecycle.
- [Architecture](architecture.md) — startup, runtime boundaries, and package contents.
- [Model adapters](model-adapters.md) — core provider selection, streaming, usage and cache boundaries.
- [Tool adapters](tool-adapters.md) — parameter schemas, permission checks and safe recovery.
- [Run coordination](run-coordination.md) - child context, shared limits, terminal results and cancellation.
- [Workspace executor pool](executor-pool.md) - concurrency, lease recovery and per-attempt usage.
- [Single-node persistence](persistence.md) — volume setup, atomic writes and task leases.
- [Remote runs API](remote-api.md) — self-hosted examples, conversational sessions, retries and cursor recovery.
- [OpenAPI v1](openapi-v1.yaml) — versioned HTTP and SSE contract for independent clients.
- [Text Responses OpenAPI](openapi-openai-compat.yaml) - request, response and error schemas for the OpenAI-compatible subset.
- [Decision 0002: OpenAI-compatible surface](decisions/0002-openai-compatible-surface.md) - scope, validation, isolation and durable response identity.
- [Testing strategy](testing-strategy.md) — clean setup, TSX test execution, and checks.
- [Decision 0001: Stack](decisions/0001-stack.md) — Node.js, TypeScript, Ink, and tooling choices.
