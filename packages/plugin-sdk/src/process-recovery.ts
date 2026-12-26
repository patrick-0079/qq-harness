export interface ProcessRecoveryPolicy {
  autoStart: boolean;
  autoRestart: boolean;
  maxConsecutiveFailures: number;
  retryDelayMs: number;
}
export interface ProcessRecoveryState {
  consecutiveFailures: number;
  suspended: boolean;
}

/** A plugin owns this controller and its processes; shutdown never changes user intent. */
export class ProcessRecovery {
  private failures = 0;
  private suspended = false;
  private desired = false;
  private launching = false;
  private running = false;
  private disposed = false;
  private generation = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private stable?: ReturnType<typeof setTimeout>;
  private readiness?: ReturnType<typeof setTimeout>;
  private nextRetryAt: number | null = null;
  constructor(
    private options: {
      policy(): ProcessRecoveryPolicy;
      enabled(): boolean;
      launch(): Promise<unknown>;
      healthy(): Promise<boolean>;
      stop(): Promise<void>;
      saved?: unknown;
      persist(state: ProcessRecoveryState): void;
      changed(): void;
      stableMs?: number;
      readinessMs?: number;
    },
  ) {
    const saved = options.saved as Partial<ProcessRecoveryState> | undefined;
    this.failures =
      Number.isInteger(saved?.consecutiveFailures) && saved!.consecutiveFailures! >= 0
        ? saved!.consecutiveFailures!
        : 0;
    this.suspended = saved?.suspended === true;
  }
  status() {
    return {
      consecutiveFailures: this.failures,
      exhausted: this.failures >= this.options.policy().maxConsecutiveFailures,
      suspended: this.suspended,
      nextRetryAt: this.nextRetryAt,
    };
  }
  private save() {
    if (this.disposed) return;
    this.options.persist({ consecutiveFailures: this.failures, suspended: this.suspended });
    this.options.changed();
  }
  private clearRetry() {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.nextRetryAt = null;
  }
  private clearHealth() {
    clearTimeout(this.stable);
    clearTimeout(this.readiness);
    this.stable = this.readiness = undefined;
  }
  private schedule(delay: number) {
    if (
      this.disposed ||
      !this.options.enabled() ||
      this.suspended ||
      !this.desired ||
      this.running ||
      this.launching ||
      this.status().exhausted
    )
      return;
    this.clearRetry();
    this.nextRetryAt = Date.now() + delay;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.nextRetryAt = null;
      if (!this.disposed && !this.suspended && this.options.enabled()) {
        const failures = this.failures;
        void this.options.launch().catch(() => {
          if (!this.disposed && !this.suspended && this.failures === failures && !this.retry) this.failed();
        });
      }
    }, delay);
    this.retry.unref?.();
    this.options.changed();
  }
  activate() {
    if (this.options.policy().autoStart) {
      this.desired = true;
      this.schedule(0);
    }
  }
  configure() {
    this.clearRetry();
    if (this.running) this.started();
    else if (this.options.policy().autoStart) {
      this.desired = true;
      this.schedule(this.options.policy().retryDelayMs);
    } else if (this.desired && this.options.policy().autoRestart)
      this.schedule(this.options.policy().retryDelayMs);
    this.options.changed();
  }
  manualStart() {
    this.clearRetry();
    this.failures = 0;
    this.suspended = false;
    this.desired = true;
    this.save();
  }
  attempting() {
    this.clearRetry();
    this.launching = true;
  }
  started() {
    if (this.disposed) return;
    this.launching = false;
    this.running = true;
    const generation = ++this.generation;
    this.clearHealth();
    const check = async (stable: boolean) => {
      if (this.disposed || this.suspended || !this.running || generation !== this.generation) return;
      let healthy = false;
      try {
        healthy = await this.options.healthy();
      } catch {}
      if (this.disposed || this.suspended || !this.running || generation !== this.generation) return;
      if (healthy) {
        if (stable) {
          this.failures = 0;
          this.save();
        }
      } else {
        if (!this.options.policy().autoRestart) return;
        // Stop only the owned process through the plugin, never an external installation.
        this.running = false;
        this.launching = true;
        try {
          await this.options.stop();
        } catch {}
        if (!this.disposed && !this.suspended) this.failed();
      }
    };
    if (this.options.policy().autoRestart) {
      this.readiness = setTimeout(() => {
        void check(false);
      }, this.options.readinessMs ?? 30000);
      this.readiness.unref?.();
    }
    this.stable = setTimeout(() => {
      void check(true);
    }, this.options.stableMs ?? 60000);
    this.stable.unref?.();
    this.options.changed();
  }
  failed() {
    if (this.disposed || this.suspended) return;
    this.launching = false;
    this.generation++;
    this.running = false;
    this.clearHealth();
    this.failures++;
    this.save();
    if (this.options.policy().autoRestart) this.schedule(this.options.policy().retryDelayMs);
  }
  exited() {
    // A launch rejection accounts for early exits; do not count the same failure twice.
    if (!this.launching && this.running) this.failed();
  }
  suspend() {
    this.generation++;
    this.desired = false;
    this.running = false;
    this.launching = false;
    this.suspended = true;
    this.clearRetry();
    this.clearHealth();
    this.save();
  }
  dispose() {
    this.generation++;
    this.disposed = true;
    this.clearRetry();
    this.clearHealth();
  }
}
