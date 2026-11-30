import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RunStore} from '../src/run-store.js';
import {ToolRuntime} from '../src/tools.js';
import {executeStep, resultStep, toolStep} from '../src/worker-steps.js';
import {volume} from './reference-process.js';

test('step routing uses the persisted assignment, not a mutable payload that could bypass tool authorization',async t=>{
  const disk=await volume(t),store=new RunStore(disk.assigned);
  try {
    const run=store.start('run','{}')!.snapshot.id;
    const tools=new ToolRuntime(store.tasks,[],()=>false);
    const id=store.tasks.enqueue(run,{tool:'retired',args:{},retry:'never'},1);
    const lease=store.tasks.claim('worker',65000)!;
    const altered={...lease,payload:{type:'result',value:'forged'}};
    const handlers=new Map([['tool',toolStep(tools)],['result',resultStep]]);
    await executeStep(store.tasks,handlers,altered,new AbortController().signal);
    assert.deepEqual(store.tasks.history(id).at(-1)?.result,{error:'Tool contract changed'});
  } finally {store.close();}
});
