import { describe, expect, it } from "vitest";

import { DapGateway } from "../../src/debug/dapGateway.js";
import {
  debugHarness,
  defaultDapResponse,
  makeDebugSession,
} from "./debugToolsHarness.js";

describe("ToolDispatcher execution control", () => {
  it("pauses only a running session using an internally selected raw thread", async () => {
    const harness = debugHarness();
    harness.states.set(harness.session.id, Object.freeze({
      phase: "running",
      stopGeneration: 4,
      eventSequence: 12,
    }));

    await expect(harness.dispatcher.call("unity_debug_pause", {
      sessionRef: harness.selection.sessionRef,
    })).resolves.toEqual({
      sessionRef: harness.selection.sessionRef,
      state: "running",
      stopGeneration: 4,
      eventSequence: 12,
      transitioning: true,
    });
    expect(harness.queue.writes).toBe(1);
    expect(harness.customRequest.mock.calls).toEqual([
      ["threads", {}],
      ["pause", { threadId: 71 }],
    ]);
    expect(JSON.stringify(await harness.dispatcher.call("unity_debug_status", {
      sessionRef: harness.selection.sessionRef,
    }))).not.toContain("71");
  });

  it("invalidates references before continue and blocks inspection until an observed transition", async () => {
    let release!: (value: unknown) => void;
    const harness = debugHarness({
      customRequest: async (command) => command === "continue"
        ? new Promise((resolve) => { release = resolve; })
        : defaultDapResponse(command),
    });
    const threads = await harness.dispatcher.call("unity_debug_threads", {
      sessionRef: harness.selection.sessionRef,
    }) as { threads: Array<{ threadRef: string }> };
    const continuing = harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.references.activeReferenceCount).toBe(0);
    expect(harness.customRequest).toHaveBeenLastCalledWith("continue", { threadId: 71 });
    release({});
    await expect(continuing).resolves.toMatchObject({
      sessionRef: harness.selection.sessionRef,
      state: "running",
      stopGeneration: 3,
      eventSequence: 11,
      transitioning: true,
    });

    await expect(harness.dispatcher.call("unity_debug_threads", {
      sessionRef: harness.selection.sessionRef,
    })).rejects.toMatchObject({ code: "NOT_STOPPED" });
    await expect(harness.dispatcher.call("unity_debug_stack_trace", {
      sessionRef: harness.selection.sessionRef,
      threadRef: threads.threads[0].threadRef,
    })).rejects.toMatchObject({ code: "NOT_STOPPED" });

    harness.states.set(harness.session.id, Object.freeze({
      phase: "running",
      stopGeneration: 4,
      eventSequence: 12,
    }));
    harness.dispatcher.onSessionStateChanged(harness.selection.sessionRef);
    await expect(harness.dispatcher.call("unity_debug_threads", {
      sessionRef: harness.selection.sessionRef,
    })).rejects.toMatchObject({ code: "NOT_STOPPED" });
  });

  it.each([
    ["in", "stepIn"],
    ["over", "next"],
    ["out", "stepOut"],
  ] as const)("maps step %s to exact DAP %s", async (kind, command) => {
    const harness = debugHarness();

    await expect(harness.dispatcher.call("unity_debug_step", {
      sessionRef: harness.selection.sessionRef,
      kind,
    })).resolves.toMatchObject({
      sessionRef: harness.selection.sessionRef,
      state: "running",
      stopGeneration: 3,
      eventSequence: 11,
      transitioning: true,
      kind,
    });
    expect(harness.customRequest).toHaveBeenLastCalledWith(command, { threadId: 71 });
  });

  it("clears a failed control transition while keeping old refs stale", async () => {
    let failContinue = true;
    const harness = debugHarness({
      customRequest: async (command) => {
        if (command === "continue" && failContinue) {
          failContinue = false;
          throw new Error("private adapter detail");
        }
        return defaultDapResponse(command);
      },
    });
    const before = await harness.dispatcher.call("unity_debug_threads", {
      sessionRef: harness.selection.sessionRef,
    }) as { threads: Array<{ threadRef: string }> };

    await expect(harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    })).rejects.toMatchObject({ code: "DAP_FAILURE" });
    const after = await harness.dispatcher.call("unity_debug_threads", {
      sessionRef: harness.selection.sessionRef,
    }) as { threads: Array<{ threadRef: string }> };
    expect(after.threads).toHaveLength(2);
    await expect(harness.dispatcher.call("unity_debug_stack_trace", {
      sessionRef: harness.selection.sessionRef,
      threadRef: before.threads[0].threadRef,
    })).rejects.toMatchObject({ code: "STALE_REFERENCE" });
  });

  it("prevents duplicate controls while the first transition awaits an observed event", async () => {
    const harness = debugHarness();
    await harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    }, "client-1");

    await expect(harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    }, "client-2")).rejects.toMatchObject({ code: "NOT_STOPPED" });
    expect(harness.customRequest.mock.calls.filter(([command]) => command === "continue")).toHaveLength(1);
  });

  it("reports fresh projector metadata and clears transitioning when a control event was observed", async () => {
    let observeControl = () => undefined;
    const harness = debugHarness({
      customRequest: async (command) => {
        if (command === "continue") {
          observeControl();
          return { allThreadsContinued: true };
        }
        return defaultDapResponse(command);
      },
    });
    observeControl = () => {
      harness.states.set(harness.session.id, Object.freeze({
        phase: "running",
        stopGeneration: 4,
        eventSequence: 12,
      }));
    };

    await expect(harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    })).resolves.toEqual({
      sessionRef: harness.selection.sessionRef,
      state: "running",
      stopGeneration: 4,
      eventSequence: 12,
      transitioning: false,
    });
  });

  it("does not report control success when the session is removed during customRequest", async () => {
    let release!: (value: unknown) => void;
    const harness = debugHarness({
      customRequest: async (command) => command === "continue"
        ? new Promise((resolve) => { release = resolve; })
        : defaultDapResponse(command),
    });
    const pending = harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    });
    await Promise.resolve();
    await Promise.resolve();
    harness.sessions.remove(harness.session);
    release({ allThreadsContinued: true });

    await expect(pending).rejects.toMatchObject({ code: "NOT_ATTACHED" });
    expect(harness.references.activeReferenceCount).toBe(0);
  });

  it("rejects a replacement DebugSession object after a pending pause succeeds", async () => {
    let release!: (value: unknown) => void;
    const harness = debugHarness({
      customRequest: async (command) => command === "pause"
        ? new Promise((resolve) => { release = resolve; })
        : defaultDapResponse(command),
    });
    harness.states.set(harness.session.id, Object.freeze({
      phase: "running",
      stopGeneration: 4,
      eventSequence: 12,
    }));
    const pending = harness.dispatcher.call("unity_debug_pause", {
      sessionRef: harness.selection.sessionRef,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const replacement = makeDebugSession(harness.session.id, async () => ({}));
    harness.sessions.register(replacement, true);
    harness.states.set(replacement.id, Object.freeze({
      phase: "running",
      stopGeneration: 4,
      eventSequence: 12,
    }));
    release(undefined);

    await expect(pending).rejects.toMatchObject({ code: "STALE_REFERENCE" });
    expect(harness.references.activeReferenceCount).toBe(0);
  });

  it("cancels queued controls on abort, disconnect, or trust revocation before DAP", async () => {
    for (const cancel of ["abort", "disconnect", "trust"] as const) {
      const harness = debugHarness();
      let release!: () => void;
      const blocker = harness.queue.write(harness.selection.sessionRef, async () =>
        new Promise<void>((resolve) => { release = resolve; })
      );
      await Promise.resolve();
      const controller = new AbortController();
      const control = harness.dispatcher.call("unity_debug_continue", {
        sessionRef: harness.selection.sessionRef,
      }, "queued-client", controller.signal);
      if (cancel === "abort") controller.abort();
      if (cancel === "disconnect") harness.dispatcher.onDisconnect("queued-client");
      if (cancel === "trust") harness.setTrusted(false);
      release();
      await blocker;

      await expect(control).rejects.toMatchObject({
        code: cancel === "trust" ? "WORKSPACE_UNTRUSTED" : "CANCELLED",
      });
      expect(harness.customRequest).not.toHaveBeenCalled();
    }
  });

  it("falls back to threads when stopped state.threadId was invalidated for continue", async () => {
    const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const harness = debugHarness({
      diagnostics: (event, details) => events.push({ event, details }),
    });
    harness.states.set(harness.session.id, Object.freeze({
      phase: "stopped",
      stopGeneration: 3,
      eventSequence: 11,
      reason: "pause",
    }));

    await expect(harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    })).resolves.toMatchObject({
      state: "running",
      stopGeneration: 3,
      transitioning: true,
    });
    expect(harness.customRequest.mock.calls).toEqual([
      ["threads", {}],
      ["continue", { threadId: 71 }],
    ]);
    expect(events).toEqual([
      {
        event: "control.thread_lookup",
        details: {
          sessionRef: harness.selection.sessionRef,
          command: "continue",
          reason: "state_thread_missing",
        },
      },
      {
        event: "control.request",
        details: {
          sessionRef: harness.selection.sessionRef,
          command: "continue",
          threadId: 71,
          threadSource: "threads_fallback",
          retry: false,
        },
      },
    ]);
  });

  it("retries continue at most once with a refreshed thread after Thread is no longer available", async () => {
    const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
    let continueCalls = 0;
    const harness = debugHarness({
      diagnostics: (event, details) => events.push({ event, details }),
      customRequest: async (command, body) => {
        if (command === "continue") {
          continueCalls += 1;
          if (continueCalls === 1) {
            throw new Error("Thread is no longer available. Refresh the debug view.");
          }
          expect(body).toEqual({ threadId: 72 });
          return { allThreadsContinued: true };
        }
        if (command === "threads") {
          return { threads: [{ id: 72, name: "Thread #2" }, { id: 73, name: "Thread #3" }] };
        }
        return defaultDapResponse(command);
      },
    });

    await expect(harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    })).resolves.toMatchObject({
      state: "running",
      stopGeneration: 3,
      transitioning: true,
    });
    expect(harness.customRequest.mock.calls).toEqual([
      ["continue", { threadId: 71 }],
      ["threads", {}],
      ["continue", { threadId: 72 }],
    ]);
    expect(events.some((entry) =>
      entry.event === "control.request" &&
      entry.details?.threadId === 71 &&
      entry.details?.threadSource === "state" &&
      entry.details?.retry === false
    )).toBe(true);
    expect(events.some((entry) =>
      entry.event === "control.thread_lookup" &&
      entry.details?.reason === "thread_unavailable_retry" &&
      entry.details?.previousThreadId === 71
    )).toBe(true);
    expect(events.some((entry) =>
      entry.event === "control.request" &&
      entry.details?.threadId === 72 &&
      entry.details?.threadSource === "threads_retry" &&
      entry.details?.retry === true
    )).toBe(true);
    expect(events.some((entry) =>
      entry.event === "control.retry" &&
      entry.details?.outcome === "succeeded" &&
      entry.details?.retryThreadId === 72
    )).toBe(true);
  });

  it("caps continue thread-unavailable retry at one attempt and never retries general DAP_FAILURE", async () => {
    // Persistent thread-unavailable error retries exactly once (2 continue calls total).
    {
      const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
      const harness = debugHarness({
        diagnostics: (event, details) => events.push({ event, details }),
        customRequest: async (command) => {
          if (command === "continue") {
            throw new Error("Thread is no longer available. Refresh the debug view.");
          }
          return defaultDapResponse(command);
        },
      });

      await expect(harness.dispatcher.call("unity_debug_continue", {
        sessionRef: harness.selection.sessionRef,
      })).rejects.toMatchObject({ code: "DAP_FAILURE" });
      expect(harness.customRequest.mock.calls).toEqual([
        ["continue", { threadId: 71 }],
        ["threads", {}],
        ["continue", { threadId: 72 }],
      ]);
      expect(events.some((entry) =>
        entry.event === "control.retry" && entry.details?.outcome === "failed"
      )).toBe(true);
    }

    // General DAP failure must never query threads or retry.
    {
      const harness = debugHarness({
        customRequest: async (command) => {
          if (command === "continue") {
            throw new Error("Execution control request failed.");
          }
          return defaultDapResponse(command);
        },
      });

      await expect(harness.dispatcher.call("unity_debug_continue", {
        sessionRef: harness.selection.sessionRef,
      })).rejects.toMatchObject({ code: "DAP_FAILURE" });
      expect(harness.customRequest.mock.calls).toEqual([
        ["continue", { threadId: 71 }],
      ]);
    }
  });

  it("aborts continue retry when state, generation, or AbortSignal changes before retry", async () => {
    // Case 1: stopGeneration advances while refreshing threads.
    {
      const harness = debugHarness({
        customRequest: async (command) => {
          if (command === "continue") {
            throw new Error("Thread is no longer available. Refresh the debug view.");
          }
          if (command === "threads") {
            harness.states.set(harness.session.id, Object.freeze({
              phase: "stopped",
              stopGeneration: 4,
              eventSequence: 12,
              reason: "pause",
              threadId: 72,
            }));
            return defaultDapResponse(command);
          }
          return defaultDapResponse(command);
        },
      });

      await expect(harness.dispatcher.call("unity_debug_continue", {
        sessionRef: harness.selection.sessionRef,
      })).rejects.toMatchObject({ code: "STALE_REFERENCE" });
      expect(harness.customRequest.mock.calls).toEqual([
        ["continue", { threadId: 71 }],
        ["threads", {}],
      ]);
    }

    // Case 2: AbortSignal aborts before retry executes.
    {
      const controller = new AbortController();
      const harness = debugHarness({
        customRequest: async (command) => {
          if (command === "continue") {
            controller.abort();
            throw new Error("Thread is no longer available. Refresh the debug view.");
          }
          return defaultDapResponse(command);
        },
      });

      await expect(harness.dispatcher.call(
        "unity_debug_continue",
        { sessionRef: harness.selection.sessionRef },
        "client-1",
        controller.signal,
      )).rejects.toMatchObject({ code: "CANCELLED" });
      expect(harness.customRequest.mock.calls).toEqual([
        ["continue", { threadId: 71 }],
      ]);
    }
  });

  it("retries pause at most once after Thread is no longer available and revalidates running state", async () => {
    // Succeeds on single retry with refreshed thread list.
    {
      const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
      let pauseCalls = 0;
      let threadCalls = 0;
      const harness = debugHarness({
        diagnostics: (event, details) => events.push({ event, details }),
        customRequest: async (command) => {
          if (command === "threads") {
            threadCalls += 1;
            return threadCalls === 1
              ? { threads: [{ id: 71, name: "Worker #1" }] }
              : { threads: [{ id: 72, name: "Main Thread" }] };
          }
          if (command === "pause") {
            pauseCalls += 1;
            if (pauseCalls === 1) {
              throw new Error("Thread is no longer available. Refresh the debug view.");
            }
            return undefined;
          }
          return defaultDapResponse(command);
        },
      });
      harness.states.set(harness.session.id, Object.freeze({
        phase: "running",
        stopGeneration: 4,
        eventSequence: 12,
      }));

      await expect(harness.dispatcher.call("unity_debug_pause", {
        sessionRef: harness.selection.sessionRef,
      })).resolves.toMatchObject({
        state: "running",
        stopGeneration: 4,
        transitioning: true,
      });
      expect(harness.customRequest.mock.calls).toEqual([
        ["threads", {}],
        ["pause", { threadId: 71 }],
        ["threads", {}],
        ["pause", { threadId: 72 }],
      ]);
      expect(events.some((entry) =>
        entry.event === "control.retry" &&
        entry.details?.command === "pause" &&
        entry.details?.outcome === "succeeded"
      )).toBe(true);
    }

    // Does not retry pause if session transitioned to stopped before retry.
    {
      const harness = debugHarness({
        customRequest: async (command) => {
          if (command === "pause") {
            harness.states.set(harness.session.id, Object.freeze({
              phase: "stopped",
              stopGeneration: 5,
              eventSequence: 13,
              reason: "breakpoint",
              threadId: 72,
            }));
            throw new Error("Thread is no longer available. Refresh the debug view.");
          }
          return defaultDapResponse(command);
        },
      });
      harness.states.set(harness.session.id, Object.freeze({
        phase: "running",
        stopGeneration: 4,
        eventSequence: 12,
      }));

      await expect(harness.dispatcher.call("unity_debug_pause", {
        sessionRef: harness.selection.sessionRef,
      })).rejects.toMatchObject({ code: "STALE_REFERENCE" });
      expect(harness.customRequest.mock.calls).toEqual([
        ["threads", {}],
        ["pause", { threadId: 71 }],
      ]);
    }
  });

  it("fails closed for step when stopped threadId is missing or rejected as unavailable", async () => {
    // Missing/invalidated state.threadId must NOT call threads or step an arbitrary thread.
    for (const kind of ["in", "over", "out"] as const) {
      const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
      const harness = debugHarness({
        diagnostics: (event, details) => events.push({ event, details }),
      });
      harness.states.set(harness.session.id, Object.freeze({
        phase: "stopped",
        stopGeneration: 3,
        eventSequence: 11,
        reason: "pause",
      }));

      await expect(harness.dispatcher.call("unity_debug_step", {
        sessionRef: harness.selection.sessionRef,
        kind,
      })).rejects.toMatchObject({
        code: "DAP_FAILURE",
        retryable: false,
        currentState: "stopped",
      });
      expect(harness.customRequest).not.toHaveBeenCalled();
      expect(events.some((entry) =>
        entry.event === "control.step_rejected" &&
        entry.details?.reason === "stopped_thread_unavailable"
      )).toBe(true);
    }

    // Adapter Thread is no longer available during step must NOT retry on another thread.
    {
      const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
      const harness = debugHarness({
        diagnostics: (event, details) => events.push({ event, details }),
        customRequest: async (command) => {
          if (command === "next") {
            throw new Error("Thread is no longer available. Refresh the debug view.");
          }
          return defaultDapResponse(command);
        },
      });

      await expect(harness.dispatcher.call("unity_debug_step", {
        sessionRef: harness.selection.sessionRef,
        kind: "over",
      })).rejects.toMatchObject({ code: "DAP_FAILURE" });
      expect(harness.customRequest.mock.calls).toEqual([
        ["next", { threadId: 71 }],
      ]);
      expect(events.some((entry) =>
        entry.event === "control.step_rejected" &&
        entry.details?.reason === "adapter_thread_unavailable" &&
        entry.details?.threadId === 71
      )).toBe(true);
    }
  });

  it("isolates as mutation_uncertain on continue/step/pause timeout and keeps isolation even after late settlement until termination", async () => {
    let settleLateContinue!: (value: unknown) => void;
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const harness = debugHarness({
      dap: new DapGateway({
        diagnostics: (event, details) => { diagnostics.push({ event, details }); },
        lightTimeoutMs: 25,
        inspectionTimeoutMs: 25,
      }),
      diagnostics: (event, details) => { diagnostics.push({ event, details }); },
      customRequest: async (command) => {
        if (command === "continue") {
          return await new Promise((resolve) => { settleLateContinue = resolve; });
        }
        return defaultDapResponse(command);
      },
    });

    await expect(harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    })).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });

    // Late settlement of a mutation does NOT auto-recover mutation_uncertain.
    settleLateContinue({});
    await Promise.resolve();
    await Promise.resolve();

    await expect(harness.dispatcher.call("unity_debug_threads", {
      sessionRef: harness.selection.sessionRef,
    })).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });

    // Termination clears isolation metadata cleanly.
    harness.sessions.remove(harness.session);
    harness.dispatcher.onSessionStateChanged(harness.selection.sessionRef);
    expect(diagnostics.some((entry) =>
      entry.event === "dap.session_isolation_cleared" &&
      entry.details?.previousIsolation === "mutation_uncertain"
    )).toBe(true);
  });

  it("marks post-dispatch cancellation of state-changing control requests as non-retryable and isolates the session", async () => {
    const harness = debugHarness({
      dap: new DapGateway({ lightTimeoutMs: 5_000, inspectionTimeoutMs: 5_000 }),
      customRequest: async (command) => {
        if (command === "next") {
          return await new Promise(() => undefined);
        }
        return defaultDapResponse(command);
      },
    });
    const controller = new AbortController();
    const pendingStep = harness.dispatcher.call("unity_debug_step", {
      sessionRef: harness.selection.sessionRef,
      kind: "over",
    }, "default", controller.signal);
    await Promise.resolve();
    controller.abort();

    await expect(pendingStep).rejects.toMatchObject({
      code: "CANCELLED",
      retryable: false,
      currentState: "uncertain_after_cancel",
    });

    // Follow-up control/inspection fails closed with mutation_uncertain.
    await expect(harness.dispatcher.call("unity_debug_continue", {
      sessionRef: harness.selection.sessionRef,
    })).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });
    expect(harness.customRequest.mock.calls).toEqual([["next", { threadId: 71 }]]);
  });

  it("treats pause threads-lookup timeout as read_in_flight without dispatching pause and recovers after late threads response", async () => {
    let settleThreads!: (value: unknown) => void;
    let threadsCalls = 0;
    const harness = debugHarness({
      dap: new DapGateway({ lightTimeoutMs: 25, inspectionTimeoutMs: 25 }),
      customRequest: async (command) => {
        if (command === "threads") {
          threadsCalls += 1;
          if (threadsCalls === 1) {
            return await new Promise((resolve) => { settleThreads = resolve; });
          }
        }
        return defaultDapResponse(command);
      },
    });
    harness.states.set(harness.session.id, Object.freeze({
      phase: "running",
      stopGeneration: 4,
      eventSequence: 12,
    }));

    await expect(harness.dispatcher.call("unity_debug_pause", {
      sessionRef: harness.selection.sessionRef,
    })).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      currentState: "adapter_unresponsive",
    });
    expect(harness.customRequest.mock.calls).toEqual([["threads", {}]]);

    // Late threads response recovers read_in_flight so a retry succeeds.
    settleThreads(defaultDapResponse("threads"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(harness.dispatcher.call("unity_debug_pause", {
      sessionRef: harness.selection.sessionRef,
    })).resolves.toMatchObject({
      sessionRef: harness.selection.sessionRef,
      state: "running",
      transitioning: true,
    });
  });
});
