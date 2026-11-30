import path from "node:path";

import * as vscode from "vscode";

import {
  BridgeHost,
  type BridgeDescriptor,
  type BridgeToolHandler,
} from "./bridge/bridgeHost.js";
import { BreakpointRegistry } from "./debug/breakpointRegistry.js";
import { SessionCommandQueue } from "./debug/commandQueue.js";
import { DapGateway } from "./debug/dapGateway.js";
import {
  emitDiagnostic,
  formatDiagnosticLine,
  sanitizeDiagnosticText,
  sessionConfigurationSummary,
  summarizeErrorForDiagnostics,
  type DiagnosticSink,
} from "./debug/diagnostics.js";
import { EventBuffer } from "./debug/eventBuffer.js";
import { ReferenceStore } from "./debug/referenceStore.js";
import { SessionRegistry } from "./debug/sessionRegistry.js";
import {
  EventSequencer,
  StateProjector,
  type DebugSessionState,
} from "./debug/stateProjector.js";
import { DependencyAdapter } from "./dependencyAdapter.js";
import {
  LiveHostRegistrationPublisher,
  verifyPackagedBridgeIntegrity,
} from "./external/liveHostRegistrationPublisher.js";
import { createVscodeExternalClientCommands } from "./external/config/externalClientCommands.js";
import {
  createMcpProvider,
  MCP_PROVIDER_ID,
} from "./mcpProvider.js";
import { ToolDispatcher } from "./tools/toolDispatcher.js";
import { notAttachedError } from "./tools/errors.js";

const DEBUG_TYPE = "unity-debugger-pure";
const MAX_PENDING_LIFECYCLE_DIAGNOSTICS = 64;
const MAX_PENDING_DAP_DIAGNOSTICS = 128;
const LIFECYCLE_DAP_COMMANDS = new Set([
  "initialize",
  "attach",
  "launch",
  "configurationDone",
]);
const LIFECYCLE_DAP_EVENTS = new Set([
  "initialized",
  "terminated",
  "exited",
]);
const TRACKED_DAP_COMMANDS = new Set([
  "threads",
  "stackTrace",
  "setBreakpoints",
  "setFunctionBreakpoints",
  "setExceptionBreakpoints",
  "pause",
  "continue",
  "next",
  "stepIn",
  "stepOut",
  "scopes",
  "variables",
  "evaluate",
]);
const CONTROL_DIAGNOSTIC_COMMANDS = new Set([
  "pause",
  "continue",
  "next",
  "stepIn",
  "stepOut",
  "setExceptionBreakpoints",
]);

interface DebuggerExtensionLike {
  activate(): unknown;
}

interface BridgeHostLike {
  listen(): Promise<BridgeDescriptor>;
  close(): Promise<void>;
}

interface LiveHostPublisherLike {
  start(): Promise<void>;
  close(): Promise<void>;
}

interface FileStatus {
  isFile(): boolean;
}

export interface ExtensionCompositionBoundary {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly executable: string;
  readonly version: string;
  readonly statExecutable?: (executable: string) => Promise<FileStatus>;
  readonly diagnostics?: DiagnosticSink;
  hasRequiredCapabilities(): boolean;
  getDebuggerExtension(id: string): DebuggerExtensionLike | undefined;
  isWorkspaceTrusted(): boolean;
  workspaceRoots(): readonly string[];
  stopDebugging(session: vscode.DebugSession): PromiseLike<void>;
  startDebugging(
    workspaceRoot: string,
    configurationName: string,
  ): PromiseLike<boolean>;
  activeDebugSession(): vscode.DebugSession | undefined;
  onDidStartDebugSession(
    listener: (session: vscode.DebugSession) => void,
  ): vscode.Disposable;
  onDidTerminateDebugSession(
    listener: (session: vscode.DebugSession) => void,
  ): vscode.Disposable;
  onDidChangeBreakpoints(
    listener: (event: vscode.BreakpointsChangeEvent) => void,
  ): vscode.Disposable;
  registerDebugAdapterTrackerFactory(
    debugType: string,
    factory: vscode.DebugAdapterTrackerFactory,
  ): vscode.Disposable;
  registerExternalClientCommands(): vscode.Disposable;
  createBridgeHost(handler: BridgeToolHandler): BridgeHostLike;
  createLiveHostRegistrationPublisher(
    descriptor: BridgeDescriptor,
  ): Promise<LiveHostPublisherLike>;
  registerMcpProvider(
    id: string,
    provider: vscode.McpServerDefinitionProvider<vscode.McpStdioServerDefinition>,
  ): vscode.Disposable;
}

