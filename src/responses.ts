import {randomUUID} from 'node:crypto';
import {envelope, streamResponse} from './response-output.js';
import {Hono} from 'hono';
import {bodyLimit} from 'hono/body-limit';
import {GenerationDisabled, type Generations} from './generation.js';
import type {ModelProvider, ModelRequest} from './model.js';
import {MissingResponseAgent, SessionBusy, UnknownSession} from './session-turn.js';
import type {RunStore} from './run-store.js';

export function responseError(status: number, message: string, param: string | null = null, code: string | null = null) {
  const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : status >= 500 ? 'server_error' : 'invalid_request_error';
  return Response.json({error:{message,type,param,code}}, {status});
}

class InvalidField extends Error {
  constructor(readonly param: string, message = `Invalid or unsupported field: ${param}`) { super(message); }
}

function record(value: unknown): value is Record<string,unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function fields(obj: Record<string,unknown>, allowed: string[], prefix = '') {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) throw new InvalidField(prefix + key);
}
function message(item: unknown, index: number): ModelRequest['messages'][number] {
  const path = `input[${index}]`;
  if (!record(item)) throw new InvalidField(path);
  fields(item,['type','role','content'],path + '.');
  if (item.type !== undefined && item.type !== 'message') throw new InvalidField(path + '.type');
  const role = item.role === 'developer' ? 'system' : item.role;
  if (role !== 'user' && role !== 'assistant' && role !== 'system') throw new InvalidField(path + '.role');
  if (typeof item.content === 'string') return {role,text:item.content};
  if (!Array.isArray(item.content) || !item.content.length) throw new InvalidField(path + '.content');
  const text = item.content.map((part: unknown, i) => {
    const field = `${path}.content[${i}]`;
    if (!record(part)) throw new InvalidField(field);
    if (part.type !== 'input_text') throw new InvalidField(field + '.type');
    fields(part,['type','text'],field + '.');
    if (typeof part.text !== 'string') throw new InvalidField(field + '.text');
    return part.text;
  }).join('');
  return {role,text};
}
function translate(body: Record<string,unknown>) {
  if (record(body.text) && Object.hasOwn(body.text,'format')) throw new InvalidField('text.format');
  fields(body,['model','input','instructions','max_output_tokens','stream','store','previous_response_id']);
  if (body.store === false) throw new InvalidField('store','Unpersisted responses are not supported');
  if (body.store !== undefined && body.store !== true) throw new InvalidField('store');
  const previousId = body.previous_response_id;
  if (previousId !== undefined && (typeof previousId !== 'string' || !previousId)) throw new InvalidField('previous_response_id');
  if (typeof body.model !== 'string' || !body.model) throw new InvalidField('model');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new InvalidField('stream');
  const limit = body.max_output_tokens === undefined ? 1024 : body.max_output_tokens;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) throw new InvalidField('max_output_tokens');
  const messages: ModelRequest['messages'][number][] = [];
  if (body.instructions !== undefined) {
    if (typeof body.instructions !== 'string') throw new InvalidField('instructions');
    messages.push({role:'system',text:body.instructions});
  }
  if (typeof body.input === 'string') messages.push({role:'user',text:body.input});
  else if (Array.isArray(body.input) && body.input.length) messages.push(...body.input.map(message));
  else throw new InvalidField('input');
  const user = messages.findLast(item => item.role === 'user');
  if (!user) throw new InvalidField('input','Input must include a user message');
  return {request:{messages,maxOutputTokens:limit},text:user.text,previousId};
}

export function responsesApi(runs: RunStore, generations: Generations, provider: ModelProvider | undefined, model: string | undefined,
  agentId: string | undefined, cancel: (id:string) => void, wait: (id:string,signal:AbortSignal) => Promise<void>) {
  const app = new Hono();
  app.onError((e) => {
    if (e instanceof InvalidField) return responseError(400,e.message,e.param);
    if (e instanceof SessionBusy) return responseError(409,e.message);
    if (e instanceof UnknownSession) return responseError(404,'Previous response not found','previous_response_id','previous_response_not_found');
    if (e instanceof MissingResponseAgent || e instanceof GenerationDisabled) return responseError(503,e.message);
    return responseError(500,'Unable to process response');
  });
  app.post('/', bodyLimit({maxSize:65536,onError:() => responseError(413,'Request exceeds 64 KiB')}), async c => {
    if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return responseError(415,'Expected application/json');
    const raw = await c.req.text();
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return responseError(400,'Expected a JSON object'); }
    if (!record(body)) return responseError(400,'Expected a JSON object');
    const turn = translate(body);
    if (model !== undefined && body.model !== model) return responseError(404,'Model not found','model','model_not_found');
    if (!model) return responseError(503,'Generation is not configured');
    const key = c.req.header('Idempotency-Key') ?? randomUUID();
    if (!key) return responseError(400,'Empty Idempotency-Key','Idempotency-Key');
    const admission = generations.startResponse(key,{...turn,body,model,agentId},provider);
    if (!admission) return responseError(409,'Key already used for another command');
    const {id} = admission.snapshot;
    if (body.stream === true) return streamResponse(c,runs,id,wait);
    while (runs.current(id)!.status === 'accepted') {
      c.req.raw.signal.throwIfAborted();
      await wait(id,c.req.raw.signal);
    }
    return c.json(envelope(runs.response(id)!));
  });
  app.get('/:id', c => {
    const row = runs.response(c.req.param('id'));
    return row ? c.json(envelope(row)) : responseError(404,'Unknown response');
  });
  app.post('/:id/cancel', c => {
    const id = c.req.param('id');
    if (!runs.responseInfo(id)) return responseError(404,'Unknown response');
    cancel(id);
    return c.json(envelope(runs.response(id)!));
  });
  app.all('*', () => responseError(404,'Unknown Responses endpoint'));
  return app;
}
