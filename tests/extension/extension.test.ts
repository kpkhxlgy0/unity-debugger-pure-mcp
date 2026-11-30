import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => {
  class Position {
    public constructor(public readonly line: number, public readonly character: number) {}
  }
  class Location {
    public readonly range: { readonly start: Position; readonly end: Position };
    public constructor(
      public readonly uri: { readonly fsPath: string; readonly scheme: string },
      position: Position,
    ) {
      this.range = { start: position, end: position };
    }
  }
  class Breakpoint {
    public constructor(
      public readonly enabled = true,
      public readonly condition?: string,
    ) {}
  }
  class SourceBreakpoint extends Breakpoint {
    public constructor(
      public readonly location: Location,
      enabled = true,
      condition?: string,
    ) {
      super(enabled, condition);
    }
  }
  class McpStdioServerDefinition {
    public constructor(
      public readonly label: string,
      public command: string,
      public args: string[] = [],
      public env: Record<string, string | number | null> = {},
      public version?: string,
    ) {}
  }
  const debug = {
    breakpoints: [] as unknown[],
    addBreakpoints: vi.fn((items: unknown[]) => {
      debug.breakpoints.push(...items);
    }),
    removeBreakpoints: vi.fn((items: unknown[]) => {
      debug.breakpoints = debug.breakpoints.filter((item) => !items.includes(item));
    }),
  };
  return {
    Position,
    Location,
    Breakpoint,
    SourceBreakpoint,
    McpStdioServerDefinition,
    Uri: { file: (fsPath: string) => ({ fsPath, scheme: "file" }) },
    debug,
  };
});

import type * as vscode from "vscode";

import type {
  BridgeToolHandler,
} from "../../src/bridge/bridgeHost.js";
import {
  activateWithDependencies,
  type ExtensionCompositionBoundary,
  type ExtensionRuntime,
} from "../../src/extension.js";

const DEBUG_TYPE = "unity-debugger-pure";
const WORKSPACE_ROOT = path.resolve(".");
const SOURCE_PATH = path.join(WORKSPACE_ROOT, "package.json");
const PIPE_NAME = "\\\\.\\pipe\\unity-debugger-pure-mcp-extension-fixture";
const TOKEN = Buffer.alloc(32, 0x35).toString("base64url");

interface FakeSession {
  readonly id: string;
  readonly type: string;
  readonly workspaceFolder?: { readonly uri: { readonly fsPath: string } };
  readonly customRequest: ReturnType<typeof vi.fn>;
}

interface ListenerSet {
  start?: (session: vscode.DebugSession) => void;
  terminate?: (session: vscode.DebugSession) => void;
  breakpoints?: (event: vscode.BreakpointsChangeEvent) => void;
  tracker?: vscode.DebugAdapterTrackerFactory;
}

function session(id = "raw-vscode-session", type = DEBUG_TYPE): FakeSession {
  return {
    id,
    type,
    workspaceFolder: { uri: { fsPath: WORKSPACE_ROOT } },
    customRequest: vi.fn(async () => ({})),
  };
}

function harness(options: {
  readonly activeSession?: FakeSession;
  readonly failListen?: boolean;
  readonly failClose?: boolean;
  readonly failPublisherStart?: boolean;
  readonly failPublisherClose?: boolean;
  readonly deferPublisherClose?: boolean;
  readonly failProvider?: boolean;
  readonly failCommands?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly diagnostics?: ExtensionCompositionBoundary["diagnostics"];
} = {}) {
  const log: string[] = [];
  const listeners: ListenerSet = {};
  const subscriptions: vscode.Disposable[] = [];
  let bridgeHandler: BridgeToolHandler | undefined;
  let provider: vscode.McpServerDefinitionProvider | undefined;
  let releasePublisherClose: (() => void) | undefined;
  const publisherCloseGate = new Promise<void>((resolve) => {
    releasePublisherClose = resolve;
  });
  const makeDisposable = (name: string): vscode.Disposable => ({
    dispose: vi.fn(() => log.push(`dispose:${name}`)),
  });
  const api = Object.freeze({
    apiVersion: 1 as const,
    extensionVersion: "0.2.0",
    debugType: "unity-debugger-pure" as const,
    discoverTargets: vi.fn(async () => Object.freeze([Object.freeze({
      targetId: "opaque-target",
      processId: 42,
      projectName: "MyGame",
      workspaceRoot: WORKSPACE_ROOT,
      projectVersion: "2022.3.62f3",
      source: "advertisement" as const,
    })])),
    startAttach: vi.fn(async (targetId: string) => ({
      sessionId: "missing-started-session",
      targetId,
    })),
  });
  const boundary: ExtensionCompositionBoundary = {
    platform: options.platform ?? "win32",
    arch: options.arch ?? "x64",
    diagnostics: options.diagnostics,
    hasRequiredCapabilities: () => true,
    getDebuggerExtension: () => ({
      activate: vi.fn(async () => {
        log.push("activate-api");
        return api;
      }),
    }),
    isWorkspaceTrusted: () => true,
    workspaceRoots: () => [WORKSPACE_ROOT],
    stopDebugging: vi.fn(async () => undefined),
    startDebugging: vi.fn(async () => false),
    activeDebugSession: () => options.activeSession as unknown as vscode.DebugSession,
    onDidStartDebugSession(listener) {
      log.push("register:start");
      listeners.start = listener;
      return makeDisposable("start");
    },
    onDidTerminateDebugSession(listener) {
      log.push("register:terminate");
      listeners.terminate = listener;
      return makeDisposable("terminate");
    },
    onDidChangeBreakpoints(listener) {
      log.push("register:breakpoints");
      listeners.breakpoints = listener;
      return makeDisposable("breakpoints");
    },
    registerDebugAdapterTrackerFactory(type, tracker) {
      log.push(`register:tracker:${type}`);
      listeners.tracker = tracker;
      return makeDisposable("tracker");
    },
    registerExternalClientCommands() {
      log.push("register:commands");
      if (options.failCommands) {
        throw new Error("commands failed");
      }
      return makeDisposable("commands");
    },
    createBridgeHost(handler) {
      bridgeHandler = handler;
      return {
        async listen() {
          log.push("listen");
          if (options.failListen) {
            throw new Error("listen failed");
          }
          return Object.freeze({ protocolVersion: 1 as const, pipeName: PIPE_NAME, token: TOKEN });
        },
        async close() {
          log.push("close:bridge");
          if (options.failClose) {
            throw new Error("close failed");
          }
        },
      };
    },
    async createLiveHostRegistrationPublisher(descriptor) {
      log.push(`create:publisher:${descriptor.pipeName}`);
      return {
        async start() {
          log.push("start:publisher");
          if (options.failPublisherStart) {
            throw new Error("publisher start failed");
          }
        },
        async close() {
          log.push("close:publisher");
          if (options.failPublisherClose) {
            throw new Error("publisher close failed");
          }
          if (options.deferPublisherClose) {
            await publisherCloseGate;
          }
        },
      };
    },
    registerMcpProvider(id, value) {
      log.push(`register:provider:${id}`);
      if (options.failProvider) {
        throw new Error("provider failed");
      }
      provider = value;
      return makeDisposable("provider");
    },
    executable: "D:\\extension\\dist\\mcp-bridge.exe",
    version: "0.1.0",
    statExecutable: async () => ({ isFile: () => true }),
  };
  const context = { subscriptions } as unknown as vscode.ExtensionContext;
  return {
    api,
    boundary,
    bridge: () => bridgeHandler!,
    context,
    listeners,
    log,
    provider: () => provider!,
    releasePublisherClose: () => releasePublisherClose?.(),
    subscriptions,
  };
}

