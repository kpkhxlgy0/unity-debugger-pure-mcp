import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";

import { SessionCommandQueue } from "../../src/debug/commandQueue.js";
import { DapGateway } from "../../src/debug/dapGateway.js";
import type { DiagnosticSink } from "../../src/debug/diagnostics.js";
import { SessionRegistry } from "../../src/debug/sessionRegistry.js";
import type { DebugSessionState } from "../../src/debug/stateProjector.js";
import type { PublicEditorTarget } from "../../src/dependencyAdapter.js";
import { ToolDispatcher } from "../../src/tools/toolDispatcher.js";

const firstRoot = "H:\\workspace\\MyGame";
const secondRoot = "H:\\workspace\\OtherGame";

const firstTarget: PublicEditorTarget = Object.freeze({
  targetId: "target-1",
  processId: 4312,
  projectName: "MyGame",
  workspaceRoot: firstRoot,
  projectVersion: "2022.3.50f1",
  source: "advertisement",
});

function debugSession(
  id: string,
  workspaceRoot = firstRoot,
  customRequest: (command: string, args?: unknown) => PromiseLike<unknown> =
    vi.fn(async () => ({})),
): vscode.DebugSession {
  return {
    id,
    type: "unity-debugger-pure",
    name: "Attach to Unity Debugger Pure",
    workspaceFolder: {
      index: 0,
      name: path.win32.basename(workspaceRoot),
      uri: { fsPath: workspaceRoot },
    },
    configuration: {},
    customRequest,
    getDebugProtocolBreakpoint: vi.fn(),
  } as unknown as vscode.DebugSession;
}

function state(
  phase: DebugSessionState["phase"] = "running",
  eventSequence = 0,
): DebugSessionState {
  return Object.freeze({ phase, stopGeneration: 0, eventSequence });
}

interface HarnessOptions {
  readonly trusted?: boolean;
  readonly targets?: readonly PublicEditorTarget[];
  readonly roots?: readonly string[];
  readonly stateForSession?: (
    session: vscode.DebugSession,
  ) => DebugSessionState | undefined;
  readonly stopDebugging?: (session: vscode.DebugSession) => PromiseLike<void>;
  readonly stopDebuggingTimeoutMs?: number;
  readonly dap?: DapGateway;
  readonly diagnostics?: DiagnosticSink;
}

function harness(options: HarnessOptions = {}) {
  let now = 1_000;
  let trusted = options.trusted ?? true;
  let currentRoots = options.roots ?? [firstRoot, `${firstRoot}\\.`, secondRoot];
  let entropy = 1;
  const sessions = new SessionRegistry(() => Buffer.alloc(16, entropy++));
  const states = new Map<string, DebugSessionState>();
  const discoverTargets = vi.fn(async () => options.targets ?? [firstTarget]);
  const startAttach = vi.fn(async (targetId: string) => {
    const session = debugSession(`started-${targetId}`);
    sessions.register(session, true);
    states.set(session.id, state("starting"));
    return { sessionId: session.id, targetId };
  });
  const stopDebugging = vi.fn(options.stopDebugging ?? (async () => undefined));
  const breakpointRegistry = {
    list: vi.fn(() => []),
    add: vi.fn(() => ({ breakpointRef: "breakpoint-1" })),
    remove: vi.fn(),
  };
  const dispatcher = new ToolDispatcher({
    dependency: { discoverTargets, startAttach },
    sessions,
    queue: new SessionCommandQueue(options.diagnostics),
    breakpoints: breakpointRegistry,
    workspace: {
      isTrusted: () => trusted,
      roots: () => currentRoots,
    },
    debug: { stopDebugging },
    stateForSession: options.stateForSession ?? ((session) => states.get(session.id)),
    dap: options.dap,
    stopDebuggingTimeoutMs: options.stopDebuggingTimeoutMs,
    diagnostics: options.diagnostics,
    now: () => now,
  });
  return {
    dispatcher,
    sessions,
    states,
    discoverTargets,
    startAttach,
    stopDebugging,
    breakpointRegistry,
    advanceTime(milliseconds: number) {
      now += milliseconds;
    },
    setRoots(roots: readonly string[]) {
      currentRoots = roots;
    },
    setTrusted(value: boolean) {
      trusted = value;
    },
  };
}

async function listTargets(dispatcher: ToolDispatcher, clientId = "client-1") {
  return dispatcher.call("unity_debug_list_targets", {}, clientId);
}

