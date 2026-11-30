import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {clientFetch, volume} from './reference-process.js';

const model = 'fixture-model';
const valid = {model, input: 'Say hello'};
const alice = {Authorization: 'Bearer fixture-alice'};
const red = {...alice, 'X-Takuto-Workspace': 'red'};
function create(api: string, body: unknown, key?: string, headers: Record<string,string> = red) {
  return fetch(`${api}/responses`, {method:'POST', headers:{...headers, 'Content-Type':'application/json', ...(key && {'Idempotency-Key':key})}, body: JSON.stringify(body)});
}
async function json(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.ok(response.headers.get('x-request-id'));
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  return response.json();
}
async function error(response: Response, status: number) {
  const body = await json(response, status);
  assert.deepEqual(Object.keys(body.error).sort(), ['code','message','param','type']);
  assert.equal(typeof body.error.message, 'string');
  return body.error;
}

test('a non-streaming response returns committed output and survives a provider-disabled restart', async t => {
  const disk = await volume(t), server = await disk.start(true);
  const result = await json(await create(server.api, valid, undefined, alice), 200);
  assert.equal(result.object, 'response'); assert.equal(result.status, 'completed');
  assert.equal(result.model, model); assert.ok(Number.isInteger(result.created_at));
  assert.equal(result.output.length, 1);
  const [item] = result.output;
  assert.equal(item.role, 'assistant'); assert.equal(item.type, 'message'); assert.equal(item.status, 'completed');
  assert.deepEqual(item.content, [{type:'output_text', text:'Hello!', annotations:[]}]);
  assert.equal(result.usage, undefined);
  await server.stop();
  const again = await disk.start();
  for (const cancel of [false, true, true]) {
    const url = `${again.api}/responses/${result.id}${cancel ? '/cancel' : ''}`;
    assert.deepEqual(await json(await fetch(url, {headers:alice, method:cancel ? 'POST' : 'GET'}), 200), result);
  }
  for (const suffix of ['', '/cancel']) {
    const probe = (id: string) => fetch(`${again.api}/responses/${id}${suffix}`, {headers:{Authorization:'Bearer fixture-bob'}, method:suffix ? 'POST' : 'GET'});
    assert.deepEqual(await error(await probe(result.id),404), await error(await probe('missing'),404));
  }
});

test('instructions precede ordered text messages and the provider receives the requested budget', async t => {
  const server = await (await volume(t)).start(true);
  const messages = [{role:'system',content:'Be brief'}, {role:'user',content:'AB'}, {role:'assistant',content:'C'}, {role:'user',content:'Inspect request'}];
  for (const limit of [undefined, 47]) {
    const body = {model, instructions:'Be brief', input:[{role:'user',content:[{type:'input_text',text:'A'},{type:'input_text',text:'B'}]}, ...messages.slice(2)], max_output_tokens:limit, stream:false};
    const result = await json(await create(server.api,body),200);
    assert.deepEqual(JSON.parse(result.output[0].content[0].text), {messages,limit:limit ?? 1024});
  }
});

test('model and unsupported fields fail before provider invocation, run creation and key reservation', async t => {
  const server = await (await volume(t)).start(true);
  const mismatch = await error(await create(server.api,{...valid,model:'other'},'retry'),404);
  assert.equal(mismatch.type,'invalid_request_error'); assert.equal(mismatch.code,'model_not_found'); assert.equal(mismatch.param,'model');
  const cases: [object,string][] = [
    ...['tools','reasoning','temperature','top_p','background','conversation','apiKey','provider','previous_response_id','store'].map((p):[object,string] => [{...valid,[p]:null},p]),
    [{...valid,text:{format:{type:'json_object'}}},'text.format'], [{...valid,stream:'true'},'stream'],
    [{input:'hello'},'model'], [{model},'input'], [{...valid,max_output_tokens:0},'max_output_tokens'],
    [{model,input:[{role:'user',content:[{type:'input_image',image_url:'unused'}]}]},'input[0].content[0].type'],
  ];
  for (const [body,param] of cases) assert.equal((await error(await create(server.api,body,'retry'),400)).param,param);
  assert.deepEqual((await (await clientFetch(`${server.api}/runs`)).json()).runs,[]);
  assert.equal(server.calls(),0);
  const result = await json(await create(server.api,valid,'retry'),200);
  assert.deepEqual(await json(await create(server.api,valid,'retry'),200), result);
  await error(await create(server.api,{...valid,input:'changed'},'retry'),409);
  assert.equal(server.calls(),1);
});

test('Responses workspace inference never grants access or changes native errors', async t => {
  const server = await (await volume(t)).start(true);
  const url = `${server.api}/responses/missing`;
  const unauth = await fetch(url); assert.equal(unauth.headers.get('www-authenticate'),'Bearer'); await error(unauth,401);
  await error(await fetch(url,{headers:{...alice,'X-Takuto-Workspace':'blue'}}),403);
  const multi = {Authorization:'Bearer fixture-multi'};
  await error(await fetch(url,{headers:multi}),403);
  await json(await create(server.api,valid,undefined,{...multi,'X-Takuto-Workspace':'blue'}),200);
  const legacy = await fetch(`${server.api}/runs`,{headers:alice});
  assert.equal(legacy.status,403); assert.deepEqual(await legacy.json(),{error:'Workspace access denied'});
});

test('JSON, media type, size and disabled-provider errors use the Responses envelope', async t => {
  const server = await (await volume(t)).start();
  for (const [body,type,status] of [['{','application/json',400],['{}','text/plain',415],['x'.repeat(65537),'application/json',413]] as const) {
    await error(await fetch(`${server.api}/responses`,{method:'POST',headers:{...red,'Content-Type':type},body}),status);
  }
  await error(await create(server.api,valid,'retry'),503);
  assert.deepEqual((await (await clientFetch(`${server.api}/runs`)).json()).runs,[]);
});

test('cancelling an active response settles waiting clients and retries do not append another event', async t => {
  const server = await (await volume(t)).start(true);
  const pending = create(server.api,{model,input:'hold'},'held');
  let id: string | undefined;
  for (let n=0; n<250 && !id; n++) {
    const {runs} = await (await clientFetch(`${server.api}/runs`)).json();
    id = runs[0]?.id;
    if (!id) await Promise.race([delay(20),pending.then(r => assert.equal(r.status,200))]);
  }
  assert.ok(id,'waiting request must have an admitted run');
  const url = `${server.api}/responses/${id}`;
  assert.equal((await json(await fetch(url,{headers:red}),200)).status,'in_progress');
  const cancel = async () => json(await fetch(`${url}/cancel`,{method:'POST',headers:red}),200);
  const cancelled = await cancel(); assert.equal(cancelled.status,'cancelled');
  assert.deepEqual(await json(await pending,200),cancelled);
  const snapshot = () => clientFetch(`${server.api}/runs/${id}`).then(r=>r.json());
  const before = await snapshot(); assert.deepEqual(await cancel(),cancelled); assert.deepEqual(await snapshot(),before);
});
