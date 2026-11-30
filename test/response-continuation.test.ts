import assert from 'node:assert/strict';
import {test} from 'node:test';
import OpenAI from 'openai';
import {clientFetch, volume} from './reference-process.js';

const model='fixture-model';
const sdk=(api:string)=>new OpenAI({baseURL:api,apiKey:'fixture-alice',maxRetries:0});

test('the official SDK continues with new instructions before the stored transcript',async t=>{
  const {api}=await (await volume(t)).start(true), client=sdk(api);
  const first=await client.responses.create({model,input:'Say hello'});
  const next=await client.responses.create({model,previous_response_id:first.id,instructions:'Be brief',input:'Inspect request'});
  assert.equal(next.previous_response_id,first.id);
  assert.deepEqual(JSON.parse(next.output_text).messages,[
    {role:'system',content:'Be brief'},{role:'user',content:'Say hello'},
    {role:'assistant',content:first.output_text},{role:'user',content:'Inspect request'},
  ]);
});

test('Responses keys use the workspace namespace independently of native continuation keys',async t=>{
  const {api}=await (await volume(t)).start(true), client=sdk(api);
  const first=await client.responses.create({model,input:'Say hello'});
  assert.ok(first.conversation?.id);
  const key='shared-spelling';
  const run=await clientFetch(`${api}/runs`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
    body:JSON.stringify({type:'turn',session:{mode:'continue',sessionId:first.conversation.id},text:'Say hello',maxOutputTokens:32})});
  assert.equal(run.status,201);
  const {id}=await run.json();
  const journal=await clientFetch(`${api}/runs/${id}/events`,{signal:AbortSignal.timeout(15000)});
  assert.match(await journal.text(),/run.completed/);
  const next=await client.responses.create({model,input:'Say hello',previous_response_id:first.id},{headers:{'Idempotency-Key':key}});
  assert.equal(next.status,'completed'); assert.notEqual(next.id,id);
  assert.equal(next.conversation?.id,first.conversation.id);
});