function request(
  handler: BridgeToolHandler,
  name: Parameters<BridgeToolHandler["callTool"]>[0]["name"],
  input: unknown,
  connectionId = "client-one",
  signal = new AbortController().signal,
) {
  return handler.callTool({ connectionId, name, input, signal });
}

describe("MCP companion extension composition", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const vscodeModule = await import("vscode");
    (vscodeModule.debug as unknown as { breakpoints: unknown[] }).breakpoints = [];
  });

  it("activates the debugger before listeners/pipe/provider and owns every resource", async () => {
    const setup = harness();
    const runtime = await activateWithDependencies(setup.context, setup.boundary);

    expect(setup.log).toEqual([
      "activate-api",
      "register:start",
      "register:terminate",
      "register:breakpoints",
      `register:tracker:${DEBUG_TYPE}`,
      "register:commands",
      "listen",
      `create:publisher:${PIPE_NAME}`,
      "start:publisher",
      "register:provider:unity-debugger-pure-mcp.server",
    ]);
    expect(setup.subscriptions).toHaveLength(8);
    const definitions = await setup.provider().provideMcpServerDefinitions({
      isCancellationRequested: false,
      onCancellationRequested: (() => ({ dispose() {} })) as vscode.Event<unknown>,
    });
    expect(definitions?.[0]).toMatchObject({
      label: "Unity Debugger Pure MCP",
      command: setup.boundary.executable,
      args: ["--pipe", PIPE_NAME, "--token", TOKEN, "--workspace", WORKSPACE_ROOT],
      version: "0.1.0",
    });

    await runtime.dispose();
    expect(setup.log.slice(-8)).toEqual([
      "dispose:provider",
      "close:publisher",
      "close:bridge",
      "dispose:commands",
      "dispose:tracker",
      "dispose:breakpoints",
      "dispose:terminate",
      "dispose:start",
    ]);
  });

  it("upgrades an active untracked exact session and shares one sequenced event runtime", async () => {
    const active = session();
    const setup = harness({ activeSession: active });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();

    await request(bridge, "unity_debug_list_targets", {});
    await expect(request(bridge, "unity_debug_attach", { targetId: "opaque-target" }))
      .rejects.toMatchObject({ code: "ATTACH_FAILED" });
    expect(setup.api.startAttach).toHaveBeenCalledTimes(1);

    const tracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      active as unknown as vscode.DebugSession,
    );
    expect(tracker).toBeDefined();
    await request(bridge, "unity_debug_list_targets", {});
    const attached = await request(bridge, "unity_debug_attach", {
      targetId: "opaque-target",
    }) as Record<string, unknown>;
    expect(attached).toMatchObject({ session: { tracked: true }, reused: true });
    expect(setup.api.startAttach).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(attached)).not.toContain(active.id);

    tracker!.onDidSendMessage?.({ type: "response", command: "attach", success: true });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "stopped",
      body: { reason: "breakpoint", threadId: 7 },
    });
    tracker!.onDidSendMessage?.({ type: "event", event: "breakpoint", body: {} });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "output",
      body: { category: "stdout", output: "game output" },
    });
    tracker!.onDidSendMessage?.({ type: "event", event: "continued", body: {} });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "output",
      body: { category: "console", output: "Domain Reload detected; waiting for assemblies." },
    });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "output",
      body: { category: "console", output: "reload progress" },
    });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "output",
      body: { category: "console", output: "Domain Reload complete;" },
    });

    const expected = [
      [0, "stopped", 1],
      [1, "breakpoint", 2],
      [2, "output", 3],
      [3, "continued", 4],
      [4, "reload-started", 5],
      [5, "reload-progress", 6],
      [6, "reload-completed", 7],
    ] as const;
    for (const [afterSequence, kind, sequence] of expected) {
      const result = await request(bridge, "unity_debug_wait_for_event", {
        afterSequence,
        kinds: [kind],
        timeoutMs: 0,
      }) as { event: { kind: string; sequence: number }; eventSequence: number };
      expect(result.event).toMatchObject({ kind, sequence });
      expect(result.eventSequence).toBe(7);
    }

    tracker!.onDidSendMessage?.({ type: "event", event: "terminated", body: {} });
    const terminated = await request(bridge, "unity_debug_wait_for_event", {
      afterSequence: 7,
      kinds: ["terminated"],
      timeoutMs: 0,
    }) as { event: { kind: string; sequence: number } };
    expect(terminated.event).toEqual(expect.objectContaining({ kind: "terminated", sequence: 8 }));
    setup.listeners.terminate?.(active as unknown as vscode.DebugSession);
    await Promise.resolve();
    await expect(request(bridge, "unity_debug_status", {})).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });

    await runtime.dispose();
  });

  it("forwards bridge client identity and cancellation and revokes UI-deleted ownership", async () => {
    const active = session();
    const setup = harness({ activeSession: active });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();
    await setup.listeners.tracker!.createDebugAdapterTracker(active as unknown as vscode.DebugSession);

    await request(bridge, "unity_debug_list_targets", {}, "client-a");
    bridge.onDisconnect?.({ connectionId: "client-a", signal: new AbortController().signal });
    await expect(request(bridge, "unity_debug_attach", { targetId: "opaque-target" }, "client-a"))
      .rejects.toMatchObject({ code: "NO_TARGET" });

    const controller = new AbortController();
    controller.abort();
    await expect(request(bridge, "unity_debug_status", {}, "client-b", controller.signal))
      .rejects.toMatchObject({ code: "CANCELLED" });

    const added = await request(bridge, "unity_debug_add_breakpoint", {
      sourcePath: SOURCE_PATH,
      line: 1,
    }) as { breakpoint: { breakpointRef: string } };
    const vscodeModule = await import("vscode");
    const created = vscodeModule.debug.breakpoints[0]!;
    setup.listeners.breakpoints?.({
      added: [],
      removed: [created],
      changed: [],
    } as vscode.BreakpointsChangeEvent);
    await expect(request(bridge, "unity_debug_remove_breakpoint", {
      breakpointRef: added.breakpoint.breakpointRef,
    })).rejects.toMatchObject({ code: "STALE_REFERENCE" });

    await runtime.dispose();
  });

  it("does not reuse tracking state or opaque refs for a replacement session object", async () => {
    const original = session("reused-raw-id");
    const replacement = session("reused-raw-id");
    const setup = harness({ activeSession: original });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();
    await setup.listeners.tracker!.createDebugAdapterTracker(
      original as unknown as vscode.DebugSession,
    );
    await request(bridge, "unity_debug_list_targets", {});
    const first = await request(bridge, "unity_debug_attach", {
      targetId: "opaque-target",
    }) as { session: { sessionRef: string }; reused: boolean };
    expect(first.reused).toBe(true);

    setup.listeners.start?.(
      session("reused-raw-id", "other-debugger") as unknown as vscode.DebugSession,
    );
    const afterForeign = await request(bridge, "unity_debug_status", {}) as {
      session: { sessionRef: string };
    };
    expect(afterForeign.session.sessionRef).toBe(first.session.sessionRef);

    setup.listeners.start?.(replacement as unknown as vscode.DebugSession);
    await expect(request(bridge, "unity_debug_status", {})).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
    setup.listeners.terminate?.(original as unknown as vscode.DebugSession);
    await setup.listeners.tracker!.createDebugAdapterTracker(
      replacement as unknown as vscode.DebugSession,
    );
    await request(bridge, "unity_debug_list_targets", {});
    const second = await request(bridge, "unity_debug_attach", {
      targetId: "opaque-target",
    }) as { session: { sessionRef: string }; reused: boolean };
    expect(second.reused).toBe(true);
    expect(second.session.sessionRef).not.toBe(first.session.sessionRef);

    await runtime.dispose();
  });

  it("rejects an old pending event wait immediately when an exact session is replaced", async () => {
    vi.useFakeTimers();
    const original = session("pending-replacement");
    const replacement = session("pending-replacement");
    const setup = harness({ activeSession: original });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();
    await setup.listeners.tracker!.createDebugAdapterTracker(
      original as unknown as vscode.DebugSession,
    );
    await request(bridge, "unity_debug_list_targets", {});
    await request(bridge, "unity_debug_attach", { targetId: "opaque-target" });
    const pending = request(bridge, "unity_debug_wait_for_event", {
      afterSequence: 0,
      kinds: ["output"],
      timeoutMs: 60_000,
    });
    const rejection = pending.catch((error: unknown) => error);
    expect(vi.getTimerCount()).toBe(1);

    setup.listeners.start?.(replacement as unknown as vscode.DebugSession);

    expect(vi.getTimerCount()).toBe(0);
    await expect(rejection).resolves.toMatchObject({ code: "NOT_ATTACHED" });
    await runtime.dispose();
  });

  it("delivers a synthesized terminated event before exact session cleanup", async () => {
    vi.useFakeTimers();
    const active = session("synthetic-termination");
    const setup = harness({ activeSession: active });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();
    await setup.listeners.tracker!.createDebugAdapterTracker(
      active as unknown as vscode.DebugSession,
    );
    await request(bridge, "unity_debug_list_targets", {});
    await request(bridge, "unity_debug_attach", { targetId: "opaque-target" });
    const pending = request(bridge, "unity_debug_wait_for_event", {
      afterSequence: 0,
      kinds: ["terminated"],
      timeoutMs: 1_000,
    }) as Promise<{ event: { kind: string; sequence: number }; state: string }>;
    const unmatched = request(bridge, "unity_debug_wait_for_event", {
      afterSequence: 0,
      kinds: ["output"],
      timeoutMs: 60_000,
    }).catch((error: unknown) => error);

    setup.listeners.terminate?.(active as unknown as vscode.DebugSession);

    await expect(pending).resolves.toMatchObject({
      event: { kind: "terminated", sequence: 1 },
      state: "terminated",
    });
    await Promise.resolve();
    await expect(unmatched).resolves.toMatchObject({ code: "NOT_ATTACHED" });
    expect(vi.getTimerCount()).toBe(0);
    await expect(request(bridge, "unity_debug_status", {})).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
    await runtime.dispose();
  });

  it("invalidates pending event waits during extension deactivation", async () => {
    vi.useFakeTimers();
    const active = session("pending-deactivation");
    const setup = harness({ activeSession: active });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();
    await setup.listeners.tracker!.createDebugAdapterTracker(
      active as unknown as vscode.DebugSession,
    );
    await request(bridge, "unity_debug_list_targets", {});
    await request(bridge, "unity_debug_attach", { targetId: "opaque-target" });
    const pending = request(bridge, "unity_debug_wait_for_event", {
      afterSequence: 0,
      timeoutMs: 60_000,
    }).catch((error: unknown) => error);
    expect(vi.getTimerCount()).toBe(1);

    await runtime.dispose();

    await expect(pending).resolves.toMatchObject({ code: "NOT_ATTACHED" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up lifecycle hooks after bridge listen failure", async () => {
    const setup = harness({ failListen: true });
    await expect(activateWithDependencies(setup.context, setup.boundary))
      .rejects.toThrow("listen failed");
    expect(setup.context.subscriptions).toHaveLength(0);
    expect(setup.log.slice(-6)).toEqual([
      "close:bridge",
      "dispose:commands",
      "dispose:tracker",
      "dispose:breakpoints",
      "dispose:terminate",
      "dispose:start",
    ]);
  });

  it.each([
    {
      name: "publisher start",
      options: { failPublisherStart: true },
      failure: "publisher start failed",
    },
    {
      name: "provider registration",
      options: { failProvider: true },
      failure: "provider failed",
    },
  ])("closes publisher and Host after $name failure", async ({ options, failure }) => {
    const setup = harness(options);
    await expect(activateWithDependencies(setup.context, setup.boundary)).rejects.toThrow(failure);
    expect(setup.context.subscriptions).toHaveLength(0);
    expect(setup.log.slice(-7)).toEqual([
      "close:publisher",
      "close:bridge",
      "dispose:commands",
      "dispose:tracker",
      "dispose:breakpoints",
      "dispose:terminate",
      "dispose:start",
    ]);
  });

  it("fails before dependency or listeners on an unsupported host", async () => {
    const setup = harness({ platform: "linux" });
    await expect(activateWithDependencies(setup.context, setup.boundary)).rejects.toThrow(
      "Windows x64",
    );
    expect(setup.log).toEqual([]);
    expect(setup.subscriptions).toHaveLength(0);
  });

  it("disposes existing listeners and never creates a pipe when command registration fails", async () => {
    const setup = harness({ failCommands: true });

    await expect(activateWithDependencies(setup.context, setup.boundary))
      .rejects.toThrow("commands failed");

    expect(setup.context.subscriptions).toHaveLength(0);
    expect(setup.log).toEqual([
      "activate-api",
      "register:start",
      "register:terminate",
      "register:breakpoints",
      `register:tracker:${DEBUG_TYPE}`,
      "register:commands",
      "dispose:tracker",
      "dispose:breakpoints",
      "dispose:terminate",
      "dispose:start",
    ]);
  });

  it("still disposes every lifecycle hook when bridge shutdown fails", async () => {
    const setup = harness({ failClose: true });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    await expect(runtime.dispose()).rejects.toThrow("close failed");
    expect(setup.log.slice(-8)).toEqual([
      "dispose:provider",
      "close:publisher",
      "close:bridge",
      "dispose:commands",
      "dispose:tracker",
      "dispose:breakpoints",
      "dispose:terminate",
      "dispose:start",
    ]);
  });

  it("still closes the Host and lifecycle hooks when publisher cleanup fails", async () => {
    const setup = harness({ failPublisherClose: true });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    await expect(runtime.dispose()).rejects.toThrow("publisher close failed");
    expect(setup.log.slice(-8)).toEqual([
      "dispose:provider",
      "close:publisher",
      "close:bridge",
      "dispose:commands",
      "dispose:tracker",
      "dispose:breakpoints",
      "dispose:terminate",
      "dispose:start",
    ]);
  });

  it("makes every concurrent dispose wait for publisher cleanup", async () => {
    const setup = harness({ deferPublisherClose: true });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const first = runtime.dispose();
    await vi.waitFor(() => expect(setup.log).toContain("close:publisher"));

    let secondSettled = false;
    const second = runtime.dispose().then(() => { secondSettled = true; });
    await Promise.resolve();
    await Promise.resolve();
    const settledBeforeRelease = secondSettled;
    setup.releasePublisherClose();
    await Promise.all([first, second]);
    expect(settledBeforeRelease).toBe(false);
    expect(setup.log.filter((entry) => entry === "close:publisher")).toHaveLength(1);
    expect(setup.log.filter((entry) => entry === "close:bridge")).toHaveLength(1);
  });

  it("keeps reverse teardown order when the host disposes subscriptions before deactivate settles", async () => {
    const setup = harness();
    const runtime = await activateWithDependencies(setup.context, setup.boundary);

    const deactivation = runtime.dispose();
    for (const disposable of setup.context.subscriptions) {
      disposable.dispose();
    }
    await deactivation;

    expect(setup.log.slice(-8)).toEqual([
      "dispose:provider",
      "close:publisher",
      "close:bridge",
      "dispose:commands",
      "dispose:tracker",
      "dispose:breakpoints",
      "dispose:terminate",
      "dispose:start",
    ]);
  });

  it("tracks IDE-initiated continue and step responses through onWillReceiveMessage and logs safe diagnostics", async () => {
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const active = session("secret-raw-session-id");
    active.customRequest.mockImplementation(async (command: string) => {
      if (command === "threads") {
        return { threads: [{ id: 7, name: "Main Thread" }] };
      }
      return null;
    });
    const setup = harness({
      diagnostics: (event, details) => {
        diagnostics.push({ event, details });
      },
    });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();

    setup.listeners.start?.(active as unknown as vscode.DebugSession);
    const tracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      active as unknown as vscode.DebugSession,
    );
    expect(tracker).toBeDefined();
    tracker!.onDidSendMessage?.({ type: "response", command: "attach", success: true });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "stopped",
      body: { reason: "pause", threadId: 7 },
    });

    const threads = await request(bridge, "unity_debug_threads", {}) as {
      threads: Array<{ threadRef: string }>;
    };
    expect(threads.threads).toHaveLength(1);

    // IDE sends continue; state remains stopped until adapter responds with success.
    tracker!.onWillReceiveMessage?.({
      seq: 50,
      type: "request",
      command: "continue",
      arguments: { threadId: 7 },
    });
    await expect(request(bridge, "unity_debug_status", {})).resolves.toMatchObject({
      state: "stopped",
      stopGeneration: 1,
    });

    // Adapter responds to continue with no continued event.
    tracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 50,
      command: "continue",
      success: true,
      body: null,
    });
    await expect(request(bridge, "unity_debug_status", {})).resolves.toMatchObject({
      state: "running",
      stopGeneration: 2,
    });

    // Stale thread reference from before IDE continue cannot be used, and pause now succeeds.
    await expect(request(bridge, "unity_debug_stack_trace", {
      threadRef: threads.threads[0]!.threadRef,
    })).rejects.toMatchObject({ code: "NOT_STOPPED" });
    await expect(request(bridge, "unity_debug_pause", {})).resolves.toMatchObject({
      state: "running",
      transitioning: true,
    });

    // Failed adapter control response is recorded safely without leaking raw session ID.
    tracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 51,
      command: "continue",
      success: false,
      message: "Not stopped at C:\\private\\Game.cs",
    });

    expect(diagnostics.map((entry) => entry.event)).toEqual([
      "session.started",
      "session.tracker_registered",
      "dap.lifecycle_response",
      "dap.stopped_event",
      "selection.auto_selected",
      "dap.request",
      "dap.response",
      "control.thread_lookup",
      "control.request",
      "dap.response",
      "adapter.control_response_failed",
    ]);
    expect(diagnostics.find((entry) => entry.event === "dap.stopped_event")?.details).toMatchObject({
      reason: "pause",
      threadId: 7,
      stopGeneration: 1,
    });
    expect(diagnostics.find((entry) => entry.event === "control.request")?.details).toMatchObject({
      command: "pause",
      threadId: 7,
      threadSource: "threads",
      retry: false,
    });
    const controlFailure = diagnostics.find(
      (entry) => entry.event === "adapter.control_response_failed",
    );
    expect(controlFailure?.details).toMatchObject({
      command: "continue",
      detail: "Not stopped at <path>",
    });
    expect(JSON.stringify(diagnostics)).not.toContain("secret-raw-session-id");
    expect(JSON.stringify(diagnostics)).not.toContain("C:\\\\private");

    await runtime.dispose();
  });

  it("invalidates exited stopped thread without breaking stopGeneration or references, fails step closed, and continues via fresh threads", async () => {
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const active = session("stopped-thread-exit-session");
    active.customRequest.mockImplementation(async (command: string, body?: unknown) => {
      if (command === "threads") {
        return {
          threads: [
            { id: 1, name: "Thread #1" },
            { id: 2, name: "Thread #2" },
          ],
        };
      }
      if (command === "stackTrace") {
        return {
          stackFrames: [{ id: 101, name: "Update", line: 10, column: 1 }],
          totalFrames: 1,
        };
      }
      if (command === "continue") {
        expect(body).toEqual({ threadId: 1 });
        return { allThreadsContinued: true };
      }
      return {};
    });
    const setup = harness({
      diagnostics: (event, details) => {
        diagnostics.push({ event, details });
      },
    });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();

    setup.listeners.start?.(active as unknown as vscode.DebugSession);
    const tracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      active as unknown as vscode.DebugSession,
    );
    expect(tracker).toBeDefined();
    tracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 1,
      command: "attach",
      success: true,
    });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "stopped",
      body: { reason: "pause", threadId: 5 },
    });

    // Capture a valid threadRef at stopGeneration 1 before thread 5 exits.
    const listedThreads = await request(bridge, "unity_debug_threads", {}) as {
      stopGeneration: number;
      threads: Array<{ threadRef: string; name: string }>;
    };
    expect(listedThreads.stopGeneration).toBe(1);

    // Thread 5 exits while stopped; state.threadId is invalidated, but stopGeneration and refs stay valid.
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "thread",
      body: { reason: "started", threadId: 7 },
    });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "thread",
      body: { reason: "exited", threadId: 5 },
    });

    await expect(request(bridge, "unity_debug_status", {})).resolves.toMatchObject({
      state: "stopped",
      stopGeneration: 1,
    });
    await expect(request(bridge, "unity_debug_stack_trace", {
      threadRef: listedThreads.threads[0]!.threadRef,
    })).resolves.toMatchObject({
      state: "stopped",
      stopGeneration: 1,
    });

    // Step fails closed because the stopped thread (5) exited.
    await expect(request(bridge, "unity_debug_step", { kind: "over" }))
      .rejects.toMatchObject({
        code: "DAP_FAILURE",
        currentState: "stopped",
        retryable: false,
      });

    // Continue falls back to fresh threads and uses live Thread #1.
    await expect(request(bridge, "unity_debug_continue", {})).resolves.toMatchObject({
      state: "running",
      transitioning: true,
    });

    expect(diagnostics.some((entry) =>
      entry.event === "dap.thread_event" &&
      entry.details?.reason === "started" &&
      entry.details?.threadId === 7 &&
      entry.details?.invalidatedStoppedThread === false
    )).toBe(true);
    expect(diagnostics.some((entry) =>
      entry.event === "dap.thread_event" &&
      entry.details?.reason === "exited" &&
      entry.details?.threadId === 5 &&
      entry.details?.invalidatedStoppedThread === true
    )).toBe(true);
    expect(diagnostics.some((entry) =>
      entry.event === "control.step_rejected" &&
      entry.details?.reason === "stopped_thread_unavailable"
    )).toBe(true);
    expect(diagnostics.some((entry) =>
      entry.event === "control.request" &&
      entry.details?.command === "continue" &&
      entry.details?.threadId === 1 &&
      entry.details?.threadSource === "threads_fallback"
    )).toBe(true);

    await runtime.dispose();
  });

  it("auto-selects a newly F5-reconnected sole session after IDE disconnect without an intervening status call", async () => {
    const first = session("ide-first-session");
    first.customRequest.mockImplementation(async (command: string) =>
      command === "threads" ? { threads: [{ id: 1, name: "Thread #1" }] } : {}
    );
    const second = session("ide-reconnected-session");
    second.customRequest.mockImplementation(async (command: string) =>
      command === "threads" ? { threads: [{ id: 2, name: "Thread #2" }] } : {}
    );

    const setup = harness();
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();

    // 1. First F5 session attaches and is auto-selected.
    setup.listeners.start?.(first as unknown as vscode.DebugSession);
    const firstTracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      first as unknown as vscode.DebugSession,
    );
    firstTracker!.onDidSendMessage?.({ type: "response", command: "attach", success: true });
    const firstStatus = await request(bridge, "unity_debug_status", {}) as {
      session: { sessionRef: string };
      state: string;
    };
    expect(firstStatus.state).toBe("running");

    // 2. IDE disconnects first session, then user immediately presses F5 for a new session.
    setup.listeners.terminate?.(first as unknown as vscode.DebugSession);
    await Promise.resolve();

    setup.listeners.start?.(second as unknown as vscode.DebugSession);
    const secondTracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      second as unknown as vscode.DebugSession,
    );
    secondTracker!.onDidSendMessage?.({ type: "response", command: "attach", success: true });

    // 3. First MCP tool call after reconnect is pause({}) directly (no status/select_session first).
    const paused = await request(bridge, "unity_debug_pause", {}) as {
      sessionRef: string;
      state: string;
      transitioning: boolean;
    };
    expect(paused.sessionRef).not.toBe(firstStatus.session.sessionRef);
    expect(paused.state).toBe("running");
    expect(paused.transitioning).toBe(true);
    expect(second.customRequest).toHaveBeenCalledWith("pause", { threadId: 2 });

    await expect(request(bridge, "unity_debug_status", {})).resolves.toMatchObject({
      session: { sessionRef: paused.sessionRef, tracked: true },
      state: "running",
    });

    await runtime.dispose();
  });

  it("handles F5 lifecycle, DAP init diagnostics, and idempotent tracker/session termination in both orders", async () => {
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const setup = harness({
      diagnostics: (event, details) => diagnostics.push({ event, details }),
    });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();

    // Order 1: normal F5 start -> onDidTerminateDebugSession -> tracker onWillStopSession/onExit
    const first = session("f5-session-1");
    setup.listeners.start?.(first as unknown as vscode.DebugSession);
    const firstTracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      first as unknown as vscode.DebugSession,
    );
    firstTracker!.onWillStartSession?.();
    firstTracker!.onWillReceiveMessage?.({
      seq: 1,
      type: "request",
      command: "initialize",
      arguments: { secretClientArg: "DO_NOT_LOG" },
    });
    firstTracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 1,
      command: "initialize",
      success: true,
      body: { secretCapabilities: "DO_NOT_LOG" },
    });
    firstTracker!.onWillReceiveMessage?.({
      seq: 2,
      type: "request",
      command: "attach",
      arguments: { endPoint: "127.0.0.1:10000" },
    });
    firstTracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 2,
      command: "attach",
      success: true,
    });
    firstTracker!.onDidSendMessage?.({ type: "event", event: "initialized" });
    firstTracker!.onWillReceiveMessage?.({
      seq: 3,
      type: "request",
      command: "configurationDone",
    });
    firstTracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 3,
      command: "configurationDone",
      success: true,
    });

    await expect(request(bridge, "unity_debug_status", {})).resolves.toMatchObject({
      state: "running",
      session: { tracked: true },
    });

    setup.listeners.terminate?.(first as unknown as vscode.DebugSession);
    await Promise.resolve();
    firstTracker!.onWillStopSession?.();
    firstTracker!.onExit?.(0, undefined);
    await Promise.resolve();

    await expect(request(bridge, "unity_debug_list_sessions", {})).resolves.toEqual({
      sessions: [],
    });
    await expect(request(bridge, "unity_debug_status", {})).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });

    // Order 2: tracker onWillStopSession -> onExit -> onDidTerminateDebugSession
    const second = session("f5-session-2");
    setup.listeners.start?.(second as unknown as vscode.DebugSession);
    const secondTracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      second as unknown as vscode.DebugSession,
    );
    secondTracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 10,
      command: "attach",
      success: true,
    });
    const waitingTerminated = request(bridge, "unity_debug_wait_for_event", {
      afterSequence: 0,
      kinds: ["terminated"],
      timeoutMs: 1_000,
    }) as Promise<{ event: { kind: string } }>;

    secondTracker!.onWillStopSession?.();
    await expect(request(bridge, "unity_debug_status", {})).resolves.toMatchObject({
      state: "running",
    });
    secondTracker!.onExit?.(0, undefined);
    setup.listeners.terminate?.(second as unknown as vscode.DebugSession);

    await expect(waitingTerminated).resolves.toMatchObject({
      event: { kind: "terminated" },
    });
    await Promise.resolve();
    await expect(request(bridge, "unity_debug_list_sessions", {})).resolves.toEqual({
      sessions: [],
    });

    expect(diagnostics.some((entry) =>
      entry.event === "dap.lifecycle_request" && entry.details?.command === "initialize"
    )).toBe(true);
    expect(diagnostics.some((entry) =>
      entry.event === "dap.lifecycle_response" &&
      entry.details?.command === "attach" &&
      entry.details?.success === true
    )).toBe(true);
    expect(diagnostics.some((entry) =>
      entry.event === "dap.lifecycle_event" && entry.details?.event === "initialized"
    )).toBe(true);
    expect(diagnostics.some((entry) => entry.event === "tracker.will_stop")).toBe(true);
    expect(diagnostics.some((entry) => entry.event === "tracker.exit")).toBe(true);
    expect(JSON.stringify(diagnostics)).not.toContain("DO_NOT_LOG");
    expect(JSON.stringify(diagnostics)).not.toContain("127.0.0.1:10000");

    await runtime.dispose();
  });

  it("records tracker.error without terminating a live session and cleans up failed starting sessions on onExit", async () => {
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const setup = harness({
      diagnostics: (event, details) => diagnostics.push({ event, details }),
    });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();

    const live = session("live-with-error");
    const liveTracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      live as unknown as vscode.DebugSession,
    );
    liveTracker!.onDidSendMessage?.({
      type: "response",
      command: "attach",
      success: true,
    });

    // onError must NOT remove or terminate a live session by itself.
    liveTracker!.onError?.(new Error("transient socket warning at C:\\private\\file.cs"));
    await Promise.resolve();
    await expect(request(bridge, "unity_debug_status", {})).resolves.toMatchObject({
      state: "running",
      session: { tracked: true },
    });
    expect(diagnostics.some((entry) =>
      entry.event === "tracker.error" &&
      entry.details?.detail === "transient socket warning at <path>"
    )).toBe(true);

    // Cleanup live session first, then verify a failed starting session cleans up via onExit alone.
    setup.listeners.terminate?.(live as unknown as vscode.DebugSession);
    await Promise.resolve();

    const failedStarting = session("aborted-during-start");
    const failedTracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      failedStarting as unknown as vscode.DebugSession,
    );
    await expect(request(bridge, "unity_debug_list_sessions", {})).resolves.toMatchObject({
      sessions: [{ tracked: true, state: "starting" }],
    });

    // Adapter exits before attach completes, with NO onDidTerminateDebugSession event.
    failedTracker!.onExit?.(1, undefined);
    await Promise.resolve();
    await expect(request(bridge, "unity_debug_list_sessions", {})).resolves.toEqual({
      sessions: [],
    });

    await runtime.dispose();
  });

  it("protects a replacement runtime from delayed callbacks of a terminated tracker", async () => {
    const original = session("reused-tracker-id");
    const replacement = session("reused-tracker-id");
    const setup = harness();
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();

    const originalTracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      original as unknown as vscode.DebugSession,
    );
    originalTracker!.onDidSendMessage?.({
      type: "response",
      command: "attach",
      success: true,
    });
    const firstStatus = await request(bridge, "unity_debug_status", {}) as {
      session: { sessionRef: string };
    };

    // Original tracker exits, and BEFORE microtask cleanup a replacement session with same ID starts.
    originalTracker!.onExit?.(0, undefined);
    const replacementTracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      replacement as unknown as vscode.DebugSession,
    );
    replacementTracker!.onDidSendMessage?.({
      type: "response",
      command: "attach",
      success: true,
    });
    await Promise.resolve();

    // Delayed callbacks from the old tracker or old session object must not touch the replacement.
    originalTracker!.onWillStopSession?.();
    originalTracker!.onError?.(new Error("late old error"));
    originalTracker!.onExit?.(1, "SIGTERM");
    originalTracker!.onDidSendMessage?.({
      type: "event",
      event: "terminated",
      body: {},
    });
    setup.listeners.terminate?.(original as unknown as vscode.DebugSession);
    await Promise.resolve();

    const listed = await request(bridge, "unity_debug_list_sessions", {}) as {
      sessions: Array<{ sessionRef: string; state: string }>;
    };
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]!.sessionRef).not.toBe(firstStatus.session.sessionRef);
    expect(listed.sessions[0]!.state).toBe("running");

    await runtime.dispose();
  });

  it("logs sanitized dap.request and dap.response diagnostics for threads, stackTrace, setBreakpoints, and evaluate without leaking request bodies or sensitive values", async () => {
    const diagnostics: Array<{ event: string; details?: Record<string, unknown> }> = [];
    const active = session("secret-session-for-dap-trace");
    const setup = harness({
      diagnostics: (event, details) => { diagnostics.push({ event, details }); },
    });
    const runtime = await activateWithDependencies(setup.context, setup.boundary);

    const tracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      active as unknown as vscode.DebugSession,
    );
    tracker!.onDidSendMessage?.({
      type: "response",
      command: "attach",
      success: true,
    });

    // External extension or IDE sends threads / stackTrace while running, plus setBreakpoints & evaluate with sensitive data.
    tracker!.onWillReceiveMessage?.({
      seq: 101,
      type: "request",
      command: "threads",
      arguments: {},
    });
    tracker!.onWillReceiveMessage?.({
      seq: 102,
      type: "request",
      command: "stackTrace",
      arguments: { threadId: 7, startFrame: 0, levels: 20 },
    });
    tracker!.onWillReceiveMessage?.({
      seq: 103,
      type: "request",
      command: "setBreakpoints",
      arguments: {
        source: { path: "C:\\secret\\MyMod\\SecretPatch.cs" },
        breakpoints: [{ line: 42, condition: "apiKey == \"super-secret-token\"" }],
      },
    });
    tracker!.onWillReceiveMessage?.({
      seq: 104,
      type: "request",
      command: "evaluate",
      arguments: {
        frameId: 1,
        expression: "secretPassword == \"hunter2\"",
        context: "hover",
      },
    });

    tracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 101,
      command: "threads",
      success: true,
      body: { threads: [{ id: 7, name: "Main Thread" }] },
    });
    tracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 102,
      command: "stackTrace",
      success: false,
      message: "Timeout reading stack at C:\\secret\\MyMod\\SecretPatch.cs",
    });
    tracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 103,
      command: "setBreakpoints",
      success: true,
      body: { breakpoints: [{ verified: true, source: { path: "C:\\secret\\MyMod\\SecretPatch.cs" } }] },
    });
    tracker!.onDidSendMessage?.({
      type: "response",
      request_seq: 104,
      command: "evaluate",
      success: false,
      message: "Failed evaluating secretPassword == \"hunter2\"",
    });

    const dapRequests = diagnostics.filter((entry) => entry.event === "dap.request");
    const dapResponses = diagnostics.filter((entry) => entry.event === "dap.response");

    expect(dapRequests.map((entry) => ({
      command: entry.details?.command,
      requestSeq: entry.details?.requestSeq,
      phase: entry.details?.phase,
      pendingCount: entry.details?.pendingCount,
    }))).toEqual([
      { command: "threads", requestSeq: 101, phase: "running", pendingCount: 1 },
      { command: "stackTrace", requestSeq: 102, phase: "running", pendingCount: 2 },
      { command: "setBreakpoints", requestSeq: 103, phase: "running", pendingCount: 3 },
      { command: "evaluate", requestSeq: 104, phase: "running", pendingCount: 4 },
    ]);

    expect(dapResponses.map((entry) => ({
      command: entry.details?.command,
      requestSeq: entry.details?.requestSeq,
      success: entry.details?.success,
      pendingCount: entry.details?.pendingCount,
      hasElapsed: typeof entry.details?.requestElapsedMs === "number",
    }))).toEqual([
      { command: "threads", requestSeq: 101, success: true, pendingCount: 3, hasElapsed: true },
      { command: "stackTrace", requestSeq: 102, success: false, pendingCount: 2, hasElapsed: true },
      { command: "setBreakpoints", requestSeq: 103, success: true, pendingCount: 1, hasElapsed: true },
      { command: "evaluate", requestSeq: 104, success: false, pendingCount: 0, hasElapsed: true },
    ]);

    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("SecretPatch.cs");
    expect(serialized).not.toContain("super-secret-token");
    expect(serialized).not.toContain("secretPassword");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("secret-session-for-dap-trace");

    await runtime.dispose();
  });

  it("unblocks an in-flight DAP request immediately with NOT_ATTACHED when the session terminates", async () => {
    const active = session("hang-until-terminated");
    active.customRequest.mockImplementation(
      () => new Promise<unknown>(() => undefined),
    );
    const setup = harness();
    const runtime = await activateWithDependencies(setup.context, setup.boundary);
    const bridge = setup.bridge();

    const tracker = await setup.listeners.tracker!.createDebugAdapterTracker(
      active as unknown as vscode.DebugSession,
    );
    tracker!.onDidSendMessage?.({
      type: "response",
      command: "attach",
      success: true,
    });
    tracker!.onDidSendMessage?.({
      type: "event",
      event: "stopped",
      body: { reason: "breakpoint", threadId: 7 },
    });

    const pendingThreads = request(bridge, "unity_debug_threads", {});
    await Promise.resolve();
    await Promise.resolve();

    tracker!.onDidSendMessage?.({
      type: "event",
      event: "terminated",
      body: {},
    });

    await expect(pendingThreads).rejects.toMatchObject({
      code: "NOT_ATTACHED",
    });

    await runtime.dispose();
  });
});
