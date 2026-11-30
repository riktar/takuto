import {randomUUID} from 'node:crypto';
import {generationRequest} from './generation.js';
import type {ModelProvider, ModelRequest} from './model.js';
import type {Delegation, RunLimits} from './run-coordinator.js';
import {RunStore} from './run-store.js';
import type {Json} from './task-queue.js';
import {ToolRuntime} from './tools.js';
import {loadAccess,workspaceDirectory} from './workspace-access.js';
import {workspaceTools} from './workspace-tools.js';
import type {dockerCommand} from './runner-process.js';
import {executeStep, generateStep, resultStep, toolStep, type StepHandler} from './worker-steps.js';

interface BoundAgent {
  enqueue(name:string,args:Json,maxAttempts?:number):string;
  enqueueModel(request:ModelRequest,maxAttempts?:number):string;
  enqueueResult(value:Json):string;
  delegate():BoundAgent;
}
interface PoolOptions {concurrency?:number; leaseMs?:number; provider?:ModelProvider}

// Trusted composition point: only a bound capability, never a store or worker, goes to an agent.
export function openWorkspaceWorker(root:string, accessFile:string, workspace:string, docker?:typeof dockerCommand, options:PoolOptions={}) {
  const {concurrency=1,leaseMs=65000,provider}=options;
  if (!Number.isSafeInteger(concurrency) || concurrency<1) throw new RangeError('Expected positive integer concurrency');
  if (!Number.isSafeInteger(leaseMs) || leaseMs<1 || leaseMs>2147483647) throw new RangeError('Invalid lease duration');
  const config=loadAccess(accessFile).workspaces.get(workspace);
  if(!config) throw new Error('Unknown workspace');
  const directory=workspaceDirectory(root,workspace), store=new RunStore(directory);
  const tools=workspaceTools(directory,config,docker), owner=randomUUID();
  const runtime=new ToolRuntime(store.tasks,tools,(id,permission)=>store.current(id)?.status==='accepted' && config.permissions?.includes(permission)===true);
  const handlers=new Map<string,StepHandler>([
    ['tool',toolStep(runtime)],
    ['result',resultStep],
    ['generate',generateStep(provider)],
  ]);
  let closed=false, running=false;
  const pending=new Map<Promise<boolean>,{id:string;controller:AbortController}>();
  function assertOpen() {if(closed) throw new Error('Worker closed');}
  function dispatch() {
    assertOpen();
    if(pending.size>=concurrency) return;
    const lease=store.tasks.claim(owner,leaseMs,concurrency);
    if(!lease) return;
    const controller=new AbortController();
    const execution=executeStep(store.tasks,handlers,lease,controller.signal).finally(()=>pending.delete(execution));
    pending.set(execution,{id:lease.runId,controller});
    return execution;
  }
  function fillSlots() {
    while(pending.size<concurrency) {
      const execution=dispatch();
      if(!execution) break;
      void execution.catch(()=>console.error('Unable to persist step outcome'));
    }
  }
  const timer=setInterval(()=>{
    for(const {id,controller} of pending.values()) if(store.current(id)?.status!=='accepted') controller.abort();
    for(const id of tools.activeRuns()) if(store.current(id)?.status!=='accepted') void tools.release(id).catch(()=>console.error('Sandbox cleanup failed'));
    if(running) {
      try {fillSlots();} catch {console.error('Unable to claim queued work');}
    }
  },250); timer.unref();
  function bind(id:string):BoundAgent {
    assertOpen();
    if(store.current(id)?.status!=='accepted') throw new Error('Expected an accepted workspace run');
    return Object.freeze({
      enqueue(name:string,args:Json,maxAttempts=1){assertOpen();return runtime.enqueue(id,name,args,maxAttempts);},
      enqueueModel(request:ModelRequest,maxAttempts=1){
        assertOpen(); if(!provider) throw new Error('Model provider unavailable');
        const payload={type:'generate',request}; generationRequest(payload);
        return store.tasks.enqueue(id,JSON.parse(JSON.stringify(payload)),maxAttempts);
      },
      enqueueResult(value:Json){assertOpen();return store.tasks.enqueue(id,{type:'result',value},1);},
      delegate:()=>bind(id),
    });
  }
  return {bind,
    coordinate(id:string,limits:RunLimits,children:readonly Delegation[]) {
      store.coordination.submit(id,limits,children,bind(id));
    },
    result(id:string){assertOpen();return store.coordination.result(id);},
    start(){assertOpen();if(!running){running=true;timer.ref();fillSlots();}},
    async dispatchNext(){return dispatch() ?? false;},
    async close(){
      closed=true;clearInterval(timer);
      for(const {controller} of pending.values()) controller.abort();
      try {await tools.close();} finally {await Promise.allSettled(pending.keys());store.close();}
    },
  };
}
