import {Ajv} from 'ajv';
import type {DatabaseSync} from 'node:sqlite';
import type {FunctionCall, ModelMessage, ModelRequest} from './model.js';

export interface Turn {
  type: 'turn';
  session: {mode:'new'; agentId:string} | {mode:'continue'; sessionId:string};
  text: string;
  maxOutputTokens: number;
}
export type ResolveAgent = (agentId:string) => {systemPrompt?:string; memoryContext?:string};
export class InvalidTurn extends Error {}
export class SessionBusy extends Error {}
export class UnknownSession extends Error {}
export class MissingResponseAgent extends Error {}

const validate = new Ajv({ownProperties:true}).compile<Turn>({
  type:'object', additionalProperties:false, required:['type','session','text','maxOutputTokens'], properties:{
    type:{const:'turn'}, text:{type:'string'}, maxOutputTokens:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER},
    session:{oneOf:[['new','agentId'],['continue','sessionId']].map(([mode,id])=>({
      type:'object',additionalProperties:false,required:['mode',id],properties:{mode:{const:mode},[id]:{type:'string',minLength:1}},
    }))},
  },
});
export function parseTurn(command:object) {
  if (!validate(command)) throw new InvalidTurn('Invalid turn command');
  return command;
}

export function installSessions(db:DatabaseSync) {
  // Preserve arbitrary legacy keys without imposing an encoding on caller-supplied keys.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='run_keys'").get()) {
    db.exec(`CREATE TABLE run_keys(scope TEXT NOT NULL, key TEXT NOT NULL, runId TEXT NOT NULL REFERENCES runs(id), PRIMARY KEY(scope,key)) STRICT;
      INSERT INTO run_keys SELECT '',key,id FROM runs;`);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, agentId TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS session_turns(position INTEGER PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id),runId TEXT NOT NULL UNIQUE REFERENCES runs(id)) STRICT;
    CREATE INDEX IF NOT EXISTS session_turn_order ON session_turns(sessionId,position);`);
}

/** A completed journal entry makes both messages visible at once, including when a worker settles the run. */
export function readSession(db:DatabaseSync,id:string) {
  const session=db.prepare('SELECT agentId FROM sessions WHERE id=?').get(id);
  if (!session) return undefined;
  const rows=db.prepare(`SELECT r.command, f.calls, json_quote(coalesce((SELECT group_concat(text,'' ORDER BY lastEventId)
      FROM generation_events WHERE id=r.id AND kind='assistant.delta'),'')) AS answer
    FROM session_turns t JOIN runs r ON r.id=t.runId
    LEFT JOIN response_calls f ON f.id=r.id
    WHERE t.sessionId=? AND EXISTS(SELECT 1 FROM generation_events WHERE id=r.id AND kind='run.completed')
    ORDER BY t.position`).all(id);
  const messages:ModelRequest['messages']=rows.flatMap(row=>{
    const command=JSON.parse(String(row.command));
    const input:ModelMessage[]=command.toolInput ?? [{role:'user',text:command.text}];
    const calls=row.calls ? JSON.parse(String(row.calls)) as FunctionCall[] : undefined;
    return [...input,{role:'assistant' as const,text:JSON.parse(String(row.answer)) as string,...(calls && {calls})}];
  });
  return {id,agentId:String(session.agentId),messages};
}

export function modelTurn(input:ModelRequest, history:ModelRequest['messages'], context:ReturnType<ResolveAgent>):ModelRequest {
  const instructions=[context.systemPrompt,context.memoryContext]
    .filter((text):text is string=>text!==undefined)
    .map(text=>({role:'system' as const,text}));
  const firstMessage=input.messages.findIndex(m=>m.role!=='system');
  const split=firstMessage<0 ? input.messages.length : firstMessage;
  const messages=[...instructions,...input.messages.slice(0,split),...history,...input.messages.slice(split)];
  // Request-local instructions can change every turn; do not mark them as stable.
  const stable=instructions.length+(split===0 ? history.length : 0);
  return {messages,maxOutputTokens:input.maxOutputTokens,...(input.tools && {tools:input.tools}),...(stable ? {cacheThrough:stable-1} : {})};
}
