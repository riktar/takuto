import assert from 'node:assert/strict';
import {join} from 'node:path';
import {test} from 'node:test';
import {RunStore} from '../src/run-store.js';
import {openWorkspaceWorker} from '../src/workspace-worker.js';
import {volume} from './reference-process.js';

test('a restarted pool respects outstanding leases and exhausts lost work at its attempt budget',async t=>{
  const disk=await volume(t), store=new RunStore(disk.assigned);
  const run=store.start('a','{}')!.snapshot.id;
  t.mock.timers.enable({apis:['Date'],now:1000});
  const lost=store.tasks.enqueue(run,null,1); store.tasks.claim('old',10);
  const next=store.tasks.enqueue(run,{type:'result',value:42},1);
  const worker=openWorkspaceWorker(disk.directory,join(disk.directory,'access.json'),'red',undefined,{concurrency:1});
  try {
    assert.equal(store.tasks.claim('replacement',10,1),undefined,'a live assignment from before restart still occupies a slot');
    assert.equal(await worker.dispatchNext(),false);
    t.mock.timers.tick(10);assert.equal(await worker.dispatchNext(),true);
    assert.equal(store.tasks.history(lost).at(-1)?.status,'exhausted');
    assert.equal(store.tasks.history(next).at(-1)?.result,42);
    assert.equal(store.tasks.complete(lost,1,'late'),false);
  } finally {await worker.close();store.close();}
});