export interface ExtensionRuntime {
  dispose(): Promise<void>;
}

interface SessionRuntime {
  readonly session: vscode.DebugSession;
  readonly sessionRef: string;
  readonly projector: StateProjector;
  readonly events: EventBuffer;
  readonly createdAt: number;
  readonly pendingLifecycleRequests: Map<number, Readonly<{ command: string; startedAt: number }>>;
  readonly pendingDapRequests: Map<number, Readonly<{ command: string; startedAt: number }>>;
}

let activeRuntime: ExtensionRuntime | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const channel = vscode.window.createOutputChannel("Unity Debugger Pure MCP");
  try {
    const runtime = await activateWithDependencies(
      context,
      productionBoundary(context, channel),
    );
    context.subscriptions.push(channel);
    activeRuntime = runtime;
  } catch (error) {
    channel.dispose();
    throw error;
  }
}

export async function deactivate(): Promise<void> {
  const runtime = activeRuntime;
  activeRuntime = undefined;
  await runtime?.dispose();
}

export async function activateWithDependencies(
  context: vscode.ExtensionContext,
  boundary: ExtensionCompositionBoundary,
): Promise<ExtensionRuntime> {
  validateHost(boundary);

  const dependency = new DependencyAdapter(boundary.getDebuggerExtension);
  await dependency.activate();

  const sessions = new SessionRegistry();
  const queue = new SessionCommandQueue(boundary.diagnostics);
  const references = new ReferenceStore();
  const breakpoints = new BreakpointRegistry();
  const dap = new DapGateway(boundary.diagnostics);
  const runtimeBySessionId = new Map<string, SessionRuntime>();
  const runtimeBySessionRef = new Map<string, SessionRuntime>();
  const lifecycleDisposables: vscode.Disposable[] = [];
  let host: BridgeHostLike | undefined;
  let publisher: LiveHostPublisherLike | undefined;
  let providerDisposable: vscode.Disposable | undefined;
  let publisherCloseOperation: Promise<void> | undefined;
  let closeOperation: Promise<void> | undefined;
  let disposed = false;

  const closeBridge = (): Promise<void> => {
    if (closeOperation === undefined) {
      closeOperation = host?.close() ?? Promise.resolve();
    }
    return closeOperation;
  };
  const closePublisher = (): Promise<void> => {
    if (publisherCloseOperation === undefined) {
      publisherCloseOperation = publisher?.close() ?? Promise.resolve();
    }
    return publisherCloseOperation;
  };
  const disposeResources = async (): Promise<void> => {
    if (disposed) {
      await publisherCloseOperation;
      await closeOperation;
      return;
    }
    disposed = true;
    let failure: unknown;
    try {
      providerDisposable?.dispose();
    } catch (error) {
      failure = error;
    }
    for (const runtime of runtimeBySessionRef.values()) {
      runtime.pendingLifecycleRequests.clear();
      runtime.pendingDapRequests.clear();
      runtime.events.invalidate(notAttachedError());
    }
    try {
      await closePublisher();
    } catch (error) {
      failure ??= error;
    }
    try {
      await closeBridge();
    } catch (error) {
      failure ??= error;
    }
    for (let index = lifecycleDisposables.length - 1; index >= 0; index -= 1) {
      try {
        lifecycleDisposables[index]!.dispose();
      } catch (error) {
        failure ??= error;
      }
    }
    runtimeBySessionId.clear();
    runtimeBySessionRef.clear();
    if (failure !== undefined) {
      throw failure;
    }
  };

  const stateForSession = (session: vscode.DebugSession): DebugSessionState | undefined => {
    const runtime = runtimeBySessionId.get(session.id);
    return runtime?.session === session ? runtime.projector.snapshot() : undefined;
  };

  const dispatcher = new ToolDispatcher({
    dependency,
    sessions,
    queue,
    breakpoints,
    workspace: {
      isTrusted: () => boundary.isWorkspaceTrusted(),
      roots: () => boundary.workspaceRoots(),
    },
    debug: {
      stopDebugging: (session) => boundary.stopDebugging(session),
      startDebugging: (workspaceRoot, configurationName) =>
        boundary.startDebugging(workspaceRoot, configurationName),
    },
    stateForSession,
    references,
    dap,
    eventsForSession: (sessionRef) => runtimeBySessionRef.get(sessionRef)?.events,
    diagnostics: boundary.diagnostics,
  });

  const acceptAdapterMessage = (runtime: SessionRuntime, message: unknown): void => {
    try {
      logLifecycleAdapterMessage(boundary.diagnostics, runtime, message);
      logTrackedDapAdapterMessage(boundary.diagnostics, runtime, message);
      logFailedControlResponse(boundary.diagnostics, runtime.sessionRef, message);
      const before = runtime.projector.snapshot();
      const projected = runtime.projector.acceptAdapterMessage(message);
      let appended = false;
      if (projected !== undefined) {
        runtime.events.appendProjected(projected);
        appended = true;
      } else {
        appended = appendOrdinaryEvent(runtime.events, before, message);
      }
      const after = runtime.projector.snapshot();
      logStoppedAndThreadEvent(
        boundary.diagnostics,
        runtime.sessionRef,
        message,
        before,
        after,
      );
      if (appended || stateChanged(before, after)) {
        dispatcher.onSessionStateChanged(runtime.sessionRef);
      }
    } catch {
      // Tracker messages originate outside the companion trust boundary.
    }
  };

  const removeReplacedSession = (session: vscode.DebugSession): void => {
    const existing = sessions.findBySessionId(session.id);
    if (existing === undefined) {
      return;
    }
    const existingSession = sessions.resolveDebugSession(existing);
    if (existingSession === session) {
      return;
    }
    sessions.remove(existingSession);
    const runtime = runtimeBySessionId.get(session.id);
    if (runtime !== undefined && runtime.session === existingSession) {
      runtime.pendingLifecycleRequests.clear();
      runtime.pendingDapRequests.clear();
      runtime.events.invalidate(notAttachedError());
      runtimeBySessionId.delete(session.id);
      runtimeBySessionRef.delete(runtime.sessionRef);
    }
    references.invalidate(existing.sessionRef);
    dispatcher.onSessionStateChanged(existing.sessionRef);
  };

  const finalizeSession = (
    session: vscode.DebugSession,
    sessionRef: string,
    runtime: SessionRuntime | undefined,
  ): void => {
    if (runtime !== undefined && runtimeBySessionId.get(session.id) === runtime) {
      if (runtime.projector.snapshot().phase !== "terminated") {
        acceptAdapterMessage(runtime, {
          type: "event",
          event: "terminated",
          body: {},
        });
      }
    }
    queueMicrotask(() => {
      try {
        const current = sessions.findBySessionId(session.id);
        if (
          current?.sessionRef !== sessionRef ||
          sessions.resolveDebugSession(current) !== session ||
          !sessions.remove(session)
        ) {
          return;
        }
        if (
          runtime !== undefined &&
          runtimeBySessionId.get(session.id) === runtime
        ) {
          runtime.pendingLifecycleRequests.clear();
          runtime.pendingDapRequests.clear();
          runtime.events.invalidate(notAttachedError());
          runtimeBySessionId.delete(session.id);
          runtimeBySessionRef.delete(runtime.sessionRef);
        }
        references.invalidate(sessionRef);
        dispatcher.onSessionStateChanged(sessionRef);
      } catch {
        // A replacement session won the lifecycle race; keep its state.
      }
    });
  };

  const createTracker = (
    session: vscode.DebugSession,
  ): vscode.DebugAdapterTracker | undefined => {
    if (!isUnitySession(session)) {
      return undefined;
    }
    let selection: ReturnType<SessionRegistry["register"]>;
    try {
      removeReplacedSession(session);
      selection = sessions.register(session, true);
    } catch {
      return undefined;
    }
    if (selection === undefined) {
      return undefined;
    }
    let runtime = runtimeBySessionId.get(session.id);
    if (runtime === undefined || runtime.session !== session) {
      if (runtime !== undefined) {
        runtime.pendingLifecycleRequests.clear();
        runtime.pendingDapRequests.clear();
        runtime.events.invalidate(notAttachedError());
        references.invalidate(runtime.sessionRef);
        runtimeBySessionRef.delete(runtime.sessionRef);
      }
      const sequencer = new EventSequencer();
      runtime = Object.freeze({
        session,
        sessionRef: selection.sessionRef,
        projector: new StateProjector(sequencer),
        events: new EventBuffer(sequencer),
        createdAt: Date.now(),
        pendingLifecycleRequests: new Map(),
        pendingDapRequests: new Map(),
      });
      runtimeBySessionId.set(session.id, runtime);
      runtimeBySessionRef.set(selection.sessionRef, runtime);
      emitDiagnostic(boundary.diagnostics, "session.tracker_registered", {
        sessionRef: selection.sessionRef,
        tracked: selection.tracked,
        ...sessionConfigurationSummary(session),
      });
      dispatcher.onSessionStateChanged(selection.sessionRef);
    } else {
      emitDiagnostic(boundary.diagnostics, "session.tracker_registered", {
        sessionRef: selection.sessionRef,
        tracked: selection.tracked,
        ...sessionConfigurationSummary(session),
      });
    }
    const captured = runtime;
    return Object.freeze({
      onWillStartSession() {
        if (runtimeBySessionId.get(session.id) === captured) {
          emitDiagnostic(boundary.diagnostics, "tracker.will_start", {
            sessionRef: captured.sessionRef,
            elapsedMs: Math.max(0, Date.now() - captured.createdAt),
          });
        }
      },
      onWillReceiveMessage(message: unknown) {
        if (runtimeBySessionId.get(session.id) === captured) {
          logLifecycleClientMessage(boundary.diagnostics, captured, message);
          logTrackedDapClientMessage(boundary.diagnostics, captured, message);
          captured.projector.observeClientMessage(message);
        }
      },
      onDidSendMessage(message: unknown) {
        if (runtimeBySessionId.get(session.id) === captured) {
          acceptAdapterMessage(captured, message);
        }
      },
      onWillStopSession() {
        if (runtimeBySessionId.get(session.id) === captured) {
          emitDiagnostic(boundary.diagnostics, "tracker.will_stop", {
            sessionRef: captured.sessionRef,
            phase: captured.projector.snapshot().phase,
            elapsedMs: Math.max(0, Date.now() - captured.createdAt),
          });
        }
      },
      onError(error: Error) {
        if (runtimeBySessionId.get(session.id) === captured) {
          emitDiagnostic(boundary.diagnostics, "tracker.error", {
            sessionRef: captured.sessionRef,
            phase: captured.projector.snapshot().phase,
            elapsedMs: Math.max(0, Date.now() - captured.createdAt),
            ...summarizeErrorForDiagnostics(error),
          });
        }
      },
      onExit(code: number | undefined, signal: string | undefined) {
        if (runtimeBySessionId.get(session.id) !== captured) {
          return;
        }
        emitDiagnostic(boundary.diagnostics, "tracker.exit", {
          sessionRef: captured.sessionRef,
          phase: captured.projector.snapshot().phase,
          elapsedMs: Math.max(0, Date.now() - captured.createdAt),
          ...(typeof code === "number" && Number.isFinite(code) ? { code } : {}),
          ...(typeof signal === "string" && signal.length > 0
            ? { signal: sanitizeDiagnosticText(signal) }
            : {}),
        });
        finalizeSession(captured.session, captured.sessionRef, captured);
      },
    });
  };

  const terminateSession = (session: vscode.DebugSession): void => {
    try {
      if (!isUnitySession(session)) {
        return;
      }
      const runtime = runtimeBySessionId.get(session.id);
      if (runtime !== undefined && runtime.session !== session) {
        emitDiagnostic(boundary.diagnostics, "session.terminate_ignored", {
          sessionRef: runtime.sessionRef,
          reason: "session_instance_mismatch",
        });
        return;
      }
      const selection = sessions.findBySessionId(session.id);
      if (selection === undefined) {
        return;
      }
      emitDiagnostic(boundary.diagnostics, "session.terminated", {
        sessionRef: selection.sessionRef,
        source: "debug_session_event",
        phase: runtime?.projector.snapshot().phase ?? "starting",
        ...(runtime === undefined
          ? {}
          : { elapsedMs: Math.max(0, Date.now() - runtime.createdAt) }),
      });
      finalizeSession(session, selection.sessionRef, runtime);
    } catch {
      // VS Code lifecycle notifications must never escape into the host.
    }
  };

  try {
    lifecycleDisposables.push(onceDisposable(boundary.onDidStartDebugSession(
      (session) => {
        try {
          if (!isUnitySession(session)) {
            return;
          }
          removeReplacedSession(session);
          const selection = sessions.register(session, false);
          if (selection !== undefined) {
            emitDiagnostic(boundary.diagnostics, "session.started", {
              sessionRef: selection.sessionRef,
              tracked: selection.tracked,
              ...sessionConfigurationSummary(session),
            });
            dispatcher.onSessionStateChanged(selection.sessionRef);
          }
        } catch {
          // Ignore malformed external session objects.
        }
      },
    )));
    lifecycleDisposables.push(onceDisposable(boundary.onDidTerminateDebugSession(
      terminateSession,
    )));
    lifecycleDisposables.push(onceDisposable(boundary.onDidChangeBreakpoints(
      (event) => breakpoints.acceptChanges(event),
    )));
    lifecycleDisposables.push(onceDisposable(
      boundary.registerDebugAdapterTrackerFactory(DEBUG_TYPE, {
        createDebugAdapterTracker: createTracker,
      }),
    ));
    lifecycleDisposables.push(onceDisposable(
      boundary.registerExternalClientCommands(),
    ));

    const activeSession = boundary.activeDebugSession();
    if (activeSession !== undefined) {
      sessions.register(activeSession, false);
    }

    host = boundary.createBridgeHost({
      callTool: (request) => dispatcher.call(
        request.name,
        request.input,
        request.connectionId,
        request.signal,
      ),
      onDisconnect: (context) => dispatcher.onDisconnect(context.connectionId),
    });
    const descriptor = await host.listen();
    publisher = await boundary.createLiveHostRegistrationPublisher(descriptor);
    await publisher.start();
    const provider = createMcpProvider({
      executable: boundary.executable,
      descriptor,
      workspaceRoots: Object.freeze([...boundary.workspaceRoots()]),
      version: boundary.version,
      ensureDebuggerApi: () => dependency.activate(),
      isWorkspaceTrusted: () => boundary.isWorkspaceTrusted(),
      statExecutable: boundary.statExecutable,
    });
    providerDisposable = onceDisposable(boundary.registerMcpProvider(
      MCP_PROVIDER_ID,
      provider,
    ));
    const bridgeDisposable = onceDisposable({
      dispose: () => {
        void closeBridge();
      },
    });
    const publisherDisposable = onceDisposable({
      dispose: () => {
        void closePublisher();
      },
    });
    context.subscriptions.push(
      providerDisposable,
      publisherDisposable,
      bridgeDisposable,
      ...[...lifecycleDisposables].reverse(),
    );
  } catch (error) {
    try {
      await disposeResources();
    } catch {
      // Preserve the activation failure after best-effort reverse cleanup.
    }
    throw error;
  }

  return Object.freeze({ dispose: disposeResources });
}

