import {randomUUID} from 'node:crypto';
import type {Tool} from './tools.js';
import type {Json} from './task-queue.js';
import type {WorkspaceConfig} from './workspace-access.js';
import {checkoutSource} from './run-checkout.js';
import {dockerCommand} from './runner-process.js';

const lifetime=3600000, empty=Buffer.alloc(0);
const text={type:'string'}, path={type:'string',minLength:1,maxLength:4096};
function relativeFile(value:string) {
  return !/[\\:\x00-\x1f]/.test(value) && value.split('/').every(p=>p!=='' && p!=='.' && p!=='..' && p.toLowerCase()!=='.git');
}
interface Session {name:string; ready:Promise<void>; controller:AbortController; timer:NodeJS.Timeout; removing?:Promise<void>}

export function workspaceTools(directory:string, config:WorkspaceConfig, docker= dockerCommand) {
  const checkout=checkoutSource(directory,config.repository);
  const sessions=new Map<string,Session>();
  async function release(id:string) {
    const s=sessions.get(id); if(!s) return;
    if(s.removing) return s.removing;
    s.removing=remove(s);
    try {await s.removing;} finally {s.removing=undefined;}
    async function remove(s:Session) {
      clearTimeout(s.timer); s.controller.abort();
      await s.ready.catch(()=>{});
      const result=await docker(['rm','-f',s.name],empty,AbortSignal.timeout(15000));
      if(result.exitCode!==0 && !result.stderr.includes('No such container')) throw new Error('Sandbox cleanup failed');
      sessions.delete(id);
    }
  }
  function session(id:string, image:string, caller:AbortSignal) {
    const prior=sessions.get(id); if(prior) return prior;
    const name=`takuto-${randomUUID()}`, controller=new AbortController();
    const signal=AbortSignal.any([caller,controller.signal]);
    const ready=(async()=>{
      const archive=await checkout(id,signal);
      const start=await docker(['run','-d','--rm','--name',name,'--network=none','--cpus=1','--memory=512m','--memory-swap=512m','--pids-limit=64','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--user=65534:65534','--pull=never','--ulimit','nofile=256:256','--log-driver=none','--tmpfs','/workspace:rw,nosuid,nodev,size=256m,uid=65534,gid=65534','--tmpfs','/tmp:rw,nosuid,nodev,size=32m,mode=1777','--workdir=/workspace','--entrypoint=/bin/sleep',image,'3600'],empty,signal);
      if(start.exitCode!==0) throw new Error('Cannot start sandbox');
      const seed=await docker(['exec','-i',name,'tar','-xf','-'],archive,signal);
      if(seed.exitCode!==0) throw new Error('Cannot initialize sandbox');
    })();
    const timer=setTimeout(()=>{void release(id).catch(()=>console.error('Sandbox cleanup failed'));},lifetime); timer.unref();
    const s={name,controller,ready,timer}; sessions.set(id,s); return s;
  }
  const tools:Tool[]=['files.read','files.write','command.execute'].map(name=>{
    const properties:Record<string,object>=name==='command.execute'?{argv:{type:'array',minItems:1,maxItems:256,items:{type:'string',maxLength:65536}}}:name==='files.write'?{path,text}:{path};
    return {name,parameters:{type:'object',required:Object.keys(properties),properties,additionalProperties:false},permissions:[name],timeoutMs:60000,retry:name==='files.read'?'safe':'never',async invoke(args,ctx):Promise<Json> {
      const a=args as {path:string;text:string;argv:string[]};
      if(name!=='command.execute'&&!relativeFile(a.path)) return {error:'Invalid file path'};
      if(!config.image) return {error:'Runner image is not configured'};
      const s=session(ctx.runId,config.image,ctx.signal);
      try {
        await s.ready;
        const signal=AbortSignal.any([ctx.signal,s.controller.signal]); signal.throwIfAborted();
        const cmd=name==='command.execute'?a.argv:name==='files.read'?['cat','--','./'+a.path]:['sh','-c','cat > "$1"','write','./'+a.path];
        const result=await docker(['exec','-i',s.name,...cmd],name==='files.write'?Buffer.from(a.text):empty,signal);
        if(name==='command.execute') return result;
        if(result.exitCode!==0) return {error:'File operation failed'};
        return name==='files.read'?{text:result.stdout}:{written:true};
      } catch {
        await release(ctx.runId); throw new Error('Sandbox unavailable or interrupted');
      }
    }};
  });
  return Object.assign(tools,{release,activeRuns:()=>sessions.keys(),async close(){await Promise.all([...sessions.keys()].map(release));}});
}
