import assert from 'node:assert/strict';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import {simulatedProvider, type ModelProvider} from '../src/model.js';
import {RunStore} from '../src/run-store.js';
import {openWorkspaceWorker} from '../src/workspace-worker.js';
import {clientFetch, volume} from './reference-process.js';

const limits={maxDepth:2,parallelism:2,timeoutMs:30000,maxOutputTokens:12};
const model=(objective:string,input:string)=>({objective,input,maxOutputTokens:6});
const left=model('Left','first'),right=model('Right','second');
async function fixture(t:TestContext,provider:ModelProvider=simulatedProvider(['ok'])) {
  t.after(async()=>{await worker.close();store.close();});
  const disk=await volume(t), store=new RunStore(disk.assigned);
  const open=()=>openWorkspaceWorker(disk.directory,join(disk.directory,'access.json'),'red',undefined,{concurrency:3,provider});
  const worker=open(); const id=store.start('run','{}')!.snapshot.id;
  assert.equal(typeof worker.coordinate,'function','workspace worker must coordinate child tasks');
  return {store,worker,open,id,disk};
}

test('a live v1 observer sees completion and the private result retains both simulated answers in delegation order',{timeout:30000},async t=>{
  const requests:unknown[]=[];
  const {worker,store,id,disk}=await fixture(t,{stream(req,signal){requests.push(req.messages);return simulatedProvider([req.messages.at(-1)!.text,'!']).stream(req,signal);}});
  const {api}=await disk.start();
  const response=await clientFetch(`${api}/runs/${id}/events`,{headers:{'Last-Event-ID':'1'},signal:AbortSignal.timeout(10000)});
  const sse=response.text(); void sse.catch(()=>{});
  worker.coordinate(id,limits,[left,{objective:'Private parent objective',children:[right]}]);
  await Promise.all([worker.dispatchNext(),worker.dispatchNext()]);
  assert.deepEqual(requests,[[{role:'system',text:'Left'},{role:'user',text:'first'}],[{role:'system',text:'Right'},{role:'user',text:'second'}]]);
  const result=worker.result(id)!;
  assert.equal(result.status,'succeeded');assert.deepEqual(result.children.map(c=>[c.objective,c.result]),[['Left',{text:'first!'}],['Right',{text:'second!'}]]);
  assert.equal(store.current(id)?.status,'completed');assert.match(await sse,/event: run.completed/);
});

test('invalid plans and aggregate quota overruns roll back all siblings before dispatch',async t=>{
  const {worker,store,id}=await fixture(t);
  assert.throws(()=>worker.coordinate(id,{...limits,maxDepth:1},[left,{objective:'Group',children:[right]}]),/depth/i);
  assert.throws(()=>worker.coordinate(id,{...limits,maxOutputTokens:11},[left,{objective:'Group',children:[right]}]),/token/i);
  for(const key of Object.keys(limits)) assert.throws(()=>worker.coordinate(id,{...limits,[key]:-1},[left]),RangeError);
  assert.deepEqual(store.tasks.summaries(id),[]);
  const old=worker.bind(id);worker.coordinate(id,limits,[left]);
  assert.throws(()=>old.delegate().enqueueModel({messages:[{role:'user',text:'extra'}],maxOutputTokens:1}));
  assert.throws(()=>worker.coordinate(id,limits,[right]));
  assert.equal(store.tasks.summaries(id).length,1);
});

test('parallelism spans nested children and independent worker connections without blocking another run',async t=>{
  let release!:()=>void;const hold=new Promise<void>(r=>{release=r;});
  const {worker,open,store,id}=await fixture(t,{async *stream(){await hold;yield {text:'done'};}});
  const other=open();try {
    worker.coordinate(id,{...limits,parallelism:1},[{objective:'Group',children:[left]},right]);
    const active=worker.dispatchNext();const unrelated=store.start('other','{}')!.snapshot.id;
    const extra=other.bind(unrelated).enqueueResult(42);
    assert.equal(await other.dispatchNext(),true);assert.equal(store.tasks.history(extra).at(-1)?.result,42);
    assert.equal(await other.dispatchNext(),false);assert.equal(worker.result(id),undefined);
    release();await active;await other.dispatchNext();assert.equal(other.result(id)?.status,'succeeded');
  } finally {release();await other.close();}
});

for(const partial of [true,false]) test(`child failure produces ${partial?'partial success':'total failure'} without losing the child error`,async t=>{
  const {worker,store,id}=await fixture(t);
  const denied={objective:'Read',tool:'files.read',args:{path:'README.md'}};
  worker.coordinate(id,limits,partial?[denied,left]:[denied]);
  while(await worker.dispatchNext()) { /* drain */ }
  const result=worker.result(id)!;assert.equal(result.status,partial?'partial':'failed');
  assert.equal(store.current(id)?.status,partial?'completed':'failed');
  assert.equal(result.children[0].status,'failed');assert.deepEqual(result.children[0].result,{error:'Permission denied'});
});

test('cancellation retains committed results, interrupts an active child and never assigns the remaining child',async t=>{
  let calls=0;let signal:AbortSignal|undefined;let release!:()=>void;const hold=new Promise<void>(r=>{release=r;});
  const {worker,store,id}=await fixture(t,{async *stream(_req,s){if(++calls===2){signal=s;await hold;}yield {text:'done'};}});
  worker.coordinate(id,{...limits,maxOutputTokens:18},[left,right,left]);await worker.dispatchNext();
  const active=worker.dispatchNext();try {
    store.cancel(id);assert.equal(await worker.dispatchNext(),false);
    for(let i=0;i<200&&!signal?.aborted;i++) await pause(10);
    assert.equal(signal?.aborted,true);assert.equal(await active,false);
    const result=worker.result(id)!;assert.equal(result.status,'cancelled');
    assert.deepEqual(result.children.map(c=>[c.status,c.attempt]),[['succeeded',1],['cancelled',1],['cancelled',0]]);assert.equal(calls,2);
  } finally {release();}
});

test('the absolute deadline fences a leased result and stops queued descendants after reopening',async t=>{
  const {worker,store,open,id}=await fixture(t);t.mock.timers.enable({apis:['Date'],now:1000});
  worker.coordinate(id,{...limits,timeoutMs:50},[left,right]);
  const lease=store.tasks.claim('lost',1000,2)!;assert.equal(lease.expiresAt,1050);
  t.mock.timers.tick(50);assert.equal(store.tasks.complete(lease.taskId,lease.attempt,'late'),false);
  const other=open();try {assert.equal(await other.dispatchNext(),false);const result=other.result(id)!;
    assert.equal(result.status,'failed');assert.equal(result.reason,'deadline');assert.deepEqual(result.children.map(c=>c.attempt),[1,0]);
  } finally {await other.close();}
});

test('a cancelled non-repeatable dispatch is reported for review, not as undone',async t=>{
  const {worker,store,id}=await fixture(t);
  worker.coordinate(id,limits,[{objective:'Write',tool:'files.write',args:{path:'answer',text:'42'}}]);
  const lease=store.tasks.claim('executor',1000,1)!;assert.ok(store.tasks.beginDispatch(lease.taskId,lease.attempt,'never'));
  store.cancel(id);assert.equal(worker.result(id)?.children[0].status,'needs_review');
});
