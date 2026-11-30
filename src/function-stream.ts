import type {FunctionCall, ModelEvent} from './model.js';

/** One assembler per upstream request; parallel calls are indexed, not concatenated. */
export class FunctionStream {
  private readonly pending=new Map<number,FunctionCall>();
  constructor(private readonly names:ReadonlySet<string>) {}

  append(index:number,id:unknown,name:unknown,args:unknown) {
    if(!Number.isSafeInteger(index) || index<0) throw new Error('Invalid function call index');
    const call=this.pending.get(index) ?? {call_id:'',name:'',arguments:''};
    for(const [key,value] of [['call_id',id],['name',name],['arguments',args]] as const) {
      if(value===undefined || value===null) continue;
      if(typeof value!=='string') throw new Error('Invalid function call fragment');
      call[key]+=value;
    }
    this.pending.set(index,call);
  }
  has(index:number) { return this.pending.has(index); }
  get size() { return this.pending.size; }
  finish(index:number,emptyObject=false):ModelEvent {
    const call=this.pending.get(index);
    if(!call?.call_id || !this.names.has(call.name)) throw new Error('Invalid or undeclared function call');
    if(emptyObject && !call.arguments) call.arguments='{}';
    const args=JSON.parse(call.arguments);
    if(!args || typeof args!=='object' || Array.isArray(args)) throw new Error('Invalid function arguments');
    this.pending.delete(index);
    return {call};
  }
  finishChat() { return [...this.pending.keys()].sort((a,b)=>a-b).map(i=>this.finish(i)); }
}
