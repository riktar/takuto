import {Ajv, type AnySchemaObject, type ValidateFunction} from 'ajv';
import type {Json, RetryPolicy, TaskQueue} from './task-queue.js';

export interface Tool {
  name: string;
  parameters: AnySchemaObject;
  permissions: readonly string[];
  timeoutMs: number;
  retry: RetryPolicy;
  invoke(args: Json, context: {runId:string; signal: AbortSignal; idempotencyKey?: string}): Promise<Json>;
}

type Authorize = (runId: string, permission: string) => boolean;

export class ToolRuntime {
  private readonly tools = new Map<string, {tool:Tool; validate:ValidateFunction}>();

  constructor(private readonly queue: TaskQueue, tools: readonly Tool[], private readonly authorize: Authorize) {
    const schemas = new Ajv({strict:true, ownProperties:true});
    for (const def of tools) {
      if (!def.name || this.tools.has(def.name) || !Number.isSafeInteger(def.timeoutMs) || def.timeoutMs < 1 || def.timeoutMs > 2147483647 ||
          !['safe','keyed','never'].includes(def.retry) || !Array.isArray(def.permissions) || !def.permissions.every(p => typeof p === 'string' && p.length > 0) || typeof def.invoke !== 'function') throw new Error('Invalid tool declaration');
      if (def.parameters?.$async) throw new Error('Expected a synchronous tool parameter schema');
      this.tools.set(def.name,{tool:{...def,permissions:[...def.permissions]},validate:schemas.compile(def.parameters)});
    }
  }

  enqueue(runId: string, name: string, args: Json, maxAttempts: number) {
    const entry = this.tools.get(name);
    if (!entry) throw new Error('Unknown tool');
    if (!entry.validate(args)) throw new Error('Invalid tool parameters');
    return this.queue.enqueue(runId,{tool:name,args,retry:entry.tool.retry},maxAttempts);
  }

  async execute({taskId,attempt}: {taskId:string; attempt:number}, shutdown?:AbortSignal) {
    // Do not accept run identity, permissions or arguments from a worker's mutable lease copy.
    const pending = this.queue.pendingDispatch(taskId,attempt);
    if (!pending || shutdown?.aborted) return false;
    const p = pending.payload;
    if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.tool !== 'string') throw new Error('Expected a tool step');
    const entry = this.tools.get(p.tool);
    const reject = (error: string) => this.queue.rejectBeforeDispatch(taskId,attempt,error);
    if (!entry || entry.tool.retry !== p.retry) return reject('Tool contract changed');
    const {tool,validate} = entry;
    if (!validate(p.args)) return reject('Invalid tool parameters');
    if (!tool.permissions.every(permission => this.authorize(pending.runId,permission) === true)) return reject('Permission denied');
    if (!this.queue.beginDispatch(taskId,attempt,tool.retry)) return false;

    const controller = new AbortController();
    const signal=shutdown ? AbortSignal.any([shutdown,controller.signal]) : controller.signal;
    const timer=setTimeout(()=>controller.abort(), Math.min(tool.timeoutMs,Math.max(1,pending.expiresAt-Date.now())));
    let stop!:()=>void;
    let result: Json;
    try {
      const interrupted = new Promise<never>((_, fail) => {
        stop=()=>fail(new Error('Tool interrupted'));
        signal.addEventListener('abort',stop,{once:true});
      });
      signal.throwIfAborted();
      const context = tool.retry === 'keyed' ? {runId:pending.runId,signal,idempotencyKey:taskId} : {runId:pending.runId,signal};
      result = await Promise.race([tool.invoke(p.args,context),interrupted]);
    } catch {
      return this.queue.uncertain(taskId,attempt);
    } finally { clearTimeout(timer);signal.removeEventListener('abort',stop); }
    // A failed commit is not an error from the tool: leave recovery to lease expiry.
    return this.queue.complete(taskId,attempt,result);
  }
}
