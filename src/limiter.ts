/** Runs at most `limit` tasks at once; the rest wait in FIFO order. */
export class Limiter {
  private active = 0;
  private waiting: (() => void)[] = [];
  private head = 0;

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          const index = this.waiting.indexOf(resume, this.head);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(signal?.reason);
        };
        this.waiting.push(resume);
        signal?.addEventListener("abort", abort, { once: true });
      });
    } else {
      this.active++;
    }
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      // Hand the occupied slot directly to the next waiter; a newcomer cannot steal it.
      if (this.head < this.waiting.length) {
        const next = this.waiting[this.head++]!;
        if (this.head * 2 >= this.waiting.length) {
          this.waiting = this.waiting.slice(this.head);
          this.head = 0;
        }
        next();
      } else {
        this.active--;
      }
    }
  }
}
