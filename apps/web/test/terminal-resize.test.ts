import { describe, expect, it, vi } from 'vitest';
import { createResizeQueue } from '../src/agents/terminal-resize';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

describe('terminal resize queue', () => {
  it('keeps only the latest pending size while a request is in flight', async () => {
    const first = deferred<void>();
    const sent: [number, number][] = [];
    let active = 0;
    let maxActive = 0;
    const send = vi.fn(async (cols: number, rows: number) => {
      sent.push([cols, rows]);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (sent.length === 1) await first.promise;
      } finally {
        active -= 1;
      }
    });
    const report = vi.fn();
    const queue = createResizeQueue(send, report);

    queue.request(80, 24);
    queue.request(90, 30);
    queue.request(100, 40);
    queue.request(110, 45);
    expect(sent).toEqual([[80, 24]]);

    first.resolve();
    await vi.waitFor(() => expect(sent).toEqual([[80, 24], [110, 45]]));
    await Promise.resolve();
    expect(sent).toHaveLength(2);
    expect(maxActive).toBe(1);
    expect(report).not.toHaveBeenCalled();
  });

  it('reports a failed resize and still flushes the latest pending size', async () => {
    const errors: unknown[] = [];
    const sent: [number, number][] = [];
    const send = vi.fn(async (cols: number, rows: number) => {
      sent.push([cols, rows]);
      if (sent.length === 1) throw new Error('offline');
    });
    const queue = createResizeQueue(send, (cause) => errors.push(cause));

    queue.request(80, 24);
    queue.request(120, 50);
    await vi.waitFor(() => expect(sent).toEqual([[80, 24], [120, 50]]));
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('offline');
  });
});
