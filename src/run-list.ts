import type {DatabaseSync} from 'node:sqlite';
import type {Snapshot} from './run-store.js';

/** Install once under the schema writer lock. Legacy runs were inserted in acceptance order. */
export function installRunOrder(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='run_order'").get()) return;
  db.exec(`CREATE TABLE run_order(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE REFERENCES runs(id)) STRICT;
    INSERT INTO run_order(id) SELECT id FROM runs ORDER BY rowid;
    CREATE TRIGGER order_accepted_run AFTER INSERT ON runs BEGIN INSERT INTO run_order(id) VALUES(NEW.id); END;`);
}

export function listRuns(db: DatabaseSync, cursor: string | undefined, status: string | undefined, limit: number) {
  // Resolve only inside this workspace. Positions are immutable and runs are never deleted.
  const after = cursor === undefined ? 0 : db.prepare('SELECT seq FROM run_order WHERE id=?').get(cursor)?.seq;
  if (after === undefined) return undefined;
  const latest = 'FROM run_journal WHERE id=r.id ORDER BY lastEventId DESC LIMIT 1';
  const runs = db.prepare(`SELECT r.id, (SELECT status ${latest}) AS status,
      (SELECT lastEventId ${latest}) AS lastEventId FROM run_order r
    WHERE r.seq > ? AND (? IS NULL OR status = ?) ORDER BY r.seq LIMIT ?`)
    .all(after, status ?? null, status ?? null, limit) as Snapshot[];
  return {runs, nextCursor: runs.at(-1)?.id ?? null};
}
