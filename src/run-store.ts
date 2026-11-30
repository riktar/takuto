import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {coordinationSchema, RunCoordinator} from './run-coordinator.js';
import {appendReadyOutcome, installJournal} from './run-journal.js';
import {installRunOrder, listRuns} from './run-list.js';
import {installSessions, InvalidTurn, MissingResponseAgent, parseTurn, readSession, SessionBusy, UnknownSession, type Turn} from './session-turn.js';
import type {FunctionCall, ModelRequest, Usage} from './model.js';
import {queueSchema, TaskQueue} from './task-queue.js';
import {transaction} from './transaction.js';

export type Snapshot = {id: string; status: 'accepted' | 'cancelled' | 'completed' | 'failed'; lastEventId: number};
type Admission = {created:boolean; snapshot:Snapshot & {sessionId?:string}};

export type ResponseTurn = {
  body: object; text:string; toolInput?:ModelRequest['messages']; model:string; previousId?:string; agentId?:string;
};
type PrepareSession = (agentId:string,history:ModelRequest['messages'])=>void;
// Legacy responses have no session_turns row. Never infer a conversation from an old request.
const responseMetadata = `SELECT i.id,i.model,i.created_at,t.sessionId,
  CASE WHEN t.runId IS NOT NULL THEN json_extract(r.command,'$.body.previous_response_id') END AS previousId
  FROM response_info i JOIN runs r ON r.id=i.id LEFT JOIN session_turns t ON t.runId=i.id`;

export class RunStore {
  private readonly db: DatabaseSync;
  readonly tasks: TaskQueue;
  readonly coordination: RunCoordinator;

