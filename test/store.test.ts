import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test, type TestContext} from 'node:test';
import {RunStore} from '../src/run-store.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'takuto-store-'));
  const connections: {close(): void}[] = [];
  t.after(() => { for (const db of connections.reverse()) db.close(); rmSync(directory, {recursive: true, force: true}); });
  const open = () => { const store = new RunStore(directory); connections.push(store); return store; };
  const store = open();
  const sql = new DatabaseSync(join(directory, 'takuto.sqlite'));
  connections.push(sql);
  return {store, sql, open};
}

function queueFixture(t: TestContext) {
  const fixtureData = fixture(t);
  const {store} = fixtureData;
  const run = store.start('run', '{}')!.snapshot.id;
  assert.ok(store.tasks, 'the runtime must have a durable queue for explicit tasks');
  t.mock.timers.enable({apis: ['Date'], now: 1000});
  return {...fixtureData, run, queue: store.tasks};
}

test('a rejected acceptance event leaves no reserved key on the WAL volume', t => {
  const {store, sql} = fixture(t);
  assert.equal(sql.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  sql.exec("CREATE TRIGGER reject_event BEFORE INSERT ON run_events BEGIN SELECT RAISE(ABORT, 'event unavailable'); END");
  assert.throws(() => store.start('retry', '{}'), /event unavailable/);
  sql.exec('DROP TRIGGER reject_event');
  assert.equal(store.start('retry', '{}')?.created, true);
});

test('a run only has queue work when the runtime explicitly enqueues a step', t => {
  const {run, queue} = queueFixture(t);
  assert.equal(queue.claim('worker', 10), undefined);
  const id = queue.enqueue(run, {step: 'example'}, 2);
  assert.deepEqual(queue.claim('worker', 10), {taskId: id, runId: run, payload: {step: 'example'}, attempt: 1, expiresAt: 1010});
});

test('another connection can reclaim a silent worker’s task at expiry but not before', t => {
  const {run, queue, open} = queueFixture(t);
  const id = queue.enqueue(run, 'step', 2);
  queue.claim('first', 10);
  const other = open().tasks;
  t.mock.timers.tick(9);
  assert.equal(other.claim('second', 20), undefined);
  t.mock.timers.tick(1);
  assert.equal(other.claim('second', 20)?.attempt, 2);
  assert.deepEqual(other.history(id).map(e => [e.status, e.worker, e.attempt]), [
    ['queued', null, 0], ['leased', 'first', 1], ['queued', null, 1], ['leased', 'second', 2],
  ]);
});

test('expired and superseded completions cannot overwrite the winning result', t => {
  const {run, queue, open} = queueFixture(t);
  const id = queue.enqueue(run, null, 2);
  queue.claim('worker', 10);
  t.mock.timers.tick(10);
  assert.equal(queue.complete(id, 1, 'expired'), false);
  const other = open().tasks;
  other.claim('replacement', 5);
  assert.equal(queue.complete(id, 1, 'late'), false);
  assert.equal(other.complete(id, 2, {answer: 42}), true);
  assert.equal(queue.complete(id, 1, 'late again'), false);
  assert.equal(queue.complete(id, 2, 'duplicate'), false);
  assert.deepEqual(open().tasks.history(id).at(-1)?.result, {answer: 42});
});

test('expiry of the final lease exhausts a task without blocking the next one', t => {
  const {run, queue} = queueFixture(t);
  const id = queue.enqueue(run, 1, 1);
  queue.claim('silent', 3);
  const next = queue.enqueue(run, 2, 1);
  t.mock.timers.tick(3);
  assert.equal(queue.claim('available', 5)?.taskId, next);
  assert.equal(queue.history(id).at(-1)?.status, 'exhausted');
  assert.equal(queue.claim('another', 5), undefined);
});

test('failure to journal a completion leaves the current lease and result untouched', t => {
  const {run, queue, sql} = queueFixture(t);
  const id = queue.enqueue(run, 'step', 1);
  queue.claim('worker', 10);
  sql.exec("CREATE TRIGGER reject_completion BEFORE INSERT ON task_events WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END");
  assert.throws(() => queue.complete(id, 1, 'lost'), /journal unavailable/);
  assert.equal(queue.history(id).at(-1)?.status, 'leased');
  sql.exec('DROP TRIGGER reject_completion');
  assert.equal(queue.complete(id, 1, 'confirmed'), true);
});

test('cancelling a run fences active leases and removes its waiting work', t => {
  const {run, store, queue} = queueFixture(t);
  const active = queue.enqueue(run, 1, 1);
  const waiting = queue.enqueue(run, 2, 1);
  queue.claim('worker', 10);
  store.cancel(run);
  assert.equal(queue.claim('other', 10), undefined);
  assert.equal(queue.complete(active, 1, 'late'), false);
  for (const id of [active, waiting]) assert.equal(queue.history(id).at(-1)?.status, 'cancelled');
  assert.throws(() => queue.enqueue(run, 3, 1));
});

test('invalid attempt limits and lease durations do not consume queue work', t => {
  const {run, queue} = queueFixture(t);
  for (const n of [0, -1, 1.5, Infinity]) assert.throws(() => queue.enqueue(run, null, n), RangeError);
  const id = queue.enqueue(run, 'step', 1);
  for (const n of [0, -1, 1.5, Number.MAX_SAFE_INTEGER]) assert.throws(() => queue.claim('worker', n), RangeError);
  assert.equal(queue.claim('worker', 1)?.taskId, id);
});
