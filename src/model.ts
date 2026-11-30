export interface FunctionTool {
  readonly type: 'function'; readonly name: string; readonly description?: string;
  readonly parameters: Record<string,unknown>; readonly strict?: boolean;
}
export interface FunctionCall {call_id:string; name:string; arguments:string}
export type ModelMessage = {role:'system'|'user'; text:string} |
  {role:'assistant'; text:string; calls?:readonly FunctionCall[]} | {role:'tool'; call_id:string; text:string};
export interface ModelRequest {
  readonly messages: readonly ModelMessage[];
  readonly tools?: readonly FunctionTool[];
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

export type ModelEvent = {text: string} | {usage: Usage} | {call:FunctionCall};
export interface ModelProvider {
  validateTools?(request:ModelRequest):void;
  stream(request: ModelRequest, signal?: AbortSignal): AsyncIterable<ModelEvent>;
}
export class UnsupportedTools extends Error {}
export class InvalidToolHistory extends Error {}
export function usesTools(request:ModelRequest) {
  return !!request.tools?.length || request.messages.some(m=>m.role==='tool' || (m.role==='assistant' && m.calls?.length));
}
/** Each result must answer exactly one call in the immediately preceding assistant turn. */
export function checkToolHistory(messages:readonly ModelMessage[]) {
  const pending=new Set<string>();
  for(const m of messages) {
    if(m.role==='tool') {
      if(!pending.delete(m.call_id)) throw new InvalidToolHistory('Tool result does not match an outstanding call');
    } else {
      if(pending.size) throw new InvalidToolHistory('Missing result for an outstanding call');
      if(m.role==='assistant') for(const call of m.calls ?? []) {
        if(pending.has(call.call_id)) throw new InvalidToolHistory('Duplicate call ID');
        pending.add(call.call_id);
      }
    }
  }
  if(pending.size) throw new InvalidToolHistory('Missing result for an outstanding call');
}

export function requireToolSupport(provider:ModelProvider, request:ModelRequest) {
  if(!usesTools(request)) return;
  if(!provider.validateTools) throw new UnsupportedTools('Provider does not support function tools');
  checkToolHistory(request.messages);
  provider.validateTools(request);
}

export function simulatedProvider(chunks: readonly string[]): ModelProvider {
  const reply = [...chunks];
  function validateTools(request:ModelRequest) { if(usesTools(request)) throw new UnsupportedTools('simulated provider does not support function tools'); }
  return {validateTools,async *stream(request, signal) {
    validateTools(request);
    for (const text of reply) { signal?.throwIfAborted(); yield {text}; }
    yield {usage: {costUsd: 0}};
  }};
}

export async function runModel(provider: ModelProvider, request: ModelRequest, signal?: AbortSignal) {
  requireToolSupport(provider,request);
  let text = '';
  let usage: Usage | undefined;
  const calls:FunctionCall[]=[];
  for await (const event of provider.stream(request, signal)) {
    if ('text' in event) text += event.text;
    else if ('call' in event) calls.push(event.call);
    else usage = {...usage, ...event.usage};
  }
  return {text,...(usage && {usage}),...(calls.length ? {calls} : {})};
}
