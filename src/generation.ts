import {Ajv} from 'ajv';
import {requireToolSupport, type FunctionCall, type ModelProvider, type ModelRequest, type Usage} from './model.js';
import {createProvider, type Adapter} from './provider-adapters.js';
import {modelTurn, type ResolveAgent} from './session-turn.js';
import type {ResponseTurn, RunStore} from './run-store.js';

const credentialVariables = {openai:'OPENAI_API_KEY', anthropic:'ANTHROPIC_API_KEY', gemini:'GEMINI_API_KEY', openrouter:'OPENROUTER_API_KEY'} satisfies Record<Adapter,string>;

export function configuredProvider(env: NodeJS.ProcessEnv): ModelProvider | undefined {
  const adapter = env.TAKUTO_PROVIDER;
  if (!adapter) return undefined;
  if (!Object.hasOwn(credentialVariables,adapter)) throw new Error('Unknown TAKUTO_PROVIDER');
  const name = adapter as Adapter;
  return createProvider(name,{model:env.TAKUTO_MODEL ?? '',apiKey:env[credentialVariables[name]] ?? ''});
}

const validate = new Ajv({ownProperties:true}).compile<{type:'generate'; request:ModelRequest}>({
  type:'object', additionalProperties:false, required:['type','request'], properties:{
    type:{const:'generate'}, request:{type:'object',additionalProperties:false,required:['messages','maxOutputTokens'],properties:{
      messages:{type:'array',minItems:1,items:{type:'object',additionalProperties:false,required:['role','text'],properties:{role:{enum:['system','user','assistant']},text:{type:'string'}}}},
      maxOutputTokens:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER}, cacheThrough:{type:'integer',minimum:0},
    }},
  },
});

export class InvalidGeneration extends Error {}
export class GenerationDisabled extends Error {}

export function generationRequest(command: object): ModelRequest | undefined {
  if (!('type' in command) || command.type !== 'generate') return undefined;
  if (!validate(command) || (command.request.cacheThrough ?? -1) >= command.request.messages.length) throw new InvalidGeneration('Invalid generation command');
  return command.request;
}

/** The run owns its provider call. SSE observers only read committed events. */
export class Generations {
  private readonly active = new Map<string,AbortController>();
  constructor(private readonly store: RunStore, private readonly wake: (id:string) => void, private readonly secrets: readonly string[] = [], private readonly resolveAgent:ResolveAgent = () => ({})) {}

  /** Admit through the workspace key transaction; never dispatch a recovered run twice. */
  start(key: string, commandText: string, provider: ModelProvider | undefined, prepare: () => ModelRequest | undefined) {
    let request: ModelRequest | undefined;
    const result = this.store.start(key,commandText,() => {
      request = prepare();
      if (request && !provider) throw new GenerationDisabled('Generation is not configured');
      return request !== undefined;
    });
    if (result?.created && request && provider) void this.run(result.snapshot.id,provider,request).catch(() => console.error('Unable to persist generation outcome'));
    return result;
  }

  /** Shared by HTTP and trusted workspace jobs. Only the winner of admission invokes the provider. */
  startTurn(key:string,command:object,provider:ModelProvider|undefined) {
    let request:ModelRequest|undefined;
    const result=this.store.startTurn(key,command,(turn,agentId,history)=>{
      if (!provider) throw new GenerationDisabled('Generation is not configured');
      request=modelTurn({messages:[{role:'user',text:turn.text}],maxOutputTokens:turn.maxOutputTokens},history,this.resolveAgent(agentId));
    });
    if (result?.created && request && provider) {
      void this.run(result.snapshot.id,provider,request).catch(()=>console.error('Unable to persist turn outcome'));
    }
    return result;
  }

  startResponse(key:string,turn:ResponseTurn & {request:ModelRequest},provider:ModelProvider|undefined) {
    let request:ModelRequest|undefined;
    let agentText:string[]=[];
    const result=this.store.startResponse(key,turn,(agentId,history)=>{
      if (!provider) throw new GenerationDisabled('Generation is not configured');
      const context=this.resolveAgent(agentId);
      request=modelTurn(turn.request,history,context);
      requireToolSupport(provider,request);
      agentText=[context.systemPrompt,context.memoryContext].filter((value):value is string=>!!value);
    });
    if (result?.created && request && provider) {
      void this.run(result.snapshot.id,provider,request,agentText).catch(()=>console.error('Unable to persist response outcome'));
    }
    return result;
  }

  async run(id: string, provider: ModelProvider, request: ModelRequest, agentText:readonly string[] = []) {
    const protectedText=[...this.secrets,...agentText];
    const controller = new AbortController();
    this.active.set(id,controller);
    let pending='';
    const calls:FunctionCall[]=[];
    let usage: Usage | undefined;
    try {
      for await (const event of provider.stream(request,controller.signal)) {
        if (controller.signal.aborted) return;
        if ('usage' in event) {
          usage = {...usage, ...event.usage};
        } else if ('call' in event) {
          const call=event.call;
          if(!request.tools?.some(t=>t.name===call.name) || calls.some(c=>c.call_id===call.call_id)) throw new Error('Unexpected function call');
          const fields=[call.call_id,call.name,call.arguments];
          JSON.parse(call.arguments,(key,value)=>{
            fields.push(key); if(typeof value==='string') fields.push(value); return value;
          });
          if(fields.some(field=>protectedText.some(secret=>field.includes(secret)))) throw new Error('Protected text in function call');
          calls.push(call);
        } else if (event.text) {
          pending+=event.text;
          let hold=0;
          for(const secret of protectedText) {
            if(pending.includes(secret)) throw new Error('Protected text in upstream output');
            for(let n=Math.min(secret.length-1,pending.length);n>hold;n--) {
              if(pending.endsWith(secret.slice(0,n))) {hold=n;break;}
            }
          }
          const safe=pending.slice(0,pending.length-hold); pending=pending.slice(safe.length);
          if(safe) { if(!this.store.delta(id,safe)) return; this.wake(id); }
        }
      }
      if(pending && !controller.signal.aborted && this.store.delta(id,pending)) this.wake(id);
      if (!controller.signal.aborted && this.store.finish(id,'completed',usage,calls)) this.wake(id);
    } catch {
      // Never put upstream errors, prompt contents or credentials in the public journal.
      if (!controller.signal.aborted && this.store.finish(id,'failed')) this.wake(id);
    } finally { this.active.delete(id); }
  }

  cancel(id: string) { this.active.get(id)?.abort(); }
  close() { for (const controller of this.active.values()) controller.abort(); }
}

export function providerSecrets(env:NodeJS.ProcessEnv) {
  return Object.values(credentialVariables).map(key=>env[key]).filter((v):v is string=>!!v);
}
