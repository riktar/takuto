import {randomUUID} from 'node:crypto';
import {serve} from '@hono/node-server';
import {Hono} from 'hono';
import {bodyLimit} from 'hono/body-limit';
import {streamSSE} from 'hono/streaming';
import {configuredProvider, providerSecrets, generationRequest, Generations, GenerationDisabled, InvalidGeneration} from './generation.js';
import {InvalidTurn, SessionBusy, UnknownSession, type ResolveAgent} from './session-turn.js';
import {responsesApi, responseError} from './responses.js';
import {RunStore} from './run-store.js';

import {loadAccess, workspaceDirectory} from './workspace-access.js';

function workspaceApi(directory:string, provider:ReturnType<typeof configuredProvider>, resolveAgent?:ResolveAgent) {
  const app = new Hono().basePath('/v1');
  const runs = new RunStore(directory);
  const observers = new Map<string, Set<() => void>>();
  const notify = (id: string) => {
    for (const wake of observers.get(id) ?? []) wake();
    observers.delete(id);
  };
  const generations = new Generations(runs,notify,providerSecrets(process.env),resolveAgent);
  function cancel(id: string) {
    const run = runs.cancel(id);
    if (run) { generations.cancel(id); notify(id); }
    return run;
  }
  function wait(id: string, signal: AbortSignal) {
    return new Promise<void>(resolve => {
      if (signal.aborted) return resolve();
      const listeners = observers.get(id) ?? new Set<() => void>();
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort',wake);
        listeners.delete(wake);
        if (!listeners.size) observers.delete(id);
        resolve();
      };
      // A separate worker can commit without a local notification.
      const timer = setTimeout(wake,250);
      signal.addEventListener('abort',wake,{once:true});
      listeners.add(wake); observers.set(id,listeners);
    });
  }
  app.route('/responses',responsesApi(runs,generations,provider,process.env.TAKUTO_MODEL,cancel,wait));
  const unknownRun = {error: 'Unknown run'};

  app.post('/runs', bodyLimit({maxSize: 65536, onError: c => c.json({error: 'Command exceeds 64 KiB'}, 413)}), async c => {
    const key = c.req.header('Idempotency-Key');
    if (!key) return c.json({error: 'Idempotency-Key is required'}, 400);
    if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({error: 'Expected application/json'}, 415);
    }
    const text = await c.req.text();
    let command: unknown;
    try { command = JSON.parse(text); } catch { return c.json({error: 'Expected a JSON object'}, 400); }
    if (!command || typeof command !== 'object' || Array.isArray(command)) return c.json({error: 'Expected a JSON object'}, 400);
    let result: ReturnType<RunStore['start']>;
    try {
      result = 'type' in command && command.type === 'turn'
        ? generations.startTurn(key,command,provider)
        : generations.start(key,text,provider,() => generationRequest(command));
    } catch (error) {
      if (error instanceof SessionBusy) return c.json({error:error.message},409);
      if (error instanceof UnknownSession) return c.json({error:error.message},404);
      if (error instanceof InvalidTurn || error instanceof InvalidGeneration) return c.json({error: error.message}, 400);
      if (error instanceof GenerationDisabled) return c.json({error: error.message}, 503);
      throw error;
    }
    if (!result) return c.json({error: 'Key already used for another command'}, 409);
    if (result.created) {
      const {id} = result.snapshot;
      c.header('Location', `/v1/runs/${id}`);
    }
    return c.json(result.snapshot, result.created ? 201 : 200);
  });

  app.get('/sessions/:id', c => {
    const session=runs.session(c.req.param('id'));
    return session ? c.json(session) : c.json({error:'Unknown session'},404);
  });

  app.get('/runs', c => {
    const status = c.req.query('status');
    const limit = c.req.query('limit') ?? '50';
    if (status !== undefined && !['accepted','cancelled','completed','failed'].includes(status)) {
      return c.json({error: 'Invalid run status'}, 400);
    }
    if (!/^[1-9]\d*$/.test(limit) || Number(limit) > 100) return c.json({error: 'Invalid page limit'}, 400);
    const page = runs.list(c.req.query('cursor'), status, Number(limit));
    return page ? c.json(page) : c.json({error: 'Invalid page cursor'}, 400);
  });

  app.get('/runs/:id/usage', c => {
    const id = c.req.param('id');
    if (!runs.current(id)) return c.json(unknownRun, 404);
    return c.json(runs.tasks.usage(id).map(({runId, taskId, attempt, elapsedMs, modelUsage}) => ({
      runId, taskId, attempt, elapsedMs,
      modelUsage: modelUsage === null ? null : {
        inputTokens: modelUsage.inputTokens ?? null,
        outputTokens: modelUsage.outputTokens ?? null,
        cacheReadTokens: modelUsage.cacheReadTokens ?? null,
        cacheWriteTokens: modelUsage.cacheWriteTokens ?? null,
        costUsd: modelUsage.costUsd ?? null,
      },
    })));
  });

  app.get('/runs/:id', c => {
    const run = runs.current(c.req.param('id'));
    return run ? c.json(run) : c.json(unknownRun, 404);
  });

  app.get('/runs/:id/tasks', c => {
    const id = c.req.param('id');
    return runs.current(id) ? c.json(runs.tasks.summaries(id)) : c.json(unknownRun, 404);
  });

  app.post('/runs/:id/cancel', c => {
    const id = c.req.param('id');
    const run = cancel(id);
    if (!run) return c.json(unknownRun, 404);
    return c.json(run);
  });

  app.get('/runs/:id/events', c => {
    const id = c.req.param('id');
    const run = runs.current(id);
    if (!run) return c.json(unknownRun, 404);
    const raw = c.req.header('Last-Event-ID') ?? '0';
    let cursor = Number(raw);
    if (!/^(0|[1-9]\d*)$/.test(raw) || cursor > run.lastEventId) return c.json({error: 'Invalid event cursor'}, 400);
    if (cursor === run.lastEventId && run.status !== 'accepted') return c.body(null, 204);

    return streamSSE(c, async stream => {
      const disconnect = new AbortController();
      stream.onAbort(() => disconnect.abort());
      await stream.write(': connected\n\n');
      while (!stream.aborted) {
        const next = runs.next(id, cursor);
        if (next) {
          await stream.writeSSE({id: String(next.lastEventId), event: next.kind, data: JSON.stringify(next.data)});
          cursor = next.lastEventId;
          if (next.terminal) return;
        } else {
          // No await between checking the journal and subscribing to its next append.
          await wait(id,disconnect.signal);
        }
      }
    });
  });

  runs.failInterruptedGenerations();
  return {app, close() { generations.close(); runs.close(); }};
}

