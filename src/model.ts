export interface ModelRequest {
  readonly messages: readonly {readonly role: 'system' | 'user' | 'assistant'; readonly text: string}[];
  /** Inclusive, zero-based end of a stable prefix. Never a reason to reorder messages. */
  readonly cacheThrough?: number;
  readonly maxOutputTokens: number;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
}

export type ModelEvent = {text: string} | {usage: Usage};
export interface ModelProvider {
  stream(request: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelEvent>;
}

export function simulatedProvider(chunks: readonly string[]): ModelProvider {
  const reply = [...chunks];
  return {async *stream(_request, signal) {
    for (const text of reply) { signal?.throwIfAborted(); yield {text}; }
    yield {usage: {costUsd: 0}};
  }};
}

export async function runModel(provider: ModelProvider, request: ModelRequest, signal?: AbortSignal) {
  let text = '';
  let usage: Usage | undefined;
  for await (const event of provider.stream(request, signal)) {
    if ('text' in event) text += event.text;
    else usage = {...usage, ...event.usage};
  }
  return usage ? {text, usage} : {text};
}
