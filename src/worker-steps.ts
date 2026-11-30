import {generationRequest} from './generation.js';
import type {ModelProvider, ModelRequest} from './model.js';
import type {Json, TaskQueue} from './task-queue.js';
import type {ToolRuntime} from './tools.js';

type Assignment = {taskId:string; attempt:number};
export type StepHandler = (step: {
  queue: TaskQueue;
  assignment: Assignment;
  payload: Record<string, Json>;
  expiresAt: number;
  shutdown: AbortSignal;
  reject: (reason:string) => boolean;
}) => boolean | Promise<boolean>;

// This runner is for private queue tasks, not the public generation journal.
export async function executeStep(queue: TaskQueue, handlers: ReadonlyMap<string, StepHandler>, {taskId,attempt}: Assignment, shutdown: AbortSignal) {
  const pending = queue.pendingDispatch(taskId,attempt);
  if (!pending || shutdown.aborted) return false;
  const {payload,expiresAt} = pending;
  const reject = (reason:string) => queue.rejectBeforeDispatch(taskId,attempt,reason);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject('Unknown step');
  // Stored tool calls predate the type discriminator and take precedence over it.
  const kind = 'tool' in payload ? 'tool' : payload.type;
  const handler = typeof kind === 'string' && handlers.get(kind);
  if (!handler) return reject('Unknown step');
  return handler({queue,assignment:{taskId,attempt},payload,expiresAt,shutdown,reject});
}

export function toolStep(tools:ToolRuntime): StepHandler {
  return ({payload,assignment,shutdown,reject}) => 'tool' in payload ? tools.execute(assignment,shutdown) : reject('Unknown step');
}

export const resultStep: StepHandler = ({queue,assignment:{taskId,attempt},payload,reject}) =>
  'value' in payload ? queue.complete(taskId,attempt,payload.value) : reject('Unknown step');

export function generateStep(provider:ModelProvider | undefined): StepHandler {
  return ({queue,assignment,payload,expiresAt,shutdown,reject}) => {
    let request: ModelRequest | undefined;
    try {request=generationRequest(payload);} catch {return reject('Invalid model request');}
    if (!request || !provider) return reject('Model provider unavailable');
    return executeModel(queue,assignment,expiresAt,provider,request,shutdown);
  };
}

async function executeModel(queue:TaskQueue, {taskId,attempt}:Assignment, expiresAt:number, provider:ModelProvider, request:ModelRequest, shutdown:AbortSignal) {
  const controller=new AbortController();
  const signal=AbortSignal.any([shutdown,controller.signal]);
  const timer=setTimeout(()=>controller.abort(),Math.max(1,expiresAt-Date.now()));
  // An adapter may ignore abort. Retire its slot without waiting for another chunk;
  // the abandoned consumer checks the signal before touching the store again.
  let stopped!:()=>void;
  const interrupted=new Promise<false>(resolve=>{stopped=()=>resolve(false);});
  signal.addEventListener('abort',stopped,{once:true});
  async function consume() {
    let text='';
    try {
      for await (const event of provider.stream(request,signal)) {
        if (signal.aborted) return false;
        if ('text' in event) text+=event.text;
        else if ('call' in event) throw new Error('Unexpected function call in a text step');
        else if (!queue.recordModelUsage(taskId,attempt,event.usage)) return false;
      }
    } catch {
      return !signal.aborted && queue.uncertain(taskId,attempt);
    }
    return !signal.aborted && queue.complete(taskId,attempt,{text});
  }
  try {return await Promise.race([consume(),interrupted]);}
  finally {clearTimeout(timer);signal.removeEventListener('abort',stopped);}
}