export function serveReference(resolveAgent?:(workspace:string,agentId:string)=>ReturnType<ResolveAgent>) {
  const access = loadAccess(process.env.TAKUTO_ACCESS_FILE);
  const provider = configuredProvider(process.env);
  const root = process.env.TAKUTO_DATA_DIR ?? '.takuto';
  const spaces = new Map([...access.workspaces.keys()].map(name => [name,workspaceApi(workspaceDirectory(root,name),provider,resolveAgent ? id=>resolveAgent(name,id) : undefined)]));
  serve({hostname:'127.0.0.1',port:Number(process.env.TAKUTO_PORT ?? 3000),async fetch(request) {
    const membership = access.authenticate(request.headers.get('Authorization'));
    const path = new URL(request.url).pathname;
    const compat = path === '/v1/responses' || path.startsWith('/v1/responses/');
    const workspace = request.headers.get('X-Takuto-Workspace') ?? (compat && membership?.size === 1 ? membership.values().next().value : undefined);
    let response: Response;
    if (!membership || !workspace || !membership.has(workspace)) {
      const status = membership ? 403 : 401;
      const message = membership ? 'Workspace access denied' : 'Authentication required';
      response = compat ? responseError(status,message) : Response.json({error:message},{status});
      if (!membership) response.headers.set('WWW-Authenticate','Bearer');
      if (!compat) return response;
    } else response = await spaces.get(workspace)!.app.fetch(request);
    if (compat) response.headers.set('x-request-id',randomUUID());
    response.headers.set('Cache-Control','private, no-store');
    return response;
  }}, info => console.log(`http://127.0.0.1:${info.port}/v1`)).once('close',() => { for (const space of spaces.values()) space.close(); });
}