function appendOrdinaryEvent(
  events: EventBuffer,
  state: DebugSessionState,
  message: unknown,
): boolean {
  if (!isRecord(message) || message.type !== "event") {
    return false;
  }
  if (message.event === "breakpoint" && isRecord(message.body)) {
    events.append({ kind: "breakpoint" });
    return true;
  }
  if (message.event !== "output" || !isRecord(message.body)) {
    return false;
  }
  const output = message.body.output;
  if (typeof output !== "string") {
    return false;
  }
  events.append({
    kind: state.phase === "reloading" ? "reload-progress" : "output",
    output,
  });
  return true;
}

function stateChanged(before: DebugSessionState, after: DebugSessionState): boolean {
  return before.phase !== after.phase ||
    before.stopGeneration !== after.stopGeneration ||
    before.eventSequence !== after.eventSequence ||
    before.reason !== after.reason ||
    before.threadId !== after.threadId;
}

function onceDisposable(disposable: vscode.Disposable): vscode.Disposable {
  let disposed = false;
  return Object.freeze({
    dispose() {
      if (!disposed) {
        disposed = true;
        disposable.dispose();
      }
    },
  });
}

function validateHost(boundary: ExtensionCompositionBoundary): void {
  if (boundary.platform !== "win32" || boundary.arch !== "x64") {
    throw new Error("Unity Debugger Pure MCP requires a Windows x64 extension host.");
  }
  if (
    !boundary.hasRequiredCapabilities() ||
    boundary.executable.length === 0 ||
    boundary.version.length === 0
  ) {
    throw new Error("The required VS Code MCP capabilities are unavailable.");
  }
}

