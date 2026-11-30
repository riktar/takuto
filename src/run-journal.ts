import type {DatabaseSync} from 'node:sqlite';

const eventsTable = `CREATE TABLE generation_events (
  id TEXT NOT NULL REFERENCES runs(id), lastEventId INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('assistant.delta','run.completed','run.failed','task.progress')),
  text TEXT, taskEvent INTEGER REFERENCES task_events(seq),
  CHECK((kind='assistant.delta')=(text IS NOT NULL)),
  CHECK((kind='task.progress')=(taskEvent IS NOT NULL)), PRIMARY KEY(id,lastEventId)
) STRICT`;

/** Called under the schema writer lock. Never synthesize cursors for historical task rows. */
export function installJournal(db:DatabaseSync) {
  const version=db.prepare('PRAGMA user_version').get()!.user_version;
  if(version===2) return;
  if(version!==0 && version!==1) throw new Error('Unsupported run journal version');
  if(version===0) installVersionOne(db);
  db.exec(`CREATE TABLE generation_usage (id TEXT PRIMARY KEY REFERENCES runs(id),
    report TEXT NOT NULL CHECK(json_valid(report))) STRICT;
    PRAGMA user_version=2;`);
}

function installVersionOne(db:DatabaseSync) {
  const legacy=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='generation_events'").get();
  if(legacy) db.exec(`DROP TRIGGER IF EXISTS settle_delegations; DROP TRIGGER IF EXISTS cancel_coordination;
    DROP VIEW IF EXISTS run_journal;
    ALTER TABLE generation_events RENAME TO previous_generation_events`);
  db.exec(eventsTable);
  if(legacy) db.exec(`INSERT INTO generation_events(id,lastEventId,kind,text)
    SELECT id,lastEventId,kind,text FROM previous_generation_events; DROP TABLE previous_generation_events`);
  db.exec(`
    CREATE VIEW run_journal AS
      SELECT id,lastEventId,status,'run.' || status AS kind,NULL AS text,NULL AS taskEvent FROM run_events
      UNION ALL SELECT id,lastEventId,CASE kind WHEN 'run.completed' THEN 'completed' WHEN 'run.failed' THEN 'failed'
        ELSE 'accepted' END,kind,text,taskEvent FROM generation_events;
    CREATE TABLE generation_outcomes (id TEXT PRIMARY KEY REFERENCES runs(id),
      status TEXT NOT NULL CHECK(status IN ('completed','failed'))) STRICT;
    CREATE VIEW ready_run_outcomes AS
      SELECT r.id,CASE WHEN g.status='failed' OR c.status='failed' THEN 'run.failed' ELSE 'run.completed' END AS kind
      FROM runs r LEFT JOIN generation_outcomes g ON g.id=r.id LEFT JOIN coordinated_runs c ON c.id=r.id
      WHERE (g.id IS NOT NULL OR c.status IN ('succeeded','partial','failed'))
        AND NOT EXISTS (SELECT 1 FROM active_generations WHERE id=r.id)
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE runId=r.id AND status IN ('queued','leased'));
    CREATE TRIGGER publish_task_event AFTER INSERT ON task_events BEGIN
      INSERT INTO generation_events(id,lastEventId,kind,taskEvent)
        SELECT id,lastEventId+1,'task.progress',NEW.seq FROM (
          SELECT id,lastEventId,status FROM run_journal WHERE id=(SELECT runId FROM tasks WHERE id=NEW.taskId)
          ORDER BY lastEventId DESC LIMIT 1
        ) WHERE status='accepted';
    END;
    PRAGMA user_version=1;
  `);
}

// Both callers hold the writer lock. Only a generation or a sealed plan owns a run outcome.
export function appendReadyOutcome(id:'NEW.id'|'?') {
  return `INSERT INTO generation_events(id,lastEventId,kind)
    SELECT r.id,(SELECT lastEventId+1 FROM run_journal WHERE id=r.id ORDER BY lastEventId DESC LIMIT 1),r.kind
    FROM ready_run_outcomes r WHERE r.id=${id}`;
}
