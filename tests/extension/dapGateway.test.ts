import { describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";

import {
  DapGateway,
  isThreadUnavailableDapError,
} from "../../src/debug/dapGateway.js";

function sessionWith(response: unknown): vscode.DebugSession {
  return {
    customRequest: vi.fn(async () => response),
  } as unknown as vscode.DebugSession;
}

describe("DapGateway", () => {
  it("sends exact bounded inspection request bodies", async () => {
    const requests: Array<[string, unknown]> = [];
    const session = {
      customRequest: vi.fn(async (command: string, body: unknown) => {
        requests.push([command, body]);
        switch (command) {
          case "threads":
            return { threads: [{ id: 7, name: "Main Thread" }] };
          case "stackTrace":
            return { stackFrames: [{ id: 42, name: "Tick", line: 9, column: 2 }] };
          case "scopes":
            return { scopes: [{ name: "Locals", variablesReference: 91, expensive: false }] };
          case "variables":
            return { variables: [{ name: "health", value: "100", variablesReference: 0 }] };
          default:
            throw new Error("unexpected request");
        }
      }),
    } as unknown as vscode.DebugSession;
    const gateway = new DapGateway();

    await gateway.threads(session);
    await gateway.stackTrace(session, 7, 0, 20);
    await gateway.scopes(session, 42);
    await gateway.variables(session, 91, 3, 100);

    expect(requests).toEqual([
      ["threads", {}],
      ["stackTrace", { threadId: 7, startFrame: 0, levels: 20 }],
      ["scopes", { frameId: 42 }],
      ["variables", { variablesReference: 91, start: 3, count: 100 }],
    ]);
  });

  it("uses hover only for safe evaluation and repl only for explicit evaluation", async () => {
    const session = sessionWith({ result: "100", variablesReference: 0 });
    const gateway = new DapGateway();

    await gateway.evaluateSafe(session, 42, "health");
    await gateway.evaluateExplicit(session, 42, "ApplyDamage()");

    expect(session.customRequest).toHaveBeenNthCalledWith(1, "evaluate", {
      frameId: 42,
      expression: "health",
      context: "hover",
    });
    expect(session.customRequest).toHaveBeenNthCalledWith(2, "evaluate", {
      frameId: 42,
      expression: "ApplyDamage()",
      context: "repl",
    });
  });

  it("accepts managed frames without source locations using required zero line and column", async () => {
    const session = sessionWith({
      stackFrames: [{ id: 42, name: "Managed Frame", line: 0, column: 0 }],
    });

    await expect(new DapGateway().stackTrace(session, 7, 0, 20)).resolves.toEqual({
      stackFrames: [{ id: 42, name: "Managed Frame", line: 0, column: 0 }],
    });
  });

  it("sends exact control request bodies", async () => {
    const session = sessionWith({});
    const gateway = new DapGateway();

    await gateway.pause(session, 7);
    await gateway.continue(session, 7);
    await gateway.stepIn(session, 7);
    await gateway.next(session, 7);
    await gateway.stepOut(session, 7);

    expect(session.customRequest).toHaveBeenNthCalledWith(1, "pause", { threadId: 7 });
    expect(session.customRequest).toHaveBeenNthCalledWith(2, "continue", { threadId: 7 });
    expect(session.customRequest).toHaveBeenNthCalledWith(3, "stepIn", { threadId: 7 });
    expect(session.customRequest).toHaveBeenNthCalledWith(4, "next", { threadId: 7 });
    expect(session.customRequest).toHaveBeenNthCalledWith(5, "stepOut", { threadId: 7 });
  });

  it("accepts VS Code undefined results for adapter controls with no response body", async () => {
    const session = sessionWith(undefined);
    const gateway = new DapGateway();

    await expect(gateway.pause(session, 7)).resolves.toBeUndefined();
    await expect(gateway.continue(session, 7)).resolves.toBeUndefined();
    await expect(gateway.stepIn(session, 7)).resolves.toBeUndefined();
    await expect(gateway.next(session, 7)).resolves.toBeUndefined();
    await expect(gateway.stepOut(session, 7)).resolves.toBeUndefined();
  });

  it("accepts VS Code null results for successful empty control response bodies", async () => {
    const session = sessionWith(null);
    const gateway = new DapGateway();

    await expect(gateway.pause(session, 7)).resolves.toBeUndefined();
    await expect(gateway.continue(session, 7)).resolves.toBeUndefined();
    await expect(gateway.stepIn(session, 7)).resolves.toBeUndefined();
    await expect(gateway.next(session, 7)).resolves.toBeUndefined();
    await expect(gateway.stepOut(session, 7)).resolves.toBeUndefined();
  });

  it("rejects actual DAP errors and malformed bodies for continue", async () => {
    const rejectingSession = {
      customRequest: vi.fn(async () => {
        throw new Error("Thread is not stopped");
      }),
    } as unknown as vscode.DebugSession;
    await expect(new DapGateway().continue(rejectingSession, 7))
      .rejects.toMatchObject({ code: "DAP_FAILURE" });

    for (const invalid of [false, "ok", 42, [], { allThreadsContinued: "true" }]) {
      await expect(new DapGateway().continue(sessionWith(invalid), 7))
        .rejects.toMatchObject({ code: "DAP_FAILURE" });
    }
  });

  it("classifies only adapter thread-unavailable rejections on control customRequest", async () => {
    const unavailableSession = {
      customRequest: vi.fn(async () => {
        throw new Error("Thread is no longer available. Refresh the debug view.");
      }),
    } as unknown as vscode.DebugSession;
    const generalErrorSession = {
      customRequest: vi.fn(async () => {
        throw new Error("Execution control request failed.");
      }),
    } as unknown as vscode.DebugSession;

    let caughtUnavailable: unknown;
    try {
      await new DapGateway().continue(unavailableSession, 7);
    } catch (error) {
      caughtUnavailable = error;
    }
    expect(caughtUnavailable).toMatchObject({ code: "DAP_FAILURE" });
    expect(Object.keys(caughtUnavailable as Record<string, unknown>).sort()).toEqual([
      "action",
      "code",
      "currentState",
      "message",
      "retryable",
    ]);
    expect(isThreadUnavailableDapError(caughtUnavailable)).toBe(true);

    let caughtGeneral: unknown;
    try {
      await new DapGateway().continue(generalErrorSession, 7);
    } catch (error) {
      caughtGeneral = error;
    }
    expect(caughtGeneral).toMatchObject({ code: "DAP_FAILURE" });
    expect(isThreadUnavailableDapError(caughtGeneral)).toBe(false);

    let caughtParse: unknown;
    try {
      await new DapGateway().continue(sessionWith("malformed"), 7);
    } catch (error) {
      caughtParse = error;
    }
    expect(isThreadUnavailableDapError(caughtParse)).toBe(false);

    let caughtEval: unknown;
    try {
      await new DapGateway().evaluateSafe(unavailableSession, 4, "x");
    } catch (error) {
      caughtEval = error;
    }
    expect(isThreadUnavailableDapError(caughtEval)).toBe(false);
  });

  it("records sanitized diagnostics for DAP failures without exposing private paths or expressions", async () => {
    const events: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const gateway = new DapGateway((event, details) => {
      events.push({ event, details });
    });

    const rejectingControl = {
      customRequest: vi.fn(async () => {
        const error = new Error("Continue rejected at C:\\private\\Player.cs") as Error & { code?: string };
        error.code = "E_NOT_STOPPED";
        throw error;
      }),
    } as unknown as vscode.DebugSession;
    await expect(gateway.continue(rejectingControl, 7)).rejects.toMatchObject({ code: "DAP_FAILURE" });

    const rejectingEval = {
      customRequest: vi.fn(async () => {
        throw new Error("Failed evaluating secretToken == 12345");
      }),
    } as unknown as vscode.DebugSession;
    await expect(gateway.evaluateSafe(rejectingEval, 4, "secretToken == 12345"))
      .rejects.toMatchObject({ code: "DAP_FAILURE" });

    await expect(gateway.continue(sessionWith("unexpected-string"), 7))
      .rejects.toMatchObject({ code: "DAP_FAILURE" });

    expect(events).toEqual([
      {
        event: "dap.failure",
        details: {
          command: "continue",
          stage: "custom_request",
          errorName: "Error",
          errorCode: "E_NOT_STOPPED",
          detail: "Continue rejected at <path>",
        },
      },
      {
        event: "dap.failure",
        details: {
          command: "evaluate",
          stage: "custom_request",
          errorName: "Error",
        },
      },
      {
        event: "dap.failure",
        details: {
          command: "continue",
          stage: "parse_response",
          responseType: "string",
          errorName: "TypeError",
          detail: "invalid DAP response",
        },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("C:\\\\private");
    expect(JSON.stringify(events)).not.toContain("secretToken");
  });

  it.each([
    ["threads", { threads: [{ id: 1, name: "ok" }, { id: 0, name: "bad" }] }],
    ["stackTrace", { stackFrames: [{ id: 4, name: "Tick", line: 1 }] }],
    ["scopes", { scopes: [{ name: "Locals", variablesReference: -1 }] }],
    ["variables", { variables: [{ name: "x", value: 1, variablesReference: 0 }] }],
    ["evaluate", { result: "ok", variablesReference: Number.NaN }],
  ])("sanitizes malformed nested %s responses", async (command, response) => {
    const privateValue = "C:\\private\\secret.cs";
    const session = sessionWith(response);
    const gateway = new DapGateway();
    const operation = command === "threads"
      ? gateway.threads(session)
      : command === "stackTrace"
      ? gateway.stackTrace(session, 1, 0, 20)
      : command === "scopes"
      ? gateway.scopes(session, 1)
      : command === "variables"
      ? gateway.variables(session, 1, 0, 100)
      : gateway.evaluateSafe(session, 1, privateValue);

    const error = await operation.catch((value) => value);
    expect(error).toMatchObject({ code: "DAP_FAILURE" });
    expect(Object.isFrozen(error)).toBe(true);
    expect(JSON.stringify(error)).not.toContain("private");
  });

  it.each([
    { id: 4, name: "Tick", column: 1 },
    { id: 4, name: "Tick", line: 1 },
    { id: 4, name: "Tick", line: "1", column: 1 },
    { id: 4, name: "Tick", line: 1, column: "1" },
  ])("rejects a stack frame missing or mistyping required locations", async (frame) => {
    const session = sessionWith({ stackFrames: [frame] });

    await expect(new DapGateway().stackTrace(session, 7, 0, 20))
      .rejects.toMatchObject({ code: "DAP_FAILURE" });
  });

  it.each([
    { name: "Locals", variablesReference: 1 },
    { name: "Locals", variablesReference: 1, expensive: "false" },
  ])("rejects a scope without a required boolean expensive field", async (scope) => {
    const session = sessionWith({ scopes: [scope] });

    await expect(new DapGateway().scopes(session, 42))
      .rejects.toMatchObject({ code: "DAP_FAILURE" });
  });

  it("sanitizes customRequest throws without echoing private details", async () => {
    const session = {
      customRequest: vi.fn(async () => {
        throw new Error("expression ApplyDamage() at C:\\private\\Player.cs");
      }),
    } as unknown as vscode.DebugSession;

    const error = await new DapGateway().evaluateExplicit(session, 9, "ApplyDamage()")
      .catch((value) => value);

    expect(error).toEqual({
      code: "DAP_FAILURE",
      message: "The debugger request failed.",
      retryable: false,
      currentState: "unknown",
      action: "Check debugger status before retrying the request.",
    });
    expect(Object.isFrozen(error)).toBe(true);
  });

  it("sanitizes invalid local handles and expressions before customRequest", async () => {
    const session = sessionWith({ stackFrames: [] });
    const gateway = new DapGateway();

    for (const operation of [
      gateway.stackTrace(session, 0, 0, 20),
      gateway.stackTrace(session, 9, 0, 21),
      gateway.variables(session, 9, -1, 100),
      gateway.variables(session, 9, 0, 101),
      gateway.evaluateSafe(session, 4, ""),
      gateway.evaluateExplicit(session, 4, "x".repeat(4_097)),
    ]) {
      await expect(operation).rejects.toMatchObject({ code: "DAP_FAILURE" });
    }
    expect(session.customRequest).not.toHaveBeenCalled();
  });

  it("times out read requests as retryable, traps late settlements, and notifies onOrphaned", async () => {
    let settleLate!: (value: unknown) => void;
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const session = {
      customRequest: vi.fn(() => new Promise((resolve) => { settleLate = resolve; })),
    } as unknown as vscode.DebugSession;
    const gateway = new DapGateway({
      diagnostics: (event, details) => { diagnostics.push({ event, details }); },
      lightTimeoutMs: 25,
      inspectionTimeoutMs: 25,
    });
    const orphans: Array<{ command: string; category: string; reason: string; settled: Promise<string> }> = [];

    await expect(
      gateway.threads(session, {
        sessionRef: "session-1",
        onOrphaned: (orphan) => { orphans.push(orphan); },
      }),
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      currentState: "adapter_unresponsive",
    });

    expect(orphans).toHaveLength(1);
    expect(orphans[0]).toMatchObject({
      command: "threads",
      category: "read",
      reason: "timeout",
    });
    expect(diagnostics.some((entry) =>
      entry.event === "dap.timeout" &&
      entry.details?.command === "threads" &&
      entry.details?.category === "read" &&
      entry.details?.dispatched === true
    )).toBe(true);

    settleLate({ threads: [] });
    await expect(orphans[0]!.settled).resolves.toBe("resolved");
    expect(diagnostics.some((entry) =>
      entry.event === "dap.late_settled" &&
      entry.details?.command === "threads" &&
      entry.details?.outcome === "resolved"
    )).toBe(true);
  });

  it("conservatively classifies evaluateSafe and setExceptionBreakpoints as mutation_side_effect on timeout and post-dispatch cancel", async () => {
    let rejectLate!: (reason: unknown) => void;
    const session = {
      customRequest: vi.fn(() => new Promise((_, reject) => { rejectLate = reject; })),
    } as unknown as vscode.DebugSession;
    const gateway = new DapGateway({
      lightTimeoutMs: 25,
      inspectionTimeoutMs: 25,
    });
    const orphans: Array<{ command: string; category: string; reason: string; settled: Promise<string> }> = [];

    await expect(
      gateway.evaluateSafe(session, 4, "player.Health", {
        onOrphaned: (orphan) => { orphans.push(orphan); },
      }),
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });
    expect(orphans[0]).toMatchObject({
      command: "evaluate",
      category: "mutation_side_effect",
      reason: "timeout",
    });

    // Late rejection must be safely trapped without unhandled rejection.
    rejectLate(new Error("late adapter failure"));
    await expect(orphans[0]!.settled).resolves.toBe("rejected");

    const controller = new AbortController();
    const pendingExbp = gateway.setExceptionBreakpoints(session, ["uncaught"], {
      signal: controller.signal,
      onOrphaned: (orphan) => { orphans.push(orphan); },
    });
    controller.abort();
    await expect(pendingExbp).rejects.toMatchObject({
      code: "CANCELLED",
      retryable: false,
      currentState: "uncertain_after_cancel",
    });
    expect(orphans[1]).toMatchObject({
      command: "setExceptionBreakpoints",
      category: "mutation_side_effect",
      reason: "cancelled",
    });
  });

  it("returns retryable CANCELLED before dispatch and on post-dispatch read cancel, and NOT_ATTACHED on sessionSignal abort", async () => {
    const session = {
      customRequest: vi.fn(() => new Promise(() => undefined)),
    } as unknown as vscode.DebugSession;
    const gateway = new DapGateway({ lightTimeoutMs: 5_000 });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      gateway.continue(session, 7, { signal: preAborted.signal }),
    ).rejects.toMatchObject({
      code: "CANCELLED",
      retryable: true,
    });
    expect(session.customRequest).not.toHaveBeenCalled();

    const readController = new AbortController();
    const pendingRead = gateway.threads(session, { signal: readController.signal });
    readController.abort();
    await expect(pendingRead).rejects.toMatchObject({
      code: "CANCELLED",
      retryable: true,
    });

    const sessionController = new AbortController();
    const pendingForTermination = gateway.stackTrace(session, 7, 0, 20, {
      sessionSignal: sessionController.signal,
    });
    sessionController.abort();
    await expect(pendingForTermination).rejects.toMatchObject({
      code: "NOT_ATTACHED",
    });
  });

  it("runs beforeDispatch synchronously before customRequest and rejects zero-timeout without dispatching", async () => {
    const session = sessionWith({ threads: [] });
    const gateway = new DapGateway();

    await expect(
      gateway.threads(session, {
        beforeDispatch: () => {
          throw {
            code: "DAP_FAILURE",
            message: "blocked",
            retryable: false,
            currentState: "uncertain_after_timeout",
            action: "terminate",
          };
        },
      }),
    ).rejects.toMatchObject({
      code: "DAP_FAILURE",
      currentState: "uncertain_after_timeout",
    });

    await expect(
      gateway.threads(session, { timeoutMs: 0 }),
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      currentState: "queue_timeout",
    });
    expect(session.customRequest).not.toHaveBeenCalled();
  });
});
