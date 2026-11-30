import { describe, expect, it } from "vitest";

import { SessionCommandQueue } from "../../src/debug/commandQueue.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("SessionCommandQueue", () => {
  it("never overlaps a write with reads from another MCP client", async () => {
    const queue = new SessionCommandQueue();
    const order: string[] = [];
    const release = deferred<void>();

    const first = queue.write("session-1", async () => {
      order.push("write-start");
      await release.promise;
      order.push("write-end");
    });
    const second = queue.read("session-1", async () => {
      order.push("read");
    });

    await Promise.resolve();
    expect(order).toEqual(["write-start"]);
    release.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["write-start", "write-end", "read"]);
  });

  it("shares the leading read batch but prevents reads from barging past a queued writer", async () => {
    const queue = new SessionCommandQueue();
    const firstRelease = deferred<void>();
    const secondRelease = deferred<void>();
    const writerRelease = deferred<void>();
    const order: string[] = [];

    const first = queue.read("session-1", async () => {
      order.push("read-1-start");
      await firstRelease.promise;
      order.push("read-1-end");
    });
    const second = queue.read("session-1", async () => {
      order.push("read-2-start");
      await secondRelease.promise;
      order.push("read-2-end");
    });
    const writer = queue.write("session-1", async () => {
      order.push("write-start");
      await writerRelease.promise;
      order.push("write-end");
    });
    const lateRead = queue.read("session-1", async () => {
      order.push("read-late");
    });

    await Promise.resolve();
    expect(order).toEqual(["read-1-start", "read-2-start"]);

    firstRelease.resolve();
    await first;
    expect(order).toEqual(["read-1-start", "read-2-start", "read-1-end"]);

    secondRelease.resolve();
    await second;
    expect(order).toEqual([
      "read-1-start",
      "read-2-start",
      "read-1-end",
      "read-2-end",
      "write-start",
    ]);

    writerRelease.resolve();
    await Promise.all([writer, lateRead]);
    expect(order).toEqual([
      "read-1-start",
      "read-2-start",
      "read-1-end",
      "read-2-end",
      "write-start",
      "write-end",
      "read-late",
    ]);
  });

  it("runs writes exclusively and in arrival order", async () => {
    const queue = new SessionCommandQueue();
    const release = deferred<void>();
    const order: string[] = [];

    const first = queue.write("session-1", async () => {
      order.push("first-start");
      await release.promise;
      order.push("first-end");
    });
    const second = queue.write("session-1", async () => {
      order.push("second");
    });

    await Promise.resolve();
    expect(order).toEqual(["first-start"]);
    release.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });

  it("does not serialize commands belonging to different sessions", async () => {
    const queue = new SessionCommandQueue();
    const release = deferred<void>();
    const order: string[] = [];

    const first = queue.write("session-1", async () => {
      order.push("session-1-start");
      await release.promise;
    });
    const second = queue.write("session-2", async () => {
      order.push("session-2");
    });

    await second;
    expect(order).toEqual(["session-1-start", "session-2"]);
    release.resolve();
    await first;
  });

  it("continues after synchronous throws and asynchronous rejections", async () => {
    const queue = new SessionCommandQueue();
    const order: string[] = [];

    const syncFailure = queue.write("session-1", () => {
      order.push("sync-failure");
      throw new Error("sync failure");
    });
    const asyncFailure = queue.read("session-1", async () => {
      order.push("async-failure");
      throw new Error("async failure");
    });
    const success = queue.write("session-1", async () => {
      order.push("success");
      return 42;
    });

    await expect(syncFailure).rejects.toThrow("sync failure");
    await expect(asyncFailure).rejects.toThrow("async failure");
    await expect(success).resolves.toBe(42);
    expect(order).toEqual(["sync-failure", "async-failure", "success"]);
  });

  it("removes per-session scheduling state once the final operation settles", async () => {
    const queue = new SessionCommandQueue();
    const release = deferred<void>();

    const operation = queue.read("session-1", async () => release.promise);
    expect(queue.activeSessionCount).toBe(1);
    release.resolve();
    await operation;
    expect(queue.activeSessionCount).toBe(0);

    await expect(queue.read("session-1", async () => "fresh")).resolves.toBe("fresh");
    expect(queue.activeSessionCount).toBe(0);
  });

  it("evicts queued requests whose wait timeout expires so they never execute", async () => {
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const queue = new SessionCommandQueue((event, details) => {
      diagnostics.push({ event, details });
    });
    const release = deferred<void>();
    let timedOutExecuted = false;
    let laterExecuted = false;

    const blocker = queue.write("session-1", async () => {
      await release.promise;
    });
    const expiring = queue.read(
      "session-1",
      async () => {
        timedOutExecuted = true;
        return "should-not-run";
      },
      {
        timeoutMs: 25,
        onTimeout: () => ({ code: "TIMEOUT", currentState: "queue_timeout" }),
      },
    );
    const survivor = queue.read("session-1", async () => {
      laterExecuted = true;
      return "ok";
    });

    await expect(expiring).rejects.toEqual({
      code: "TIMEOUT",
      currentState: "queue_timeout",
    });

    release.resolve();
    await blocker;
    await expect(survivor).resolves.toBe("ok");

    expect(timedOutExecuted).toBe(false);
    expect(laterExecuted).toBe(true);
    expect(queue.activeSessionCount).toBe(0);
    expect(diagnostics.some((entry) =>
      entry.event === "queue.wait_timed_out" && entry.details?.mode === "read"
    )).toBe(true);
  });

  it("evicts a cancelled queued writer and immediately drains waiting readers behind it", async () => {
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const queue = new SessionCommandQueue((event, details) => {
      diagnostics.push({ event, details });
    });
    const readRelease = deferred<void>();
    const order: string[] = [];
    const controller = new AbortController();

    const activeRead = queue.read("session-1", async () => {
      order.push("active-read-start");
      await readRelease.promise;
      order.push("active-read-end");
    });
    const queuedWriter = queue.write(
      "session-1",
      async () => {
        order.push("writer-should-not-run");
      },
      {
        signal: controller.signal,
        onCancel: () => ({ code: "CANCELLED" }),
      },
    );
    const queuedRead = queue.read("session-1", async () => {
      order.push("queued-read-ran");
    });

    await Promise.resolve();
    expect(order).toEqual(["active-read-start"]);

    // Cancelling the queued writer removes the barrier so the waiting reader runs concurrently.
    controller.abort();
    await expect(queuedWriter).rejects.toEqual({ code: "CANCELLED" });
    await queuedRead;
    expect(order).toEqual(["active-read-start", "queued-read-ran"]);

    readRelease.resolve();
    await activeRead;
    expect(order).toEqual(["active-read-start", "queued-read-ran", "active-read-end"]);
    expect(queue.activeSessionCount).toBe(0);
    expect(diagnostics.some((entry) =>
      entry.event === "queue.wait_cancelled" && entry.details?.mode === "write"
    )).toBe(true);
  });

  it("rejects immediately when pre-aborted or non-positive timeoutMs is supplied", async () => {
    const queue = new SessionCommandQueue();
    let executed = false;
    const controller = new AbortController();
    controller.abort();

    await expect(
      queue.read(
        "session-1",
        () => {
          executed = true;
        },
        { signal: controller.signal, onCancel: () => ({ code: "CANCELLED" }) },
      ),
    ).rejects.toEqual({ code: "CANCELLED" });

    await expect(
      queue.write(
        "session-1",
        () => {
          executed = true;
        },
        { timeoutMs: 0, onTimeout: () => ({ code: "TIMEOUT" }) },
      ),
    ).rejects.toEqual({ code: "TIMEOUT" });

    expect(executed).toBe(false);
    expect(queue.activeSessionCount).toBe(0);
  });
});
