import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {clientFetch, volume} from './reference-process.js';

const tools=[{type:'function',name:'workspace_write',parameters:{type:'object',properties:{}}}];
const create=(api:string,body:object,key:string)=>clientFetch(`${api}/responses`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({model:'fixture-model',...body}),signal:AbortSignal.timeout(45000)});

test('a client function round trip survives restart without enqueuing or invoking a workspace worker',async t=>{
  const disk=await volume(t);
  const start=()=>disk.start(true,'serve-reference','test/observe-http-modules.mjs');
  const server=await start();
  const body={input:'Request a local tool',tools,stream:true};
  const response=await create(server.api,body,'first'); assert.equal(response.status,200);
  const wire=await response.text();
  const events=wire.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>JSON.parse(s.slice(5)));
  const first=events.at(-1).response; assert.equal(first.status,'completed');
  const [item]=first.output; assert.equal(first.output.length,1);
  assert.deepEqual(item,{id:item.id,type:'function_call',name:'workspace_write',call_id:'call_1',arguments:'{}',status:'completed'});
  assert.ok(item.id); assert.equal(events.find(e=>e.type==='response.function_call_arguments.done').arguments,'{}');
  assert.equal(events.filter(e=>e.type==='response.function_call_arguments.delta').map(e=>e.delta).join(''),'{}');
  assert.deepEqual(events.find(e=>e.type==='response.output_item.done').item,item);
  await server.stop(); const next=await start();
  assert.equal(await (await create(next.api,body,'first')).text(),wire);
  const output={type:'function_call_output',call_id:item.call_id,output:'Local result'};
  const result=await create(next.api,{previous_response_id:first.id,input:[output],tools},'next');
  assert.equal(result.status,200); const reply=await result.json();
  assert.equal(reply.output[0].content[0].text,'The client returned Local result'); assert.equal(next.calls(),1);
  // Positive control: both real servers were observed, neither even loaded a worker or its tools.
  const modules=await readFile(join(disk.directory,'observed-modules'),'utf8');
  assert.deepEqual(modules.trim().split('\n'),['reference-server','reference-server']);
  const db=new DatabaseSync(join(disk.assigned,'takuto.sqlite'),{readOnly:true});
  try { for(const table of ['tasks','attempt_usage','tool_dispatches']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n,0,table); } finally {db.close();}
});

test('unsupported strict routing and unmatched results fail before dispatch',async t=>{
  const server=await (await volume(t)).start(true);
  for(const [body,param] of [[{input:'Say hello',tools:[{...tools[0],strict:true}]},'tools'],[{input:[{type:'function_call_output',call_id:'unknown',output:'hello'}]},'input']] as const){
    const r=await create(server.api,body,'retry'); assert.equal(r.status,400); const {error}=await r.json(); assert.equal(error.param,param);
    if(param==='tools') assert.match(error.message,/openrouter.*fixture-model/);
  }
  assert.equal(server.calls(),0);
});

test('clients may send a completed assistant message, call and result as explicit input history',async t=>{
  const server=await (await volume(t)).start(true);
  const first=await create(server.api,{input:'Request a local tool',tools},'opening');
  assert.equal(first.status,200); const [call]=(await first.json()).output;
  const r=await create(server.api,{tools,input:[{role:'user',content:'Find a file'},
    {type:'message',id:'msg_1',role:'assistant',status:'completed',content:[{type:'output_text',text:'Let me check.',annotations:[]}]},
    call,{type:'function_call_output',call_id:call.call_id,output:'Explicit result'}]},'explicit');
  assert.equal(r.status,200); assert.equal((await r.json()).output[0].content[0].text,'The client returned Explicit result');
});
