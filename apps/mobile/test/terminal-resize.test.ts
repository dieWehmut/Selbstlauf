import { describe, expect, it, vi } from "vitest";
import { createResizeQueue } from "../../web/src/agents/terminal-resize";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

describe("terminal resize queue", () => {
  it("keeps only the latest pending size while a request is in flight", async () => {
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
    expect(maxActive).toBe(1);

    first.resolve();
    await vi.waitFor(() => expect(sent).toEqual([[80, 24], [110, 45]]));
    await Promise.resolve();
    expect(sent).toHaveLength(2);
    expect(maxActive).toBe(1);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports a failed resize and still flushes the latest pending size", async () => {
    const errors: unknown[] = [];
    const sent: [number, number][] = [];
    const send = vi.fn(async (cols: number, rows: number) => {
      sent.push([cols, rows]);
      if (sent.length === 1) throw new Error("offline");
    });
    const queue = createResizeQueue(send, (cause) => errors.push(cause));

    queue.request(80, 24);
    queue.request(120, 50);
    await vi.waitFor(() => expect(sent).toEqual([[80, 24], [120, 50]]));
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("offline");
  });

  it("coalesces sizes requested while the follow-up flush is in flight", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const sent: [number, number][] = [];
    const send = vi.fn(async (cols: number, rows: number) => {
      sent.push([cols, rows]);
      if (sent.length === 1) await first.promise;
      else if (sent.length === 2) await second.promise;
    });
    const queue = createResizeQueue(send, vi.fn());

    queue.request(1, 1);
    queue.request(2, 2);
    first.resolve();
    await vi.waitFor(() => expect(sent).toEqual([[1, 1], [2, 2]]));

    queue.request(3, 3);
    queue.request(4, 4);
    second.resolve();
    await vi.waitFor(() => expect(sent).toEqual([[1, 1], [2, 2], [4, 4]]));
  });
});
