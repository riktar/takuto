import {execFile} from 'node:child_process';

// The executable and working directory are server-owned. Never inherit provider credentials.
export function runProgram(program:'git'|'docker', argv:string[], input:Buffer, signal:AbortSignal, cwd?:string) {
  const env:NodeJS.ProcessEnv = {PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_TERMINAL_PROMPT:'0', GIT_ALLOW_PROTOCOL:'https:file'};
  if (program==='docker') for (const key of ['HOME','USERPROFILE','DOCKER_CONFIG','DOCKER_CONTEXT','DOCKER_HOST','DOCKER_TLS_VERIFY','DOCKER_CERT_PATH']) if(process.env[key]) env[key]=process.env[key];
  return new Promise<{stdout:Buffer;stderr:Buffer;exitCode:number}>((resolve,reject)=>{
    const child=execFile(program,argv,{cwd,env,signal,windowsHide:true,timeout:30000,killSignal:'SIGKILL',maxBuffer:program==='git'?32*1024*1024:256*1024,encoding:'buffer'},(err,stdout,stderr)=>{
      if(err && typeof err.code!=='number') return reject(new Error('Runner process unavailable or interrupted'));
      resolve({stdout,stderr,exitCode:err && typeof err.code==='number'?err.code:0});
    });
    child.stdin?.on('error',()=>{}); child.stdin?.end(input);
  });
}

export async function dockerCommand(args:string[],input:Buffer,signal:AbortSignal) {
  const result=await runProgram('docker',args,input,signal);
  return {stdout:result.stdout.toString(),stderr:result.stderr.toString(),exitCode:result.exitCode};
}
