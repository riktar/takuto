import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventSourceParserStream} from 'eventsource-parser/stream';
import {clientFetch as fetch, volume} from './reference-process.js';

test('acknowledged run, key and ordered journal survive an abrupt server restart', {timeout: 30_000}, async t => {
  const disk = await volume(t);
  const original = await disk.start();
  const start = (api: string) => fetch(`${api}/runs`, {method: 'POST', headers: {'Idempotency-Key': 'restart', 'Content-Type': 'application/json'}, body: '{}'});
  const created = await start(original.api);
  assert.equal(created.status, 201);
  const accepted = await created.json();
  const cancel = await fetch(`${original.api}/runs/${accepted.id}/cancel`, {method: 'POST'});
  assert.equal(cancel.status, 200);
  const cancelled = await cancel.json();
  await original.stop();
  const recovered = await disk.start();
  const url = `${recovered.api}/runs/${accepted.id}`;
  const snapshot = await fetch(url);
  assert.equal(snapshot.status, 200, 'the acknowledged run must exist after restart');
  assert.deepEqual(await snapshot.json(), cancelled);
  const retry = await start(recovered.api);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), cancelled);
  for (const cursor of [0, 1]) {
    const response = await fetch(`${url}/events`, {headers: {'Last-Event-ID': String(cursor)}});
    const events = response.body!.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
    for (const expected of [accepted, cancelled].slice(cursor)) {
      const {value} = await events.read();
      assert.equal(value?.id, String(expected.lastEventId));
      assert.equal(value.event, `run.${expected.status}`);
      assert.deepEqual(JSON.parse(value.data), expected);
    }
    assert.equal((await events.read()).done, true);
  }
});
