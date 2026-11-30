import assert from 'node:assert/strict';
import {clientFetch as fetch, volume} from './reference-process.js';
import {test} from 'node:test';
import {EventSourceParserStream} from 'eventsource-parser/stream';

const snapshot = (id: string, status: string, lastEventId: number) => ({id, status, lastEventId});
const event = (id: string, status: string, n: number) => ({id: String(n), event: `run.${status}`, data: snapshot(id, status, n)});
function reader(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'text/event-stream');
  return response.body!.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({onError: 'terminate'})).getReader();
}
async function nextEvent(stream: ReturnType<typeof reader>) {
  const {value, done} = await stream.read();
  return done ? null : {id: value.id, event: value.event, data: JSON.parse(value.data)};
}

// Exercise the command as an independent HTTP client, not the server modules.
test('the reference command exposes the v1 runs contract on loopback', {timeout: 30_000}, async t => {
  const disk = await volume(t);
  const {api} = await disk.start();
  const runs = `${api}/runs`;
  const start = (key: string, body = '{"task":"example","options":{}}') => fetch(runs, {
    method: 'POST', headers: {'Idempotency-Key': key, 'Content-Type': 'application/json'}, body,
  });
  const cancel = (url: string) => fetch(`${url}/cancel`, {method: 'POST'});

  await t.test('concurrent retries return one run even when object keys are reordered', async () => {
    const responses = await Promise.all([start('retry'), start('retry', '{"options":{}, "task":"example"}')]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 201]);
    const [a, b] = await Promise.all(responses.map(r => r.json()));
    assert.deepEqual(a, b);
    assert.equal(typeof a.id, 'string');
    assert.deepEqual(a, snapshot(a.id, 'accepted', 1));
    assert.equal(responses.find(r => r.status === 201)?.headers.get('location'), `/v1/runs/${a.id}`);
    assert.deepEqual(await (await start('retry')).json(), a);
    assert.notEqual((await (await start('independent')).json()).id, a.id);
    assert.equal((await start('retry', '{}')).status, 409);
  });

  await t.test('a retry recovers the original run without needing the first response body', async () => {
    const first = await start('lost');
    const location = first.headers.get('location');
    await first.body!.cancel();
    const retry = await start('lost');
    assert.equal(retry.status, 200);
    assert.equal(location, `/v1/runs/${(await retry.json()).id}`);
  });

  await t.test('disconnecting leaves the run intact and replay starts strictly after the last seen event', async () => {
    const {id} = await (await start('reconnect')).json();
    const url = `${runs}/${id}`;
    const stop = new AbortController();
    const stream = reader(await fetch(`${url}/events`, {signal: stop.signal}));
    assert.deepEqual(await nextEvent(stream), event(id, 'accepted', 1));
    stop.abort();
    assert.deepEqual(await (await fetch(url)).json(), snapshot(id, 'accepted', 1));
    assert.deepEqual(await (await cancel(url)).json(), snapshot(id, 'cancelled', 2));
    assert.deepEqual(await (await cancel(url)).json(), snapshot(id, 'cancelled', 2));
    assert.deepEqual(await (await start('reconnect')).json(), snapshot(id, 'cancelled', 2));
    const resume = (cursor: string) => fetch(`${url}/events`, {headers: {'Last-Event-ID': cursor}});
    const tail = reader(await resume('1'));
    assert.deepEqual(await nextEvent(tail), event(id, 'cancelled', 2));
    assert.equal(await nextEvent(tail), null);
    const all = reader(await resume('0'));
    assert.deepEqual(await nextEvent(all), event(id, 'accepted', 1));
    assert.deepEqual(await nextEvent(all), event(id, 'cancelled', 2));
    assert.equal(await nextEvent(all), null);
    assert.equal((await resume('2')).status, 204);
    assert.equal((await resume('-1')).status, 400);
    assert.equal((await resume('3')).status, 400);
  });

  await t.test('an observer caught up with a live run receives its next event without reconnecting', async () => {
    const {id} = await (await start('live')).json();
    const url = `${runs}/${id}`;
    const events = reader(await fetch(`${url}/events`, {headers: {'Last-Event-ID': '1'}}));
    await cancel(url);
    assert.deepEqual(await nextEvent(events), event(id, 'cancelled', 2));
    assert.equal(await nextEvent(events), null);
  });

  await t.test('invalid requests cannot reserve a key or create a run', async () => {
    assert.equal((await fetch(runs, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'})).status, 400);
    assert.equal((await fetch(runs, {method: 'POST', headers: {'Idempotency-Key': 'invalid'}, body: '{}'})).status, 415);
    for (const body of ['null', '[]', '{']) assert.equal((await start('invalid', body)).status, 400);
    assert.equal((await start('invalid', JSON.stringify({large: 'x'.repeat(65536)}))).status, 413);
    assert.equal((await start('invalid')).status, 201);
    for (const path of ['', '/events', '/cancel', '/tasks']) {
      assert.equal((await fetch(`${runs}/missing${path}`, {method: path === '/cancel' ? 'POST' : 'GET'})).status, 404);
    }
  });
});
