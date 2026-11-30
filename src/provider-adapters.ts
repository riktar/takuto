import {EventSourceParserStream} from 'eventsource-parser/stream';
import {FunctionStream} from './function-stream.js';
import {checkToolHistory, UnsupportedTools, usesTools, type ModelEvent, type ModelProvider, type ModelRequest, type Usage} from './model.js';

export type Adapter = 'openai' | 'anthropic' | 'gemini' | 'openrouter';
export interface ProviderConfig {model: string; apiKey: string; fetch?: typeof fetch}
type Marker = {cache_control: {type: 'ephemeral'}} | {prompt_cache_breakpoint: {mode: 'explicit'}};
type Frame = {events: ModelEvent[]; end?: boolean};
interface Protocol {
  url(model: string): string;
  headers(key: string): Record<string, string>;
  encode(model: string, request: ModelRequest): object;
  decode(data: string, calls:FunctionStream): Frame;
  /** Gemini may include usage after the final candidate; read through EOF. */
  readThroughEnd?: boolean;
}

// Conservative capability profiles: do not guess about new models, aliases or routed fallbacks.
const openAiBreakpoints = new Set([
  'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra',
  'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra',
]);
const routedEphemeral = new Set([
  'google/gemini-2.5-flash', 'google/gemini-2.5-pro',
  ...['sonnet-4-5', 'sonnet-4-6', 'opus-4-5', 'opus-4-6', 'opus-4-7', 'opus-4-8',
    'opus-5', 'opus-5-5', 'sonnet-5', 'sonnet-5-5', 'haiku-4-5'].map(id => `anthropic/claude-${id}`),
]);
const ephemeral: Marker = {cache_control: {type: 'ephemeral'}};
const breakpoint: Marker = {prompt_cache_breakpoint: {mode: 'explicit'}};

function validate({messages, cacheThrough, maxOutputTokens}: ModelRequest) {
  if (!messages.length || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) throw new Error('Expected messages and a positive output token limit');
  if (cacheThrough !== undefined && (!Number.isInteger(cacheThrough) || cacheThrough < 0 || cacheThrough >= messages.length)) throw new Error('Invalid cache boundary');
  if (messages.some(m => !['system', 'user', 'assistant','tool'].includes(m.role) || typeof m.text !== 'string')) throw new Error('Unsupported model message');
}

function systemEnd({messages}: ModelRequest) {
  const end = messages.findIndex(m => m.role !== 'system');
  if (end < 0 || messages.slice(end).some(m => m.role === 'system')) throw new Error('Native system instructions must precede conversation turns');
  return end;
}

function reported(values: Partial<Record<keyof Usage, unknown>>): ModelEvent[] {
  const usage = Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v >= 0));
  return Object.keys(usage).length ? [{usage}] : [];
}

function parse(data: string) {
  const frame = JSON.parse(data);
  if (!frame || typeof frame !== 'object' || frame.error || frame.type === 'error') throw new Error('Provider reported a stream error');
  return frame;
}

