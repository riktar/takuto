import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {coordinationSchema, RunCoordinator} from './run-coordinator.js';
import {queueSchema, TaskQueue} from './task-queue.js';
import {transaction} from './transaction.js';

export type Snapshot = {id: string; status: 'accepted' | 'cancelled' | 'completed' | 'failed'; lastEventId: number};
type ModelKind = 'assistant.delta' | 'run.completed' | 'run.failed';

// Additive schema: old journal rows, per-run IDs and cancellation triggers remain intact.
const generationSchema = `
  CREATE TABLE IF NOT EXISTS active_generations (id TEXT PRIMARY KEY REFERENCES runs(id)) STRICT;
  CREATE TABLE IF NOT EXISTS generation_events (
    id TEXT NOT NULL REFERENCES runs(id), lastEventId INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('assistant.delta','run.completed','run.failed')),
    text TEXT, CHECK((kind='assistant.delta')=(text IS NOT NULL)), PRIMARY KEY(id,lastEventId)
  ) STRICT;
  CREATE VIEW IF NOT EXISTS run_journal AS
    SELECT id,lastEventId,status,'run.' || status AS kind,NULL AS text FROM run_events
    UNION ALL SELECT id,lastEventId,CASE kind WHEN 'assistant.delta' THEN 'accepted' WHEN 'run.completed' THEN 'completed' ELSE 'failed' END,kind,text FROM generation_events;
`;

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
      transaction(this.db, () => this.db.exec(`
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, command TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS run_events (
          id TEXT NOT NULL REFERENCES runs(id), lastEventId INTEGER NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('accepted','cancelled')), PRIMARY KEY(id, lastEventId)
        ) STRICT;
        ${generationSchema}
        ${queueSchema}
        ${coordinationSchema}
      `));
      this.coordination = new RunCoordinator(this.db);
      this.tasks = new TaskQueue(this.db);
    } catch (error) { this.db.close(); throw error; }
  }

  close() { this.db.close(); }

  current(id: string) {
    return this.db.prepare('SELECT id,status,lastEventId FROM run_journal WHERE id=? ORDER BY lastEventId DESC LIMIT 1').get(id) as Snapshot | undefined;
  }

  next(id: string, cursor: number) {
    const row = this.db.prepare('SELECT * FROM run_journal WHERE id=? AND lastEventId=?').get(id, cursor + 1);
    if (!row) return undefined;
    const lastEventId = Number(row.lastEventId);
    const data = row.kind === 'assistant.delta' ? {id,lastEventId,text:row.text} : {id,lastEventId,status:row.status};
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

  private appendModelEvent(id: string, kind: ModelKind, text: string | null) {
    if (!this.db.prepare('SELECT 1 FROM active_generations WHERE id=?').get(id)) return false;
    const cursor = this.current(id)!.lastEventId + 1;
    this.db.prepare('INSERT INTO generation_events VALUES(?,?,?,?)').run(id,cursor,kind,text);
    if (kind !== 'assistant.delta') this.db.prepare('DELETE FROM active_generations WHERE id=?').run(id);
    return true;
  }

  delta(id: string, text: string) { return transaction(this.db, () => this.appendModelEvent(id,'assistant.delta',text)); }
  finish(id: string, outcome: 'completed' | 'failed') { return transaction(this.db, () => this.appendModelEvent(id,`run.${outcome}`,null)); }

  /** Called by the single HTTP owner at startup, never by clients or queue connections. */
  failInterruptedGenerations() {
    transaction(this.db, () => {
      for (const {id} of this.db.prepare('SELECT id FROM active_generations').all()) this.appendModelEvent(String(id),'run.failed',null);
    });
  }

  cancel(id: string) {
    return transaction(this.db, () => {
      const prior = this.current(id);
      if (prior?.status !== 'accepted') return prior;
      this.db.prepare(`UPDATE attempt_usage SET untilMs=min(untilMs,?) WHERE (taskId,attempt) IN
        (SELECT id,attempt FROM tasks WHERE runId=? AND status='leased')`).run(Date.now(),id);
      this.db.prepare("INSERT INTO run_events VALUES(?,?,'cancelled')").run(id, prior.lastEventId + 1);
      this.db.prepare('DELETE FROM active_generations WHERE id=?').run(id);
      return this.current(id);
    });
  }
}
