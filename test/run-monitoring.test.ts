import assert from 'node:assert/strict';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {RunStore} from '../src/run-store.js';
import {clientFetch, volume} from './reference-process.js';

async function read(url: string) {
  const response = await clientFetch(url);
  assert.equal(response.status, 200);
  return response.json();
}

async function start(api: string, key: string) {
  const response = await clientFetch(`${api}/runs`, {method: 'POST', headers: {'Content-Type': 'application/json', 'Idempotency-Key': key}, body: '{"prompt":"private prompt"}'});
  assert.equal(response.status, 201);
  return response.json();
}

test('a saved page cursor follows acceptance order across inserts, restarts and an empty poll', async t => {
  const disk = await volume(t);
  // A pre-listing volume has only the original run identity and acceptance rows.
  const db = new DatabaseSync(join(disk.assigned, 'takuto.sqlite'));
  try {
    db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, command TEXT NOT NULL) STRICT;
      CREATE TABLE run_events(id TEXT NOT NULL REFERENCES runs(id), lastEventId INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY(id,lastEventId)) STRICT;
      INSERT INTO runs VALUES ('z','old-key','{}'),('a','older-than-upgrade','{}');
      INSERT INTO run_events VALUES ('z',1,'accepted'),('a',1,'accepted');`);
  } finally { db.close(); }
  const server = await disk.start();
  const first = await read(`${server.api}/runs?limit=1`);
  assert.deepEqual(first.runs, [{id:'z',status:'accepted',lastEventId:1}]);
  assert.equal(typeof first.nextCursor, 'string');
  const third = await start(server.api, 'private key');
  await server.stop();
  const {api} = await disk.start();
  const resume = (cursor: string) => read(`${api}/runs?cursor=${encodeURIComponent(cursor)}`);
  const second = await resume(first.nextCursor);
  assert.deepEqual(second.runs, [{id:'a',status:'accepted',lastEventId:1}, third]);
  assert.deepEqual((await resume(second.nextCursor)).runs, []);
  const fourth = await start(api, 'after-empty');
  assert.deepEqual((await resume(second.nextCursor)).runs, [fourth]);
});

test('status filters select the latest public snapshots before applying the page limit', async t => {
  const disk = await volume(t), store = new RunStore(disk.assigned);
  try {
    const a = store.start('a','{}')!.snapshot;
    const b = store.start('b','{}')!.snapshot;
    const c = store.start('c','{}',()=>true)!.snapshot;
    const d = store.start('d','{}',()=>true)!.snapshot;
    store.finish(c.id,'failed'); store.finish(d.id,'completed');
    store.cancel(a.id);
    const task = store.tasks.enqueue(b.id,{tool:'private tool',arguments:'private arguments'},1);
    store.tasks.claim('private worker',60000); store.tasks.complete(task,1,'private result');
    const {api} = await disk.start();
    for (const [status, run] of [['accepted',b],['cancelled',a],['failed',c],['completed',d]] as const) {
      assert.deepEqual((await read(`${api}/runs?status=${status}&limit=1`)).runs, [{id:run.id,status,lastEventId:status === 'accepted' ? 4 : 2}]);
    }
    for (const query of ['status=queued','limit=0','limit=101','limit=1.5','limit=','cursor=','cursor=unknown']) {
      assert.equal((await clientFetch(`${api}/runs?${query}`)).status, 400, query);
    }
  } finally { store.close(); }
});

test('usage reports only recorded attempts, preserving partial reports, measured time and real zeroes', async t => {
  const disk = await volume(t), store = new RunStore(disk.assigned);
  try {
    const id = store.start('key','{}')!.snapshot.id;
    const empty = store.start('empty','{}')!.snapshot.id;
    const task = store.tasks.enqueue(id,'private payload',2);
    t.mock.timers.enable({apis:['Date'],now:1000});
    store.tasks.claim('lost',30); t.mock.timers.tick(30);
    store.tasks.claim('retry',30);
    store.tasks.recordModelUsage(task,2,{inputTokens:4,outputTokens:0,costUsd:0});
    t.mock.timers.tick(7); store.tasks.complete(task,2,'private result');
    t.mock.timers.reset();
    const {api} = await disk.start();
    assert.deepEqual(await read(`${api}/runs/${id}/usage`), [
      {runId:id,taskId:task,attempt:1,elapsedMs:30,modelUsage:null},
      {runId:id,taskId:task,attempt:2,elapsedMs:7,modelUsage:{inputTokens:4,outputTokens:0,costUsd:0,cacheReadTokens:null,cacheWriteTokens:null}},
    ]);
    assert.deepEqual(await read(`${api}/runs/${empty}/usage`), []);
  } finally { store.close(); }
});

test('monitoring uses the existing auth errors and cannot read another workspace', async t => {
  const {api} = await (await volume(t)).start();
  const run = await start(api,'red-only');
  const blue = {Authorization:'Bearer fixture-bob','X-Takuto-Workspace':'blue'};
  for (const path of ['/runs?limit=bad',`/runs/${run.id}/usage`]) {
    for (const headers of [new Headers(), new Headers({Authorization:'Bearer fixture-bob','X-Takuto-Workspace':'red'})]) {
      const baseline = await fetch(`${api}/runs/${run.id}`,{headers});
      const response = await fetch(api+path,{headers});
      assert.equal(response.status, headers.has('Authorization') ? 403 : 401);
      assert.equal(response.headers.get('WWW-Authenticate'),baseline.headers.get('WWW-Authenticate'));
      assert.equal(await response.text(),await baseline.text());
    }
  }
  const page = await fetch(`${api}/runs`,{headers:blue});
  assert.equal(page.status,200); assert.deepEqual(await page.json(),{runs:[],nextCursor:null});
  for (const id of [run.id,'missing']) {
    const response = await fetch(`${api}/runs/${id}/usage`,{headers:blue});
    assert.equal(response.status,404); assert.deepEqual(await response.json(),{error:'Unknown run'});
  }
});