function chat(url: string, cacheMarker: (model: string) => Marker | undefined, reportsCost = false): Protocol {
  return {
    url: () => url,
    headers: key => ({Authorization: `Bearer ${key}`}),
    encode(model, request) {
      const {messages, cacheThrough, maxOutputTokens, tools}=request;
      const functionTurn=usesTools(request);
      const marker = cacheMarker(model);
      return {
        model, stream: true, stream_options: {include_usage: true}, max_completion_tokens: maxOutputTokens,
        tools:tools?.length ? tools.map(({type,...fn})=>({type,function:fn})) : undefined,
        reasoning_effort:!reportsCost && functionTurn && model==='gpt-5.6-terra' ? 'none' : undefined,
        provider:reportsCost && functionTurn ? {require_parameters:true} : undefined,
        messages:messages.map((m,i)=>{
          if(m.role==='tool') return {role:'tool',tool_call_id:m.call_id,content:m.text};
          if(m.role==='assistant' && m.calls?.length) return {role:m.role,content:m.text || null,tool_calls:m.calls.map(({call_id:id,name,arguments:args})=>({type:'function',id,function:{name,arguments:args}}))};
          return {role:m.role,content:i===cacheThrough && marker ? [{type:'text',text:m.text,...marker}] : m.text};
        }),
      };
    },
    decode(data,calls) {
      if (data === '[DONE]') return {events: [], end: true};
      const f = parse(data);
      const choice = f.choices?.[0];
      if (choice?.finish_reason === 'error') throw new Error('Provider reported a stream error');
      const u = f.usage;
      const events = reported({
        inputTokens: u?.prompt_tokens, outputTokens: u?.completion_tokens, totalTokens: u?.total_tokens,
        cacheReadTokens: u?.prompt_tokens_details?.cached_tokens, cacheWriteTokens: u?.prompt_tokens_details?.cache_write_tokens,
        costUsd: reportsCost ? u?.cost : undefined,
      });
      for(const part of choice?.delta?.tool_calls ?? []) {
        if(part.type && part.type!=='function') throw new Error('Unsupported tool call');
        calls.append(part.index,part.id,part.function?.name,part.function?.arguments);
      }
      if(choice?.finish_reason==='tool_calls') {
        if(!calls.size) throw new Error('Missing function call');
        events.push(...calls.finishChat());
      }
      if (typeof choice?.delta?.content === 'string') events.unshift({text: choice.delta.content});
      return {events};
    },
  };
}

const anthropic: Protocol = {
  url: () => 'https://api.anthropic.com/v1/messages',
  headers: key => ({'x-api-key': key, 'anthropic-version': '2023-06-01'}),
  encode(model, request) {
    const end = systemEnd(request);
    const blocks=request.messages.map((m,i)=>{
      const marker=i===request.cacheThrough ? ephemeral : undefined;
      if(m.role==='tool') return [{type:'tool_result',tool_use_id:m.call_id,content:m.text,...marker}];
      if(m.role==='assistant' && m.calls?.length) return [...(m.text ? [{type:'text',text:m.text}] : []),...m.calls.map(c=>({type:'tool_use',id:c.call_id,name:c.name,input:JSON.parse(c.arguments)}))];
      return [{type:'text',text:m.text,...marker}];
    });
    const messages:{role:string;content:object[]}[]=[];
    for(let i=end;i<request.messages.length;i++) {
      const role=request.messages[i].role;
      if(role==='tool' && request.messages[i-1]?.role==='tool') messages.at(-1)!.content.push(...blocks[i]);
      else messages.push({role:role==='tool' ? 'user' : role,content:blocks[i]});
    }
    return {
      model, stream: true, max_tokens: request.maxOutputTokens, system: end ? blocks.slice(0, end).flat() : undefined,
      tools:request.tools?.length ? request.tools.map(({name,description,parameters,strict})=>({name,description,input_schema:parameters,strict})) : undefined,
      messages,
    };
  },
  decode(data,calls) {
    const f = parse(data);
    const u = f.type === 'message_start' ? f.message?.usage : f.usage;
    // Anthropic excludes reads and writes from input_tokens; the common field counts the whole prompt.
    const inputTokens = typeof u?.input_tokens === 'number' ? u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : undefined;
    const events = reported({inputTokens, outputTokens: u?.output_tokens, cacheReadTokens: u?.cache_read_input_tokens, cacheWriteTokens: u?.cache_creation_input_tokens});
    if(f.type==='content_block_start' && f.content_block?.type==='tool_use') calls.append(f.index,f.content_block.id,f.content_block.name,'');
    if(f.type==='content_block_delta' && f.delta?.type==='input_json_delta') {
      if(!calls.has(f.index)) throw new Error('Unexpected argument delta');
      calls.append(f.index,undefined,undefined,f.delta.partial_json);
    }
    if(f.type==='content_block_stop' && calls.has(f.index)) events.push(calls.finish(f.index,true));
    if (f.type === 'content_block_delta' && f.delta?.type === 'text_delta' && typeof f.delta.text === 'string') events.push({text: f.delta.text});
    return {events, end: f.type === 'message_stop'};
  },
};

