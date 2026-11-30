// Test entry point and pass-through ESM loader for the real reference process.
// Observing module loads also detects direct worker access that would bypass SQLite.
import {appendFileSync} from 'node:fs';
import {register} from 'node:module';
import {join} from 'node:path';
import {isMainThread} from 'node:worker_threads';

export function load(url, context, nextLoad) {
  const match = /\/src\/(reference-server|workspace-worker|workspace-tools)\.[jt]s(?:\?|$)/.exec(url);
  if (match) appendFileSync(join(process.env.TAKUTO_DATA_DIR, 'observed-modules'), match[1] + '\n');
  return nextLoad(url, context);
}

if (isMainThread) {
  register(import.meta.url);
  await import('../src/cli.tsx');
}
