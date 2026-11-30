import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {EventSourceParserStream} from 'eventsource-parser/stream';
import {clientFetch, volume} from './reference-process.js';

async function observe(api:string, input:string, key = 'one') {
  const controller = new AbortController();
  const res = await clientFetch(`${api}/responses`, {method:'POST',
    headers:{'Content-Type':'application/json','Idempotency-Key':key,'Last-Event-ID':'99'},
    body:JSON.stringify({model:'fixture-model',input,stream:true}),
    signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});
  assert.equal(res.status,200); assert.match(res.headers.get('content-type') ?? '',/^text\/event-stream\b/);
  assert.ok(res.headers.get('x-request-id')); assert.equal(res.headers.get('cache-control'),'private, no-store');
  const reader = res.body!.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
  let sequence = 0;
  async function next() {
    const {value} = await reader.read();
    if (!value) return undefined;
    const event = JSON.parse(value.data);
    assert.equal(value.event,event.type); assert.equal(value.id,undefined); assert.equal(event.sequence_number,sequence++);
    assert.doesNotMatch(value.data,/private upstream details|private prompt|fixture-only|fixture-alice|"choices"|"reasoning"/);
    return event;
  }
  return {next, disconnect:() => controller.abort(), async rest() {
    const events = []; for (let e = await next(); e; e = await next()) events.push(e);
    return events;
  }};
}
const read = async (api:string,id:string) => (await clientFetch(`${api}/responses/${id}`)).json();

test('a text stream replays the committed response with stable item, part and sequence identities', async t => {
  const disk = await volume(t), server = await disk.start(true);
  const events = await (await observe(server.api,'Say hello')).rest();
  assert.deepEqual(events.map(e => e.type), ['response.created','response.in_progress','response.output_item.added','response.content_part.added',
    'response.output_text.delta','response.output_text.delta','response.output_text.done','response.content_part.done','response.output_item.done','response.completed']);
  const [created,progress,added,part,a,b,done,partDone,itemDone,terminal] = events;
  const result = await read(server.api,created.response.id), item = result.output[0], content = item.content[0];
  assert.equal(result.status,'completed'); assert.equal(result.usage,undefined);
  assert.deepEqual(terminal.response,result); assert.deepEqual(created.response,{...result,status:'in_progress',output:[]});
  assert.deepEqual(progress.response,created.response); assert.deepEqual(added.item,{...item,status:'in_progress',content:[]});
  assert.deepEqual(part.part,{...content,text:''}); assert.deepEqual([a.delta,b.delta],['Hel','lo!']); assert.equal(a.delta+b.delta,content.text);
  assert.equal(done.text,content.text); assert.deepEqual(partDone.part,content); assert.deepEqual(itemDone.item,item);
  for (const e of [added,part,a,b,done,partDone,itemDone]) assert.equal(e.output_index,0);
  for (const e of [part,a,b,done,partDone]) { assert.equal(e.content_index,0); assert.equal(e.item_id,item.id); }
  for (const e of [a,b,done]) assert.deepEqual(e.logprobs,[]);
  await server.stop(); const restarted = await disk.start();
  assert.deepEqual(await (await observe(restarted.api,'Say hello')).rest(),events); assert.equal(restarted.calls(),0);
});

test('disconnect after a live delta does not cancel the generation', async t => {
  const server = await (await volume(t)).start(true), stream = await observe(server.api,'private prompt');
  const id = (await stream.next()).response.id;
  let event; do { event = await stream.next(); assert.ok(event); } while (event.type!=='response.output_text.delta');
  stream.disconnect(); assert.equal((await read(server.api,id)).status,'in_progress');
  server.release('finish'); let result = await read(server.api,id);
  for (let i=0; i<250 && result.status==='in_progress'; i++) { await delay(20); result=await read(server.api,id); }
  assert.equal(result.status,'completed'); assert.equal(result.output[0].content[0].text,'Hello!'); assert.equal(server.calls(),1);
});

for (const action of ['fail','echo','cancel'] as const) test(`${action} preserves only committed text and never reports success`,async t => {
  const server = await (await volume(t)).start(true), stream = await observe(server.api,'private prompt');
  const id = (await stream.next()).response.id;
  let event; do { event = await stream.next(); assert.ok(event); } while (event.type!=='response.output_text.delta');
  assert.equal(event.delta,'Hel');
  if (action==='cancel') assert.equal((await (await clientFetch(`${server.api}/responses/${id}/cancel`,{method:'POST'})).json()).status,'cancelled');
  else server.release(action);
  const tail = await stream.rest(), result = await read(server.api,id);
  assert.equal(result.output[0].content[0].text,'Hel');
  if (action==='cancel') { assert.equal(result.status,'cancelled'); assert.ok(!tail.some(e => e.response)); }
  else { assert.equal(result.status,'failed'); assert.equal(tail.at(-1)?.type,'response.failed'); assert.deepEqual(tail.at(-1)?.response,result); }
  assert.ok(!tail.some(e=>e.delta || e.type==='response.completed'));
});

test('the stream reads SQLite text losslessly, not the provider frame', async t => {
  const disk = await volume(t), server = await disk.start(true);
  const db = new DatabaseSync(join(disk.assigned,'takuto.sqlite'));
  try { db.exec(`CREATE TRIGGER fixture_projection AFTER INSERT ON generation_events WHEN NEW.kind='assistant.delta' BEGIN
    UPDATE generation_events SET text=NEW.text || char(0) || 'journal' WHERE id=NEW.id AND lastEventId=NEW.lastEventId; END`); } finally { db.close(); }
  const events = await (await observe(server.api,'Say hello')).rest();
  const result = await read(server.api,events[0].response.id);
  assert.equal(result.output[0].content[0].text,'Hel\0journallo!\0journal');
  assert.equal(events.filter(e=>e.type==='response.output_text.delta').map(e=>e.delta).join(''),result.output[0].content[0].text);
});

test('a generation with reported usage but no text still closes its empty output message', async t => {
  const server = await (await volume(t)).start(true), events = await (await observe(server.api,'Report zeros')).rest();
  assert.ok(!events.some(e=>e.type==='response.output_text.delta')); assert.equal(events.find(e=>e.type==='response.output_text.done')?.text,'');
  assert.deepEqual(events.at(-1)?.response.usage,{input_tokens:0,output_tokens:0}); assert.equal(events[0].response.usage,undefined);
});
