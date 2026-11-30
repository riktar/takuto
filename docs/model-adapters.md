# Selecting a model adapter

Takuto has four built-in HTTP adapters and a deterministic simulator. This is a programmatic core API, not a CLI switch. The reference HTTP server invokes a model only for a newly admitted `generate`, `turn` or [Responses create](remote-api.md#use-the-openai-responses-sdk) request. The composition site supplies an adapter ID, model ID and API key; `runModel` accepts any `ModelProvider` and never selects a vendor. Keep credentials in server configuration, not run commands or the task journal.

After `npm run build`, this example runs from the repository root without credentials or network access:

```js
import {runModel, simulatedProvider} from './dist/model.js';

const request = {
  messages: [{role: 'system', text: 'Be concise.'}, {role: 'user', text: 'Hello'}],
  maxOutputTokens: 128,
  cacheThrough: 0,
};
const result = await runModel(simulatedProvider(['Hello', '!']), request);
// {text: 'Hello!', usage: {costUsd: 0}}
```

To make a real request, construct `createProvider('openrouter', {model, apiKey})` from `dist/provider-adapters.js` and pass it instead of the simulator. `model` is the provider's exact model ID, e.g. `anthropic/claude-sonnet-4-6` on OpenRouter versus `claude-sonnet-4-6` on Anthropic. There is no default billable model, automatic retry or provider discovery. Use `provider.stream(request, signal)` to receive text deltas and usage updates incrementally; `runModel` collects them. Missing usage or cost is unknown, not zero. Reported cache reads and writes are subsets of input tokens; do not add them to the normalized input total. An incomplete stream fails rather than committing a partial answer as complete.

For server-owned generations (`generate`, `turn` and Responses), a completed stream's normalized usage is persisted in the workspace journal's `generation_usage` table. Reports can span frames: a later value replaces the previous value for that counter without clearing other counters. Responses exposes the reported input, output, total and cache-read counts; it does not derive a missing total, estimate a cost or add cache reads to input a second time. Executor assignments keep their own per-attempt usage records.

## Server configuration

Set `TAKUTO_PROVIDER` and `TAKUTO_MODEL` in the server environment before running `node dist/cli.js serve-reference`. Use the exact model ID offered by your account and supply only the selected adapter's credential:

| TAKUTO_PROVIDER | Credential variable |
| --- | --- |
| openai | OPENAI_API_KEY |
| anthropic | ANTHROPIC_API_KEY |
| gemini | GEMINI_API_KEY |
| openrouter | OPENROUTER_API_KEY |

Leaving the provider unset disables new generations, not snapshot or replay access. An unknown adapter or missing model or key for a selected adapter prevents startup. No billable model is selected by default. Provider, model and credentials cannot be overridden in the public generate command. Keep secrets out of the repository. See the [client example](remote-api.md#stream-a-model-response) for streaming and reconnect behavior.

## Client-side function calling

Declare request-local functions in `ModelRequest.tools`. An assistant turn can carry `calls`; a tool result carries `role: 'tool'`, `call_id` and string `text`. Each outstanding call needs one result before the next model turn. A provider emits a complete `{call}` event; `runModel` includes `calls` only when present, so text-only result shapes do not change. Injected providers opt in with `validateTools`; the simulator is text-only.

| Adapter | Function protocol and limits |
| --- | --- |
| OpenAI | [Chat Completions function calling](https://developers.openai.com/api/docs/guides/function-calling?api-mode=chat): nested function definitions, indexed argument fragments, assistant tool calls and tool-role results. The profile accepts [gpt-4o](https://developers.openai.com/api/docs/models/gpt-4o), [gpt-4o-mini](https://developers.openai.com/api/docs/models/gpt-4o-mini) and gpt-5.6-terra (reasoning disabled for function turns). Other model IDs are refused, not assumed to support tools on this endpoint. |
| Anthropic | [Client tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools) on claude-sonnet-4-6 use `input_schema`, `tool_use`, streamed input JSON, and correlated `tool_result` blocks in one user message. |
| OpenRouter | Uses its [Chat Completions tool protocol](https://openrouter.ai/docs/features/tool-calling) with [required parameter support](https://openrouter.ai/docs/features/provider-routing). Strict schemas are refused rather than allowing a fallback to strip the guarantee. |
| Gemini | This GenerateContent adapter refuses tools and tool history before network access. Its text-only transcript codec cannot preserve [signed content parts](https://aistudio.google.com/docs/thought-signatures) across a function round trip. This is an adapter limitation, not a claim that Gemini lacks function calling. |

Takuto never executes a declared function. The client validates the name and arguments, authorizes any local effect, and sends its result to Responses. Unsupported adapter/model combinations identify both in the rejection. No provider credential is needed for the wire tests.

## Message order and cache boundaries

`ModelRequest` carries ordered text, assistant calls and client tool results. Multimodal content, remote cache-object provisioning and server-driven tool loops are not implemented. Tool execution has a [separate server-side contract](tool-adapters.md). No adapter sorts the history. Anthropic and Gemini lift the initial system instructions into native fields and reject later system turns rather than moving them past user content.

`cacheThrough` is an optional zero-based message index marking the end of an already stable prefix. It is a hint, not permission to replay a response. Omitting it sends no explicit marker; upstream implicit caching may still occur.

| Adapter | Protocol and cache policy |
| --- | --- |
| `openai` | [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create). The [prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching) distinguishes automatic caching from model-specific `prompt_cache_breakpoint` support. Emit a block marker only for known supported IDs. |
| `anthropic` | [Messages](https://platform.claude.com/docs/en/api/messages/create) and [streaming](https://platform.claude.com/docs/en/build-with-claude/streaming). Put one [ephemeral cache breakpoint](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) on the selected text block. |
| `gemini` | [`streamGenerateContent`](https://aistudio.google.com/api-reference/generate-content/stream-generate-content). Use [implicit caching](https://aistudio.google.com/docs/caching); do not create a billable cache resource or send an inline marker. |
| `openrouter` | [Chat Completions](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion) with OpenRouter's [documented cache mapping](https://openrouter.ai/docs/guides/best-practices/prompt-caching). Known Claude and compatible Gemini routes use `cache_control`; known supporting OpenAI routes use `prompt_cache_breakpoint`. Unknown IDs and automatic routing get no marker. |

Capability sets in `src/provider-adapters.ts` are intentionally conservative, not a catalog of every supported model. Update a profile with official evidence and a wire test when support changes. A marker does not guarantee a hit, fixed pricing, provider affinity or retention. To add a provider, implement `ModelProvider` or register a protocol at the factory; neither changes `runModel`. Reuse the chat codec only when authentication, response framing and usage semantics agree.
