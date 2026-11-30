import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runModel, simulatedProvider} from '../src/model.js';
import {createProvider} from '../src/provider-adapters.js';

const tool = {type:'function', name:'lookup', description:'Look up a title', parameters:{type:'object',properties:{}}} as const;
const request = {messages:[{role:'user',text:'Find a title'}],tools:[tool],maxOutputTokens:32} as const;
const call = {call_id:'call_a',name:'lookup',arguments:'{"id":7}'};
function stream(frames:unknown[]) { return new Response(frames.map(f=>`data: ${typeof f==='string' ? f : JSON.stringify(f)}\n\n`).join('')); }
for (const adapter of ['openai','openrouter','anthropic'] as const) test(`${adapter} sends the declaration and collects fragmented call arguments`, async ()=>{
  const provider=createProvider(adapter,{model:adapter==='anthropic'?'claude-sonnet-4-6':'gpt-4o',apiKey:'fixture',fetch:async (_url,init)=>{
    const body=JSON.parse(String(init?.body));
    if (adapter==='anthropic') {
      assert.deepEqual(body.tools,[{name:tool.name,description:tool.description,input_schema:tool.parameters}]);
      return stream([{type:'content_block_start',index:1,content_block:{type:'tool_use',id:call.call_id,name:call.name,input:{}}},
        ...['{"id":','7}'].map(partial_json=>({type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json}})),
        {type:'content_block_stop',index:1},{type:'message_stop'}]);
    }
    assert.deepEqual(body.tools,[{type:'function',function:{name:tool.name,description:tool.description,parameters:tool.parameters}}]);
    if(adapter==='openrouter') assert.equal(body.provider.require_parameters,true);
    return stream([{choices:[{delta:{tool_calls:[{index:0,id:call.call_id,type:'function',function:{name:call.name,arguments:'{"id":'}}]}}]},
      {choices:[{delta:{tool_calls:[{index:0,function:{arguments:'7}'}}]},finish_reason:'tool_calls'}]},'[DONE]']);
  }});
  assert.deepEqual(await runModel(provider,request),{text:'',calls:[call]});
});

test('adapters reject unrepresentable tool requests instead of sending text alone',async ()=>{
  for(const [adapter,model,strict] of [['gemini','gemini-3-pro-preview',true],['openai','gpt-6-astra',false],['openrouter','openrouter/auto',true]] as const){
    const provider=createProvider(adapter,{model,apiKey:'fixture',fetch:async()=>assert.fail('unexpected request')});
    await assert.rejects(runModel(provider,{...request,tools:[{...tool,strict}]}),new RegExp(`${adapter}.*${model}`));
  }
  await assert.rejects(runModel(simulatedProvider([]),request),/simulated/i);
});

for(const adapter of ['anthropic','openai'] as const) test(adapter+' preserves parallel calls and both correlated results',async()=>{
  const second={...call,call_id:'call_b'};
  const provider=createProvider(adapter,{model:adapter==='anthropic'?'claude-sonnet-4-6':'gpt-4o',apiKey:'fixture',fetch:async (_url,init)=>{
    const {messages}=JSON.parse(String(init?.body));
    if(adapter==='anthropic') {
      assert.deepEqual(messages.slice(1),[
        {role:'assistant',content:[call,second].map(c=>({type:'tool_use',id:c.call_id,name:c.name,input:{id:7}}))},
        {role:'user',content:[{type:'tool_result',tool_use_id:'call_a',content:'one'},{type:'tool_result',tool_use_id:'call_b',content:'two'}]},
      ]);
      return stream([{type:'message_stop'}]);
    }
    assert.deepEqual(messages.slice(1),[{role:'assistant',content:null,tool_calls:[call,second].map(c=>({type:'function',id:c.call_id,function:{name:c.name,arguments:c.arguments}}))},
      {role:'tool',tool_call_id:'call_a',content:'one'},{role:'tool',tool_call_id:'call_b',content:'two'}]);
    return stream(['[DONE]']);
  }});
  await runModel(provider,{...request,messages:[...request.messages,{role:'assistant',text:'',calls:[call,second]},{role:'tool',call_id:'call_a',text:'one'},{role:'tool',call_id:'call_b',text:'two'}]});
});

test('a text-only third-party provider cannot silently discard tools',async()=>{
  await assert.rejects(runModel({async *stream(){yield {text:'ignored tools'};}},request),/support.*function tools/i);
});

test('the verified Terra chat tool profile requests reasoning disabled',async()=>{
  const provider=createProvider('openai',{model:'gpt-5.6-terra',apiKey:'fixture',fetch:async (_url,init)=>{
    assert.equal(JSON.parse(String(init?.body)).reasoning_effort,'none'); return stream(['[DONE]']);
  }});
  await runModel(provider,request);
});
