import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import * as access from '../src/workspace-worker.js';
import {clientFetch,volume} from './reference-process.js';
import {RunStore} from '../src/run-store.js';

test('workspace-bound workers honor grants on delegated dispatch and retire the sandbox when HTTP cancels the run',async t=>{
  assert.ok('openWorkspaceWorker' in access,'expected a workspace-bound worker');
  const disk=await volume(t), path=join(disk.directory,'access.json');
  const config=JSON.parse(await readFile(path,'utf8'));
  config.workspaces.red={image:'local/fixture@sha256:'+'a'.repeat(64),permissions:['files.read']}; await writeFile(path,JSON.stringify(config));
  const {api}=await disk.start(); const {id}=await (await clientFetch(api+'/runs',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'fixture'},body:'{}'})).json();
  const commands:string[][]=[];
  const worker=access.openWorkspaceWorker(disk.directory,path,'red',async (argv:string[])=>{commands.push(argv);return {exitCode:0,stdout:'ok',stderr:''};});
  const store=new RunStore(disk.assigned);
  try {
    const child=worker.bind(id).delegate();
    const task=child.enqueue('files.read',{path:'fixture'}); await worker.dispatchNext(); assert.deepEqual(store.tasks.history(task).at(-1)?.result,{text:'ok'});
    const denied=child.enqueue('command.execute',{argv:['example']}); await worker.dispatchNext(); assert.deepEqual(store.tasks.history(denied).at(-1)?.result,{error:'Permission denied'});
    assert.equal(commands.filter(c=>c[0]==='exec').length,2);
    await clientFetch(api+'/runs/'+id+'/cancel',{method:'POST'});
    for(let n=0;n<50 && !commands.some(c=>c[0]==='rm');n++) await pause(50);
    assert.ok(commands.some(c=>c[0]==='rm')); assert.throws(()=>child.enqueue('files.read',{path:'fixture'}));
  } finally {await worker.close();store.close();}
});
