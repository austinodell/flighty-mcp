/**
 * In-process replacement for the Cloudflare Queue (flighty-mcp-sync) and the
 * hourly cron trigger. Messages run one at a time, like the old consumer with
 * max_concurrency 1, and a failed message is retried with backoff up to
 * MAX_RETRIES times (the old queue's max_retries).
 */
import type { SyncQueue, SyncQueueMessage } from './env.js';
import { log } from './log.js';

export const MAX_RETRIES = 5;

export type SyncHandler = (message: SyncQueueMessage) => Promise<void>;

interface Pending {
  message: SyncQueueMessage;
  attempt: number;
}

export class LocalSyncQueue implements SyncQueue {
  private pending: Pending[] = [];
  private running = false;
  private stopped = false;
  private timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly handler: SyncHandler,
    private readonly retryDelayMs: (attempt: number) => number = (attempt) => Math.min(60_000, 5_000 * 2 ** (attempt - 1)),
  ) {}

  /** Same signature as Queue.send. Duplicate queued messages are folded into one. */
  async send(message: SyncQueueMessage): Promise<void> {
    if (this.stopped) return;
    const same = this.pending.find((p) => p.message.op === message.op);
    if (same) {
      same.message = { ...same.message, force: Boolean(same.message.force || message.force) || undefined };
      return;
    }
    this.pending.push({ message: { ...message }, attempt: 0 });
    this.kick();
  }

  /** Messages waiting (not counting the one running). */
  get size(): number {
    return this.pending.length;
  }

  get busy(): boolean {
    return this.running;
  }

  /** Resolves when nothing is queued, running or waiting to retry. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.running || this.pending.length || this.timers.size) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  stop(): void {
    this.stopped = true;
    this.pending = [];
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private kick(): void {
    if (this.running || this.stopped) return;
    const next = this.pending.shift();
    if (!next) return;
    this.running = true;
    void this.handler(next.message)
      .catch((error) => this.retry(next, error))
      .finally(() => {
        this.running = false;
        this.kick();
      });
  }

  private retry(item: Pending, error: unknown): void {
    const attempt = item.attempt + 1;
    const reason = error instanceof Error ? error.message : 'error';
    if (attempt > MAX_RETRIES) {
      log.error(`sync: giving up on ${item.message.op} after ${MAX_RETRIES} retries: ${reason}`);
      return;
    }
    const delay = this.retryDelayMs(attempt);
    log.warn(`sync: ${item.message.op} failed (${reason}); retry ${attempt}/${MAX_RETRIES} in ${Math.round(delay / 1000)}s`);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.stopped) return;
      this.pending.push({ message: item.message, attempt });
      this.kick();
    }, delay);
    timer.unref();
    this.timers.add(timer);
  }
}

/** Milliseconds until the next top of the hour (the old "0 * * * *" cron). */
export function msUntilNextHour(now = Date.now()): number {
  const hour = 60 * 60 * 1000;
  return hour - (now % hour);
}

/** Run fn at the top of every hour until the returned stop function is called. */
export function startHourly(fn: () => void | Promise<void>): () => void {
  let timer: NodeJS.Timeout;
  let stopped = false;
  const arm = () => {
    timer = setTimeout(async () => {
      if (stopped) return;
      try {
        await fn();
      } catch (error) {
        log.error('hourly sync failed', error);
      }
      arm();
    }, msUntilNextHour());
    timer.unref();
  };
  arm();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
