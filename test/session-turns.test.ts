import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {EventSourceParserStream} from 'eventsource-parser/stream';
import {Generations} from '../src/generation.js';
import type {ModelProvider, ModelRequest} from '../src/model.js';
import {RunStore} from '../src/run-store.js';
import {clientFetch, volume} from './reference-process.js';

const opening = {type:'turn',session:{mode:'new',agentId:'writer'},text:'First',maxOutputTokens:32};
const continuation = (sessionId:string) => ({...opening,session:{mode:'continue',sessionId},text:'Next'});
const start = (api:string,key:string,command:object) => clientFetch(`${api}/runs`,{method:'POST',headers:{'Idempotency-Key':key,'Content-Type':'application/json'},body:JSON.stringify(command)});
const history = async (api:string,id:string) => (await clientFetch(`${api}/sessions/${id}`)).json();
async function observe(api:string,id:string,after:number) {
  const controller = new AbortController();
  const response = await clientFetch(`${api}/runs/${id}/events`,{headers:{'Last-Event-ID':String(after)},signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])});
  assert.equal(response.status,200);
  const reader=response.body!.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
  return {disconnect:()=>controller.abort(),next:async()=>{const {value}=await reader.read(); return value && [value.id,value.event,JSON.parse(value.data)];}};
}

test('opening is atomic, retries return current state, and a reconnect sees only missing turn events',async t=>{
  const disk=await volume(t), server=await disk.start(true);
  const attempts=await Promise.all([start(server.api,'open',opening),start(server.api,'open',opening)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,201]);
  const [a,b]=await Promise.all(attempts.map(r=>r.json()));
  assert.equal(typeof a.sessionId,'string','opening must return a session identity');
  assert.equal(a.id,b.id); assert.equal(a.sessionId,b.sessionId);
  const live=await observe(server.api,a.id,1);
  assert.deepEqual(await live.next(),['2','assistant.delta',{id:a.id,lastEventId:2,text:'Hel'}]); live.disconnect();
  assert.deepEqual(await history(server.api,a.sessionId),{id:a.sessionId,agentId:'writer',messages:[]});
  assert.equal((await start(server.api,'next',continuation(a.sessionId))).status,409);
  assert.equal((await start(server.api,'open',{...opening,text:'different'})).status,409);
  server.release('finish');
  const replay=await observe(server.api,a.id,2);
  assert.deepEqual(await replay.next(),['3','assistant.delta',{id:a.id,lastEventId:3,text:'lo!'}]);
  assert.deepEqual(await replay.next(),['4','run.completed',{id:a.id,lastEventId:4,status:'completed'}]);
  assert.equal(await replay.next(),undefined); assert.equal(server.calls(),1);
  await server.stop(); const restarted=await disk.start();
  const retry=await start(restarted.api,'open',opening); assert.equal(retry.status,200);
  assert.deepEqual(await retry.json(),{id:a.id,sessionId:a.sessionId,status:'completed',lastEventId:4});
  assert.deepEqual((await history(restarted.api,a.sessionId)).messages,[{role:'user',text:'First'},{role:'assistant',text:'Hello!'}]);
  const foreign=await fetch(`${restarted.api}/sessions/${a.sessionId}`,{headers:{Authorization:'Bearer fixture-bob','X-Takuto-Workspace':'blue'}});
  assert.equal(foreign.status,404);
  assert.equal((await start(restarted.api,'next',continuation(a.sessionId))).status,503);
});

test('turns require an explicit selection and reject client history, cache hints and agent overrides',async t=>{
  const server=await (await volume(t)).start(true);
  for(const bad of [{...opening,session:undefined},{...opening,session:{mode:'new'}},{...opening,messages:[]},{...opening,cacheThrough:0},{...opening,session:{mode:'continue',sessionId:'absent',agentId:'replacement'}}]) {
    assert.equal((await start(server.api,'try',bad)).status,400);
  }
  assert.equal((await start(server.api,'try',continuation('absent'))).status,404);
  assert.equal(server.calls(),0); assert.equal((await start(server.api,'try',opening)).status,201);
});

