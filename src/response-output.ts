import type {Context} from 'hono';
import {streamSSE} from 'hono/streaming';
import {followJournal, type WaitForAppend} from './journal-reader.js';
import type {RunStore} from './run-store.js';

function part(text:string) { return {type:'output_text',text,annotations:[]}; }
function message(id:string, status:string, content:ReturnType<typeof part>[]) {
  return {id:`msg_${id}`,type:'message' as const,role:'assistant',status,content};
}

export function envelope(row:NonNullable<ReturnType<RunStore['response']>>) {
  const {id,model,created_at,status,text,usage,calls} = row;
  const complete = status === 'completed';
  const messages = text || (complete && !calls.length) ? [message(id,complete ? 'completed' : status === 'accepted' ? 'in_progress' : 'incomplete',[part(text)])] : [];
  return {id,object:'response',model,created_at,conversation:row.sessionId ? {id:row.sessionId} : null,
    previous_response_id:row.previousId,status:status === 'accepted' ? 'in_progress' : status,
    usage:usage && {
      input_tokens:usage.inputTokens, output_tokens:usage.outputTokens, total_tokens:usage.totalTokens,
      input_tokens_details:usage.cacheReadTokens === undefined ? undefined : {cached_tokens:usage.cacheReadTokens},
    },
    error:status === 'failed' ? {code:'server_error',message:'Generation failed'} : null,
    output:[...messages,...calls.map((call,i)=>({id:`fc_${id}_${i}`,type:'function_call' as const,status:'completed',...call}))]};
}

export function streamResponse(c:Context, runs:RunStore, id:string, wait:WaitForAppend) {
  return streamSSE(c,async stream => {
    const disconnect = new AbortController();
    stream.onAbort(() => disconnect.abort());
    let sequence = 0, opened = false;
    const item = message(id,'in_progress',[]);
    const position = {item_id:item.id,output_index:0,content_index:0};
    function emit(type:string, fields:object) {
      return stream.writeSSE({event:type,data:JSON.stringify({type,sequence_number:sequence++,...fields})});
    }
    async function openMessage() {
      if (opened) return;
      await emit('response.output_item.added',{output_index:0,item});
      await emit('response.content_part.added',{...position,part:part('')});
      opened = true;
    }
    for await (const event of followJournal(runs,id,0,wait,disconnect.signal)) {
      if (event.kind === 'run.accepted') {
        const info = runs.responseInfo(id)!;
        const response = envelope({id,...info,status:'accepted',text:'',usage:undefined,calls:[]});
        await emit('response.created',{response});
        await emit('response.in_progress',{response});
      } else if (event.kind === 'assistant.delta') {
        await openMessage();
        await emit('response.output_text.delta',{...position,delta:event.data.text,logprobs:[]});
      } else if (event.kind === 'run.completed' || event.kind === 'run.failed') {
        const response = envelope(runs.response(id)!);
        if (event.kind === 'run.completed') {
          for(const [output_index,finalItem] of response.output.entries()) {
            if(finalItem.type==='message') {
              await openMessage();
              const [finalPart]=finalItem.content;
              await emit('response.output_text.done',{...position,text:finalPart.text,logprobs:[]});
              await emit('response.content_part.done',{...position,part:finalPart});
            } else {
              const pos={output_index,item_id:finalItem.id};
              await emit('response.output_item.added',{output_index,item:{...finalItem,status:'in_progress',arguments:''}});
              await emit('response.function_call_arguments.delta',{...pos,delta:finalItem.arguments});
              await emit('response.function_call_arguments.done',{...pos,name:finalItem.name,arguments:finalItem.arguments});
            }
            await emit('response.output_item.done',{output_index,item:finalItem});
          }
          await emit('response.completed',{response});
        } else await emit('response.failed',{response});
      }
      // Task progress has no Responses counterpart. Cancellation ends the reader at EOF.
    }
  });
}
