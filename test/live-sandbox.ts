// Explicit integration check: requires a local Linux Docker engine and a preloaded test image.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {test} from 'node:test';
import {openWorkspaceWorker} from '../src/workspace-worker.js';
import {RunStore} from '../src/run-store.js';
import type {Json} from '../src/task-queue.js';

test('live Linux runner shares edits only within the run and removes its container at cancellation',async t=>{
  const image=process.env.TAKUTO_TEST_IMAGE; assert.ok(image,'Set TAKUTO_TEST_IMAGE to a preloaded digest');
  const root=mkdtempSync(join(tmpdir(),'takuto-live-')); const repository=join(root,'source'); mkdirSync(repository);
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repository,stdio:'pipe'});
  git('init');writeFileSync(join(repository,'input'),'seed');git('add','input');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-m','Initial');
  const policy=join(root,'policy.json');writeFileSync(policy,JSON.stringify({clients:[],workspaces:{demo:{image,repository,permissions:['files.read','files.write','command.execute']}}}));
  const worker=openWorkspaceWorker(root,policy,'demo'),store=new RunStore(join(root,'workspaces','ws-demo'));
  try {
    const a=store.start('one','{}')!.snapshot.id,b=store.start('two','{}')!.snapshot.id;
    const call=async(id:string,tool:string,args:Json)=>{const task=worker.bind(id).delegate().enqueue(tool,args);await worker.dispatchNext();return store.tasks.history(task).at(-1)?.result;};
    assert.deepEqual(await call(a,'files.write',{path:'input',text:'edited'}),{written:true});
    assert.deepEqual(await call(a,'command.execute',{argv:['cat','input']}),{stdout:'edited',stderr:'',exitCode:0});
    assert.deepEqual(await call(b,'files.read',{path:'input'}),{text:'seed'});
    const probe=await call(a,'command.execute',{argv:['sh','-c','test "$(id -u)" = 65534 && test ! -e .git && test ! -S /var/run/docker.sock && test "$(ls /sys/class/net)" = lo && hostname']});
    assert.ok(probe && typeof probe==='object' && !Array.isArray(probe) && typeof probe.stdout==='string');
    assert.equal(probe.exitCode,0);const id=probe.stdout.trim();assert.match(id,/^[a-f0-9]{12}$/);
    const config=JSON.parse(execFileSync('docker',['inspect','--format','{{json .HostConfig}}',id],{encoding:'utf8'}));
    assert.equal(config.NetworkMode,'none');assert.equal(config.ReadonlyRootfs,true);assert.equal(config.Memory,512*1024**2);assert.equal(config.PidsLimit,64);assert.equal(config.NanoCpus,1e9);assert.equal(config.Binds,null);
    store.cancel(a);let active=true;for(let n=0;n<40&&active;n++){await pause(100);active=execFileSync('docker',['ps','-aq','--filter','id='+id],{encoding:'utf8'}).trim()!=='';}assert.equal(active,false);
  } finally {await worker.close();store.close();}
});
