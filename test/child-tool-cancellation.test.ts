import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RunStore} from '../src/run-store.js';
import {ToolRuntime} from '../src/tools.js';
import {executeStep, toolStep} from '../src/worker-steps.js';
import {volume} from './reference-process.js';

test('worker cancellation reaches an invoked tool even when it does not acknowledge abort',async t=>{
  const disk=await volume(t),store=new RunStore(disk.assigned);
  let release!:()=>void; const held=new Promise<void>(r=>{release=r;});
  try {
    const run=store.start('child','{}')!.snapshot.id, controller=new AbortController();
    let observed:AbortSignal|undefined;
    const tools=new ToolRuntime(store.tasks,[{name:'effect',parameters:{type:'object'},permissions:[],retry:'never',timeoutMs:10000,
      async invoke(_args,{signal}) {observed=signal;await held;return 'done';}}],()=>true);
    const id=tools.enqueue(run,'effect',{},1),lease=store.tasks.claim('worker',10000,1)!;
    const handlers=new Map([['tool',toolStep(tools)]]);
    const active=executeStep(store.tasks,handlers,lease,controller.signal);
    try {
      store.cancel(run);controller.abort();assert.equal(observed?.aborted,true,'the tool must receive the worker abort signal');
      assert.equal(await active,false);assert.equal(store.tasks.history(id).at(-1)?.status,'needs_review');
    } finally {release();await active;}
  } finally {store.close();}
});
