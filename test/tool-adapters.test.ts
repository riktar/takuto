import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {RunStore} from '../src/run-store.js';
import {clientFetch as fetch, volume} from './reference-process.js';
import {ToolRuntime, type Tool} from '../src/tools.js';

async function fixture(t: TestContext, policy: Tool['retry'], invoke: Tool['invoke']) {
  const connections: RunStore[] = [];
  t.after(() => { for (const connection of connections) connection.close(); });
  const v = await volume(t);
  const store = new RunStore(v.assigned);
  connections.push(store);
  const run = store.start('run', '{}')!.snapshot.id;
  const grants = new Set(['write']);
  const tool: Tool = {name:'example', parameters:{type:'object', required:['value'], properties:{value:{type:'number'}}, additionalProperties:false}, permissions:['write'], timeoutMs:100, retry:policy, invoke};
  const runtime = (s:RunStore) => new ToolRuntime(s.tasks, [tool], (_run, permission) => grants.has(permission));
  const tools = runtime(store);
  const id = tools.enqueue(run, 'example', {value:1}, 3);
  return {v, store, run, grants, tools, runtime, id};
}

test('a lost acknowledgement after a non-repeatable effect is visible for review after reopening the volume', async t => {
  let calls = 0;
  const {v,store,run,id,tools} = await fixture(t,'never', async () => { calls++; return 'done'; });
  const lease = store.tasks.claim('first', 500)!;
  t.mock.method(store.tasks, 'complete', () => { throw new Error('journal unavailable'); });
  await assert.rejects(tools.execute(lease), /journal unavailable/);
  t.mock.timers.enable({apis:['Date'],now:lease.expiresAt});
  const reopened = new RunStore(v.assigned);
  try {
    assert.equal(reopened.tasks.claim('replacement', 50), undefined);
    assert.equal(reopened.tasks.history(id).at(-1)?.status, 'needs_review');
  } finally { reopened.close(); }
  assert.equal(calls,1);
  const server = await v.start();
  const response = await fetch(`${server.api}/runs/${run}/tasks`);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(), [{id,status:'needs_review',attempt:1}]);
});

test('a retry reuses the external service key across connections and distinct tasks receive distinct keys', async t => {
  const keys: (string | undefined)[] = [];
  const effects = new Set<string>();
  const {v,store,run,tools,runtime} = await fixture(t,'keyed', async (_args, ctx) => {
    keys.push(ctx.idempotencyKey); effects.add(ctx.idempotencyKey!);
    if (keys.length === 1) throw new Error('response lost');
    return 'ok';
  });
  await tools.execute(store.tasks.claim('first',1000)!);
  const reopened = new RunStore(v.assigned);
  try {
    const next = runtime(reopened);
    await next.execute(reopened.tasks.claim('second',1000)!);
    next.enqueue(run,'example',{value:1},2);
    await next.execute(reopened.tasks.claim('third',1000)!);
  } finally { reopened.close(); }
  assert.ok(keys[0]); assert.equal(keys[0],keys[1]); assert.notEqual(keys[0],keys[2]); assert.equal(effects.size,2);
});

test('revoking a server permission blocks the next attempt before the tool runs', async t => {
  let calls = 0;
  const {store,tools,grants,id} = await fixture(t,'safe',async () => { calls++; throw new Error('unavailable'); });
  await tools.execute(store.tasks.claim('first',1000)!);
  grants.clear();
  await tools.execute(store.tasks.claim('second',1000)!);
  assert.equal(calls,1); assert.deepEqual(store.tasks.history(id).at(-1)?.result,{error:'Permission denied'});
});

test('invalid parameters never reach a tool', async t => {
  const {run, tools} = await fixture(t,'never',async () => assert.fail('unexpected execution'));
  assert.throws(() => tools.enqueue(run,'example',{value:'not numeric'},1), /parameters/i);
});

test('timeout signals cancellation and does not retry an unconfirmed non-repeatable call', async t => {
  let signal: AbortSignal | undefined;
  const {store,tools,id} = await fixture(t,'never',async (_args, ctx) => { signal = ctx.signal; return new Promise(() => {}); });
  await tools.execute(store.tasks.claim('worker',1000)!);
  assert.equal(signal?.aborted,true); assert.equal(store.tasks.history(id).at(-1)?.status,'needs_review');
  assert.equal(store.tasks.claim('replacement',100),undefined);
});

test('only synchronous parameter schemas may enter the tool registry', async t => {
  const {store} = await fixture(t,'safe',async () => null);
  assert.throws(() => new ToolRuntime(store.tasks,[{name:'async',parameters:{$async:true,type:'object'},permissions:[],timeoutMs:100,retry:'safe',invoke:async () => null}],() => true), /synchronous/i);
});

test('a rejection during another dispatch cannot commit over its result', async t => {
  const {store, tools, id} = await fixture(t,'never',async () => 'confirmed');
  const lease = store.tasks.claim('worker',2000)!;
  let started: Promise<boolean> | undefined;
  const second = new ToolRuntime(store.tasks,[{name:'example',parameters:{type:'object'},permissions:['write'],timeoutMs:100,retry:'never',invoke:async () => assert.fail('unexpected execution')}], () => {
    started = tools.execute(lease);
    return false;
  });
  assert.equal(await second.execute(lease),false);
  assert.equal(await started,true);
  assert.equal(store.tasks.history(id).at(-1)?.result,'confirmed');
});
