import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createProvider} from '../src/provider-adapters.js';
import {runModel, simulatedProvider, type ModelRequest} from '../src/model.js';

const prompt = {messages: [{role: 'system', text: 'Stable'}, {role: 'user', text: 'First'}, {role: 'assistant', text: 'Reply'}, {role: 'user', text: 'Next'}], cacheThrough: 0, maxOutputTokens: 32} as const satisfies ModelRequest;

test('the same engine consumes a deterministic offline provider and an independently supplied provider', async () => {
  for (let i = 0; i < 2; i++) assert.deepEqual(await runModel(simulatedProvider(['one', 'two']), prompt), {text: 'onetwo', usage: {costUsd: 0}});
  assert.deepEqual(await runModel({async *stream() { yield {text: 'other'}; }}, prompt), {text: 'other'});
});

const profiles = [
  ['anthropic', 'claude-sonnet-4-6', 'cache_control'],
  ['gemini', 'gemini-2.5-flash', null],
  ['openai', 'gpt-5.6-sol', 'prompt_cache_breakpoint'],
  ['openai', 'gpt-4o', null],
  ['openrouter', 'anthropic/claude-sonnet-4-6', 'cache_control'],
  ['openrouter', 'google/gemini-2.5-flash', 'cache_control'],
  ['openrouter', 'openai/gpt-5.6-sol', 'prompt_cache_breakpoint'],
  ['openrouter', 'openai/gpt-4o', null],
  ['openrouter', 'openrouter/auto', null],
  ['openrouter', 'other/unknown', null],
] as const;

for (const [adapter, model, marker] of profiles) test(`${adapter}/${model} preserves the conversation and uses only its supported cache marker`, async () => {
  const provider = createProvider(adapter, {model, apiKey: 'fixture', fetch: async (url, init) => {
    const body = JSON.parse(String(init?.body));
    const wire = adapter === 'gemini' ? [body.systemInstruction, ...body.contents] : adapter === 'anthropic' ? [{content: body.system}, ...body.messages] : body.messages;
    assert.deepEqual(wire.map((m: {parts?: {text:string}[]; content: string | {text:string}[]}) => m.parts?.[0].text ?? (typeof m.content === 'string' ? m.content : m.content[0].text)), ['Stable', 'First', 'Reply', 'Next']);
    assert.deepEqual(wire.slice(1).map((m: {role: string}) => m.role), ['user', adapter === 'gemini' ? 'model' : 'assistant', 'user']);
    assert.equal((JSON.stringify(body).match(/cache_control|prompt_cache_breakpoint/g) ?? []).length, marker ? 1 : 0);
    if (marker) assert.deepEqual(wire[0].content[0][marker], marker === 'cache_control' ? {type:'ephemeral'} : {mode:'explicit'});
    assert.equal(new URL(String(url)).hostname, {gemini:'generativelanguage.googleapis.com', anthropic:'api.anthropic.com', openai:'api.openai.com', openrouter:'openrouter.ai'}[adapter]);
    const frames = adapter === 'anthropic' ? [{type:'content_block_delta', delta:{type:'text_delta',text:'hi'}},{type:'message_delta',usage:{output_tokens:2}},{type:'message_stop'}] : adapter === 'gemini' ? [{candidates:[{content:{parts:[{text:'hi'}]},finishReason:'STOP'}],usageMetadata:{candidatesTokenCount:2}}] : [{choices:[{delta:{content:'hi'}}]}, {choices:[],usage:{completion_tokens:2}}, '[DONE]'];
    return new Response(frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\r\n\r\n`).join(''));
  }});
  assert.deepEqual(await runModel(provider, prompt), {text:'hi', usage:{outputTokens:2}});
});

test('an incompatible native system turn is rejected without contacting the provider', async () => {
  for (const adapter of ['anthropic', 'gemini'] as const) {
    const provider = createProvider(adapter, {model:'test',apiKey:'fixture', fetch: async () => assert.fail('unexpected network request')});
    await assert.rejects(runModel(provider, {...prompt, messages:[prompt.messages[1],prompt.messages[0]]}), /system/i);
  }
});

test('an interrupted chat stream is not reported as a successful completion', async () => {
  const provider = createProvider('openrouter', {model:'openrouter/auto',apiKey:'fixture', fetch: async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')});
  await assert.rejects(runModel(provider, prompt), /incomplete/i);
});
