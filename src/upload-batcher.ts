/**
 * Collects files that arrive in a burst on one lane and hands them over as one batch.
 *
 * Every incoming upload takes a hold the moment it is seen, before its download
 * starts. A batch never flushes while a hold is open, so a slow video download keeps
 * the batch together no matter how long it takes. Once every hold is released, the
 * batch waits a short quiet period for the next file and then flushes. Items keep the
 * order in which their holds were taken, not the order in which downloads finished.
 *
 * Text or voice that arrives while a batch is open belongs to that batch: it is added
 * with flushWhenReady, so the batch goes out as soon as its downloads are done.
 */
export interface UploadBatcherOptions<T> {
  /** Wait after the last hold is released, in case another file is on its way. */
  quietMs: number;
  /** Safety valve: flush whatever is ready this long after the batch opened. */
  maxWaitMs: number;
  flush: (key: string, items: T[]) => void;
}

export interface UploadHold<T> {
  /** Put the finished item into its slot and release the hold. */
  add(item: T, options?: { flushWhenReady?: boolean }): void;
  /** Release without an item, for example when the download failed. */
  release(): void;
}

interface Batch<T> {
  slots: Array<{ item?: T }>;
  holds: number;
  flushWhenReady: boolean;
  quietTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
}

export class UploadBatcher<T> {
  private readonly batches = new Map<string, Batch<T>>();

  constructor(private readonly options: UploadBatcherOptions<T>) {}

  isOpen(key: string): boolean {
    return this.batches.has(key);
  }

  /** Number of items and still-open holds in the current batch, for status messages. */
  size(key: string): number {
    return this.batches.get(key)?.slots.length ?? 0;
  }

  /**
   * Reserve a slot. With onlyIfOpen, nothing is reserved when no batch is open,
   * so a lone voice note or text is never delayed.
   */
  hold(key: string, options: { onlyIfOpen?: boolean } = {}): UploadHold<T> | undefined {
    let batch = this.batches.get(key);
    if (!batch) {
      if (options.onlyIfOpen) {
        return undefined;
      }
      batch = { slots: [], holds: 0, flushWhenReady: false };
      this.batches.set(key, batch);
      const opened = batch;
      opened.maxTimer = setTimeout(() => this.flush(key, opened), this.options.maxWaitMs);
    }
    const slot: { item?: T } = {};
    batch.slots.push(slot);
    batch.holds += 1;
    this.clearQuiet(batch);
    let open = true;
    const owner = batch;
    const finish = (item: T | undefined, flushWhenReady: boolean): void => {
      if (!open) {
        return;
      }
      open = false;
      if (this.batches.get(key) !== owner) {
        // The safety valve flushed this batch while the download was still running.
        // Do not lose the late item: it starts or joins the next batch.
        if (item !== undefined) {
          this.hold(key)?.add(item, { flushWhenReady });
        }
        return;
      }
      slot.item = item;
      owner.holds -= 1;
      owner.flushWhenReady ||= flushWhenReady;
      this.schedule(key, owner);
    };
    return {
      add: (item, addOptions = {}) => finish(item, addOptions.flushWhenReady ?? false),
      release: () => finish(undefined, false),
    };
  }

  /** Flush every open batch now, regardless of holds. Used on shutdown. */
  flushAll(): void {
    for (const [key, batch] of [...this.batches]) {
      this.flush(key, batch);
    }
  }

  private schedule(key: string, batch: Batch<T>): void {
    if (batch.holds > 0) {
      return;
    }
    if (batch.flushWhenReady) {
      this.flush(key, batch);
      return;
    }
    this.clearQuiet(batch);
    batch.quietTimer = setTimeout(() => this.flush(key, batch), this.options.quietMs);
  }

  private clearQuiet(batch: Batch<T>): void {
    if (batch.quietTimer) {
      clearTimeout(batch.quietTimer);
      batch.quietTimer = undefined;
    }
  }

  private flush(key: string, batch: Batch<T>): void {
    if (this.batches.get(key) !== batch) {
      return;
    }
    this.batches.delete(key);
    this.clearQuiet(batch);
    if (batch.maxTimer) {
      clearTimeout(batch.maxTimer);
    }
    const items = batch.slots.flatMap((slot) => (slot.item === undefined ? [] : [slot.item]));
    if (items.length > 0) {
      this.options.flush(key, items);
    }
  }
}
