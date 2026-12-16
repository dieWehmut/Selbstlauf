/**
 * Keeps terminal resize requests single-flight and coalesces bursts.
 *
 * While a size update is in flight, every newer request replaces the single
 * pending size; only the latest pending size is flushed once the in-flight
 * request settles. Failures are reported per attempt and never stall the queue.
 */
export function createResizeQueue(
  send: (cols: number, rows: number) => Promise<void>,
  report: (cause: unknown) => void = () => undefined,
) {
  let pending: { cols: number; rows: number } | null = null;
  let running = false;

  async function flush(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (pending !== null) {
        const next = pending;
        pending = null;
        try {
          await send(next.cols, next.rows);
        } catch (cause) {
          report(cause);
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    request(cols: number, rows: number): void {
      pending = { cols, rows };
      void flush();
    },
  };
}
