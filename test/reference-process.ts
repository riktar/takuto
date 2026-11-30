import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import type {TestContext} from 'node:test';

export function clientFetch(input:string, init:RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization','Bearer fixture-alice'); headers.set('X-Takuto-Workspace','red');
  return fetch(input,{...init,headers});
}

export async function volume(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'takuto-'));
  const assigned=join(directory,'workspaces','ws-red');
  await mkdir(assigned,{recursive:true});
  const access=join(directory,'access.json');
  await writeFile(access,JSON.stringify({workspaces:{red:{responsesAgentId:'writer'},blue:{responsesAgentId:'editor'}},clients:[['alice','red'],['bob','blue'],['multi','red','blue']].map(([client,...workspaces])=>({tokenSha256:createHash('sha256').update('fixture-'+client).digest('hex'),workspaces}))}));
  const processes = new Set<() => Promise<void>>();
  t.after(async () => {
    await Promise.all([...processes].map(stop => stop()));
    await rm(directory, {recursive: true, force: true, maxRetries: 3});
  });
  return {directory, assigned, async start(simulateGeneration = false, command = 'serve-reference', entrypoint = 'src/cli.tsx') {
    const preload = simulateGeneration ? ['--import=./test/simulated-upstream.mjs'] : [];
    const server = spawn(process.execPath, ['--import=tsx', ...preload, entrypoint, command], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      env: {...process.env, TAKUTO_ACCESS_FILE:access, TAKUTO_PORT: '0', TAKUTO_DATA_DIR: directory, TAKUTO_PROVIDER: simulateGeneration ? 'openrouter' : '', TAKUTO_MODEL: 'fixture-model', OPENROUTER_API_KEY: 'fixture-only'},
    });
    let calls = 0;
    server.on('message', data => { if (data && typeof data === 'object' && 'calls' in data) calls = Number(data.calls); });
    const exited = once(server, 'close');
    const stop = async () => { server.kill('SIGKILL'); await exited; processes.delete(stop); };
    processes.add(stop);
    const lines = createInterface({input: server.stdout!});
    const first = await lines[Symbol.asyncIterator]().next();
    lines.close();
    assert.match(first.value ?? '', /^http:\/\/127\.0\.0\.1:\d+\/v1$/, 'server must announce its API URL');
    return {api: String(first.value), stop, calls: () => calls, release: (action: 'finish' | 'fail' | 'echo') => server.send(action)};
  }};
}
