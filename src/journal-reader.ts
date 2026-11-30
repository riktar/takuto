import type {RunStore} from './run-store.js';

export type WaitForAppend = (id:string, signal:AbortSignal) => Promise<void>;

/** Read history first. A notification only wakes the reader; it is never an event. */
export async function* followJournal(runs:RunStore, id:string, cursor:number, wait:WaitForAppend, signal:AbortSignal) {
  while (!signal.aborted) {
    const next = runs.next(id,cursor);
    if (!next) {
      // Subscribe without yielding between the journal read and the wait call.
      await wait(id,signal);
      continue;
    }
    yield next;
    if (next.terminal) return;
    cursor = next.lastEventId;
  }
}
