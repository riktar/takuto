import {generationRequest} from './generation.js';
import type {ModelProvider, ModelRequest} from './model.js';
import type {TaskQueue} from './task-queue.js';
import type {ToolRuntime} from './tools.js';

type Assignment = {taskId:string; attempt:number};

// This runner is for private queue tasks, not the public generation journal.
export async function executeStep(queue: TaskQueue, tools: ToolRuntime, provider: ModelProvider | undefined, assignment: Assignment, shutdown: AbortSignal) {
  const {taskId,attempt} = assignment;
  const pending = queue.pendingDispatch(taskId,attempt);
  if (!pending || shutdown.aborted) return false;
  const {payload,expiresAt} = pending;
  const reject = (reason:string) => queue.rejectBeforeDispatch(taskId,attempt,reason);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject('Unknown step');
  if ('tool' in payload) return tools.execute(assignment,shutdown);
  if (payload.type==='result' && 'value' in payload) return queue.complete(taskId,attempt,payload.value);
  if (payload.type!=='generate') return reject('Unknown step');
  let request: ModelRequest | undefined;
  try {request=generationRequest(payload);} catch {return reject('Invalid model request');}
  if (!request || !provider) return reject('Model provider unavailable');
  return executeModel(queue,assignment,expiresAt,provider,request,shutdown);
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