function productionBoundary(
  context: vscode.ExtensionContext,
  diagnosticsChannel: vscode.OutputChannel,
): ExtensionCompositionBoundary {
  const version = readVersion(context);
  return {
    platform: process.platform,
    arch: process.arch,
    executable: context.asAbsolutePath(path.join("dist", "mcp-bridge.exe")),
    version,
    diagnostics: (event, details) => {
      diagnosticsChannel.appendLine(formatDiagnosticLine(event, details));
    },
    hasRequiredCapabilities: () =>
      typeof vscode.workspace.isTrusted === "boolean" &&
      typeof vscode.lm.registerMcpServerDefinitionProvider === "function",
    getDebuggerExtension: (id) => vscode.extensions.getExtension(id),
    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
    workspaceRoots: () => Object.freeze(
      (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    ),
    stopDebugging: (session) => vscode.debug.stopDebugging(session),
    async startDebugging(workspaceRoot, configurationName) {
      const folder = (vscode.workspace.workspaceFolders ?? []).find((candidate) =>
        workspacePathKey(candidate.uri.fsPath) === workspacePathKey(workspaceRoot),
      );
      if (folder === undefined) {
        return false;
      }
      // Pass the configuration name so VS Code and the debugger configuration
      // provider interpret the original launch.json entry unchanged.
      return vscode.debug.startDebugging(folder, configurationName);
    },
    activeDebugSession: () => vscode.debug.activeDebugSession,
    onDidStartDebugSession: (listener) => vscode.debug.onDidStartDebugSession(listener),
    onDidTerminateDebugSession: (listener) =>
      vscode.debug.onDidTerminateDebugSession(listener),
    onDidChangeBreakpoints: (listener) => vscode.debug.onDidChangeBreakpoints(listener),
    registerDebugAdapterTrackerFactory: (debugType, factory) =>
      vscode.debug.registerDebugAdapterTrackerFactory(debugType, factory),
    registerExternalClientCommands: () => createVscodeExternalClientCommands(context),
    createBridgeHost: (handler) => new BridgeHost({ handler }),
    async createLiveHostRegistrationPublisher(descriptor) {
      const executable = context.asAbsolutePath(path.join("dist", "mcp-bridge.exe"));
      const bridgeSha256 = await verifyPackagedBridgeIntegrity(
        context.asAbsolutePath(path.join("dist", "runtime-inventory.json")),
        executable,
      );
      return new LiveHostRegistrationPublisher({
        localAppData: process.env.LOCALAPPDATA ?? "",
        ownerPid: process.pid,
        extensionRoot: context.extensionUri.fsPath,
        bridgeExecutable: executable,
        bridgeVersion: version,
        bridgeSha256,
        descriptor,
        workspace: () => ({
          trusted: vscode.workspace.isTrusted,
          roots: (vscode.workspace.workspaceFolders ?? []).map(
            (folder) => folder.uri.fsPath,
          ),
        }),
      });
    },
    registerMcpProvider: (id, provider) =>
      vscode.lm.registerMcpServerDefinitionProvider(id, provider),
  };
}

function readVersion(context: vscode.ExtensionContext): string {
  const value = (context.extension.packageJSON as Record<string, unknown>).version;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("The companion extension manifest version is invalid.");
  }
  return value;
}

