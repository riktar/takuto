import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RunStore} from '../src/run-store.js';
import {volume} from './reference-process.js';

const headers = (client: string, workspace: string) => ({Authorization:`Bearer fixture-${client}`, 'X-Takuto-Workspace':workspace});
const start = (api:string, h:Record<string,string>) => fetch(`${api}/runs`,{method:'POST',headers:{...h,'Idempotency-Key':'shared','Content-Type':'application/json'},body:'{}'});

test('every run route checks credentials before validation or lookup', async t => {
  const {api} = await (await volume(t)).start();
  for (const h of [{},headers('wrong','red')] as Record<string,string>[]) {
    assert.equal((await start(api,h)).status,401);
    for (const path of ['','/events','/tasks','/cancel']) assert.equal((await fetch(`${api}/runs/unknown${path}`,{method:path==='/cancel'?'POST':'GET',headers:h})).status,401);
  }
});

test('workspace membership gates creation, replay, snapshots, task summaries and cancellation', async t => {
  const {api} = await (await volume(t)).start();
  const a=headers('alice','red'), b=headers('bob','blue');
  assert.equal((await start(api,headers('bob','red'))).status,403);
  const first=await start(api,a); assert.equal(first.status,201); const {id}=await first.json();
  const other=await start(api,b); assert.equal(other.status,201); assert.notEqual((await other.json()).id,id);
  for (const path of ['','/tasks','/cancel','/events']) {
    const response=await fetch(`${api}/runs/${id}${path}`,{method:path==='/cancel'?'POST':'GET',headers:b});
    assert.equal(response.status,404); assert.deepEqual(await response.json(),{error:'Unknown run'});
  }
  assert.equal((await (await start(api,a)).json()).status,'accepted');
});

test('unassigned legacy data cannot be claimed with its original key or run ID', async t => {
  const v=await volume(t); const legacy=new RunStore(v.directory);
  const {id}=legacy.start('shared','{}')!.snapshot; legacy.close();
  const {api}=await v.start(); const h=headers('alice','red');
  assert.equal((await fetch(`${api}/runs/${id}`,{headers:h})).status,404);
  assert.equal((await start(api,h)).status,201);
});

test('workspace data cannot be reused by a shared HTTP cache', async t=>{
  const {api}=await (await volume(t)).start(); const h=headers('alice','red');
  const response=await start(api,h); const {id}=await response.json();
  for(const path of ['', '/tasks']) assert.match((await fetch(api+'/runs/'+id+path,{headers:h})).headers.get('cache-control')??'',/no-store/);
});
