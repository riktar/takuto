import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test, type TestContext} from 'node:test';
import {EventSourceParserStream} from 'eventsource-parser/stream';
import {RunStore} from '../src/run-store.js';
import {volume, clientFetch} from './reference-process.js';

async function withStore(t:TestContext, body:(store:RunStore)=>void) {
  const disk=await volume(t), store=new RunStore(disk.assigned);
  try {body(store);} finally {store.close();}
}
const limits={maxDepth:1,parallelism:1,timeoutMs:30000,maxOutputTokens:0};
function plan(store:RunStore,id:string) {
  store.coordination.submit(id,limits,[{objective:'private objective',tool:'example',args:'private args'}],{
    enqueue:(tool,args)=>store.tasks.enqueue(id,{tool,args},1),enqueueModel:()=>assert.fail('unexpected model leaf'),
  });
}
function drain(store:RunStore) {
  for(let lease=store.tasks.claim('private worker',30000);lease;lease=store.tasks.claim('private worker',30000)) {
    assert.ok(store.tasks.complete(lease.taskId,lease.attempt,'private result'));
  }
}
function journal(store:RunStore,id:string) {
  const events=[];
  for(let n=0;n<store.current(id)!.lastEventId;n++) events.push(store.next(id,n)!);
  return events;
}

test('an attached client sees pool progress and reconnects to exactly the private-safe suffix and terminal EOF',async t=>{
  const disk=await volume(t), {api}=await disk.start(), store=new RunStore(disk.assigned);
  try {
    const id=store.start('pool','{}')!.snapshot.id, url=`${api}/runs/${id}`;
    async function connect(cursor:number,signal:AbortSignal) {
      const res=await clientFetch(url+'/events',{headers:{'Last-Event-ID':String(cursor)},signal});
      const reader=res.body!.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
      return async()=>{const {value}=await reader.read();return value&&[value.id,value.event,JSON.parse(value.data)];};
    }
    const stop=new AbortController(), timeout=AbortSignal.timeout(10000);
    const live=await connect(1,AbortSignal.any([timeout,stop.signal]));
    plan(store,id);
    const taskId=String(store.tasks.summaries(id)[0].id);
    const progress=(n:number,status:string,attempt:number)=>[String(n),'task.progress',{id,lastEventId:n,task:{id:taskId,status,attempt}}];
    assert.deepEqual(await live(),progress(2,'queued',0));stop.abort();
    drain(store);
    const tail=await connect(2,timeout);
    assert.deepEqual(await tail(),progress(3,'leased',1));assert.deepEqual(await tail(),progress(4,'completed',1));
    assert.deepEqual(await tail(),['5','run.completed',{id,lastEventId:5,status:'completed'}]);assert.equal(await tail(),undefined);
    assert.equal((await clientFetch(url+'/events',{headers:{'Last-Event-ID':'5'}})).status,204);
    assert.deepEqual(await (await clientFetch(url+'/tasks')).json(),[{id:taskId,status:'completed',attempt:1}]);
  } finally {store.close();}
});

for(const generationFirst of [true,false]) test(`mixed work waits for ${generationFirst?'pool steps':'generation'} and emits one terminal event`,async t=>withStore(t,store=>{
  const id=store.start('mixed','{}',()=>true)!.snapshot.id;
  store.tasks.enqueue(id,'existing step',1);store.delta(id,'prefix');
  assert.doesNotThrow(()=>plan(store,id));
  if(generationFirst) store.finish(id,'failed'); else drain(store);
  assert.equal(store.current(id)?.status,'accepted');
  if(generationFirst) drain(store); else {assert.ok(store.delta(id,'suffix'));store.finish(id,'completed');}
  const events=journal(store,id);assert.equal(events.at(-1)?.kind,generationFirst?'run.failed':'run.completed');
  assert.equal(events.filter(e=>e.terminal).length,1);assert.equal(events.filter(e=>e.kind==='task.progress').length,6);
  assert.equal(store.delta(id,'late'),false);
}));

test('an interrupted generation waits for its free task even across reopen, then fails the run',async t=>{
  const disk=await volume(t), store=new RunStore(disk.assigned);let id:string;
  try {id=store.start('interrupted','{}',()=>true)!.snapshot.id;store.tasks.enqueue(id,null,1);store.failInterruptedGenerations();
    assert.equal(store.current(id)?.status,'accepted');assert.equal(store.delta(id,'late'),false);
  } finally {store.close();}
  const reopened=new RunStore(disk.assigned);try {drain(reopened);assert.equal(reopened.current(id)?.status,'failed');} finally {reopened.close();}
});