describe("ToolDispatcher lifecycle tools", () => {
  it("reports normalized not-attached status without throwing", async () => {
    const { dispatcher } = harness();

    await expect(dispatcher.call("unity_debug_status", {})).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
  });

  it("checks workspace trust before discovery or debugger side effects", async () => {
    const { dispatcher, discoverTargets, stopDebugging } = harness({ trusted: false });
    const expected = {
      code: "WORKSPACE_UNTRUSTED",
      message: "Trust this workspace before controlling the debugger.",
      retryable: false,
      currentState: "not-attached",
      action: "Use Workspace: Manage Workspace Trust, then retry.",
    };

    await expect(
      dispatcher.call("unity_debug_list_targets", { workspaceRoots: ["C:\\secret"] } as never),
    ).rejects.toEqual(expected);
    await expect(
      dispatcher.call("unity_debug_disconnect", {
        sessionRef: "forged",
        terminateSession: true,
      }),
    ).rejects.toEqual(expected);
    expect(discoverTargets).not.toHaveBeenCalled();
    expect(stopDebugging).not.toHaveBeenCalled();
  });

  it("discovers only canonical current VS Code workspace roots", async () => {
    const { dispatcher, discoverTargets } = harness();

    await expect(listTargets(dispatcher)).resolves.toEqual({ targets: [firstTarget] });

    expect(discoverTargets).toHaveBeenCalledWith([firstRoot, secondRoot]);
  });

  it("publishes only a stable target prefix within budget and caches no hidden capabilities", async () => {
    const escapedMultibyte = "\u0001汉".repeat(2_048);
    const targets = Array.from({ length: 100 }, (_, index): PublicEditorTarget =>
      Object.freeze({
        ...firstTarget,
        targetId: `target-${index}`,
        processId: 5_000 + index,
        projectName: `${index}-${escapedMultibyte}`,
      })
    );
    const { dispatcher, startAttach } = harness({ roots: [firstRoot], targets });

    const listed = await listTargets(dispatcher) as {
      readonly targets: readonly PublicEditorTarget[];
      readonly truncated?: true;
    };

    expect(Buffer.byteLength(JSON.stringify(listed), "utf8")).toBeLessThanOrEqual(786_432);
    expect(listed.truncated).toBe(true);
    expect(listed.targets.length).toBeGreaterThan(0);
    expect(listed.targets.length).toBeLessThan(100);
    expect(listed.targets.map(({ targetId }) => targetId)).toEqual(
      targets.slice(0, listed.targets.length).map(({ targetId }) => targetId),
    );
    await expect(dispatcher.call("unity_debug_attach", {
      targetId: targets[listed.targets.length]!.targetId,
    }, "client-1")).rejects.toMatchObject({ code: "NO_TARGET" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("filters outside and interleaved target results before output or capability caching", async () => {
    const outsideBefore: PublicEditorTarget = Object.freeze({
      ...firstTarget,
      targetId: "outside-before",
      projectName: "SecretBefore",
      workspaceRoot: "C:\\private\\Before",
    });
    const outsideAfter: PublicEditorTarget = Object.freeze({
      ...firstTarget,
      targetId: "outside-after",
      projectName: "SecretAfter",
      workspaceRoot: "C:\\private\\After",
    });
    const { dispatcher, startAttach } = harness({
      roots: [firstRoot],
      targets: [outsideBefore, firstTarget, outsideAfter],
    });

    const listed = await listTargets(dispatcher) as {
      readonly targets: readonly PublicEditorTarget[];
    };

    expect(listed).toEqual({ targets: [firstTarget] });
    expect(Object.isFrozen(listed.targets)).toBe(true);
    expect(Object.isFrozen(listed.targets[0])).toBe(true);
    expect(JSON.stringify(listed)).not.toContain("C:\\\\private");
    expect(JSON.stringify(listed)).not.toContain("SecretBefore");
    expect(JSON.stringify(listed)).not.toContain("SecretAfter");
    expect(() => {
      (listed.targets as PublicEditorTarget[]).push(outsideBefore);
    }).toThrow();
    expect(() => {
      (listed.targets[0] as { targetId: string }).targetId = "mutated-target";
    }).toThrow();
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: outsideBefore.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: outsideAfter.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).resolves.toMatchObject({ reused: false });
    expect(startAttach).toHaveBeenCalledOnce();
  });

  it("returns and caches the exact current canonical root instead of a target alias", async () => {
    const aliasedRoot = "H:\\workspace\\private-looking-segment\\..\\MyGame\\.";
    const aliasedTarget: PublicEditorTarget = Object.freeze({
      ...firstTarget,
      workspaceRoot: aliasedRoot,
    });
    const { dispatcher, sessions, startAttach } = harness({
      roots: [firstRoot],
      targets: [aliasedTarget],
    });
    const live = debugSession("canonical-root-session", firstRoot);
    const selection = sessions.register(live, true)!;

    const listed = await listTargets(dispatcher) as {
      readonly targets: readonly PublicEditorTarget[];
    };

    expect(listed.targets).toEqual([{
      ...firstTarget,
      workspaceRoot: firstRoot,
    }]);
    expect(JSON.stringify(listed)).not.toContain("private-looking-segment");
    expect(Object.isFrozen(listed.targets)).toBe(true);
    expect(Object.isFrozen(listed.targets[0])).toBe(true);
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).resolves.toMatchObject({ session: selection, reused: true });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("drops targets whose workspace root is removed while discovery is pending", async () => {
    let finishDiscovery!: (targets: readonly PublicEditorTarget[]) => void;
    const { dispatcher, discoverTargets, startAttach, setRoots } = harness({
      roots: [firstRoot, secondRoot],
    });
    discoverTargets.mockImplementationOnce(async () =>
      new Promise<readonly PublicEditorTarget[]>((resolve) => {
        finishDiscovery = resolve;
      })
    );
    const listing = listTargets(dispatcher);
    await Promise.resolve();
    setRoots([secondRoot]);
    finishDiscovery([firstTarget]);

    const listed = await listing;
    expect(listed).toEqual({ targets: [] });
    expect(JSON.stringify(listed)).not.toContain(firstRoot);
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("does not publish or cache discovery results after workspace trust is revoked", async () => {
    let finishDiscovery!: (targets: readonly PublicEditorTarget[]) => void;
    const { dispatcher, discoverTargets, startAttach, setTrusted } = harness();
    discoverTargets.mockImplementationOnce(async () =>
      new Promise<readonly PublicEditorTarget[]>((resolve) => {
        finishDiscovery = resolve;
      })
    );
    const listing = listTargets(dispatcher);
    await Promise.resolve();
    setTrusted(false);
    finishDiscovery([firstTarget]);

    await expect(listing).rejects.toMatchObject({ code: "WORKSPACE_UNTRUSTED" });
    setTrusted(true);
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("reuses exactly one matching live tracked session", async () => {
    const { dispatcher, sessions, states, startAttach } = harness();
    const live = debugSession("live-session");
    const selection = sessions.register(live, true)!;
    states.set(live.id, state("stopped", 12));
    await listTargets(dispatcher);

    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).resolves.toEqual({
      session: selection,
      state: "stopped",
      stopGeneration: 0,
      eventSequence: 12,
      reused: true,
    });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("ignores tracked sessions from other roots when choosing a reusable session", async () => {
    const { dispatcher, sessions, states, startAttach } = harness();
    const other = debugSession("other-session", secondRoot);
    const matching = debugSession("matching-session", firstRoot);
    sessions.register(other, true);
    const expected = sessions.register(matching, true)!;
    states.set(matching.id, state("running", 3));
    await listTargets(dispatcher);

    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).resolves.toMatchObject({ session: expected, reused: true });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("consumes a listed target capability on the first attach attempt", async () => {
    const { dispatcher, sessions, startAttach } = harness();
    sessions.register(debugSession("live-session"), true);
    await listTargets(dispatcher);
    await dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );

    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("expires a target capability after the base API's 60 second lifetime", async () => {
    const { dispatcher, sessions, startAttach, advanceTime } = harness();
    sessions.register(debugSession("live-session"), true);
    await listTargets(dispatcher);
    advanceTime(60_000);

    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("revalidates the target root against current workspace folders at attach time", async () => {
    const { dispatcher, sessions, startAttach, setRoots } = harness();
    sessions.register(debugSession("live-session"), true);
    await listTargets(dispatcher);
    setRoots([secondRoot]);

    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "WORKSPACE_NOT_ALLOWED" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("revalidates the target root after a pending public attach starts a session", async () => {
    let finishAttach!: (started: { sessionId: string; targetId: string }) => void;
    const { dispatcher, sessions, startAttach, setRoots } = harness({
      roots: [firstRoot, secondRoot],
    });
    await listTargets(dispatcher);
    startAttach.mockImplementationOnce(async () =>
      new Promise<{ sessionId: string; targetId: string }>((resolve) => {
        finishAttach = resolve;
      })
    );
    const attaching = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(startAttach).toHaveBeenCalledOnce();
    setRoots([secondRoot]);
    const startedSession = debugSession("started-after-root-removal", firstRoot);
    sessions.register(startedSession, true);
    finishAttach({
      sessionId: startedSession.id,
      targetId: firstTarget.targetId,
    });

    await expect(attaching).rejects.toMatchObject({ code: "WORKSPACE_NOT_ALLOWED" });
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
    expect(sessions.findBySessionId(startedSession.id)).toMatchObject({ tracked: true });
  });

  it("does not repopulate target capabilities when disconnect races discovery", async () => {
    let finishDiscovery!: (targets: readonly PublicEditorTarget[]) => void;
    const { dispatcher, discoverTargets, startAttach } = harness();
    discoverTargets.mockImplementationOnce(async () =>
      new Promise<readonly PublicEditorTarget[]>((resolve) => {
        finishDiscovery = resolve;
      })
    );
    const listing = listTargets(dispatcher);
    await Promise.resolve();

    dispatcher.onDisconnect("client-1");
    finishDiscovery([firstTarget]);

    await expect(listing).rejects.toMatchObject({ code: "CANCELLED" });
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("does not restore a client selection when disconnect races API attach", async () => {
    let finishAttach!: (started: { sessionId: string; targetId: string }) => void;
    const { dispatcher, sessions, startAttach } = harness();
    await listTargets(dispatcher);
    startAttach.mockImplementationOnce(async () =>
      new Promise<{ sessionId: string; targetId: string }>((resolve) => {
        finishAttach = resolve;
      })
    );
    const attaching = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(startAttach).toHaveBeenCalledOnce();

    dispatcher.onDisconnect("client-1");
    const startedSession = debugSession("started-after-disconnect");
    sessions.register(startedSession, true);
    finishAttach({
      sessionId: startedSession.id,
      targetId: firstTarget.targetId,
    });

    await expect(attaching).rejects.toMatchObject({ code: "CANCELLED" });
    sessions.register(debugSession("second-tracked-session"), true);
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
  });

  it("serializes same-root attach decisions across clients and reuses the first session", async () => {
    let finishAttach!: (started: { sessionId: string; targetId: string }) => void;
    const { dispatcher, sessions, startAttach } = harness();
    await listTargets(dispatcher, "client-1");
    await listTargets(dispatcher, "client-2");
    startAttach.mockImplementationOnce(async () =>
      new Promise<{ sessionId: string; targetId: string }>((resolve) => {
        finishAttach = resolve;
      })
    );

    const first = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    const second = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-2",
    );
    await Promise.resolve();
    await Promise.resolve();
    const startsBeforeRelease = startAttach.mock.calls.length;
    const startedSession = debugSession("serialized-session");
    sessions.register(startedSession, true);
    finishAttach({
      sessionId: startedSession.id,
      targetId: firstTarget.targetId,
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(startsBeforeRelease).toBe(1);
    expect(startAttach).toHaveBeenCalledOnce();
    expect(firstResult).toMatchObject({ reused: false });
    expect(secondResult).toMatchObject({ reused: true });
    expect((firstResult as { session: unknown }).session).toEqual(
      (secondResult as { session: unknown }).session,
    );
  });

  it("deterministically consumes one same-client capability before an attach waits", async () => {
    let finishAttach!: (started: { sessionId: string; targetId: string }) => void;
    const { dispatcher, sessions, startAttach } = harness();
    await listTargets(dispatcher, "client-1");
    startAttach.mockImplementationOnce(async () =>
      new Promise<{ sessionId: string; targetId: string }>((resolve) => {
        finishAttach = resolve;
      })
    );

    const first = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    const repeated = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    await expect(repeated).rejects.toMatchObject({ code: "NO_TARGET" });
    const startedSession = debugSession("same-client-session");
    sessions.register(startedSession, true);
    finishAttach({
      sessionId: startedSession.id,
      targetId: firstTarget.targetId,
    });

    await expect(first).resolves.toMatchObject({ reused: false });
    expect(startAttach).toHaveBeenCalledOnce();
  });

  it("serializes distinct same-client targets for one root and leaves deterministic status", async () => {
    const secondTarget: PublicEditorTarget = Object.freeze({
      ...firstTarget,
      targetId: "target-2",
    });
    let finishAttach!: (started: { sessionId: string; targetId: string }) => void;
    const { dispatcher, sessions, startAttach } = harness({
      targets: [firstTarget, secondTarget],
    });
    await listTargets(dispatcher, "client-1");
    startAttach.mockImplementationOnce(async () =>
      new Promise<{ sessionId: string; targetId: string }>((resolve) => {
        finishAttach = resolve;
      })
    );

    const first = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    const second = dispatcher.call(
      "unity_debug_attach",
      { targetId: secondTarget.targetId },
      "client-1",
    );
    await Promise.resolve();
    await Promise.resolve();
    const startsBeforeRelease = startAttach.mock.calls.length;
    const startedSession = debugSession("same-client-shared-session", firstRoot);
    sessions.register(startedSession, true);
    finishAttach({
      sessionId: startedSession.id,
      targetId: firstTarget.targetId,
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    const selected = (firstResult as { session: { sessionRef: string } }).session;

    expect(startsBeforeRelease).toBe(1);
    expect(startAttach).toHaveBeenCalledOnce();
    expect(firstResult).toMatchObject({ session: selected, reused: false });
    expect(secondResult).toMatchObject({ session: selected, reused: true });
    await expect(
      dispatcher.call("unity_debug_status", {}, "client-1"),
    ).resolves.toMatchObject({ session: selected, state: "starting" });
  });

  it("cancels a second client that disconnects while waiting for the attach gate", async () => {
    let finishAttach!: (started: { sessionId: string; targetId: string }) => void;
    const { dispatcher, sessions, startAttach } = harness();
    await listTargets(dispatcher, "client-1");
    await listTargets(dispatcher, "client-2");
    startAttach.mockImplementationOnce(async () =>
      new Promise<{ sessionId: string; targetId: string }>((resolve) => {
        finishAttach = resolve;
      })
    );
    const first = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    const waiting = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-2",
    );
    await Promise.resolve();
    await Promise.resolve();
    dispatcher.onDisconnect("client-2");
    const startedSession = debugSession("first-client-session");
    sessions.register(startedSession, true);
    finishAttach({
      sessionId: startedSession.id,
      targetId: firstTarget.targetId,
    });

    await expect(first).resolves.toMatchObject({ reused: false });
    await expect(waiting).rejects.toMatchObject({ code: "CANCELLED" });
    expect(startAttach).toHaveBeenCalledOnce();
  });

  it("does not start a queued attach after workspace trust is revoked", async () => {
    let finishAttach!: (started: { sessionId: string; targetId: string }) => void;
    const { dispatcher, sessions, startAttach, setTrusted } = harness();
    await listTargets(dispatcher, "client-1");
    await listTargets(dispatcher, "client-2");
    startAttach.mockImplementationOnce(async () =>
      new Promise<{ sessionId: string; targetId: string }>((resolve) => {
        finishAttach = resolve;
      })
    );
    const first = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    const queued = dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-2",
    );
    await Promise.resolve();
    await Promise.resolve();
    setTrusted(false);
    const startedSession = debugSession("started-before-trust-revocation");
    sessions.register(startedSession, true);
    finishAttach({
      sessionId: startedSession.id,
      targetId: firstTarget.targetId,
    });

    await expect(first).rejects.toMatchObject({ code: "WORKSPACE_UNTRUSTED" });
    await expect(queued).rejects.toMatchObject({ code: "WORKSPACE_UNTRUSTED" });
    expect(startAttach).toHaveBeenCalledOnce();
  });

  it("invalidates earlier capabilities before awaiting a failed target refresh", async () => {
    const { dispatcher, discoverTargets, startAttach } = harness();
    await listTargets(dispatcher);
    discoverTargets.mockRejectedValueOnce(new Error("private discovery failure"));

    await expect(listTargets(dispatcher)).rejects.toMatchObject({ code: "DAP_FAILURE" });
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("starts attach through the public dependency and resolves the exact registered session", async () => {
    const { dispatcher, startAttach } = harness();
    await listTargets(dispatcher);

    const result = await dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );

    expect(startAttach).toHaveBeenCalledWith(firstTarget.targetId);
    expect(result).toMatchObject({
      session: { tracked: true },
      state: "starting",
      eventSequence: 0,
      reused: false,
    });
  });

  it("does not trust a target ID listed by another authenticated client", async () => {
    const { dispatcher, startAttach } = harness();
    await listTargets(dispatcher, "client-1");

    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-2"),
    ).rejects.toEqual({
      code: "NO_TARGET",
      message: "No matching Unity debugger target is available.",
      retryable: true,
      currentState: "target_unavailable",
      action: "List debugger targets again and retry with a returned target reference.",
    });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("does not reuse untracked or ambiguous matching sessions", async () => {
    const untrackedHarness = harness();
    untrackedHarness.sessions.register(debugSession("untracked"), false);
    await listTargets(untrackedHarness.dispatcher);
    await untrackedHarness.dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    expect(untrackedHarness.startAttach).toHaveBeenCalledOnce();

    const ambiguousHarness = harness();
    ambiguousHarness.sessions.register(debugSession("tracked-a"), true);
    ambiguousHarness.sessions.register(debugSession("tracked-b"), true);
    await listTargets(ambiguousHarness.dispatcher);
    await expect(
      ambiguousHarness.dispatcher.call(
        "unity_debug_attach",
        { targetId: firstTarget.targetId },
        "client-1",
      ),
    ).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
    expect(ambiguousHarness.startAttach).not.toHaveBeenCalled();
  });

  it("default disconnect releases only the caller selection and preserves VS Code", async () => {
    const { dispatcher, sessions, stopDebugging } = harness();
    const live = debugSession("live-session");
    sessions.register(live, true);
    await listTargets(dispatcher);
    const attached = await dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    ) as { session: { sessionRef: string } };

    await expect(
      dispatcher.call("unity_debug_disconnect", {}, "client-1"),
    ).resolves.toEqual({
      sessionRef: attached.session.sessionRef,
      terminated: false,
    });
    expect(stopDebugging).not.toHaveBeenCalled();
    expect(sessions.resolveDebugSession(sessions.select(attached.session.sessionRef))).toBe(live);
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
  });

  it("explicit termination passes the full live vscode.DebugSession", async () => {
    const { dispatcher, sessions, stopDebugging } = harness();
    const live = debugSession("live-session");
    const selection = sessions.register(live, true)!;

    await expect(
      dispatcher.call("unity_debug_disconnect", {
        sessionRef: selection.sessionRef,
        terminateSession: true,
      }, "client-1"),
    ).resolves.toEqual({
      sessionRef: selection.sessionRef,
      terminated: true,
    });
    expect(stopDebugging).toHaveBeenCalledWith(live);
  });

  it("runs explicit termination independently of a stalled DAP write queue and blocks concurrent duplicates and new DAP requests", async () => {
    let finishRequest!: () => void;
    const customRequest = vi.fn(async () => {
      await new Promise<void>((resolve) => { finishRequest = resolve; });
      return {};
    });
    let finishStop!: () => void;
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const { dispatcher, sessions, stopDebugging } = harness({
      stopDebugging: () => new Promise<void>((resolve) => { finishStop = resolve; }),
      diagnostics: (event, details) => { diagnostics.push({ event, details }); },
    });
    const live = debugSession("live-session", firstRoot, customRequest);
    const selection = sessions.register(live, true)!;
    const exception = dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "uncaught",
    }, "client-1");
    await Promise.resolve();
    await Promise.resolve();

    const terminate = dispatcher.call("unity_debug_disconnect", {
      sessionRef: selection.sessionRef,
      terminateSession: true,
    }, "client-2");
    await Promise.resolve();

    // Termination bypassed the stalled DAP queue and invoked stopDebugging immediately.
    expect(stopDebugging).toHaveBeenCalledOnce();
    expect(stopDebugging).toHaveBeenCalledWith(live);

    // Concurrent duplicate termination on the same session is rejected.
    await expect(dispatcher.call("unity_debug_disconnect", {
      sessionRef: selection.sessionRef,
      terminateSession: true,
    }, "client-3")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: true,
      currentState: "terminating",
    });

    // New DAP requests are rejected while termination is in progress.
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "all",
    }, "client-4")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: true,
      currentState: "terminating",
    });
    expect(customRequest).toHaveBeenCalledOnce();

    finishStop();
    finishRequest();

    await expect(terminate).resolves.toEqual({
      sessionRef: selection.sessionRef,
      terminated: true,
    });
    await expect(exception).resolves.toMatchObject({ mode: "uncaught" });
    expect(diagnostics.some((entry) => entry.event === "disconnect.blocked_duplicate")).toBe(true);
    expect(diagnostics.some((entry) =>
      entry.event === "dap.session_blocked_isolated" &&
      entry.details?.isolation === "terminating"
    )).toBe(true);
  });

  it("cancels an already-aborted explicit termination before calling stopDebugging", async () => {
    const { dispatcher, sessions, stopDebugging } = harness();
    const selection = sessions.register(debugSession("live-session", firstRoot), true)!;
    const controller = new AbortController();
    controller.abort();

    await expect(dispatcher.call("unity_debug_disconnect", {
      sessionRef: selection.sessionRef,
      terminateSession: true,
    }, "client-1", controller.signal)).rejects.toMatchObject({
      code: "CANCELLED",
      retryable: true,
    });
    expect(stopDebugging).not.toHaveBeenCalled();
  });

  it("keeps the termination token active after stopDebugging resolves until actual session removal, and preserves existing isolation when stopDebugging rejects", async () => {
    let finishStop!: () => void;
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const customRequest = vi.fn(async () => ({}));
    const { dispatcher, sessions, states, stopDebugging } = harness({
      stopDebugging: () => new Promise<void>((resolve) => { finishStop = resolve; }),
      stopDebuggingTimeoutMs: 25,
      dap: new DapGateway({ lightTimeoutMs: 25, inspectionTimeoutMs: 25 }),
      diagnostics: (event, details) => { diagnostics.push({ event, details }); },
    });
    const live = debugSession("live-session", firstRoot, customRequest);
    const selection = sessions.register(live, true)!;
    states.set(live.id, state("running"));
    await dispatcher.call("unity_debug_select_session", {
      sessionRef: selection.sessionRef,
    }, "client-1");

    await expect(dispatcher.call("unity_debug_disconnect", {
      sessionRef: selection.sessionRef,
      terminateSession: true,
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      currentState: "terminating_unconfirmed",
    });

    // Selection is NOT released because termination was not confirmed.
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: selection.sessionRef },
      state: "running",
    });
    // While timed-out stopDebugging is pending, duplicate termination and attach reuse stay blocked.
    await expect(dispatcher.call("unity_debug_disconnect", {
      sessionRef: selection.sessionRef,
      terminateSession: true,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      currentState: "terminating",
    });
    await listTargets(dispatcher);
    await expect(dispatcher.call("unity_debug_attach", {
      targetId: firstTarget.targetId,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      currentState: "terminating",
    });

    // Late resolve of stopDebugging does NOT confirm session removal; terminating
    // token stays held until actual session removal cleans up runtime state.
    finishStop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(diagnostics.some((entry) => entry.event === "disconnect.timeout")).toBe(true);
    expect(diagnostics.some((entry) =>
      entry.event === "disconnect.late_settled" && entry.details?.outcome === "resolved"
    )).toBe(true);
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "uncaught",
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      currentState: "terminating",
    });
    await expect(dispatcher.call("unity_debug_disconnect", {
      sessionRef: selection.sessionRef,
      terminateSession: true,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      currentState: "terminating",
    });
    expect(customRequest).not.toHaveBeenCalled();

    // Actual session removal clears the terminating token.
    sessions.remove(live);
    dispatcher.onSessionStateChanged(selection.sessionRef);

    // Normal resolve of stopDebugging also keeps the termination token until session removal.
    const secondLive = debugSession("normal-resolve-before-removal", firstRoot, customRequest);
    const secondSelection = sessions.register(secondLive, true)!;
    states.set(secondLive.id, state("running"));
    stopDebugging.mockImplementationOnce(async () => undefined);
    await expect(dispatcher.call("unity_debug_disconnect", {
      sessionRef: secondSelection.sessionRef,
      terminateSession: true,
    }, "client-1")).resolves.toEqual({
      sessionRef: secondSelection.sessionRef,
      terminated: true,
    });
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: secondSelection.sessionRef,
      mode: "uncaught",
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      currentState: "terminating",
    });
    sessions.remove(secondLive);
    dispatcher.onSessionStateChanged(secondSelection.sessionRef);

    // Rejecting stopDebugging clears ONLY the terminating token so disconnect can be retried,
    // while preserving any prior mutation_uncertain isolation on the session.
    const hungCustomRequest = vi.fn(() => new Promise<unknown>(() => undefined));
    const isolatedLive = debugSession("isolated-reject-stop", firstRoot, hungCustomRequest);
    const isolatedSelection = sessions.register(isolatedLive, true)!;
    states.set(isolatedLive.id, state("running"));
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: isolatedSelection.sessionRef,
      mode: "uncaught",
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });

    stopDebugging.mockImplementationOnce(async () => {
      throw new Error("stopDebugging temporarily failed");
    });
    await expect(dispatcher.call("unity_debug_disconnect", {
      sessionRef: isolatedSelection.sessionRef,
      terminateSession: true,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
    });

    // Existing mutation_uncertain isolation is STILL intact after stopDebugging rejected.
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: isolatedSelection.sessionRef,
      mode: "all",
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });

    // Retry of disconnect(terminateSession: true) is allowed because the failed termination token cleared.
    stopDebugging.mockImplementationOnce(async () => undefined);
    await expect(dispatcher.call("unity_debug_disconnect", {
      sessionRef: isolatedSelection.sessionRef,
      terminateSession: true,
    }, "client-1")).resolves.toEqual({
      sessionRef: isolatedSelection.sessionRef,
      terminated: true,
    });
    sessions.remove(isolatedLive);
    dispatcher.onSessionStateChanged(isolatedSelection.sessionRef);

    // Post-dispatch cancellation during stopDebugging returns CANCELLED retryable:false and keeps selection.
    const cancelLive = debugSession("cancel-stop-session", firstRoot);
    const cancelSelection = sessions.register(cancelLive, true)!;
    states.set(cancelLive.id, state("running"));
    await dispatcher.call("unity_debug_select_session", {
      sessionRef: cancelSelection.sessionRef,
    }, "client-1");
    let finishCancelStop!: () => void;
    stopDebugging.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finishCancelStop = resolve; }),
    );
    const controller = new AbortController();
    const pending = dispatcher.call("unity_debug_disconnect", {
      sessionRef: cancelSelection.sessionRef,
      terminateSession: true,
    }, "client-1", controller.signal);
    await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      code: "CANCELLED",
      retryable: false,
      currentState: "terminating_unconfirmed",
    });
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: cancelSelection.sessionRef },
    });
    finishCancelStop();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("blocks MCP add_breakpoint and remove_breakpoint while any active session is isolated or terminating, while preserving pre-session breakpoint configuration", async () => {
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    let settleRead!: (value: unknown) => void;
    const customRequest = vi.fn(async (command: string) => {
      if (command === "threads") {
        return await new Promise((resolve) => { settleRead = resolve; });
      }
      if (command === "setExceptionBreakpoints") {
        return await new Promise(() => undefined);
      }
      return {};
    });
    let finishStop!: () => void;
    const {
      dispatcher,
      sessions,
      states,
      breakpointRegistry,
    } = harness({
      dap: new DapGateway({ lightTimeoutMs: 25, inspectionTimeoutMs: 25 }),
      stopDebugging: () => new Promise<void>((resolve) => { finishStop = resolve; }),
      diagnostics: (event, details) => { diagnostics.push({ event, details }); },
    });

    // 1. Pre-session breakpoint configuration (no active session) still succeeds.
    await expect(dispatcher.call("unity_debug_add_breakpoint", {
      sourcePath: `${firstRoot}\\Player.cs`,
      line: 10,
    }, "client-1")).resolves.toEqual({
      breakpoint: { breakpointRef: "breakpoint-1" },
    });
    await expect(dispatcher.call("unity_debug_remove_breakpoint", {
      breakpointRef: "breakpoint-1",
    }, "client-1")).resolves.toEqual({
      breakpointRef: "breakpoint-1",
      removed: true,
    });
    expect(breakpointRegistry.add).toHaveBeenCalledTimes(1);
    expect(breakpointRegistry.remove).toHaveBeenCalledTimes(1);

    // 2. Register a stopped session and isolate it as read_in_flight.
    const live = debugSession("bp-guard-session", firstRoot, customRequest);
    const selection = sessions.register(live, true)!;
    states.set(live.id, state("stopped"));
    await expect(dispatcher.call("unity_debug_threads", {
      sessionRef: selection.sessionRef,
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      currentState: "adapter_unresponsive",
    });

    await expect(dispatcher.call("unity_debug_add_breakpoint", {
      sourcePath: `${firstRoot}\\Player.cs`,
      line: 12,
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      currentState: "adapter_unresponsive",
    });
    await expect(dispatcher.call("unity_debug_remove_breakpoint", {
      breakpointRef: "breakpoint-1",
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      currentState: "adapter_unresponsive",
    });
    expect(breakpointRegistry.add).toHaveBeenCalledTimes(1);
    expect(breakpointRegistry.remove).toHaveBeenCalledTimes(1);

    // Recover read_in_flight -> breakpoint mutations are permitted again.
    settleRead({ threads: [{ id: 1, name: "Main" }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(dispatcher.call("unity_debug_add_breakpoint", {
      sourcePath: `${firstRoot}\\Player.cs`,
      line: 14,
    }, "client-1")).resolves.toEqual({
      breakpoint: { breakpointRef: "breakpoint-1" },
    });
    expect(breakpointRegistry.add).toHaveBeenCalledTimes(2);

    // 3. Isolate as mutation_uncertain -> breakpoint mutations blocked.
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "uncaught",
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });
    await expect(dispatcher.call("unity_debug_add_breakpoint", {
      sourcePath: `${firstRoot}\\Player.cs`,
      line: 16,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });
    await expect(dispatcher.call("unity_debug_remove_breakpoint", {
      breakpointRef: "breakpoint-1",
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });
    expect(breakpointRegistry.add).toHaveBeenCalledTimes(2);
    expect(breakpointRegistry.remove).toHaveBeenCalledTimes(1);

    // 4. Begin termination -> breakpoint mutations blocked with terminating even after stopDebugging resolves until removal.
    const terminating = dispatcher.call("unity_debug_disconnect", {
      sessionRef: selection.sessionRef,
      terminateSession: true,
    }, "client-1");
    await Promise.resolve();
    await expect(dispatcher.call("unity_debug_add_breakpoint", {
      sourcePath: `${firstRoot}\\Player.cs`,
      line: 18,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      currentState: "terminating",
    });
    finishStop();
    await expect(terminating).resolves.toEqual({
      sessionRef: selection.sessionRef,
      terminated: true,
    });
    await expect(dispatcher.call("unity_debug_remove_breakpoint", {
      breakpointRef: "breakpoint-1",
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      currentState: "terminating",
    });

    // After actual session removal, breakpoint mutations succeed again.
    sessions.remove(live);
    dispatcher.onSessionStateChanged(selection.sessionRef);
    await expect(dispatcher.call("unity_debug_remove_breakpoint", {
      breakpointRef: "breakpoint-1",
    }, "client-1")).resolves.toEqual({
      breakpointRef: "breakpoint-1",
      removed: true,
    });
    expect(breakpointRegistry.remove).toHaveBeenCalledTimes(2);
    expect(diagnostics.some((entry) =>
      entry.event === "dap.session_blocked_isolated" &&
      entry.details?.scope === "mcp_breakpoint_change"
    )).toBe(true);
  });

  it("isolates the session as mutation_uncertain when setExceptionBreakpoints times out or cancels after dispatch", async () => {
    const customRequest = vi.fn(() => new Promise<unknown>(() => undefined));
    const { dispatcher, sessions, states } = harness({
      dap: new DapGateway({ lightTimeoutMs: 25, inspectionTimeoutMs: 30 }),
    });
    const live = debugSession("stalled-exbp", firstRoot, customRequest);
    const selection = sessions.register(live, true)!;
    states.set(live.id, state("running"));

    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "uncaught",
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });

    // Subsequent DAP calls fail closed until the session is terminated.
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "all",
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });
    expect(customRequest).toHaveBeenCalledOnce();

    // Post-dispatch cancel on a fresh session also yields CANCELLED retryable:false.
    const secondCustomRequest = vi.fn(() => new Promise<unknown>(() => undefined));
    const secondLive = debugSession("cancelled-exbp", firstRoot, secondCustomRequest);
    const secondSelection = sessions.register(secondLive, true)!;
    states.set(secondLive.id, state("running"));
    const controller = new AbortController();
    const pending = dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: secondSelection.sessionRef,
      mode: "uncaught",
    }, "client-1", controller.signal);
    await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      code: "CANCELLED",
      retryable: false,
      currentState: "uncertain_after_cancel",
    });
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: secondSelection.sessionRef,
      mode: "all",
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });
  });

  it("clears target capabilities on bridge disconnect and lets a new client auto-select", async () => {
    const { dispatcher, sessions, startAttach } = harness();
    const selection = sessions.register(debugSession("live-session"), true)!;
    await listTargets(dispatcher);
    await dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );

    dispatcher.onDisconnect("client-1");

    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: selection.sessionRef, tracked: true },
      state: "starting",
    });
    await expect(
      dispatcher.call("unity_debug_attach", { targetId: firstTarget.targetId }, "client-1"),
    ).rejects.toMatchObject({ code: "NO_TARGET" });
    expect(startAttach).not.toHaveBeenCalled();
  });

  it("revalidates cached selections against the live registry", async () => {
    const { dispatcher, sessions, stopDebugging } = harness();
    const live = debugSession("live-session");
    const selection = sessions.register(live, true)!;
    await listTargets(dispatcher);
    await dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    sessions.remove(live);

    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
    await expect(
      dispatcher.call("unity_debug_disconnect", {
        sessionRef: selection.sessionRef,
        terminateSession: true,
      }, "client-1"),
    ).rejects.toMatchObject({ code: "NOT_ATTACHED" });
    expect(stopDebugging).not.toHaveBeenCalled();
  });

  it("does not hide state projection failures as a detached session", async () => {
    let failState = false;
    const stateHarness = harness({
      stateForSession: () => {
        if (failState) {
          throw new Error("private state projection failure");
        }
        return state("running", 4);
      },
    });
    stateHarness.sessions.register(debugSession("live-session"), true);
    await listTargets(stateHarness.dispatcher);
    await stateHarness.dispatcher.call(
      "unity_debug_attach",
      { targetId: firstTarget.targetId },
      "client-1",
    );
    failState = true;

    await expect(
      stateHarness.dispatcher.call("unity_debug_status", {}, "client-1"),
    ).rejects.toEqual({
      code: "DAP_FAILURE",
      message: "The debugger request failed.",
      retryable: false,
      currentState: "unknown",
      action: "Check debugger status before retrying the request.",
    });
  });

  it("serializes exception policy changes and forwards only DAP filter modes", async () => {
    let finishFirst!: () => void;
    let active = 0;
    let maximum = 0;
    const requests: Array<{ command: string; args: unknown }> = [];
    const customRequest = vi.fn(async (command: string, args: unknown) => {
      active += 1;
      maximum = Math.max(maximum, active);
      requests.push({ command, args });
      if (requests.length === 1) {
        await new Promise<void>((resolve) => { finishFirst = resolve; });
      }
      active -= 1;
      return {};
    });
    const { dispatcher, sessions } = harness();
    const selection = sessions.register(debugSession("live-session", firstRoot, customRequest), true)!;

    const first = dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "uncaught",
    }, "client-1");
    const second = dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "all",
    }, "client-2");
    await Promise.resolve();
    await Promise.resolve();
    expect(requests).toEqual([{
      command: "setExceptionBreakpoints",
      args: { filters: ["uncaught"] },
    }]);
    finishFirst();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { sessionRef: selection.sessionRef, mode: "uncaught" },
      { sessionRef: selection.sessionRef, mode: "all" },
    ]);
    expect(maximum).toBe(1);
    expect(requests[1]).toEqual({
      command: "setExceptionBreakpoints",
      args: { filters: ["all"] },
    });
  });

  it("rejects a pre-aborted side-effect request before sending DAP", async () => {
    const customRequest = vi.fn(async () => ({}));
    const { dispatcher, sessions } = harness();
    const selection = sessions.register(
      debugSession("live-session", firstRoot, customRequest),
      true,
    )!;
    const controller = new AbortController();
    controller.abort();

    await expect(
      dispatcher.call("unity_debug_set_exception_breakpoints", {
        sessionRef: selection.sessionRef,
        mode: "all",
      }, "client-1", controller.signal),
    ).rejects.toMatchObject({ code: "CANCELLED" });
    expect(customRequest).not.toHaveBeenCalled();
  });

  it("cancels a queued exception request when its bridge client disconnects", async () => {
    let finishFirst!: () => void;
    const requests: string[] = [];
    const customRequest = vi.fn(async () => {
      requests.push("request");
      if (requests.length === 1) {
        await new Promise<void>((resolve) => { finishFirst = resolve; });
      }
      return {};
    });
    const { dispatcher, sessions } = harness();
    const selection = sessions.register(
      debugSession("live-session", firstRoot, customRequest),
      true,
    )!;
    const first = dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "uncaught",
    }, "client-1");
    const second = dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "all",
    }, "client-2");
    await Promise.resolve();
    await Promise.resolve();
    dispatcher.onDisconnect("client-2");
    finishFirst();

    await expect(first).resolves.toMatchObject({ mode: "uncaught" });
    await expect(second).rejects.toMatchObject({ code: "CANCELLED" });
    expect(requests).toEqual(["request"]);
  });

  it("does not send a queued exception request after workspace trust is revoked", async () => {
    let finishFirst!: () => void;
    const requests: string[] = [];
    const customRequest = vi.fn(async () => {
      requests.push("request");
      if (requests.length === 1) {
        await new Promise<void>((resolve) => { finishFirst = resolve; });
      }
      return {};
    });
    const { dispatcher, sessions, setTrusted } = harness();
    const selection = sessions.register(
      debugSession("live-session", firstRoot, customRequest),
      true,
    )!;
    const first = dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "uncaught",
    }, "client-1");
    const second = dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: selection.sessionRef,
      mode: "all",
    }, "client-2");
    await Promise.resolve();
    await Promise.resolve();
    setTrusted(false);
    finishFirst();

    await expect(first).resolves.toMatchObject({ mode: "uncaught" });
    await expect(second).rejects.toMatchObject({ code: "WORKSPACE_UNTRUSTED" });
    expect(requests).toEqual(["request"]);
  });

  it("uses strict bounded schemas and sanitizes validation and debugger failures", async () => {
    const { dispatcher, sessions } = harness();
    const privateCondition = "private condition expression";
    const live = debugSession("live-session", firstRoot, vi.fn(async () => {
      throw new Error("C:\\private\\debugger.log");
    }));
    const selection = sessions.register(live, true)!;

    for (const operation of [
      dispatcher.call("unity_debug_list_targets", { root: "C:\\private" } as never),
      dispatcher.call("unity_debug_add_breakpoint", {
        sourcePath: `${firstRoot}\\Player.cs`,
        line: 0,
        condition: privateCondition,
      }),
      dispatcher.call("unity_debug_add_breakpoint", {
        sourcePath: `${firstRoot}\\Player.cs`,
        line: 1,
        condition: "x".repeat(1_025),
      }),
      dispatcher.call("unity_debug_set_exception_breakpoints", {
        sessionRef: selection.sessionRef,
        mode: "caught",
      } as never),
      dispatcher.call("unity_debug_set_exception_breakpoints", {
        sessionRef: selection.sessionRef,
        mode: "none",
      }),
    ]) {
      const error = await operation.catch((value) => value);
      expect(error).toEqual({
        code: "DAP_FAILURE",
        message: "The debugger request failed.",
        retryable: false,
        currentState: "unknown",
        action: "Check debugger status before retrying the request.",
      });
      expect(JSON.stringify(error)).not.toContain(privateCondition);
      expect(JSON.stringify(error)).not.toContain("private\\debugger");
    }
  });
});
