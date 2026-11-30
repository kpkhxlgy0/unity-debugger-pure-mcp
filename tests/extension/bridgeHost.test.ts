import { once } from "node:events";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BridgeHost,
  type BridgeConnectionContext,
  type BridgeDescriptor,
  type BridgeToolRequest,
} from "../../src/bridge/bridgeHost.js";
import { FrameDecoder, encodeFrame } from "../../src/bridge/framing.js";
import { DapGateway } from "../../src/debug/dapGateway.js";
import { BridgeClient } from "../../server/src/bridgeClient.js";
import { debugHarness } from "./debugToolsHarness.js";

class FrameReader {
  readonly #decoder = new FrameDecoder();
  readonly #frames: unknown[] = [];
  readonly #waiters: Array<{
    resolve: (frame: unknown) => void;
    reject: (error: Error) => void;
  }> = [];

  constructor(private readonly socket: Socket) {
    socket.on("data", (bytes) => {
      try {
        if (typeof bytes === "string") {
          throw new Error("Unexpected string data from bridge socket.");
        }
        for (const frame of this.#decoder.push(bytes)) {
          const waiter = this.#waiters.shift();
          if (waiter !== undefined) {
            waiter.resolve(frame);
          } else {
            this.#frames.push(frame);
          }
        }
      } catch (error) {
        this.#rejectAll(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.on("error", (error) => this.#rejectAll(error));
    socket.on("close", () => this.#rejectAll(new Error("Socket closed.")));
  }

  next(): Promise<unknown> {
    const frame = this.#frames.shift();
    if (frame !== undefined) {
      return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }

  #rejectAll(error: Error): void {
    for (const waiter of this.#waiters.splice(0)) {
      waiter.reject(error);
    }
  }
}

async function openSocket(descriptor: BridgeDescriptor): Promise<Socket> {
  const socket = createConnection(descriptor.pipeName);
  await once(socket, "connect");
  return socket;
}

async function waitForClose(socket: Socket): Promise<void> {
  if (socket.destroyed) {
    return;
  }
  await once(socket, "close");
}

const hosts = new Set<BridgeHost>();
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  await Promise.all([...hosts].map(async (host) => host.close()));
  hosts.clear();
});

function createHost(
  callTool: (request: BridgeToolRequest) => Promise<unknown> = async () => ({ ok: true }),
  onDisconnect?: (context: BridgeConnectionContext) => void | Promise<void>,
): BridgeHost {
  const host = new BridgeHost({
    handler: {
      callTool,
      onDisconnect,
    },
  });
  hosts.add(host);
  return host;
}

describe("BridgeHost", () => {
  it("shares one in-flight listen operation and binds exactly one pipe", async () => {
    const createdServers: Server[] = [];
    const host = new BridgeHost({
      createServer: (listener) => {
        const server = createServer(listener);
        createdServers.push(server);
        return server;
      },
      handler: { callTool: async () => ({ ok: true }) },
    });
    hosts.add(host);

    try {
      const first = host.listen();
      const second = host.listen();
      const third = host.listen();
      expect(second).toBe(first);
      expect(third).toBe(first);
      const descriptors = await Promise.all([first, second, third]);

      expect(createdServers).toHaveLength(1);
      expect(descriptors[1]).toBe(descriptors[0]);
      expect(descriptors[2]).toBe(descriptors[0]);
      expect(createdServers.filter((server) => server.listening)).toHaveLength(1);
    } finally {
      await host.close();
      await Promise.all(
        createdServers.map(
          (server) =>
            new Promise<void>((resolve) => {
              if (!server.listening) {
                resolve();
                return;
              }
              server.close(() => resolve());
            }),
        ),
      );
    }
  });

  it("rejects every pending listener and leaves no stale pipe when closed during listen", async () => {
    let createdServer: Server | undefined;
    const host = new BridgeHost({
      createServer: (listener) => {
        createdServer = createServer(listener);
        return createdServer;
      },
      handler: { callTool: async () => ({ ok: true }) },
    });
    hosts.add(host);

    const first = host.listen();
    const second = host.listen();
    const closing = host.close();
    const results = await Promise.allSettled([first, second, closing]);
    await new Promise<void>((resolve) => setImmediate(resolve));

    try {
      expect(results.map((result) => result.status)).toEqual([
        "rejected",
        "rejected",
        "fulfilled",
      ]);
      await expect(host.listen()).rejects.toThrow("Bridge host is closed.");
      expect(createdServer?.listening).toBe(false);
    } finally {
      if (createdServer?.listening === true) {
        await new Promise<void>((resolve) => createdServer?.close(() => resolve()));
      }
    }
  });

  it("uses an immutable production descriptor with a random pipe and 32-byte token", async () => {
    const descriptor = await createHost().listen();

    expect(Object.isFrozen(descriptor)).toBe(true);
    expect(descriptor).toMatchObject({ protocolVersion: 1 });
    expect(descriptor.pipeName).toMatch(
      /^\\\\\.\\pipe\\unity-debugger-pure-mcp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(Buffer.from(descriptor.token, "base64url")).toHaveLength(32);
    expect(descriptor.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("authenticates the correct token and disconnects a wrong token", async () => {
    const descriptor = await createHost().listen();
    const wrong = await openSocket(descriptor);
    sockets.add(wrong);
    wrong.write(
      encodeFrame({ type: "hello", protocolVersion: 1, token: "wrong-token" }),
    );
    await waitForClose(wrong);

    const correct = await openSocket(descriptor);
    sockets.add(correct);
    const reader = new FrameReader(correct);
    correct.write(
      encodeFrame({ type: "hello", protocolVersion: 1, token: descriptor.token }),
    );

    await expect(reader.next()).resolves.toEqual({
      type: "helloAck",
      protocolVersion: 1,
    });
  });

  it("never dispatches a request received before authentication", async () => {
    const callTool = vi.fn(async () => ({ ok: true }));
    const descriptor = await createHost(callTool).listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);

    socket.write(
      encodeFrame({
        type: "request",
        id: "request-1",
        method: "callTool",
        params: { name: "unity_debug_status", input: {} },
      }),
    );
    await waitForClose(socket);

    expect(callTool).not.toHaveBeenCalled();
  });

  it("fails closed on an invalid request received after authentication", async () => {
    const callTool = vi.fn(async () => ({ ok: true }));
    const descriptor = await createHost(callTool).listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    const reader = new FrameReader(socket);
    socket.write(
      encodeFrame({ type: "hello", protocolVersion: 1, token: descriptor.token }),
    );
    await reader.next();

    socket.write(
      encodeFrame({
        type: "request",
        id: "request-1",
        method: "callTool",
        params: { name: "unity_debug_unknown", input: {} },
      }),
    );
    await waitForClose(socket);

    expect(callTool).not.toHaveBeenCalled();
  });

  it("disconnects an unauthenticated socket after the five-second hello deadline", async () => {
    const descriptor = await createHost().listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    const startedAt = Date.now();

    await waitForClose(socket);

    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(4_850);
    expect(elapsed).toBeLessThan(7_000);
  }, 8_000);

  it("invalidates a connection synchronously when its hello deadline expires", async () => {
    let expireHello: (() => void) | undefined;
    let acceptedSocket: Socket | undefined;
    let markAccepted!: () => void;
    const connectionAccepted = new Promise<void>((resolve) => {
      markAccepted = resolve;
    });
    const callTool = vi.fn(async () => ({ ok: true }));
    const host = new BridgeHost({
      clock: {
        setTimeout: (callback) => {
          expireHello = callback;
          return { fake: true } as unknown as NodeJS.Timeout;
        },
        clearTimeout: () => undefined,
      },
      createServer: (listener) =>
        createServer((socket) => {
          acceptedSocket = socket;
          listener(socket);
          markAccepted();
        }),
      handler: { callTool },
    });
    hosts.add(host);
    const descriptor = await host.listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    await connectionAccepted;
    const bytes = Buffer.concat([
      encodeFrame({ type: "hello", protocolVersion: 1, token: descriptor.token }),
      encodeFrame({
        type: "request",
        id: "request-1",
        method: "callTool",
        params: { name: "unity_debug_status", input: {} },
      }),
    ]);

    expireHello?.();
    acceptedSocket?.emit("data", bytes);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(callTool).not.toHaveBeenCalled();
    expect(acceptedSocket?.destroyed).toBe(true);
  });

  it("fails closed when a peer declares an oversized frame", async () => {
    const descriptor = await createHost().listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    const header = Buffer.alloc(4);
    header.writeUInt32LE(1_048_577);

    socket.write(header);
    await waitForClose(socket);
  });

  it("fails closed instead of throwing on a server error after listening", async () => {
    let server: Server | undefined;
    const host = new BridgeHost({
      createServer: (listener) => {
        server = createServer(listener);
        return server;
      },
      handler: { callTool: async () => ({ ok: true }) },
    });
    hosts.add(host);
    const descriptor = await host.listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    const closed = once(socket, "close");

    expect(() => server?.emit("error", new Error("runtime server failure"))).not.toThrow();
    await closed;
    await host.close();
  });

  it("accepts split hello bytes followed by coalesced authenticated requests", async () => {
    const callTool = vi.fn(async ({ input }: { readonly input: unknown }) => input);
    const descriptor = await createHost(callTool).listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    const reader = new FrameReader(socket);
    const hello = encodeFrame({
      type: "hello",
      protocolVersion: 1,
      token: descriptor.token,
    });
    const first = encodeFrame({
      type: "request",
      id: "request-1",
      method: "callTool",
      params: { name: "unity_debug_status", input: { ordinal: 1 } },
    });
    const second = encodeFrame({
      type: "request",
      id: "request-2",
      method: "callTool",
      params: { name: "unity_debug_status", input: { ordinal: 2 } },
    });

    socket.write(hello.subarray(0, 2));
    socket.write(Buffer.concat([hello.subarray(2), first, second]));

    await expect(reader.next()).resolves.toEqual({ type: "helloAck", protocolVersion: 1 });
    const responses = [await reader.next(), await reader.next()];
    expect(responses).toEqual(
      expect.arrayContaining([
        { type: "response", id: "request-1", result: { ordinal: 1 } },
        { type: "response", id: "request-2", result: { ordinal: 2 } },
      ]),
    );
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it("cancels a queued side effect across the real client pipe before DAP without cancelling a concurrent call", async () => {
    const harness = debugHarness();
    let releaseBlocker!: () => void;
    const blocker = harness.queue.write(harness.selection.sessionRef, async () =>
      new Promise<void>((resolve) => { releaseBlocker = resolve; })
    );
    await Promise.resolve();
    let entered!: () => void;
    const requestEntered = new Promise<void>((resolve) => { entered = resolve; });
    let observedAbort!: () => void;
    const hostObservedAbort = new Promise<void>((resolve) => { observedAbort = resolve; });
    let hostCompleted!: () => void;
    const cancelledHostCallCompleted = new Promise<void>((resolve) => { hostCompleted = resolve; });
    const host = createHost(async (request) => {
      if (request.name === "unity_debug_continue") {
        request.signal.addEventListener("abort", observedAbort, { once: true });
        entered();
        try {
          return await harness.dispatcher.call(
            request.name,
            request.input,
            request.connectionId,
            request.signal,
          );
        } finally {
          hostCompleted();
        }
      }
      return harness.dispatcher.call(
        request.name,
        request.input,
        request.connectionId,
        request.signal,
      );
    });
    const client = await BridgeClient.connect(await host.listen());
    const controller = new AbortController();
    const cancelled = client.callTool("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    }, controller.signal);
    await requestEntered;

    try {
      const concurrent = client.callTool("unity_debug_status", {
        sessionRef: harness.selection.sessionRef,
      });
      controller.abort();
      await expect(cancelled).rejects.toMatchObject({ detail: { code: "CANCELLED" } });
      const crossing = await Promise.race([
        hostObservedAbort.then(() => "aborted" as const),
        new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 200)),
      ]);
      releaseBlocker();
      await blocker;
      await cancelledHostCallCompleted;

      expect(crossing).toBe("aborted");
      await expect(concurrent).resolves.toMatchObject({
        session: { sessionRef: harness.selection.sessionRef },
        state: "stopped",
      });
      expect(harness.customRequest).not.toHaveBeenCalled();
    } finally {
      client.close();
    }
  });

  it("cancels an event wait across the real client pipe and clears its timer", async () => {
    const harness = debugHarness();
    let entered!: () => void;
    const requestEntered = new Promise<void>((resolve) => { entered = resolve; });
    let hostCompleted!: () => void;
    const hostCallCompleted = new Promise<void>((resolve) => { hostCompleted = resolve; });
    const host = createHost(async (request) => {
      if (request.name === "unity_debug_wait_for_event") {
        entered();
        try {
          return await harness.dispatcher.call(
            request.name,
            request.input,
            request.connectionId,
            request.signal,
          );
        } finally {
          hostCompleted();
        }
      }
      return harness.dispatcher.call(
        request.name,
        request.input,
        request.connectionId,
        request.signal,
      );
    });
    const client = await BridgeClient.connect(await host.listen());
    const clearTimeout = vi.spyOn(globalThis, "clearTimeout");
    const controller = new AbortController();
    const wait = client.callTool("unity_debug_wait_for_event", {
      sessionRef: harness.selection.sessionRef,
      afterSequence: 0,
      kinds: ["output"],
      timeoutMs: 60_000,
    }, controller.signal);
    await requestEntered;
    await Promise.resolve();

    try {
      controller.abort();
      await expect(wait).rejects.toMatchObject({ detail: { code: "CANCELLED" } });
      const crossing = await Promise.race([
        hostCallCompleted.then(() => "cancelled" as const),
        new Promise<"timed-out">((resolve) => setTimeout(() => resolve("timed-out"), 200)),
      ]);

      expect(crossing).toBe("cancelled");
      expect(clearTimeout).toHaveBeenCalled();
      await expect(client.callTool("unity_debug_status", {
        sessionRef: harness.selection.sessionRef,
      })).resolves.toMatchObject({ state: "stopped" });
    } finally {
      clearTimeout.mockRestore();
      client.close();
    }
  });

  it("ignores unknown and late cancellation IDs without closing the authenticated connection", async () => {
    const descriptor = await createHost(async ({ input }) => input).listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    const reader = new FrameReader(socket);
    socket.write(encodeFrame({ type: "hello", protocolVersion: 1, token: descriptor.token }));
    await reader.next();

    socket.write(Buffer.concat([
      encodeFrame({ type: "cancel", id: "unknown-request" }),
      encodeFrame({
        type: "request",
        id: "completed-request",
        method: "callTool",
        params: { name: "unity_debug_status", input: { ordinal: 1 } },
      }),
    ]));
    await expect(reader.next()).resolves.toEqual({
      type: "response",
      id: "completed-request",
      result: { ordinal: 1 },
    });

    socket.write(Buffer.concat([
      encodeFrame({ type: "cancel", id: "completed-request" }),
      encodeFrame({
        type: "request",
        id: "next-request",
        method: "callTool",
        params: { name: "unity_debug_status", input: { ordinal: 2 } },
      }),
    ]));
    await expect(reader.next()).resolves.toEqual({
      type: "response",
      id: "next-request",
      result: { ordinal: 2 },
    });
  });

  it("aborts the authenticated connection and invokes its disconnect hook on host close", async () => {
    let requestContext:
      | { readonly connectionId: string; readonly signal: AbortSignal }
      | undefined;
    let entered!: () => void;
    const requestEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let disconnectContext: BridgeConnectionContext | undefined;
    const host = createHost(
      async (request) => {
        requestContext = request;
        entered();
        return new Promise(() => undefined);
      },
      (context) => {
        disconnectContext = context;
      },
    );
    const descriptor = await host.listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    const reader = new FrameReader(socket);
    socket.write(
      encodeFrame({ type: "hello", protocolVersion: 1, token: descriptor.token }),
    );
    await reader.next();
    socket.write(
      encodeFrame({
        type: "request",
        id: "request-1",
        method: "callTool",
        params: { name: "unity_debug_status", input: {} },
      }),
    );
    await requestEntered;

    await host.close();
    await waitForClose(socket);

    expect(requestContext?.signal.aborted).toBe(true);
    expect(disconnectContext?.connectionId).toBe(requestContext?.connectionId);
    expect(disconnectContext?.signal.aborted).toBe(true);
  });

  it("waits for asynchronous authenticated disconnect cleanup before close resolves", async () => {
    let releaseCleanup!: () => void;
    const cleanupBlocked = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const host = createHost(async () => ({ ok: true }), async () => cleanupBlocked);
    const descriptor = await host.listen();
    const socket = await openSocket(descriptor);
    sockets.add(socket);
    const reader = new FrameReader(socket);
    socket.write(
      encodeFrame({ type: "hello", protocolVersion: 1, token: descriptor.token }),
    );
    await reader.next();

    let closeResolved = false;
    const closing = host.close().then(() => {
      closeResolved = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(closeResolved).toBe(false);
    releaseCleanup();
    await closing;
    expect(closeResolved).toBe(true);
  });

  it("propagates DAP timeout, post-dispatch bridge cancellation, and independent termination over the live bridge pipe", async () => {
    let customRequestEntered!: () => void;
    let enteredPromise = new Promise<void>((resolve) => {
      customRequestEntered = resolve;
    });
    const harness = debugHarness({
      dap: new DapGateway({ lightTimeoutMs: 40, inspectionTimeoutMs: 40 }),
      customRequest: () => {
        customRequestEntered();
        return new Promise(() => undefined);
      },
    });
    const host = createHost(
      (request) =>
        harness.dispatcher.call(
          request.name,
          request.input,
          request.connectionId,
          request.signal,
        ),
      (context) => harness.dispatcher.onDisconnect(context.connectionId),
    );
    const descriptor = await host.listen();
    const client = await BridgeClient.connect(descriptor);

    try {
      // 1. Hung read times out cleanly over the bridge with structured TIMEOUT.
      await expect(
        client.callTool("unity_debug_threads", {
          sessionRef: harness.selection.sessionRef,
        }),
      ).rejects.toMatchObject({
        detail: {
          code: "TIMEOUT",
          retryable: true,
          currentState: "adapter_unresponsive",
        },
      });

      // 2. Explicit disconnect(terminateSession: true) succeeds immediately despite read_in_flight.
      await expect(
        client.callTool("unity_debug_disconnect", {
          sessionRef: harness.selection.sessionRef,
          terminateSession: true,
        }),
      ).resolves.toEqual({
        sessionRef: harness.selection.sessionRef,
        terminated: true,
      });
      expect(harness.stopDebugging).toHaveBeenCalledOnce();

      // 3. Re-test post-dispatch bridge cancellation on a fresh session with a long DAP timeout.
      const cancelHarness = debugHarness({
        dap: new DapGateway({ lightTimeoutMs: 10_000, inspectionTimeoutMs: 10_000 }),
        customRequest: () => {
          customRequestEntered();
          return new Promise(() => undefined);
        },
      });
      enteredPromise = new Promise<void>((resolve) => {
        customRequestEntered = resolve;
      });
      const cancelHost = createHost(
        (request) =>
          cancelHarness.dispatcher.call(
            request.name,
            request.input,
            request.connectionId,
            request.signal,
          ),
        (context) => cancelHarness.dispatcher.onDisconnect(context.connectionId),
      );
      const cancelDescriptor = await cancelHost.listen();
      const cancelClient = await BridgeClient.connect(cancelDescriptor);
      try {
        const controller = new AbortController();
        const pendingContinue = cancelClient.callTool(
          "unity_debug_continue",
          { sessionRef: cancelHarness.selection.sessionRef },
          controller.signal,
        );
        await enteredPromise;
        controller.abort();
        await expect(pendingContinue).rejects.toMatchObject({
          detail: {
            code: "CANCELLED",
            retryable: false,
            currentState: "uncertain_after_cancel",
          },
        });

        // After post-dispatch cancellation of continue, session is isolated as mutation_uncertain.
        await expect(
          cancelClient.callTool("unity_debug_threads", {
            sessionRef: cancelHarness.selection.sessionRef,
          }),
        ).rejects.toMatchObject({
          detail: {
            code: "DAP_FAILURE",
            retryable: false,
            currentState: "uncertain_after_timeout",
          },
        });
      } finally {
        await cancelClient.close();
      }
    } finally {
      await client.close();
    }
  });
});
