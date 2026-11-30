import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {EventSourceParserStream} from 'eventsource-parser/stream';
import {clientFetch as fetch, volume} from './reference-process.js';

const command = {type:'generate', request:{messages:[{role:'user', text:'Hello'}], maxOutputTokens:32}};
const start = (api:string, key:string, body:unknown = command) => fetch(`${api}/runs`, {method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)});
async function observe(url:string, cursor = 0) {
  const disconnect = new AbortController();
  const response = await fetch(`${url}/events`, {headers:{'Last-Event-ID':String(cursor)},signal:AbortSignal.any([disconnect.signal,AbortSignal.timeout(4000)])});
  assert.equal(response.status,200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
  return {disconnect:() => disconnect.abort(), async next() {
    const {value} = await reader.read();
    return value && {id:Number(value.id),kind:value.event,data:JSON.parse(value.data)};
  }};
}

test('generation is opt-in and a disabled provider does not reserve the command key', async t => {
  const server = await (await volume(t)).start();
  assert.equal((await start(server.api,'retry')).status,503);
  assert.equal((await start(server.api,'retry',{task:'legacy'})).status,201);
});

test('generation rejects malformed requests and client provider overrides before invoking the model', async t => {
  const server = await (await volume(t)).start(true);
  for (const bad of [{...command,provider:'openai'}, {...command,request:{...command.request,apiKey:'untrusted'}}, {...command,request:{...command.request,messages:[]}}, {...command,request:{...command.request,cacheThrough:1}}]) {
    assert.equal((await start(server.api,'retry',bad)).status,400);
  }
  assert.equal(server.calls(),0);
  assert.equal((await start(server.api,'retry',{task:'legacy'})).status,201);
});

test('a client reads partial assistant text live, disconnects, and replays only missing output without another generation', async t => {
  const disk = await volume(t);
  const server = await disk.start(true);
  const creation = await start(server.api,'one');
  assert.equal(creation.status,201);
  const {id} = await creation.json();
  const url = `${server.api}/runs/${id}`;
  const live = await observe(url);
  assert.equal((await live.next())?.kind,'run.accepted');
  const first = await live.next();
  assert.deepEqual(first,{id:2,kind:'assistant.delta',data:{id,lastEventId:2,text:'Hel'}});
  assert.equal((await (await fetch(url)).json()).status,'accepted');
  live.disconnect();
  assert.equal((await start(server.api,'one')).status,200);
  server.release('finish');
  const tail = await observe(url,2);
  assert.deepEqual(await tail.next(),{id:3,kind:'assistant.delta',data:{id,lastEventId:3,text:'lo!'}});
  assert.deepEqual(await tail.next(),{id:4,kind:'run.completed',data:{id,lastEventId:4,status:'completed'}});
  assert.equal(await tail.next(),undefined);
  assert.equal(server.calls(),1);
  await server.stop();
  const restarted = await disk.start();
  const retry = await start(restarted.api,'one');
  assert.equal(retry.status,200); assert.deepEqual(await retry.json(),{id,lastEventId:4,status:'completed'});
  const replay = await observe(`${restarted.api}/runs/${id}`,1);
  assert.equal((await replay.next())?.data.text + (await replay.next())?.data.text,'Hello!');
  assert.equal((await fetch(`${restarted.api}/runs/${id}/events`,{headers:{'Last-Event-ID':'4'}})).status,204);
});

for (const cause of ['cancel','error','restart'] as const) test(`${cause} preserves committed output and terminates generation without retry`, async t => {
  const disk = await volume(t);
  const original = await disk.start(true);
  const {id} = await (await start(original.api,'one')).json();
  let url = `${original.api}/runs/${id}`;
  let stream = await observe(url,1);
  assert.equal((await stream.next())?.data.text,'Hel');
  if (cause === 'cancel') await fetch(`${url}/cancel`,{method:'POST'});
  else if (cause === 'error') original.release('fail');
  else {
    stream.disconnect(); await original.stop();
    const restarted = await disk.start(true);
    assert.equal((await start(restarted.api,'one')).status,200);
    url = `${restarted.api}/runs/${id}`; stream = await observe(url,2);
    assert.equal(restarted.calls(),0);
  }
  const status = cause === 'cancel' ? 'cancelled' : 'failed';
  assert.deepEqual(await stream.next(),{id:3,kind:`run.${status}`,data:{id,lastEventId:3,status}});
  assert.equal(await stream.next(),undefined);
  assert.equal((await (await fetch(url)).json()).status,status);
});

test('an old opaque command using the reserved type still recovers its run without generation', async t => {
  const disk = await volume(t);
  const db = new DatabaseSync(join(disk.assigned, 'takuto.sqlite'));
  const legacy = {type: 'generate'};
  try {
    db.exec("CREATE TABLE runs(id TEXT PRIMARY KEY,key TEXT NOT NULL UNIQUE,command TEXT NOT NULL) STRICT; CREATE TABLE run_events(id TEXT NOT NULL REFERENCES runs(id),lastEventId INTEGER NOT NULL,status TEXT NOT NULL CHECK(status IN ('accepted','cancelled')),PRIMARY KEY(id,lastEventId)) STRICT;");
    db.prepare('INSERT INTO runs VALUES(?,?,?)').run('old','legacy',JSON.stringify(legacy));
    db.exec("INSERT INTO run_events VALUES('old',1,'accepted'),('old',2,'cancelled')");
  } finally { db.close(); }
  const server = await disk.start(true);
  const retry = await start(server.api,'legacy',legacy);
  assert.equal(retry.status,200);
  assert.deepEqual(await retry.json(),{id:'old',status:'cancelled',lastEventId:2});
  const stream = await observe(server.api+'/runs/old',1);
  assert.equal((await stream.next())?.kind,'run.cancelled');
  assert.equal((await start(server.api,'legacy')).status,409);
  assert.equal((await start(server.api,'new',legacy)).status,400);
  assert.equal(server.calls(),0);
});

test('a provider credential echoed across chunks never enters live or replayed assistant text',async t=>{
  const server=await (await volume(t)).start(true); const {id}=await (await start(server.api,'secret')).json();
  const url=server.api+'/runs/'+id, live=await observe(url,1); assert.equal((await live.next())?.data.text,'Hel'); server.release('echo');
  for (const stream of [live,await observe(url)]) {
    let combined=''; for (let event=await stream.next(); event; event=await stream.next()) combined+=event.data.text??'';
    assert.ok(!combined.includes('fixture-only'),'credential must not be recoverable by joining event texts');
  }
});