function logLifecycleClientMessage(
  diagnostics: DiagnosticSink | undefined,
  runtime: SessionRuntime,
  message: unknown,
): void {
  if (
    diagnostics === undefined ||
    !isRecord(message) ||
    message.type !== "request" ||
    typeof message.command !== "string" ||
    !LIFECYCLE_DAP_COMMANDS.has(message.command)
  ) {
    return;
  }
  const now = Date.now();
  const seq = message.seq;
  if (Number.isSafeInteger(seq)) {
    const requestSeq = seq as number;
    runtime.pendingLifecycleRequests.delete(requestSeq);
    if (runtime.pendingLifecycleRequests.size >= MAX_PENDING_LIFECYCLE_DIAGNOSTICS) {
      const oldest = runtime.pendingLifecycleRequests.keys().next().value;
      if (oldest !== undefined) {
        runtime.pendingLifecycleRequests.delete(oldest);
      }
    }
    runtime.pendingLifecycleRequests.set(
      requestSeq,
      Object.freeze({ command: message.command, startedAt: now }),
    );
  }
  emitDiagnostic(diagnostics, "dap.lifecycle_request", {
    sessionRef: runtime.sessionRef,
    command: message.command,
    elapsedMs: Math.max(0, now - runtime.createdAt),
  });
}

