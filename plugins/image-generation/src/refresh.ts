type Scope = string | undefined;
interface Batch {
  started: boolean;
  done: Promise<void>;
}

/** Coalesce callers in the same turn. Calls arriving during I/O need a later
 * read, since a policy update or a task submission may have just committed. */
export class ScopeRefresh {
  private tails = new Map<Scope, Batch>();

  constructor(
    private signal: AbortSignal,
    private read: (scope: Scope) => Promise<void>,
  ) {}

  request(scope?: string) {
    const previous = this.tails.get(scope);
    if (previous && !previous.started) return previous.done;
    const run = () => {
      batch.started = true;
      this.signal.throwIfAborted();
      return this.read(scope);
    };
    const batch: Batch = {
      started: false,
      done: (previous?.done ?? Promise.resolve()).then(run, run).finally(() => {
        if (this.tails.get(scope) === batch) this.tails.delete(scope);
      }),
    };
    this.tails.set(scope, batch);
    return batch.done;
  }
}