  constructor(directory: string) {
    mkdirSync(directory, {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(join(directory, 'takuto.sqlite'));
    try {
      this.db.exec('PRAGMA busy_timeout=5000');
      if (this.db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Error('Storage must support SQLite WAL');
      this.db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
      transaction(this.db, () => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, command TEXT NOT NULL) STRICT;
          CREATE TABLE IF NOT EXISTS run_events (
            id TEXT NOT NULL REFERENCES runs(id), lastEventId INTEGER NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('accepted','cancelled')), PRIMARY KEY(id, lastEventId)
          ) STRICT;
          CREATE TABLE IF NOT EXISTS active_generations (id TEXT PRIMARY KEY REFERENCES runs(id)) STRICT;
          ${queueSchema}
        `);
        this.db.exec(`CREATE TABLE IF NOT EXISTS response_info (
          id TEXT PRIMARY KEY REFERENCES runs(id), model TEXT NOT NULL, created_at INTEGER NOT NULL
        ) STRICT`);
        this.db.exec('CREATE TABLE IF NOT EXISTS response_calls(id TEXT PRIMARY KEY REFERENCES response_info(id), calls TEXT NOT NULL CHECK(json_valid(calls))) STRICT');
        installJournal(this.db);
        installRunOrder(this.db);
        this.db.exec(coordinationSchema);
        installSessions(this.db);
      });
      this.coordination = new RunCoordinator(this.db);
      this.tasks = new TaskQueue(this.db);
    } catch (error) { this.db.close(); throw error; }
  }

  close() { this.db.close(); }

  list(cursor: string | undefined, status: string | undefined, limit: number) {
    return listRuns(this.db, cursor, status, limit);
  }

  current(id: string) {
    return this.db.prepare('SELECT id,status,lastEventId FROM run_journal WHERE id=? ORDER BY lastEventId DESC LIMIT 1').get(id) as Snapshot | undefined;
  }

  next(id: string, cursor: number) {
    const row = this.db.prepare('SELECT * FROM run_journal WHERE id=? AND lastEventId=?').get(id, cursor + 1);
    if (!row) return undefined;
    const lastEventId = Number(row.lastEventId);
    let data;
    if (row.kind === 'task.progress') {
      data={id,lastEventId,task:this.tasks.eventSummary(Number(row.taskEvent))};
    } else if (row.kind === 'assistant.delta') data={id,lastEventId,text:row.text};
    else data={id,lastEventId,status:row.status};
    return {lastEventId, kind:String(row.kind), data, terminal:row.status !== 'accepted'};
  }

  private prior(scope:string,key:string) {
    return this.db.prepare(`SELECT r.id,r.command,t.sessionId FROM run_keys k JOIN runs r ON r.id=k.runId
      LEFT JOIN session_turns t ON t.runId=r.id WHERE k.scope=? AND k.key=?`).get(scope,key);
  }

  private recover(prior:NonNullable<ReturnType<RunStore['prior']>>,command:unknown):Admission|undefined {
    if (!isDeepStrictEqual(JSON.parse(String(prior.command)),command)) return undefined;
    const snapshot=this.current(String(prior.id))!;
    return {created:false,snapshot:prior.sessionId ? {...snapshot,sessionId:String(prior.sessionId)} : snapshot};
  }

  /** Called under the writer lock. The old unique key column is now only a storage identifier. */
  private accept(scope:string,key:string,commandText:string,generation:boolean) {
    const id = randomUUID();
    let storageKey:string=id;
    while (this.db.prepare('SELECT 1 FROM runs WHERE key=?').get(storageKey)) storageKey=randomUUID();
    this.db.prepare('INSERT INTO runs(id,key,command) VALUES(?,?,?)').run(id,storageKey,commandText);
    this.db.prepare('INSERT INTO run_keys VALUES(?,?,?)').run(scope,key,id);
    this.db.prepare("INSERT INTO run_events VALUES(?,1,'accepted')").run(id);
    if (generation) this.db.prepare('INSERT INTO active_generations VALUES(?)').run(id);
    return this.current(id)!;
  }

  start(key: string, commandText: string, isNewGeneration?: () => boolean) {
    return transaction(this.db, () => {
      const prior=this.prior('',key);
      if (prior) {
        if (this.responseInfo(String(prior.id))) return undefined;
        return this.recover(prior,JSON.parse(commandText));
      }
      const snapshot = this.accept('',key,commandText,isNewGeneration?.() ?? false);
      return {created:true,snapshot};
    });
  }

  responseInfo(id: string) {
    const row = this.db.prepare(`SELECT * FROM (${responseMetadata}) WHERE id=?`).get(id);
    return row && {model:String(row.model),created_at:Number(row.created_at),sessionId:row.sessionId as string|null,previousId:row.previousId as string|null};
  }

  response(id: string) {
    // One SQLite snapshot for state, text and usage. JSON quoting preserves embedded NULs across the driver boundary.
    const row = this.db.prepare(`SELECT r.model,r.created_at,r.sessionId,r.previousId,j.status,u.report,f.calls,
      json_quote(coalesce((SELECT group_concat(text,'' ORDER BY lastEventId) FROM generation_events WHERE id=r.id AND kind='assistant.delta'),'')) AS answer
      FROM (${responseMetadata}) r JOIN run_journal j ON j.id=r.id LEFT JOIN generation_usage u ON u.id=r.id LEFT JOIN response_calls f ON f.id=r.id
      WHERE r.id=? ORDER BY j.lastEventId DESC LIMIT 1`).get(id);
    return row && {id,sessionId:row.sessionId as string|null,previousId:row.previousId as string|null,model:String(row.model),created_at:Number(row.created_at),status:row.status as Snapshot['status'],text:JSON.parse(String(row.answer)) as string,
      calls:row.calls && row.status==='completed' ? JSON.parse(String(row.calls)) as FunctionCall[] : [],
      usage:row.report === null ? undefined : JSON.parse(String(row.report)) as Usage};
  }

  session(id:string) { return readSession(this.db,id); }

  startTurn(key:string,command:object,prepare:(turn:Turn,agentId:string,history:ModelRequest['messages'])=>void):Admission|undefined {
    return transaction(this.db,()=>{
      if (!key) throw new InvalidTurn('Idempotency-Key is required');
      const global=this.prior('',key);
      // An old opaque command can have the newly reserved type, even with an invalid shape.
      if (global && !global.sessionId) {
        const legacy=this.recover(global,command);
        if (legacy) return legacy;
      }
      const turn=parseTurn(command);
      const opening=turn.session.mode==='new';
      const sessionId=turn.session.mode==='continue' ? turn.session.sessionId : randomUUID();
      const prior=opening ? global : this.prior(sessionId,key);
      if (prior) return this.recover(prior,command);
      return this.appendTurn(sessionId,turn.session,key,command,opening ? 'both' : 'session',(agentId,history)=>prepare(turn,agentId,history));
    });
  }

  startResponse(key:string,turn:ResponseTurn,prepare:PrepareSession):Admission|undefined {
    return transaction(this.db,()=>{
      // Keep the original body for key comparison and the normalized user text for readSession.
      const command={body:turn.body,text:turn.text,...(turn.toolInput && {toolInput:turn.toolInput})};
      const prior=this.prior('',key);
      if (prior) {
        if (this.responseInfo(String(prior.id))?.model !== turn.model) return undefined;
        return this.recover(prior,prior.sessionId ? command : turn.body);
      }
      let selection:Turn['session'];
      if (turn.previousId !== undefined) {
        const previous=this.responseInfo(turn.previousId);
        if (!previous?.sessionId) throw new UnknownSession('Previous response not found');
        selection={mode:'continue',sessionId:previous.sessionId};
      } else {
        if (!turn.agentId) throw new MissingResponseAgent('No Responses agent configured for this workspace');
        selection={mode:'new',agentId:turn.agentId};
      }
      const sessionId=selection.mode==='new' ? randomUUID() : selection.sessionId;
      const result=this.appendTurn(sessionId,selection,key,command,'workspace',prepare);
      this.db.prepare('INSERT INTO response_info VALUES(?,?,unixepoch())').run(result.snapshot.id,turn.model);
      return result;
    });
  }

  /** Both protocols hold the writer lock through the occupancy check, history read and binding. */
  private appendTurn(sessionId:string,selection:Turn['session'],key:string,command:object,keyScope:'workspace'|'session'|'both',prepare:PrepareSession) {
    if (selection.mode==='new') this.db.prepare('INSERT INTO sessions VALUES(?,?)').run(sessionId,selection.agentId);
    else {
      const last=this.db.prepare('SELECT runId FROM session_turns WHERE sessionId=? ORDER BY position DESC LIMIT 1').get(sessionId);
      if (!last) throw new UnknownSession('Unknown session');
      if (this.current(String(last.runId))!.status==='accepted') throw new SessionBusy('Session already has an active turn');
    }
    const session=this.session(sessionId)!;
    prepare(session.agentId,session.messages);
    const snapshot=this.accept(keyScope==='workspace' ? '' : sessionId,key,JSON.stringify(command),true);
    if (keyScope==='both') this.db.prepare('INSERT INTO run_keys VALUES(?,?,?)').run('',key,snapshot.id);
    this.db.prepare('INSERT INTO session_turns(sessionId,runId) VALUES(?,?)').run(sessionId,snapshot.id);
    return {created:true,snapshot:{...snapshot,sessionId}};
  }

  delta(id: string, text: string) {
    return transaction(this.db, () => {
      if (!this.db.prepare('SELECT 1 FROM active_generations WHERE id=?').get(id)) return false;
      this.db.prepare("INSERT INTO generation_events(id,lastEventId,kind,text) VALUES(?,?,'assistant.delta',?)").run(id,this.current(id)!.lastEventId+1,text);
      return true;
    });
  }

  private finishGeneration(id: string, outcome: 'completed' | 'failed', usage?: Usage) {
    if (!this.db.prepare('DELETE FROM active_generations WHERE id=?').run(id).changes) return false;
    this.db.prepare('INSERT INTO generation_outcomes VALUES(?,?)').run(id,outcome);
    if (usage) this.db.prepare('INSERT INTO generation_usage(id,report) VALUES(?,?)').run(id,JSON.stringify(usage));
    this.db.prepare(appendReadyOutcome('?')).run(id);
    return true;
  }

  finish(id: string, outcome: 'completed' | 'failed', usage?: Usage, calls?:readonly FunctionCall[]) {
    return transaction(this.db,()=>{
      if(!this.finishGeneration(id,outcome,usage)) return false;
      if(calls?.length) this.db.prepare('INSERT INTO response_calls VALUES(?,?)').run(id,JSON.stringify(calls));
      return true;
    });
  }

  /** Called by the single HTTP owner at startup, never by clients or queue connections. */
  failInterruptedGenerations() {
    transaction(this.db, () => {
      for (const {id} of this.db.prepare('SELECT id FROM active_generations').all()) this.finishGeneration(String(id),'failed');
    });
  }

  cancel(id: string) {
    return transaction(this.db, () => {
      const prior = this.current(id);
      if (prior?.status !== 'accepted') return prior;
      this.db.prepare(`UPDATE attempt_usage SET untilMs=min(untilMs,?) WHERE (taskId,attempt) IN
        (SELECT id,attempt FROM tasks WHERE runId=? AND status='leased')`).run(Date.now(),id);
      // Disarm automatic settlement before fencing tasks. Their progress precedes cancellation.
      this.db.prepare('DELETE FROM active_generations WHERE id=?').run(id);
      this.db.prepare('DELETE FROM generation_outcomes WHERE id=?').run(id);
      this.db.prepare("UPDATE coordinated_runs SET status='cancelled' WHERE id=? AND status IS NULL").run(id);
      this.db.prepare("UPDATE tasks SET status='cancelled',expiresAt=NULL WHERE runId=? AND status IN ('queued','leased')").run(id);
      this.db.prepare("INSERT INTO run_events VALUES(?,?,'cancelled')").run(id, this.current(id)!.lastEventId + 1);
      return this.current(id);
    });
  }
}
