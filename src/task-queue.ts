import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Usage} from './model.js';
import {expireCoordinations} from './run-coordinator.js';
import {transaction} from './transaction.js';

export type Json = null | boolean | number | string | Json[] | {[key: string]: Json};
export type RetryPolicy = 'safe' | 'keyed' | 'never';
type Status = 'queued' | 'leased' | 'exhausted' | 'completed' | 'cancelled' | 'needs_review';
type EventRow = {status: Status; attempt: number; worker: string | null; expiresAt: number | null; result: string | null};

const journal = `INSERT INTO task_events(taskId,status,attempt,worker,expiresAt,result)
  VALUES(NEW.id,NEW.status,NEW.attempt,NEW.worker,NEW.expiresAt,NEW.result)`;
export const queueSchema = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), payload TEXT NOT NULL,
    maxAttempts INTEGER NOT NULL CHECK(maxAttempts > 0), attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt BETWEEN 0 AND maxAttempts),
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','leased','completed','exhausted','cancelled')),
    worker TEXT, expiresAt INTEGER, result TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS task_ready ON tasks(status);
  CREATE INDEX IF NOT EXISTS task_deadline ON tasks(expiresAt) WHERE status='leased';
  CREATE INDEX IF NOT EXISTS task_run ON tasks(runId);
  CREATE TABLE IF NOT EXISTS task_events (
    seq INTEGER PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), status TEXT NOT NULL,
    attempt INTEGER NOT NULL, worker TEXT, expiresAt INTEGER, result TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS task_history ON task_events(taskId,seq);
  CREATE TABLE IF NOT EXISTS tool_dispatches (
    taskId TEXT NOT NULL REFERENCES tasks(id), attempt INTEGER NOT NULL,
    retry TEXT NOT NULL CHECK(retry IN ('safe','keyed','never')), PRIMARY KEY(taskId,attempt)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS attempt_usage (
    taskId TEXT NOT NULL REFERENCES tasks(id), attempt INTEGER NOT NULL, startedAt INTEGER NOT NULL,
    untilMs INTEGER NOT NULL, modelUsage TEXT, PRIMARY KEY(taskId,attempt)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS task_enqueued AFTER INSERT ON tasks BEGIN ${journal}; END;
  CREATE TRIGGER IF NOT EXISTS task_transition AFTER UPDATE ON tasks BEGIN ${journal}; END;
  CREATE TRIGGER IF NOT EXISTS run_cancelled AFTER INSERT ON run_events WHEN NEW.status='cancelled' BEGIN
    UPDATE tasks SET status='cancelled', expiresAt=NULL WHERE runId=NEW.id AND status IN ('queued','leased');
  END;
`;

const unsafeDispatch = `EXISTS (SELECT 1 FROM tool_dispatches d WHERE d.taskId=tasks.id AND d.attempt=tasks.attempt AND d.retry='never')`;
const abandon = `UPDATE tasks SET status=CASE WHEN attempt=maxAttempts OR ${unsafeDispatch} THEN 'exhausted' ELSE 'queued' END, worker=NULL, expiresAt=NULL`;
// The scheduler is stopped; the immutable dispatch record distinguishes an unknown external outcome.
const visibleStatus = `CASE WHEN t.status IN ('exhausted','cancelled') AND d.retry='never' THEN 'needs_review' ELSE t.status END`;
const currentLease = `id=? AND status='leased' AND attempt=? AND expiresAt>?`;

function positiveInteger(n: number) {
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError('Expected a positive safe integer');
}

export class TaskQueue {
  constructor(private readonly db: DatabaseSync) {}

  enqueue(runId: string, payload: Json, maxAttempts: number) {
    positiveInteger(maxAttempts);
    const id = randomUUID();
    const inserted = this.db.prepare(`INSERT INTO tasks(id,runId,payload,maxAttempts)
      SELECT ?,?,?,? WHERE (SELECT status FROM run_journal WHERE id=? ORDER BY lastEventId DESC LIMIT 1)='accepted'`)
      .run(id, runId, JSON.stringify(payload), maxAttempts, runId);
    if (!inserted.changes) throw new Error('Expected an accepted run');
    return id;
  }

  claim(worker: string, leaseMs: number, capacity = Number.MAX_SAFE_INTEGER) {
    positiveInteger(leaseMs);
    positiveInteger(capacity);
    return transaction(this.db, () => {
      const now = Date.now();
      const expiresAt = now + leaseMs;
      positiveInteger(expiresAt);
      expireCoordinations(this.db,now);
      this.db.prepare(`${abandon} WHERE status='leased' AND expiresAt<=?`).run(now);
      const row = this.db.prepare(`UPDATE tasks SET status='leased', attempt=attempt+1, worker=?,
        expiresAt=min(?,coalesce((SELECT deadline FROM coordinated_runs WHERE id=tasks.runId),?))
        WHERE rowid=(SELECT q.rowid FROM tasks q LEFT JOIN coordinated_runs r ON r.id=q.runId WHERE q.status='queued'
          AND (r.id IS NULL OR (SELECT count(*) FROM tasks busy WHERE busy.runId=q.runId AND busy.status='leased')<r.parallelism)
          ORDER BY q.rowid LIMIT 1)
        AND (SELECT count(*) FROM tasks WHERE status='leased') < ?
        RETURNING id,runId,payload,attempt,expiresAt`).get(worker,expiresAt,expiresAt,capacity);
      if (!row) return undefined;
      this.db.prepare('INSERT INTO attempt_usage(taskId,attempt,startedAt,untilMs) VALUES(?,?,?,?)').run(row.id,row.attempt,now,row.expiresAt);
      return {taskId: String(row.id), runId: String(row.runId), payload: JSON.parse(String(row.payload)) as Json, attempt: Number(row.attempt), expiresAt:Number(row.expiresAt)};
    });
  }

  recordModelUsage(id: string, attempt: number, usage: Usage) {
    return this.db.prepare(`UPDATE attempt_usage SET modelUsage=json_patch(coalesce(modelUsage,'{}'),?)
      WHERE taskId=? AND attempt=? AND EXISTS (SELECT 1 FROM tasks WHERE ${currentLease})`)
      .run(JSON.stringify(usage),id,attempt,id,attempt,Date.now()).changes === 1;
  }

  usage(runId: string) {
    return this.db.prepare(`SELECT t.id AS taskId,t.runId,u.attempt,max(0,min(?,u.untilMs)-u.startedAt) AS elapsedMs,u.modelUsage
      FROM tasks t JOIN attempt_usage u ON u.taskId=t.id WHERE t.runId=? ORDER BY t.rowid,u.attempt`).all(Date.now(),runId)
      .map(row=>({taskId:String(row.taskId),runId:String(row.runId),attempt:Number(row.attempt),elapsedMs:Number(row.elapsedMs),
        modelUsage:row.modelUsage===null ? null : JSON.parse(String(row.modelUsage)) as Usage}));
  }

  pendingDispatch(id: string, attempt: number) {
    const row = this.db.prepare(`SELECT runId,payload,expiresAt FROM tasks WHERE ${currentLease}
      AND NOT EXISTS (SELECT 1 FROM tool_dispatches d WHERE d.taskId=tasks.id AND d.attempt=tasks.attempt)`).get(id,attempt,Date.now());
    return row && {runId:String(row.runId), payload:JSON.parse(String(row.payload)) as Json, expiresAt:Number(row.expiresAt)};
  }

  beginDispatch(id: string, attempt: number, retry: RetryPolicy) {
    return transaction(this.db, () => this.db.prepare(`INSERT INTO tool_dispatches(taskId,attempt,retry)
      SELECT id,attempt,? FROM tasks WHERE ${currentLease} ON CONFLICT(taskId,attempt) DO NOTHING`)
      .run(retry,id,attempt,Date.now()).changes === 1);
  }

  private finishAttempt(id: string, attempt: number, transition: (now:number)=>boolean) {
    return transaction(this.db,()=>{
      const now=Date.now();
      if (!transition(now)) return false;
      this.db.prepare('UPDATE attempt_usage SET untilMs=? WHERE taskId=? AND attempt=?').run(now,id,attempt);
      return true;
    });
  }

  rejectBeforeDispatch(id: string, attempt: number, error: string) {
    return this.finishAttempt(id,attempt,now => {
      if (!this.pendingDispatch(id, attempt)) return false;
      return this.db.prepare(`UPDATE tasks SET status='completed', result=?, expiresAt=NULL WHERE ${currentLease}`)
        .run(JSON.stringify({error}), id, attempt, now).changes === 1;
    });
  }

  uncertain(id: string, attempt: number) {
    return this.finishAttempt(id,attempt,now => this.db.prepare(`${abandon} WHERE ${currentLease}`).run(id,attempt,now).changes === 1);
  }

  complete(taskId: string, attempt: number, result: Json) {
    const encoded = JSON.stringify(result);
    return this.finishAttempt(taskId,attempt,now => this.db.prepare(`UPDATE tasks SET status='completed', result=?, expiresAt=NULL
      WHERE ${currentLease}`).run(encoded, taskId, attempt, now).changes === 1);
  }

  summaries(runId: string) {
    return this.db.prepare(`SELECT t.id, ${visibleStatus} AS status, t.attempt FROM tasks t
      LEFT JOIN tool_dispatches d ON d.taskId=t.id AND d.attempt=t.attempt WHERE t.runId=? ORDER BY t.rowid`).all(runId);
  }

  /** Replay the immutable transition, not the current task or its private result. */
  eventSummary(seq: number) {
    const row = this.db.prepare(`SELECT t.taskId AS id, ${visibleStatus} AS status,t.attempt FROM task_events t
      LEFT JOIN tool_dispatches d ON d.taskId=t.taskId AND d.attempt=t.attempt WHERE t.seq=?`).get(seq)!;
    return {id:String(row.id), status:String(row.status), attempt:Number(row.attempt)};
  }

  history(taskId: string) {
    const rows = this.db.prepare(`SELECT ${visibleStatus} AS status,t.attempt,t.worker,t.expiresAt,t.result FROM task_events t
      LEFT JOIN tool_dispatches d ON d.taskId=t.taskId AND d.attempt=t.attempt WHERE t.taskId=? ORDER BY t.seq`).all(taskId) as EventRow[];
    return rows.map(row => ({...row, result: row.result === null ? null : JSON.parse(row.result) as Json}));
  }
}