for(const cause of ['cancel','error','restart'] as const) test(`${cause} leaves no partial messages and releases the session for the next turn`,async t=>{
  const disk=await volume(t); let server=await disk.start(true);
  const {id,sessionId}=await (await start(server.api,'open',opening)).json();
  assert.equal(typeof sessionId,'string');
  const live=await observe(server.api,id,1); assert.equal((await live.next())?.[2].text,'Hel'); live.disconnect();
  if(cause==='cancel') await clientFetch(`${server.api}/runs/${id}/cancel`,{method:'POST'});
  else if(cause==='error') server.release('fail');
  else {await server.stop(); server=await disk.start(true);}
  const tail=await observe(server.api,id,2); assert.equal((await tail.next())?.[1],cause==='cancel'?'run.cancelled':'run.failed');
  assert.deepEqual((await history(server.api,sessionId)).messages,[]);
  assert.equal((await start(server.api,'next',continuation(sessionId))).status,201);
});

test('a headless caller supplies only new text; the model receives agent context and ordered completed pairs',async t=>{
  const disk=await volume(t),store=new RunStore(disk.assigned);
  try {
    const seen:ModelRequest[]=[];
    const provider:ModelProvider={async *stream(request){seen.push(request);yield {text:'A'};yield {text:'B'};}};
    const runtime=new Generations(store,()=>{},[],agent=>{assert.equal(agent,'writer');return {systemPrompt:'Policy',memoryContext:'Notes'};});
    assert.equal(typeof runtime.startTurn,'function','a server job needs a turn entry point without HTTP');
    async function complete(key:string,command:object) {
      const run=runtime.startTurn(key,command,provider); assert.ok(run?.created); assert.ok(run.snapshot.sessionId);
      for(let i=0;i<100 && store.current(run.snapshot.id)?.status==='accepted';i++) await delay(5);
      assert.equal(store.current(run.snapshot.id)?.status,'completed'); return run.snapshot;
    }
    const first=await complete('first',opening), next=continuation(first.sessionId!);
    const second=await complete('daily',next);
    const prefix=[{role:'system',text:'Policy'},{role:'system',text:'Notes'}],pair=[{role:'user',text:'First'},{role:'assistant',text:'AB'}];
    assert.deepEqual(seen,[{messages:[...prefix,pair[0]],cacheThrough:1,maxOutputTokens:32},{messages:[...prefix,...pair,{role:'user',text:'Next'}],cacheThrough:3,maxOutputTokens:32}]);
    const retry=runtime.startTurn('daily',next,undefined); assert.equal(retry?.created,false); assert.equal(retry?.snapshot.id,second.id); assert.equal(retry?.snapshot.status,'completed');
    assert.deepEqual(store.session(first.sessionId!)?.messages,[...pair,{role:'user',text:'Next'},{role:'assistant',text:'AB'}]);
    const other=await complete('other',opening); await complete('daily',continuation(other.sessionId!)); assert.equal(seen.length,4);
  } finally {store.close();}
});


test('completion waits for outstanding work before publishing an empty assistant answer',async t=>{
  const disk=await volume(t),store=new RunStore(disk.assigned);
  try {
    const seen:ModelRequest[]=[];
    const provider:ModelProvider={async *stream(request){seen.push(request);yield {usage:{costUsd:0}};}};
    const runtime=new Generations(store,()=>{});
    const first=runtime.startTurn('open',opening,provider)!.snapshot;
    const task=store.tasks.enqueue(first.id,{check:'ready'},1);
    await delay(0);
    assert.equal(store.current(first.id)?.status,'accepted');
    assert.deepEqual(store.session(first.sessionId!)?.messages,[]);
    assert.throws(()=>runtime.startTurn('next',continuation(first.sessionId!),provider),/active turn/);
    const attempt=store.tasks.claim('worker',10000,1)!;
    assert.equal(store.tasks.complete(task,attempt.attempt,{}),true);
    assert.deepEqual(store.session(first.sessionId!)?.messages,[{role:'user',text:'First'},{role:'assistant',text:''}]);
    const next=runtime.startTurn('next',continuation(first.sessionId!),provider)!.snapshot;
    await delay(0); assert.equal(store.current(next.id)?.status,'completed');
    assert.deepEqual(seen[0],{messages:[{role:'user',text:'First'}],maxOutputTokens:32});
    assert.deepEqual(seen[1],{messages:[{role:'user',text:'First'},{role:'assistant',text:''},{role:'user',text:'Next'}],maxOutputTokens:32,cacheThrough:1});
  } finally {store.close();}
});