test('explicit cancellation publishes the stopped dispatch as needs_review before the final event',async t=>withStore(t,store=>{
  const id=store.start('cancel','{}',()=>true)!.snapshot.id;
  const task=store.tasks.enqueue(id,'private args',2);store.tasks.claim('worker',30000);store.tasks.beginDispatch(task,1,'never');
  store.finish(id,'completed');store.cancel(id);store.cancel(id);
  assert.deepEqual(journal(store,id).slice(-2).map(e=>[e.kind,e.data]),[
    ['task.progress',{id,lastEventId:4,task:{id:task,status:'needs_review',attempt:1}}],['run.cancelled',{id,lastEventId:5,status:'cancelled'}],
  ]);
}));

test('replay preserves pre-upgrade generation and cancellation rows and appends after a saved cursor',async t=>{
  const disk=await volume(t), db=new DatabaseSync(join(disk.assigned,'takuto.sqlite'));
  try {db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY,key TEXT NOT NULL UNIQUE,command TEXT NOT NULL) STRICT;
    CREATE TABLE run_events(id TEXT,lastEventId INTEGER,status TEXT,PRIMARY KEY(id,lastEventId)) STRICT;
    CREATE TABLE generation_events(id TEXT NOT NULL REFERENCES runs(id),lastEventId INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('assistant.delta','run.completed','run.failed')),text TEXT,
      CHECK((kind='assistant.delta')=(text IS NOT NULL)),PRIMARY KEY(id,lastEventId)) STRICT;
    CREATE VIEW run_journal AS SELECT id,lastEventId,status,'run.'||status AS kind,NULL AS text FROM run_events
      UNION ALL SELECT id,lastEventId,CASE kind WHEN 'assistant.delta' THEN 'accepted' ELSE 'completed' END,kind,text FROM generation_events;
    INSERT INTO runs VALUES('a','a','{}'),('b','b','{}');INSERT INTO run_events VALUES('a',1,'accepted'),('a',3,'cancelled'),('b',1,'accepted');
    INSERT INTO generation_events VALUES('a',2,'assistant.delta','old text'),('b',2,'assistant.delta','saved prefix');`);
  } finally {db.close();}
  for(let i=0;i<2;i++) {const store=new RunStore(disk.assigned);try {
    assert.deepEqual(journal(store,'a').map(e=>[e.lastEventId,e.kind]),[[1,'run.accepted'],[2,'assistant.delta'],[3,'run.cancelled']]);
    assert.deepEqual(store.next('a',1)?.data,{id:'a',lastEventId:2,text:'old text'});
    if(!i) {store.tasks.enqueue('b',null,1);drain(store);}
    assert.deepEqual(journal(store,'b').slice(2).map(e=>[e.lastEventId,e.kind]),[[3,'task.progress'],[4,'task.progress'],[5,'task.progress']]);
    assert.equal(store.current('b')?.status,'accepted');
  } finally {store.close();}}
});

test('a rejected public append rolls back the private result and leaves the same cursor for retry',async t=>{
  const disk=await volume(t), store=new RunStore(disk.assigned), fault=new DatabaseSync(join(disk.assigned,'takuto.sqlite'));
  try {
    const id=store.start('rollback','{}')!.snapshot.id;plan(store,id);
    const lease=store.tasks.claim('worker',30000)!;
    fault.exec("CREATE TRIGGER reject_terminal BEFORE INSERT ON generation_events WHEN NEW.kind='run.completed' BEGIN SELECT raise(ABORT,'journal unavailable'); END");
    assert.throws(()=>store.tasks.complete(lease.taskId,1,'result'),/journal unavailable/);
    assert.equal(store.current(id)?.lastEventId,3);assert.equal(store.tasks.history(lease.taskId).at(-1)?.status,'leased');
    assert.equal(store.coordination.result(id),undefined);assert.equal(store.next(id,3),undefined);
    fault.exec('DROP TRIGGER reject_terminal');assert.ok(store.tasks.complete(lease.taskId,1,'result'));
    assert.equal(store.next(id,3)?.kind,'task.progress');assert.equal(store.next(id,4)?.kind,'run.completed');
  } finally {fault.close();store.close();}
});

test('cancelling remaining generation does not rewrite a finished plan outcome',async t=>withStore(t,store=>{
  const id=store.start('cancel-generation','{}',()=>true)!.snapshot.id;
  plan(store,id);drain(store);const result=store.coordination.result(id)!;assert.equal(result.status,'succeeded');
  assert.equal(store.cancel(id)?.status,'cancelled');assert.deepEqual(store.coordination.result(id),result);
}));
