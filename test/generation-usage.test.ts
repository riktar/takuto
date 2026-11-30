import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {RunStore} from '../src/run-store.js';
import {clientFetch, volume} from './reference-process.js';

async function create(api:string, input:string) {
  const res = await clientFetch(`${api}/responses`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({model:'fixture-model', input})});
  assert.equal(res.status,200);
  return res.json();
}

test('Responses retains the latest reported counters across frames and a provider-disabled restart', async t => {
  const disk = await volume(t), server = await disk.start(true);
  const result = await create(server.api,'Report usage');
  const expected = {input_tokens:12,output_tokens:3,total_tokens:19,input_tokens_details:{cached_tokens:4}};
  assert.deepEqual(result.usage,expected);
  assert.deepEqual(await (await clientFetch(`${server.api}/runs/${result.id}/usage`)).json(),[]);
  await server.stop();
  const reader = await disk.start();
  assert.deepEqual(await (await clientFetch(`${reader.api}/responses/${result.id}`)).json(),result);
  const store = new RunStore(disk.assigned);
  try {
    assert.deepEqual(store.response(result.id)?.usage,{inputTokens:12,outputTokens:3,totalTokens:19,cacheReadTokens:4,cacheWriteTokens:1,costUsd:0.02});
  } finally { store.close(); }
});

test('a missing report is distinct from reported zeros and a missing total is not inferred', async t => {
  const {api} = await (await volume(t)).start(true);
  assert.equal((await create(api,'Say hello')).usage,undefined);
  assert.deepEqual((await create(api,'Report zeros')).usage,{input_tokens:0,output_tokens:0});
});

test('cancelling outstanding tasks does not erase a finished generation report', async t => {
  const disk = await volume(t), store = new RunStore(disk.assigned);
  try {
    const id = store.startResponse('mixed',{body:{model:'fixture-model',input:'hello'},model:'fixture-model',agentId:'writer',text:'hello'},()=>{})!.snapshot.id;
    store.tasks.enqueue(id,null,1);
    assert.ok(store.finish(id,'completed',{costUsd:0}));
    assert.equal(store.cancel(id)?.status,'cancelled');
    assert.deepEqual(store.response(id)?.usage,{costUsd:0});
  } finally { store.close(); }
});

test('a version 1 completed response retains its text and cursor but has unknown usage after upgrade', async t => {
  const disk = await volume(t), path = join(disk.assigned,'takuto.sqlite');
  const db = new DatabaseSync(path);
  try {
    // Frozen version 1 journal rows, not a new store with its version number changed.
    db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY,key TEXT NOT NULL UNIQUE,command TEXT NOT NULL) STRICT;
      CREATE TABLE run_events(id TEXT,lastEventId INTEGER,status TEXT,PRIMARY KEY(id,lastEventId)) STRICT;
      CREATE TABLE generation_events(id TEXT,lastEventId INTEGER,kind TEXT,text TEXT,taskEvent INTEGER,PRIMARY KEY(id,lastEventId)) STRICT;
      CREATE TABLE generation_outcomes(id TEXT PRIMARY KEY REFERENCES runs(id),status TEXT NOT NULL CHECK(status IN ('completed','failed'))) STRICT;
      CREATE VIEW run_journal AS SELECT id,lastEventId,status,'run.'||status AS kind,NULL AS text,NULL AS taskEvent FROM run_events
        UNION ALL SELECT id,lastEventId,CASE kind WHEN 'run.completed' THEN 'completed' WHEN 'run.failed' THEN 'failed' ELSE 'accepted' END,kind,text,taskEvent FROM generation_events;
      CREATE TABLE response_info(id TEXT PRIMARY KEY REFERENCES runs(id),model TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT;
      INSERT INTO runs VALUES('old','key','{}'); INSERT INTO response_info VALUES('old','old-model',123);
      INSERT INTO run_events VALUES('old',1,'accepted'); INSERT INTO generation_events VALUES('old',2,'assistant.delta','saved',NULL),('old',3,'run.completed',NULL,NULL);
      INSERT INTO generation_outcomes VALUES('old','completed'); PRAGMA user_version=1;`);
  } finally {db.close();}
  const {api} = await disk.start();
  const result = await (await clientFetch(`${api}/responses/old`)).json();
  assert.equal(result.status,'completed'); assert.equal(result.output[0].content[0].text,'saved'); assert.equal(result.usage,undefined);
  assert.equal((await (await clientFetch(`${api}/runs/old`)).json()).lastEventId,3);
  const upgraded = new DatabaseSync(path);
  try { assert.equal(upgraded.prepare('PRAGMA user_version').get()?.user_version,2); } finally { upgraded.close(); }
});

test('a future journal version cannot be opened or downgraded', async t => {
  const disk = await volume(t), db = new DatabaseSync(join(disk.assigned,'takuto.sqlite'));
  try {
    db.exec('PRAGMA user_version=3');
    assert.throws(() => new RunStore(disk.assigned),/Unsupported run journal version/);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,3);
  } finally { db.close(); }
});