function logLifecycleAdapterMessage(
  diagnostics: DiagnosticSink | undefined,
  runtime: SessionRuntime,
  message: unknown,
): void {
  if (diagnostics === undefined || !isRecord(message)) {
    return;
  }
  const now = Date.now();
  if (
    message.type === "response" &&
    typeof message.command === "string" &&
    LIFECYCLE_DAP_COMMANDS.has(message.command)
  ) {
    const requestSeq = message.request_seq;
    let requestElapsedMs: number | undefined;
    if (Number.isSafeInteger(requestSeq)) {
      const pending = runtime.pendingLifecycleRequests.get(requestSeq as number);
      runtime.pendingLifecycleRequests.delete(requestSeq as number);
      if (pending !== undefined && pending.command === message.command) {
        requestElapsedMs = Math.max(0, now - pending.startedAt);
      }
    }
    const success = message.success === true;
    const detail = !success && typeof message.message === "string" && message.message.length > 0
      ? sanitizeDiagnosticText(message.message)
      : undefined;
    emitDiagnostic(diagnostics, "dap.lifecycle_response", {
      sessionRef: runtime.sessionRef,
      command: message.command,
      success,
      elapsedMs: Math.max(0, now - runtime.createdAt),
      ...(requestElapsedMs === undefined ? {} : { requestElapsedMs }),
      ...(detail === undefined ? {} : { detail }),
    });
    return;
  }
  if (
    message.type === "event" &&
    typeof message.event === "string" &&
    LIFECYCLE_DAP_EVENTS.has(message.event)
  ) {
    const body = isRecord(message.body) ? message.body : undefined;
    const exitCode = message.event === "exited" &&
      body !== undefined &&
      typeof body.exitCode === "number" &&
      Number.isFinite(body.exitCode)
      ? body.exitCode
      : undefined;
    emitDiagnostic(diagnostics, "dap.lifecycle_event", {
      sessionRef: runtime.sessionRef,
      event: message.event,
      elapsedMs: Math.max(0, now - runtime.createdAt),
      ...(exitCode === undefined ? {} : { exitCode }),
    });
  }
}

