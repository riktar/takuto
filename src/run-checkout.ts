import {mkdir, access} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {runProgram} from './runner-process.js';

// One workspace runtime owns its private mirror. An existing checkout is never adopted after a crash.
export function checkoutSource(directory:string, repository?:string) {
  const root=resolve(directory), mirror=join(root,'repo.git');
  let clone:Promise<void>|undefined;
  async function git(argv:string[],signal:AbortSignal) {
    const result=await runProgram('git',['-c','core.hooksPath=/dev/null','-c','protocol.ext.allow=never',...argv],Buffer.alloc(0),signal,root);
    if(result.exitCode!==0) throw new Error('Workspace Git operation failed');
    return result.stdout;
  }
  async function prepare(signal:AbortSignal) {
    if(!repository) return;
    if(!isAbsolute(repository)) {
      const url=new URL(repository); if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash) throw new Error('Expected a credential-free HTTPS origin or local absolute path');
    }
    try { await access(mirror); } catch { await git(['clone','--bare','--no-local','--template=','--',repository,mirror],signal); }
  }
  return async (id:string,signal:AbortSignal) => {
    if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error('Expected a server-issued run ID');
    const parent=join(root,'runs'), tree=join(parent,id);
    await mkdir(parent,{recursive:true,mode:0o700}); await mkdir(tree,{mode:0o700});
    if(!repository) return Buffer.alloc(1024);
    await (clone??=prepare(signal));
    await git(['--git-dir',mirror,'worktree','add','--detach',tree,'HEAD'],signal);
    // Archive the pinned commit rather than walking host files or following links.
    return git(['-C',tree,'archive','--format=tar','HEAD'],signal);
  };
}
