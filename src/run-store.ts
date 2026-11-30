import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {coordinationSchema, RunCoordinator} from './run-coordinator.js';
import {appendReadyOutcome, installJournal} from './run-journal.js';
import {installRunOrder, listRuns} from './run-list.js';
import {queueSchema, TaskQueue} from './task-queue.js';
import {transaction} from './transaction.js';

export type Snapshot = {id: string; status: 'accepted' | 'cancelled' | 'completed' | 'failed'; lastEventId: number};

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
        installJournal(this.db);
        installRunOrder(this.db);
        this.db.exec(coordinationSchema);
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

  start(key: string, commandText: string, isNewGeneration?: () => boolean) {
    return transaction(this.db, () => {
      const prior = this.db.prepare('SELECT id, command FROM runs WHERE key=?').get(key);
      if (prior) {
        if (!isDeepStrictEqual(JSON.parse(String(prior.command)), JSON.parse(commandText))) return undefined;
        return {created: false, snapshot: this.current(String(prior.id))!};
      }
      const generation = isNewGeneration?.();
      const id = randomUUID();
      this.db.prepare('INSERT INTO runs(id,key,command) VALUES(?,?,?)').run(id, key, commandText);
      this.db.prepare("INSERT INTO run_events VALUES(?,1,'accepted')").run(id);
      if (generation) this.db.prepare('INSERT INTO active_generations VALUES(?)').run(id);
      return {created: true, snapshot: this.current(id)!};
    });
  }

  delta(id: string, text: string) {
    return transaction(this.db, () => {
      if (!this.db.prepare('SELECT 1 FROM active_generations WHERE id=?').get(id)) return false;
      this.db.prepare("INSERT INTO generation_events(id,lastEventId,kind,text) VALUES(?,?,'assistant.delta',?)").run(id,this.current(id)!.lastEventId+1,text);
      return true;
    });
  }

  private finishGeneration(id: string, outcome: 'completed' | 'failed') {
    if (!this.db.prepare('DELETE FROM active_generations WHERE id=?').run(id).changes) return false;
    this.db.prepare('INSERT INTO generation_outcomes VALUES(?,?)').run(id,outcome);
    this.db.prepare(appendReadyOutcome('?')).run(id);
    return true;
  }

  finish(id: string, outcome: 'completed' | 'failed') { return transaction(this.db, () => this.finishGeneration(id,outcome)); }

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