function logTrackedDapClientMessage(
  diagnostics: DiagnosticSink | undefined,
  runtime: SessionRuntime,
  message: unknown,
): void {
  if (
    diagnostics === undefined ||
    !isRecord(message) ||
    message.type !== "request" ||
    typeof message.command !== "string" ||
    !TRACKED_DAP_COMMANDS.has(message.command)
  ) {
    return;
  }
  const now = Date.now();
  const requestSeq = Number.isSafeInteger(message.seq)
    ? (message.seq as number)
    : undefined;
  if (requestSeq !== undefined) {
    runtime.pendingDapRequests.delete(requestSeq);
    if (runtime.pendingDapRequests.size >= MAX_PENDING_DAP_DIAGNOSTICS) {
      const oldest = runtime.pendingDapRequests.keys().next().value;
      if (oldest !== undefined) {
        runtime.pendingDapRequests.delete(oldest);
      }
    }
    runtime.pendingDapRequests.set(
      requestSeq,
      Object.freeze({ command: message.command, startedAt: now }),
    );
  }
  emitDiagnostic(diagnostics, "dap.request", {
    sessionRef: runtime.sessionRef,
    command: message.command,
    phase: runtime.projector.snapshot().phase,
    pendingCount: runtime.pendingDapRequests.size,
    elapsedMs: Math.max(0, now - runtime.createdAt),
    ...(requestSeq === undefined ? {} : { requestSeq }),
  });
}

