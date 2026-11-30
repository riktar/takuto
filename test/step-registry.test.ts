import assert from 'node:assert/strict';
import {join} from 'node:path';
import {test} from 'node:test';
import {RunStore} from '../src/run-store.js';
import type {Json} from '../src/task-queue.js';
import {executeStep, type StepHandler} from '../src/worker-steps.js';
import {openWorkspaceWorker} from '../src/workspace-worker.js';
import {volume} from './reference-process.js';

test('a handler supplied by trusted code can complete a previously unknown kind',async t=>{
  const disk=await volume(t), store=new RunStore(disk.assigned);
  try {
    const run=store.start('run','{}')!.snapshot.id;
    const id=store.tasks.enqueue(run,{type:'fixture'},1);
    const lease=store.tasks.claim('worker',65000)!;
    const handlers=new Map<string,StepHandler>([
      ['fixture',({queue,assignment})=>queue.complete(assignment.taskId,assignment.attempt,'handled')],
    ]);
    await executeStep(store.tasks,handlers,lease,new AbortController().signal);
    assert.equal(store.tasks.history(id).at(-1)?.result,'handled');
  } finally {store.close();}
});

const cases: [string, Json, Json][] = [
  ['an unregistered kind cannot select a handler from its payload',{type:'fixture',handler:'result',value:42},{error:'Unknown step'}],
  ['an object prototype name is not a registered kind',{type:'constructor'},{error:'Unknown step'}],
  ['a non-object payload is unknown',null,{error:'Unknown step'}],
  ['an array payload is unknown',['result',42],{error:'Unknown step'}],
  ['a tool step requires a tool field',{type:'tool'},{error:'Unknown step'}],
  ['a tool field takes precedence over the type field',{tool:'retired',type:'result',value:42},{error:'Tool contract changed'}],
  ['a result requires a value',{type:'result'},{error:'Unknown step'}],
  ['a result can contain a null value',{type:'result',value:null},null],
  ['an invalid model request is rejected before checking for a provider',{type:'generate',request:{}},{error:'Invalid model request'}],
  ['a valid model request needs a provider',{type:'generate',request:{messages:[{role:'user',text:'hi'}],maxOutputTokens:1}},{error:'Model provider unavailable'}],
];
for (const [name,payload,result] of cases) test(name,async t=>{
  const disk=await volume(t), store=new RunStore(disk.assigned);
  const worker=openWorkspaceWorker(disk.directory,join(disk.directory,'access.json'),'red');
  try {
    const run=store.start('run','{}')!.snapshot.id;
    const id=store.tasks.enqueue(run,payload,1);
    assert.equal(await worker.dispatchNext(),true);
    const outcome=store.tasks.history(id).at(-1);
    assert.equal(outcome?.status,'completed');
    assert.deepEqual(outcome.result,result);
  } finally {await worker.close();store.close();}
});
