import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createProvider, type Adapter} from '../src/provider-adapters.js';
import {runModel} from '../src/model.js';

const request = {messages:[{role:'user',text:'Hello'}], maxOutputTokens:64} as const;
const fixtures = {
  openai: {path:'/v1/chat/completions', frames:[{choices:[{delta:{content:'café'}}], usage:{prompt_tokens:80, completion_tokens:5, total_tokens:85, prompt_tokens_details:{cached_tokens:12, cache_write_tokens:0}}}, '[DONE]'], usage:{inputTokens:80, outputTokens:5, totalTokens:85, cacheReadTokens:12, cacheWriteTokens:0}},
  openrouter: {path:'/api/v1/chat/completions', frames:[{choices:[{delta:{content:'café'}}]}, {choices:[], usage:{cost:0.002, completion_tokens:5}}, '[DONE]'], usage:{outputTokens:5, costUsd:0.002}},
  anthropic: {path:'/v1/messages', frames:[{type:'message_start',message:{usage:{input_tokens:3,cache_creation_input_tokens:60,cache_read_input_tokens:17,output_tokens:0}}},{type:'content_block_delta',delta:{type:'text_delta',text:'café'}},{type:'message_delta',usage:{output_tokens:5}},{type:'message_stop'}], usage:{inputTokens:80, cacheWriteTokens:60, cacheReadTokens:17, outputTokens:5}},
  gemini: {path:'/v1beta/models/test:streamGenerateContent?alt=sse', frames:[{candidates:[{content:{parts:[{thought:true,text:'internal'},{text:'café'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:80,cachedContentTokenCount:17,candidatesTokenCount:5,totalTokenCount:93}}], usage:{inputTokens:80,cacheReadTokens:17,outputTokens:5,totalTokens:93}},
};

for (const adapter of Object.keys(fixtures) as Adapter[]) test(`${adapter} authenticates a bounded streaming request and reads reported usage across fragmented UTF-8 frames`, async () => {
  const fixture = fixtures[adapter];
  const provider = createProvider(adapter, {apiKey:'test-only',model:'test',fetch:async (url,init) => {
    const u = new URL(String(url));
    assert.equal(u.pathname + u.search, fixture.path);
    assert.equal(init?.method,'POST'); assert.equal(init.redirect,'error');
    const headers = new Headers(init.headers);
    if (adapter === 'anthropic') { assert.equal(headers.get('x-api-key'),'test-only'); assert.ok(headers.get('anthropic-version')); }
    else if (adapter === 'gemini') assert.equal(headers.get('x-goog-api-key'),'test-only');
    else assert.equal(headers.get('authorization'),'Bearer test-only');
    const body = JSON.parse(String(init.body));
    assert.equal(body.max_completion_tokens ?? body.max_tokens ?? body.generationConfig?.maxOutputTokens,64);
    if (adapter !== 'gemini') { assert.equal(body.model,'test'); assert.equal(body.stream,true); }
    assert.doesNotMatch(String(init.body),/cache_control|prompt_cache_breakpoint/);
    const bytes = new TextEncoder().encode(': keep-alive\r\n\r\n' + fixture.frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\r\n\r\n`).join(''));
    return new Response(new ReadableStream({start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); c.close(); }}));
  }});
  assert.deepEqual(await runModel(provider,request), {text:'café',usage:fixture.usage});
});

test('remote HTTP errors do not disclose the response body or emit a successful model result', async () => {
  const provider = createProvider('openrouter',{apiKey:'test-only',model:'test',fetch:async () => new Response('private request information',{status:401})});
  await assert.rejects(runModel(provider,request),{message:'Provider HTTP 401'});
});
