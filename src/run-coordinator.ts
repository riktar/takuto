import type {DatabaseSync} from 'node:sqlite';
import type {ModelRequest} from './model.js';
import type {Json} from './task-queue.js';
import {transaction} from './transaction.js';

export interface RunLimits {maxDepth:number; parallelism:number; timeoutMs:number; maxOutputTokens:number}
export type Delegation = {objective:string} & (
  {children:readonly Delegation[]} | {input:string; maxOutputTokens:number} | {tool:string; args:Json}
);
interface Enqueue {
  enqueueModel(request:ModelRequest):string;
  enqueue(tool:string,args:Json):string;
}
export interface CoordinatedResult {
  status:'succeeded'|'partial'|'failed'|'cancelled';
  reason:'deadline'|null;
  children:{taskId:string; objective:string; status:'succeeded'|'failed'|'cancelled'|'needs_review'; attempt:number; result:Json}[];
}

// The last child transition, aggregate outcome and public terminal event share the
// executor's transaction. Cancellation already owns its public event and must win.
export const coordinationSchema=`
  CREATE TABLE IF NOT EXISTS coordinated_runs (
    id TEXT PRIMARY KEY REFERENCES runs(id), parallelism INTEGER NOT NULL, deadline INTEGER NOT NULL,
    status TEXT, reason TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS coordination_deadline ON coordinated_runs(deadline) WHERE status IS NULL;
  CREATE TABLE IF NOT EXISTS delegated_tasks (taskId TEXT PRIMARY KEY REFERENCES tasks(id), objective TEXT NOT NULL) STRICT;
  CREATE VIEW IF NOT EXISTS delegated_outcomes AS
    SELECT t.runId,t.id AS taskId,t.rowid AS position,c.objective,t.attempt,t.result,
      CASE WHEN t.status IN ('exhausted','cancelled') AND d.retry='never' THEN 'needs_review'
        WHEN t.status='completed' THEN CASE WHEN json_type(t.result,'$.error') IS NOT NULL
          OR coalesce(json_extract(t.result,'$.exitCode'),0)<>0 THEN 'failed' ELSE 'succeeded' END
        WHEN t.status='exhausted' THEN 'failed' ELSE t.status END AS status
    FROM tasks t JOIN delegated_tasks c ON t.id=c.taskId
    LEFT JOIN tool_dispatches d ON d.taskId=t.id AND d.attempt=t.attempt;
  CREATE TRIGGER IF NOT EXISTS sealed_delegations BEFORE INSERT ON tasks
    WHEN EXISTS (SELECT 1 FROM coordinated_runs WHERE id=NEW.runId)
    BEGIN SELECT raise(ABORT,'Delegation plan is sealed'); END;
  CREATE TRIGGER IF NOT EXISTS cancel_coordination AFTER INSERT ON run_events WHEN NEW.status='cancelled'
    BEGIN UPDATE coordinated_runs SET status='cancelled' WHERE id=NEW.id; END;
  CREATE TRIGGER IF NOT EXISTS settle_delegations AFTER UPDATE OF status ON tasks
    WHEN NEW.status NOT IN ('leased','queued') AND EXISTS (SELECT 1 FROM coordinated_runs WHERE id=NEW.runId AND status IS NULL)
      AND NOT EXISTS (SELECT 1 FROM run_events WHERE id=NEW.runId AND status='cancelled')
      AND NOT EXISTS (SELECT 1 FROM tasks WHERE runId=NEW.runId AND status IN ('leased','queued'))
    BEGIN
      UPDATE coordinated_runs SET status=(SELECT CASE sum(status='succeeded') WHEN 0 THEN 'failed'
        WHEN count(*) THEN 'succeeded' ELSE 'partial' END FROM delegated_outcomes WHERE runId=NEW.runId) WHERE id=NEW.runId;
      INSERT INTO generation_events(id,lastEventId,kind,text)
        SELECT id,(SELECT max(lastEventId)+1 FROM run_journal WHERE id=NEW.runId),
          CASE status WHEN 'failed' THEN 'run.failed' ELSE 'run.completed' END,NULL FROM coordinated_runs WHERE id=NEW.runId;
    END;
`;

/** Inside the claim transaction, fence expired runs before processing ordinary lease loss. */
export function expireCoordinations(db:DatabaseSync,now:number) {
  const expired=db.prepare("UPDATE coordinated_runs SET reason='deadline' WHERE status IS NULL AND deadline<=? RETURNING id").all(now);
  for(const {id} of expired) db.prepare("UPDATE tasks SET status='cancelled',expiresAt=NULL WHERE runId=? AND status IN ('leased','queued')").run(id);
}

function integer(n:number,min:number,label:string) {
  if(!Number.isSafeInteger(n)||n<min) throw new RangeError(`Invalid ${label}`);
}
export class RunCoordinator {
  constructor(private readonly db:DatabaseSync) {}

  submit(id:string,limits:RunLimits,children:readonly Delegation[],queue:Enqueue) {
    const {parallelism,timeoutMs,maxDepth,maxOutputTokens}=limits;
    integer(parallelism,1,'parallelism');integer(timeoutMs,1,'timeout');integer(maxDepth,1,'depth');integer(maxOutputTokens,0,'token budget');
    transaction(this.db,()=>{
      const deadline=Date.now()+timeoutMs;integer(deadline,1,'deadline');
      if(this.db.prepare('SELECT 1 FROM tasks WHERE runId=? UNION ALL SELECT 1 FROM active_generations WHERE id=? LIMIT 1').get(id,id)) throw new Error('Coordination requires an unused run');
      let remaining=maxOutputTokens;
      const label=this.db.prepare('INSERT INTO delegated_tasks(taskId,objective) VALUES(?,?)');
      function delegate(nodes:readonly Delegation[],depth:number) {
        if(depth>maxDepth) throw new RangeError('Delegation depth exceeded');
        if(!Array.isArray(nodes)||!nodes.length) throw new Error('Expected at least one child');
        for(const child of nodes as readonly Delegation[]) {
          if(typeof child.objective!=='string'||!child.objective.trim()) throw new Error('Expected a child objective');
          if('children' in child) {delegate(child.children,depth+1);continue;}
          let task:string;
          if('tool' in child) task=queue.enqueue(child.tool,child.args);
          else {
            const tokens=child.maxOutputTokens;integer(tokens,1,'child token budget');
            if(tokens>remaining) throw new RangeError('Run output token budget exceeded');
            remaining-=tokens;
            task=queue.enqueueModel({messages:[{role:'system',text:child.objective},{role:'user',text:child.input}],maxOutputTokens:tokens});
          }
          label.run(task,child.objective);
        }
      }
      delegate(children,1);
      this.db.prepare('INSERT INTO coordinated_runs(id,parallelism,deadline) VALUES(?,?,?)').run(id,parallelism,deadline);
    });
  }

  result(id:string):CoordinatedResult|undefined {
    const run=this.db.prepare('SELECT status,reason FROM coordinated_runs WHERE id=? AND status IS NOT NULL').get(id);
    if(!run) return undefined;
    // Once a terminal state is visible, the sealed task rows are immutable.
    const rows=this.db.prepare('SELECT taskId,objective,status,attempt,result FROM delegated_outcomes WHERE runId=? ORDER BY position').all(id);
    return {...run,children:rows.map(row=>({...row,result:row.result===null?null:JSON.parse(String(row.result))}))} as CoordinatedResult;
  }
}
