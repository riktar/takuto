import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {RunStore} from '../src/run-store.js';
import type {Json} from '../src/task-queue.js';
import {ToolRuntime} from '../src/tools.js';
import {workspaceTools} from '../src/workspace-tools.js';

const image='local/example@sha256:'+'a'.repeat(64);
function fixture(t:TestContext, configured=true) {
  const root=mkdtempSync(join(tmpdir(),'takuto-space-')), dir=join(root,'workspace'), repo=join(root,'source');
  mkdirSync(repo); const git=(...argv:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...argv],{cwd:repo,stdio:'pipe'});
  git('init'); writeFileSync(join(repo,'hello.txt'),'base'); git('add','hello.txt'); git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-m','Initial');
  const store=new RunStore(dir); t.after(()=>{store.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const grants=new Set(['files.read','files.write','command.execute']);
  const calls:{argv:string[];input:Buffer}[]=[];
  const tools=workspaceTools(dir,{repository:repo,image:configured?image:undefined},async (argv:string[],input:Buffer)=>{
    calls.push({argv,input}); return {stdout:argv[0]==='exec'?'fixture-output':'',stderr:'',exitCode:0};
  });
  const runtime=new ToolRuntime(store.tasks,tools,(_run,p)=>grants.has(p));
  const a=store.start('A','{}')!.snapshot.id,b=store.start('B','{}')!.snapshot.id;
  async function call(run:string,name:string,args:Json,owner='worker') {
    const task=runtime.enqueue(run,name,args,1); const lease=store.tasks.claim(owner,60000)!;
    await runtime.execute({...lease,runId:b} as typeof lease); return store.tasks.history(task).at(-1)?.result;
  }
  return {dir,repo,a,b,call,grants,calls,tools};
}
test('reads, writes and commands share one isolated container per persisted run, never an agent-selected run',async t=>{
  const {dir,repo,a,b,call,calls,tools}=fixture(t); assert.equal(existsSync(join(dir,'repo.git')),false);
  assert.deepEqual(await call(a,'files.write',{path:'hello.txt',text:'updated'}),{written:true});
  assert.deepEqual(await call(a,'files.read',{path:'hello.txt'}),{text:'fixture-output'});
  assert.deepEqual(await call(a,'command.execute',{argv:['example-tool','argument with spaces']}),{stdout:'fixture-output',stderr:'',exitCode:0});
  await call(b,'files.read',{path:'hello.txt'});
  const starts=calls.filter(c=>c.argv[0]==='run'); assert.equal(starts.length,2);
  const names=starts.map(({argv})=>argv[argv.indexOf('--name')+1]); assert.notEqual(names[0],names[1]);
  for(const {argv} of starts){
    for(const flag of ['--network=none','--cpus=1','--memory=512m','--memory-swap=512m','--pids-limit=64','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--user=65534:65534','--pull=never',image]) assert.ok(argv.includes(flag),flag);
    assert.equal(argv.some(v=>v==='-v'||v.startsWith('--mount')||v.startsWith('--env')),false);
  }
  const execs=calls.filter(c=>c.argv[0]==='exec'); assert.equal(execs.length,6);
  assert.ok(execs.slice(0,4).every(c=>c.argv.includes(names[0]))); assert.ok(execs.slice(4).every(c=>c.argv.includes(names[1])));
  const entries=execFileSync('tar',['-tf','-'],{input:execs[0].input,encoding:'utf8'}); assert.match(entries,/hello\.txt/); assert.doesNotMatch(entries,/\.git|sqlite|access\.json/);
  assert.equal(execs[1].input.toString(),'updated'); assert.deepEqual(execs[3].argv.slice(-2),['example-tool','argument with spaces']);
  assert.equal(readFileSync(join(repo,'hello.txt'),'utf8'),'base');
  assert.equal(execFileSync('git',['-C',join(dir,'runs',a),'rev-parse','--abbrev-ref','HEAD'],{encoding:'utf8'}).trim(),'HEAD');
  await tools.release(a); assert.ok(calls.at(-1)?.argv.includes(names[0])); assert.equal(calls.at(-1)?.argv[0],'rm');
});
test('child tool calls cannot acquire a revoked workspace permission or provision files',async t=>{
  const {dir,a,call,grants,calls}=fixture(t); grants.delete('files.write');
  assert.deepEqual(await call(a,'files.write',{path:'hello.txt',text:'forbidden'},'child'),{error:'Permission denied'});
  assert.equal(existsSync(join(dir,'repo.git')),false); assert.equal(calls.length,0);
});
test('file tools deny traversal and Git metadata without returning host content',async t=>{
  const {a,call,calls}=fixture(t);
  for(const path of ['../outside','.git','sub/.GIT/config','C:/file']) assert.deepEqual(await call(a,'files.read',{path}),{error:'Invalid file path'});
  assert.equal(calls.length,0);
});
test('missing image denies every file or command tool without host fallback',async t=>{
  const {dir,a,call,calls}=fixture(t,false);
  for(const [name,args] of [['files.read',{path:'hello.txt'}],['files.write',{path:'hello.txt',text:'x'}],['command.execute',{argv:['node','--version']}]] as [string,Json][]) assert.deepEqual(await call(a,name,args),{error:'Runner image is not configured'});
  assert.equal(existsSync(join(dir,'repo.git')),false); assert.equal(calls.length,0);
});
