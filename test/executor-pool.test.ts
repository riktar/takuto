import assert from 'node:assert/strict';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import {RunStore} from '../src/run-store.js';
import {openWorkspaceWorker} from '../src/workspace-worker.js';
import type {ModelProvider} from '../src/model.js';
import {volume} from './reference-process.js';

const request = {messages:[{role:'user' as const,text:'hello'}],maxOutputTokens:12};
async function until(check: () => boolean) {
  for (let i=0;i<200 && !check();i++) await pause(10);
  assert.ok(check(),'expected the runtime to make progress');
}
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => {release=resolve;});
  return {wait,release};
}

test('automatic and manual dispatch share the workspace limit across runs and delegates',async t=>{
  const disk=await volume(t), store=new RunStore(disk.assigned);
  const a=store.start('a','{}')!.snapshot.id,b=store.start('b','{}')!.snapshot.id;
  const held=gate(); let calls=0;
  const provider:ModelProvider={async *stream(){calls++; yield {usage:{inputTokens:4}}; await held.wait; yield {text:'ok'}; yield {usage:{outputTokens:2}};}};
  const worker=openWorkspaceWorker(disk.directory,join(disk.directory,'access.json'),'red',undefined,{concurrency:2,provider});
  try {
    assert.equal(typeof worker.start,'function','the workspace runtime must drive queued steps');
    const left=worker.bind(a), right=worker.bind(b).delegate();
    const first=left.enqueueModel(request), second=right.enqueueModel(request), third=left.delegate().enqueueModel(request);
    const result=right.enqueueResult({done:true}), tool=right.enqueue('files.read',{path:'README.md'});
    worker.start();
    await until(()=>calls===2);
    assert.deepEqual(await Promise.all(Array.from({length:10},()=>worker.dispatchNext())),Array(10).fill(false));
    assert.equal(store.tasks.history(third).at(-1)?.status,'queued');
    held.release();
    await until(()=>store.tasks.history(tool).at(-1)?.status==='completed');
    assert.deepEqual(store.tasks.history(tool).at(-1)?.result,{error:'Permission denied'});
    assert.deepEqual(store.tasks.history(result).at(-1)?.result,{done:true});
    assert.equal(calls,3);
    const rows=store.tasks.usage(b);
    assert.deepEqual(rows.map(r=>r.taskId),[second,result,tool]);
    for (const r of rows) {assert.equal(r.runId,b); assert.ok(r.elapsedMs>=0); assert.equal(r.attempt,1);}
    assert.deepEqual(rows.map(r=>r.modelUsage),[{inputTokens:4,outputTokens:2},null,null]);
    assert.deepEqual(store.tasks.usage(a).map(r=>r.taskId),[first,third]);
  } finally {held.release();await worker.close();store.close();}
});

test('a silent model attempt loses its slot at expiry, without losing its usage or replacing the retry result',async t=>{
  const disk=await volume(t), store=new RunStore(disk.assigned);
  const id=store.start('run','{}')!.snapshot.id, held=gate(); let calls=0;
  const provider:ModelProvider={async *stream(){
    const n=++calls; yield {usage:{inputTokens:n}};
    if (n===1) await held.wait;
    yield {text:n===1?'late':'winner'};
  }};
  const worker=openWorkspaceWorker(disk.directory,join(disk.directory,'access.json'),'red',undefined,{concurrency:1,leaseMs:150,provider});
  try {
    const agent=worker.bind(id);
    assert.equal(typeof agent.enqueueModel,'function','explicit model steps must be supported');
    const task=agent.enqueueModel(request,2); worker.start();
    await until(()=>store.tasks.history(task).at(-1)?.status==='completed');
    held.release(); await pause(0);
    assert.equal(calls,2);assert.deepEqual(store.tasks.history(task).at(-1)?.result,{text:'winner'});
    const records=store.tasks.usage(id);
    assert.deepEqual(records.map(r=>[r.taskId,r.attempt,r.modelUsage?.inputTokens]),[[task,1,1],[task,2,2]]);
    assert.equal(records[0].elapsedMs,150);
  } finally {held.release();await worker.close();store.close();}
});

test('accounting survives restart, counts lost leases to expiry and stops at cancellation',async t=>{
  const disk=await volume(t),store=new RunStore(disk.assigned);
  const id=store.start('run','{}')!.snapshot.id;
  t.mock.timers.enable({apis:['Date'],now:1000});
  try {
    const task=store.tasks.enqueue(id,'step',2);
    store.tasks.claim('lost',30); t.mock.timers.tick(20);
    assert.equal(typeof store.tasks.usage,'function','attempt time must be readable by run');
    assert.equal(store.tasks.usage(id)[0].elapsedMs,20);
    t.mock.timers.tick(40); store.tasks.claim('replacement',30);t.mock.timers.tick(7);store.cancel(id);t.mock.timers.tick(100);
    const reopened=new RunStore(disk.assigned);
    try {assert.deepEqual(reopened.tasks.usage(id).map(r=>[r.taskId,r.attempt,r.elapsedMs]),[[task,1,30],[task,2,7]]);} finally {reopened.close();}
  } finally {store.close();}
});

test('invalid concurrency is rejected before any lease is claimed',async t=>{
  const disk=await volume(t);
  for(const concurrency of [0,-1,1.5,Infinity]) {
    let worker:ReturnType<typeof openWorkspaceWorker>|undefined;
    try {assert.throws(()=>{worker=openWorkspaceWorker(disk.directory,join(disk.directory,'access.json'),'red',undefined,{concurrency});},RangeError);} finally {await worker?.close();}
  }
});
