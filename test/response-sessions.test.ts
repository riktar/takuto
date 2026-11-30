import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {EventSourceParserStream} from 'eventsource-parser/stream';
import {clientFetch, volume} from './reference-process.js';

const model = 'fixture-model';
const create = (api:string, body:object, key?:string, token='alice') => fetch(`${api}/responses`, {method:'POST',signal:AbortSignal.timeout(45000),
  headers:{Authorization:`Bearer fixture-${token}`, 'Content-Type':'application/json', ...(key && {'Idempotency-Key':key})},
  body:JSON.stringify({model,...body})});
async function json(r:Response, status=200) { assert.equal(r.status,status); return r.json(); }
const session = async (api:string,id:string) => json(await clientFetch(`${api}/sessions/${id}`));
const hello = {input:'Say hello'};

test('the returned response ID continues the stored conversation after restart with no client transcript', async t => {
  const disk=await volume(t), firstServer=await disk.start(true);
  const opening={instructions:'Only this time',input:[{role:'user',content:'Request-local context'},{role:'user',content:hello.input}]};
  const first=await json(await create(firstServer.api,opening,'first'));
  assert.ok(first.conversation?.id); assert.equal(first.previous_response_id,null);
  const pair=[{role:'user',text:hello.input},{role:'assistant',text:'Hello!'}];
  assert.deepEqual(await session(firstServer.api,first.conversation.id),{id:first.conversation.id,agentId:'writer',messages:pair});
  await firstServer.stop();
  const path=join(disk.directory,'access.json'), config=JSON.parse(await readFile(path,'utf8'));
  delete config.workspaces.red.responsesAgentId; await writeFile(path,JSON.stringify(config));
  const {api,calls}=await disk.start(true);
  assert.deepEqual(await json(await create(api,opening,'first')),first);
  await json(await create(api,hello),503);
  const next={input:'Inspect request',previous_response_id:first.id,store:true};
  const second=await json(await create(api,next,'second'));
  assert.notEqual(second.id,first.id); assert.deepEqual(second.conversation,first.conversation);
  assert.equal(second.previous_response_id,first.id);
  const answer=second.output[0].content[0].text;
  assert.deepEqual(JSON.parse(answer).messages,[{role:'user',content:hello.input},{role:'assistant',content:'Hello!'},{role:'user',content:next.input}]);
  assert.deepEqual((await session(api,first.conversation.id)).messages,[...pair,{role:'user',text:next.input},{role:'assistant',text:answer}]);
  assert.deepEqual(await json(await create(api,next,'second')),second); assert.equal(calls(),1);
});

test('stateless requests, agent overrides and input without a user are rejected before admission',async t=>{
  const server=await (await volume(t)).start(true);
  const {error}=await json(await create(server.api,{...hello,store:false},'k'),400);
  assert.equal(error.type,'invalid_request_error'); assert.equal(error.param,'store'); assert.match(error.message,/unpersisted responses are not supported/i);
  for (const [body,param] of [[{...hello,agentId:'override'},'agentId'],[{input:[{role:'system',content:'Only instructions'}]},'input']] as const) {
    assert.equal((await json(await create(server.api,body,'k'),400)).error.param,param);
  }
  assert.deepEqual((await json(await clientFetch(`${server.api}/runs`))).runs,[]); assert.equal(server.calls(),0);
  await json(await create(server.api,hello,'k'));
});

test('unknown, native-only and foreign previous response IDs are indistinguishable',async t=>{
  const {api}=await (await volume(t)).start(true);
  const foreign=await json(await create(api,hello,undefined,'bob'));
  const native=await json(await clientFetch(`${api}/runs`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'native'},body:'{}'}),201);
  for(const id of ['missing',native.id,foreign.id]) {
    const result=await json(await create(api,{...hello,previous_response_id:id},'retry'),404);
    assert.deepEqual(result.error,{type:'invalid_request_error',param:'previous_response_id',code:'previous_response_not_found',message:'Previous response not found'});
  }
  await json(await create(api,hello,'retry'));
});

for (const outcome of ['cancel','fail'] as const) test(`${outcome} releases a busy conversation without publishing a partial pair or reserving the retry key`,async t=>{
  const server=await (await volume(t)).start(true);
  const stream=await create(server.api,{input:'hold',stream:true}); assert.equal(stream.status,200);
  const reader=stream.body!.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
  const first=JSON.parse((await reader.read()).value!.data).response;
  const next={...hello,previous_response_id:first.id};
  while(JSON.parse((await reader.read()).value!.data).type!=='response.output_text.delta') { /* wait for a committed fragment */ }
  await json(await create(server.api,next,'retry'),409);
  if(outcome==='cancel') await json(await clientFetch(`${server.api}/responses/${first.id}/cancel`,{method:'POST'}));
  else server.release('fail');
  while(!(await reader.read()).done) { /* wait for terminal state */ }
  assert.deepEqual((await session(server.api,first.conversation.id)).messages,[]);
  const retry=await json(await create(server.api,next,'retry'));
  assert.deepEqual(retry.conversation,first.conversation);
  assert.deepEqual((await session(server.api,first.conversation.id)).messages,[{role:'user',text:hello.input},{role:'assistant',text:'Hello!'}]);
});

test('agent instructions and memory stay out of the response and session even on upstream echo',async t=>{
  const {api}=await (await volume(t)).start(true,'serve-reference','test/response-agent-server.ts');
  const first=await json(await create(api,hello));
  const echo=await json(await create(api,{input:'Inspect request',previous_response_id:first.id}));
  assert.equal(echo.status,'failed');
  const history=await session(api,first.conversation.id);
  assert.doesNotMatch(JSON.stringify([first,echo,history]),/Private policy|Private notes/);
  assert.deepEqual(history.messages,[{role:'user',text:hello.input},{role:'assistant',text:'Hello!'}]);
});