const gemini: Protocol = {
  url: model => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
  headers: key => ({'x-goog-api-key': key}),
  readThroughEnd: true,
  encode(_model, request) {
    const end = systemEnd(request);
    return {
      systemInstruction: end ? {parts: request.messages.slice(0, end).map(({text}) => ({text}))} : undefined,
      contents: request.messages.slice(end).map(({role, text}) => ({role: role === 'assistant' ? 'model' : 'user', parts: [{text}]})),
      generationConfig: {maxOutputTokens: request.maxOutputTokens},
    };
  },
  decode(data) {
    const f = parse(data);
    const candidate = f.candidates?.[0];
    if (f.promptFeedback?.blockReason || (candidate?.finishReason && !['STOP', 'MAX_TOKENS'].includes(candidate.finishReason))) throw new Error('Gemini did not complete the generation');
    const u = f.usageMetadata;
    const events = reported({inputTokens: u?.promptTokenCount, outputTokens: u?.candidatesTokenCount, totalTokens: u?.totalTokenCount, cacheReadTokens: u?.cachedContentTokenCount});
    for (const part of candidate?.content?.parts ?? []) if (!part.thought && typeof part.text === 'string') events.push({text: part.text});
    return {events, end: Boolean(candidate?.finishReason)};
  },
};

const protocols: Record<Adapter, Protocol> = {
  anthropic, gemini,
  openai: chat('https://api.openai.com/v1/chat/completions', model => openAiBreakpoints.has(model) ? breakpoint : undefined),
  openrouter: chat('https://openrouter.ai/api/v1/chat/completions', model => {
    if (routedEphemeral.has(model)) return ephemeral;
    if (model.startsWith('openai/') && openAiBreakpoints.has(model.slice('openai/'.length))) return breakpoint;
  }, true),
};

export function createProvider(adapter: Adapter, {model, apiKey, fetch: send = fetch}: ProviderConfig): ModelProvider {
  if (!Object.hasOwn(protocols, adapter)) throw new Error('Unknown provider adapter');
  if (!apiKey?.trim() || !model?.trim()) throw new Error('Provider requires a model and API key');
  const protocol = protocols[adapter];
  function validateTools(request:ModelRequest) {
    if(!usesTools(request)) return;
    const refuse=(why:string)=>{throw new UnsupportedTools(adapter+' / '+model+': '+why);};
    if(adapter==='gemini') refuse('Function calling is not supported by this GenerateContent adapter; signed parts cannot be replayed');
    if(adapter==='openai' && !['gpt-4o','gpt-4o-mini','gpt-5.6-terra'].includes(model)) refuse('No verified Chat Completions tool profile');
    if(adapter==='anthropic' && model!=='claude-sonnet-4-6') refuse('No verified Messages tool profile');
    if(adapter==='openrouter' && request.tools?.some(t=>t.strict)) refuse('Strict function schemas are not guaranteed on routed providers');
    if(request.tools?.some(t=>t.type!=='function' || !t.parameters || typeof t.parameters!=='object' || Array.isArray(t.parameters))) refuse('Expected a function with an object schema');
    checkToolHistory(request.messages);
  }
  return {validateTools,async *stream(request, signal) {
    validate(request); validateTools(request);
    const calls=new FunctionStream(new Set(request.tools?.map(t=>t.name)));
    const response = await send(protocol.url(model), {
      method: 'POST', redirect: 'error', signal,
      headers: {...protocol.headers(apiKey), 'Content-Type': 'application/json', Accept: 'text/event-stream'},
      body: JSON.stringify(protocol.encode(model, request)),
    });
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`${usesTools(request) ? adapter+' / '+model+': ' : ''}Provider HTTP ${response.status}`); }
    const reader = response.body.pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream({maxBufferSize: 4 * 1024 * 1024})).getReader();
    let finished = false;
    try {
      while (true) {
        const frame = await reader.read();
        if (frame.done) break;
        const {events, end} = protocol.decode(frame.value.data,calls);
        yield* events;
        if (end) { finished = true; if (!protocol.readThroughEnd) break; }
      }
      if (!finished || calls.size) throw new Error('Incomplete provider stream');
    } finally { await reader.cancel(); reader.releaseLock(); }
  }};
}