function logTrackedDapAdapterMessage(
  diagnostics: DiagnosticSink | undefined,
  runtime: SessionRuntime,
  message: unknown,
): void {
  if (
    diagnostics === undefined ||
    !isRecord(message) ||
    message.type !== "response" ||
    typeof message.command !== "string" ||
    !TRACKED_DAP_COMMANDS.has(message.command)
  ) {
    return;
  }
  const now = Date.now();
  const requestSeq = Number.isSafeInteger(message.request_seq)
    ? (message.request_seq as number)
    : undefined;
  let requestElapsedMs: number | undefined;
  if (requestSeq !== undefined) {
    const pending = runtime.pendingDapRequests.get(requestSeq);
    runtime.pendingDapRequests.delete(requestSeq);
    if (pending !== undefined && pending.command === message.command) {
      requestElapsedMs = Math.max(0, now - pending.startedAt);
    }
  }
  emitDiagnostic(diagnostics, "dap.response", {
    sessionRef: runtime.sessionRef,
    command: message.command,
    success: message.success === true,
    phase: runtime.projector.snapshot().phase,
    pendingCount: runtime.pendingDapRequests.size,
    elapsedMs: Math.max(0, now - runtime.createdAt),
    ...(requestSeq === undefined ? {} : { requestSeq }),
    ...(requestElapsedMs === undefined ? {} : { requestElapsedMs }),
  });
}

function logFailedControlResponse(
  diagnostics: DiagnosticSink | undefined,
  sessionRef: string,
  message: unknown,
): void {
  if (
    diagnostics === undefined ||
    !isRecord(message) ||
    message.type !== "response" ||
    message.success !== false ||
    typeof message.command !== "string" ||
    !CONTROL_DIAGNOSTIC_COMMANDS.has(message.command)
  ) {
    return;
  }
  const detail = typeof message.message === "string" && message.message.length > 0
    ? sanitizeDiagnosticText(message.message)
    : undefined;
  emitDiagnostic(diagnostics, "adapter.control_response_failed", {
    sessionRef,
    command: message.command,
    ...(detail === undefined ? {} : { detail }),
  });
}

function logStoppedAndThreadEvent(
  diagnostics: DiagnosticSink | undefined,
  sessionRef: string,
  message: unknown,
  before: DebugSessionState,
  after: DebugSessionState,
): void {
  if (
    diagnostics === undefined ||
    !isRecord(message) ||
    message.type !== "event" ||
    typeof message.event !== "string" ||
    !isRecord(message.body)
  ) {
    return;
  }
  const body = message.body;
  if (message.event === "stopped") {
    const reason = typeof body.reason === "string" && body.reason.length > 0
      ? sanitizeDiagnosticText(body.reason)
      : undefined;
    const threadId = Number.isSafeInteger(body.threadId)
      ? (body.threadId as number)
      : undefined;
    emitDiagnostic(diagnostics, "dap.stopped_event", {
      sessionRef,
      ...(reason === undefined ? {} : { reason }),
      ...(threadId === undefined ? {} : { threadId }),
      stopGeneration: after.stopGeneration,
    });
    return;
  }
  if (message.event === "thread") {
    const reason = body.reason === "started" || body.reason === "exited"
      ? body.reason
      : undefined;
    if (reason === undefined) {
      return;
    }
    const threadId = Number.isSafeInteger(body.threadId)
      ? (body.threadId as number)
      : undefined;
    const invalidatedStoppedThread =
      before.phase === "stopped" &&
      after.phase === "stopped" &&
      before.threadId !== undefined &&
      after.threadId === undefined;
    emitDiagnostic(diagnostics, "dap.thread_event", {
      sessionRef,
      reason,
      ...(threadId === undefined ? {} : { threadId }),
      invalidatedStoppedThread,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function workspacePathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isUnitySession(session: vscode.DebugSession): boolean {
  try {
    return session.type === DEBUG_TYPE &&
      typeof session.id === "string" &&
      session.id.length > 0;
  } catch {
    return false;
  }
}
