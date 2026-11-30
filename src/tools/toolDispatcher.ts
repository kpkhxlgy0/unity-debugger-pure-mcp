import path from "node:path";
import type * as vscode from "vscode";

import type { ToolName } from "../bridge/protocol.js";
import type {
  BreakpointView,
  OwnedBreakpoint,
} from "../debug/breakpointRegistry.js";
import type {
  QueueEnqueueOptions,
  SessionCommandQueue,
} from "../debug/commandQueue.js";
import {
  DapGateway,
  isThreadUnavailableDapError,
  type DapEvaluation,
  type DapRequestOptions,
  type DapScope,
  type DapStackFrame,
  type DapThread,
  type DapVariable,
  type OrphanedDapRequest,
} from "../debug/dapGateway.js";
import {
  emitDiagnostic,
  sessionConfigurationSummary,
  summarizeErrorForDiagnostics,
  type DiagnosticSink,
} from "../debug/diagnostics.js";
import type {
  EventBuffer,
  NormalizedEventKind,
} from "../debug/eventBuffer.js";
import { ReferenceStore } from "../debug/referenceStore.js";
import type {
  SessionRegistry,
  SessionSelection,
} from "../debug/sessionRegistry.js";
import type { DebugSessionState } from "../debug/stateProjector.js";
import type {
  PublicEditorTarget,
  StartedDebugSession,
} from "../dependencyAdapter.js";
import {
  type LaunchConfigurationSource,
  type UnityLaunchConfiguration,
  parseUnityLaunchConfigurations,
  readWorkspaceLaunchText,
} from "../debug/launchConfigurations.js";
import {
  STRUCTURED_TOOL_ERROR_SCHEMA,
  ambiguousConfigurationError,
  ambiguousSessionError,
  ambiguousTargetError,
  attachFailedError,
  cancelledError,
  configurationNotFoundError,
  configurationStartFailedError,
  configurationStartInProgressError,
  configurationWorkspaceNotAllowedError,
  dapQueueTimeoutError,
  isolatedExistingSessionError,
  launchConfigurationError,
  noTargetError,
  notAttachedError,
  notStoppedError,
  reloadingError,
  sanitizedToolError,
  sessionMutationUncertainError,
  sessionReadInFlightError,
  sessionTerminatingError,
  sessionTrackingTimeoutError,
  sessionWorkspaceNotAllowedError,
  sideEffectsNotAllowedError,
  staleReferenceError,
  stepThreadUnavailableError,
  stopDebuggingCancelledError,
  stopDebuggingTimeoutError,
  targetWorkspaceNotAllowedError,
  unverifiedExistingSessionError,
  workspaceUntrustedError,
  type SessionIsolationKind,
  type SessionTrackingTimeoutReason,
} from "./errors.js";
import {
  ADD_BREAKPOINT_INPUT_SCHEMA,
  ATTACH_INPUT_SCHEMA,
  CONTINUE_INPUT_SCHEMA,
  DISCONNECT_INPUT_SCHEMA,
  EVALUATE_EXPLICIT_INPUT_SCHEMA,
  EVALUATE_SAFE_INPUT_SCHEMA,
  LIST_BREAKPOINTS_INPUT_SCHEMA,
  LIST_CONFIGURATIONS_INPUT_SCHEMA,
  LIST_SESSIONS_INPUT_SCHEMA,
  LIST_TARGETS_INPUT_SCHEMA,
  PAUSE_INPUT_SCHEMA,
  REMOVE_BREAKPOINT_INPUT_SCHEMA,
  SCOPES_INPUT_SCHEMA,
  SELECT_SESSION_INPUT_SCHEMA,
  SET_EXCEPTION_BREAKPOINTS_INPUT_SCHEMA,
  SNAPSHOT_INPUT_SCHEMA,
  STACK_TRACE_INPUT_SCHEMA,
  START_CONFIGURATION_INPUT_SCHEMA,
  STATUS_INPUT_SCHEMA,
  STEP_INPUT_SCHEMA,
  THREADS_INPUT_SCHEMA,
  VARIABLES_INPUT_SCHEMA,
  WAIT_FOR_EVENT_INPUT_SCHEMA,
  type AddBreakpointInput,
  type EvaluateExplicitInput,
  type EvaluateSafeInput,
  type ExceptionBreakpointMode,
  type ScopesInput,
  type StackTraceInput,
  type StartConfigurationInput,
  type StepInput,
  type VariablesInput,
  type WaitForEventInput,
} from "./schemas.js";
import { boundedCollectionResult } from "./resultBudget.js";

const DEFAULT_CLIENT_ID = "default";
const DEBUG_TYPE = "unity-debugger-pure";
const TARGET_CAPABILITY_TTL_MS = 60_000;
const DEFAULT_SESSION_TRACK_TIMEOUT_MS = 5_000;
const DEFAULT_TOOL_DEADLINE_MS = 25_000;
const DEFAULT_STOP_DEBUGGING_TIMEOUT_MS = 10_000;
const ATTACH_QUEUE_KEY = "\0unity-debugger-pure-mcp/attach";

interface SessionDapHealth {
  readonly orphanedReads: Set<symbol>;
  mutationUncertain: boolean;
}

interface TargetCapabilities {
  readonly expiresAt: number;
  readonly byTargetId: Map<string, PublicEditorTarget>;
}

interface ClientState {
  active: boolean;
  selectionRef?: string;
  releasedSessionRef?: string;
  suppressedAutoSelectRefs?: Set<string>;
  targets?: TargetCapabilities;
  targetOperation?: object;
}

type ImplicitSelection =
  | { readonly kind: "selected"; readonly selection: SessionSelection }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "stale"; readonly error: unknown };

interface ObservedSessionState {
  readonly phase: DebugSessionState["phase"];
  readonly stopGeneration: number;
}

interface ControlTransition extends ObservedSessionState {
  readonly token: object;
}

interface StoppedContext {
  readonly selection: SessionSelection;
  readonly session: vscode.DebugSession;
  readonly state: DebugSessionState;
}

interface ControlCompletion {
  readonly state: DebugSessionState;
  readonly transitioning: boolean;
}

export interface ToolDependency {
  discoverTargets(
    workspaceRoots: readonly string[],
  ): Promise<readonly PublicEditorTarget[]>;
  startAttach(targetId: string): Promise<StartedDebugSession>;
}

export interface BreakpointTools {
  list(workspaceRoots: readonly string[]): readonly BreakpointView[];
  add(
    input: AddBreakpointInput,
    workspaceRoots: readonly string[],
  ): OwnedBreakpoint;
  remove(breakpointRef: string): void;
}

export interface WorkspaceTools {
  isTrusted(): boolean;
  roots(): readonly string[];
}

export interface DebugTools {
  stopDebugging(session: vscode.DebugSession): PromiseLike<void>;
  startDebugging?(
    workspaceRoot: string,
    configurationName: string,
  ): PromiseLike<boolean>;
}

export interface ToolDispatcherOptions {
  readonly dependency: ToolDependency;
  readonly sessions: SessionRegistry;
  readonly queue: SessionCommandQueue;
  readonly breakpoints: BreakpointTools;
  readonly workspace: WorkspaceTools;
  readonly debug: DebugTools;
  readonly stateForSession: (
    session: vscode.DebugSession,
  ) => DebugSessionState | undefined;
  readonly references?: ReferenceStore;
  readonly dap?: DapGateway;
  readonly eventsForSession?: (sessionRef: string) => EventBuffer | undefined;
  readonly launchConfigurations?: LaunchConfigurationSource;
  readonly sessionTrackTimeoutMs?: number;
  readonly toolDeadlineMs?: number;
  readonly stopDebuggingTimeoutMs?: number;
  readonly diagnostics?: DiagnosticSink;
  readonly now?: () => number;
}

export interface AttachedStatus {
  readonly session: SessionSelection;
  readonly state: DebugSessionState["phase"];
  readonly stopGeneration: number;
  readonly eventSequence: number;
}

export interface NotAttachedStatus {
  readonly session: null;
  readonly state: "not-attached";
  readonly eventSequence: 0;
}

interface StartedConfigurationProvenance {
  readonly workspaceRootKey: string;
  readonly name: string;
  readonly request: UnityLaunchConfiguration["request"];
  readonly explicitEndPoint: boolean;
  readonly endPoint?: string;
}

type EndpointMatchPolicy = "ignore" | "require_exact" | "allow_missing";

interface MatchedStartedSession {
  readonly selection: SessionSelection;
  readonly matchMode: "exact" | "new_session_without_endpoint" | "no_explicit_endpoint";
}

export class ToolDispatcher {
  readonly #dependency: ToolDependency;
  readonly #sessions: SessionRegistry;
  readonly #queue: SessionCommandQueue;
  readonly #breakpoints: BreakpointTools;
  readonly #workspace: WorkspaceTools;
  readonly #debug: DebugTools;
  readonly #stateForSession: (
    session: vscode.DebugSession,
  ) => DebugSessionState | undefined;
  readonly #references: ReferenceStore;
  readonly #dap: DapGateway;
  readonly #eventsForSession: (sessionRef: string) => EventBuffer | undefined;
  readonly #launchConfigurations: LaunchConfigurationSource;
  readonly #sessionTrackTimeoutMs: number;
  readonly #toolDeadlineMs: number;
  readonly #stopDebuggingTimeoutMs: number;
  readonly #diagnostics: DiagnosticSink | undefined;
  readonly #now: () => number;
  readonly #clients = new Map<string, ClientState>();
  readonly #sessionWaiters = new Set<() => void>();
  readonly #sessionWaitCancels = new Set<() => void>();
  readonly #inFlightConfigStarts = new Map<string, Promise<boolean>>();
  readonly #startedConfigurationBySessionRef = new Map<
    string,
    StartedConfigurationProvenance
  >();
  readonly #siblingsAtTermination = new Map<string, ReadonlySet<string>>();
  readonly #observedStates = new Map<string, ObservedSessionState>();
  readonly #controlTransitions = new Map<string, ControlTransition>();
  readonly #sessionAbortControllers = new Map<string, AbortController>();
  readonly #dapHealthBySessionRef = new Map<string, SessionDapHealth>();
  readonly #terminatingSessions = new Map<string, symbol>();

  public constructor(options: ToolDispatcherOptions) {
    this.#dependency = options.dependency;
    this.#sessions = options.sessions;
    this.#queue = options.queue;
    this.#breakpoints = options.breakpoints;
    this.#workspace = options.workspace;
    this.#debug = options.debug;
    this.#stateForSession = options.stateForSession;
    this.#references = options.references ?? new ReferenceStore();
    this.#diagnostics = options.diagnostics;
    this.#dap = options.dap ?? new DapGateway({
      diagnostics: options.diagnostics,
      now: options.now,
    });
    this.#eventsForSession = options.eventsForSession ?? (() => undefined);
    this.#launchConfigurations = options.launchConfigurations ?? {
      read: readWorkspaceLaunchText,
    };
    this.#sessionTrackTimeoutMs = options.sessionTrackTimeoutMs
      ?? DEFAULT_SESSION_TRACK_TIMEOUT_MS;
    this.#toolDeadlineMs = positiveDurationOrDefault(
      options.toolDeadlineMs,
      DEFAULT_TOOL_DEADLINE_MS,
    );
    this.#stopDebuggingTimeoutMs = positiveDurationOrDefault(
      options.stopDebuggingTimeoutMs,
      DEFAULT_STOP_DEBUGGING_TIMEOUT_MS,
    );
    this.#now = options.now ?? Date.now;
  }

  public async call(
    name: ToolName,
    input: unknown,
    clientId = DEFAULT_CLIENT_ID,
    signal?: AbortSignal,
  ): Promise<unknown> {
    try {
      if (signal?.aborted === true) {
        throw cancelledError();
      }
      if (!this.#workspace.isTrusted()) {
        throw workspaceUntrustedError();
      }

      switch (name) {
        case "unity_debug_list_targets":
          LIST_TARGETS_INPUT_SCHEMA.parse(input);
          return await this.#listTargets(clientId, signal);
        case "unity_debug_attach":
          return await this.#attach(
            ATTACH_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_list_sessions":
          LIST_SESSIONS_INPUT_SCHEMA.parse(input);
          return this.#listSessions();
        case "unity_debug_select_session":
          return this.#selectSession(
            SELECT_SESSION_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_list_configurations":
          LIST_CONFIGURATIONS_INPUT_SCHEMA.parse(input);
          return await this.#listConfigurations(signal);
        case "unity_debug_start_configuration":
          return await this.#startConfiguration(
            START_CONFIGURATION_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_status":
          return this.#status(STATUS_INPUT_SCHEMA.parse(input), clientId);
        case "unity_debug_disconnect":
          return await this.#disconnect(
            DISCONNECT_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_list_breakpoints":
          LIST_BREAKPOINTS_INPUT_SCHEMA.parse(input);
          return boundedCollectionResult(
            Object.freeze({
              breakpoints: this.#breakpoints.list(this.#workspaceRoots()),
            }),
            ["breakpoints"],
          );
        case "unity_debug_add_breakpoint": {
          const parsed = ADD_BREAKPOINT_INPUT_SCHEMA.parse(input);
          this.#assertNoIsolatedOrTerminatingSession("unity_debug_add_breakpoint");
          return Object.freeze({
            breakpoint: this.#breakpoints.add(parsed, this.#workspaceRoots()),
          });
        }
        case "unity_debug_remove_breakpoint": {
          const parsed = REMOVE_BREAKPOINT_INPUT_SCHEMA.parse(input);
          this.#assertNoIsolatedOrTerminatingSession("unity_debug_remove_breakpoint");
          this.#breakpoints.remove(parsed.breakpointRef);
          return Object.freeze({
            breakpointRef: parsed.breakpointRef,
            removed: true,
          });
        }
        case "unity_debug_set_exception_breakpoints":
          return await this.#setExceptionBreakpoints(
            SET_EXCEPTION_BREAKPOINTS_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_threads":
          return await this.#threads(
            THREADS_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_stack_trace":
          return await this.#stackTrace(
            STACK_TRACE_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_scopes":
          return await this.#scopes(
            SCOPES_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_variables":
          return await this.#variables(
            VARIABLES_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_snapshot":
          return await this.#snapshot(
            SNAPSHOT_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_evaluate_safe":
          return await this.#evaluate(
            EVALUATE_SAFE_INPUT_SCHEMA.parse(input),
            false,
            clientId,
            signal,
          );
        case "unity_debug_evaluate_explicit":
          assertExplicitConsent(input);
          return await this.#evaluate(
            EVALUATE_EXPLICIT_INPUT_SCHEMA.parse(input),
            true,
            clientId,
            signal,
          );
        case "unity_debug_pause":
          return await this.#pause(
            PAUSE_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        case "unity_debug_continue":
          return await this.#resume(
            CONTINUE_INPUT_SCHEMA.parse(input),
            "continue",
            clientId,
            signal,
          );
        case "unity_debug_step": {
          const parsed = STEP_INPUT_SCHEMA.parse(input);
          return await this.#resume(parsed, parsed.kind, clientId, signal);
        }
        case "unity_debug_wait_for_event":
          return await this.#waitForEvent(
            WAIT_FOR_EVENT_INPUT_SCHEMA.parse(input),
            clientId,
            signal,
          );
        default:
          throw new Error("Tool implementation is not available.");
      }
    } catch (error) {
      if (!isStructuredToolError(error)) {
        emitDiagnostic(this.#diagnostics, "tool.dap_failure", {
          tool: name,
          ...summarizeErrorForDiagnostics(error, {
            includeMessage:
              name !== "unity_debug_evaluate_safe" &&
              name !== "unity_debug_evaluate_explicit" &&
              name !== "unity_debug_add_breakpoint",
          }),
        });
      }
      throw sanitizedToolError(error);
    }
  }

  public onDisconnect(clientId: string): void {
    const state = this.#clients.get(clientId);
    if (state !== undefined) {
      state.active = false;
      state.selectionRef = undefined;
      state.releasedSessionRef = undefined;
      state.suppressedAutoSelectRefs = undefined;
      state.targets = undefined;
      state.targetOperation = undefined;
      this.#clients.delete(clientId);
    }
  }

  /** Composition hook for tracker state events and session removal. */
  public onSessionStateChanged(sessionRef: string): void {
    try {
      const selection = this.#sessions.select(sessionRef);
      const session = this.#sessions.resolveDebugSession(selection);
      const state = this.#currentState(session);
      this.#syncState(selection.sessionRef, state);
      if (state.phase === "terminated") {
        this.#abortSessionRequests(selection.sessionRef);
        this.#recordSiblingsAtTermination(selection.sessionRef);
      }
    } catch {
      this.#cleanupSessionRuntime(sessionRef);
    } finally {
      this.#notifySessionWaiters();
    }
  }

  async #listTargets(
    clientId: string,
    signal?: AbortSignal,
  ): Promise<Readonly<{ targets: readonly PublicEditorTarget[] }>> {
    const client = this.#clientState(clientId);
    const operation = {};
    client.targets = undefined;
    client.targetOperation = operation;
    const issuedAt = this.#now();
    const requestedRoots = this.#workspaceRoots();
    const requestedRootMap = workspaceRootMap(requestedRoots);
    const discovered = await this.#dependency.discoverTargets(requestedRoots);
    if (
      signal?.aborted === true ||
      !this.#isCurrentClient(clientId, client) ||
      client.targetOperation !== operation
    ) {
      throw cancelledError();
    }
    if (!this.#workspace.isTrusted()) {
      throw workspaceUntrustedError();
    }
    const freshRootMap = workspaceRootMap(this.#workspaceRoots());
    const targetIds = new Set<string>();
    const targets: PublicEditorTarget[] = [];
    for (const target of discovered) {
      const workspaceRootKey = canonicalPathKey(target.workspaceRoot);
      if (!requestedRootMap.has(workspaceRootKey)) {
        continue;
      }
      const currentWorkspaceRoot = freshRootMap.get(workspaceRootKey);
      if (currentWorkspaceRoot === undefined) {
        continue;
      }
      const safeTarget = safeTargetView(target, currentWorkspaceRoot);
      if (targetIds.has(safeTarget.targetId)) {
        throw new Error("Debugger dependency returned duplicate target references.");
      }
      targetIds.add(safeTarget.targetId);
      targets.push(safeTarget);
    }
    const result = boundedCollectionResult(
      Object.freeze({ targets: Object.freeze(targets) }),
      ["targets"],
    );
    const publishedTargets = result.targets as readonly PublicEditorTarget[];
    const capabilities = new Map(
      publishedTargets.map((target) => [target.targetId, target] as const),
    );
    client.targets = {
      expiresAt: issuedAt + TARGET_CAPABILITY_TTL_MS,
      byTargetId: capabilities,
    };
    client.targetOperation = undefined;
    return result as Readonly<{ targets: readonly PublicEditorTarget[] }>;
  }

  async #attach(
    input: Readonly<{ targetId: string }>,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<Readonly<AttachedStatus & { readonly reused: boolean }>> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const capabilities = client.targets;
    if (capabilities !== undefined && capabilities.expiresAt <= this.#now()) {
      client.targets = undefined;
    }
    const target = client.targets?.byTargetId.get(input.targetId);
    if (target === undefined) {
      throw noTargetError();
    }
    // Target IDs are capabilities issued by list_targets. Consume before any
    // reuse or start attempt so retries must rediscover current state.
    client.targets!.byTargetId.delete(input.targetId);

    return this.#queue.write(ATTACH_QUEUE_KEY, async () =>
      this.#attachUnderGate(
        input.targetId,
        target,
        capabilities!.expiresAt,
        clientId,
        client,
        signal,
      )
    );
  }

  async #attachUnderGate(
    targetId: string,
    target: PublicEditorTarget,
    expiresAt: number,
    clientId: string,
    client: ClientState,
    signal?: AbortSignal,
  ): Promise<Readonly<AttachedStatus & { readonly reused: boolean }>> {
    this.#assertRequestAuthorized(clientId, client, signal);
    if (expiresAt <= this.#now()) {
      throw noTargetError();
    }

    const currentWorkspaceRoot = this.#currentTargetWorkspaceRoot(
      target.workspaceRoot,
    );

    const matching = this.#matchingTrackedSessions(currentWorkspaceRoot);
    if (matching.length > 1) {
      throw ambiguousTargetError();
    }

    let selection: SessionSelection;
    let reused: boolean;
    if (matching.length === 1) {
      const candidate = matching[0]!;
      const isolation = this.#sessionIsolationKind(candidate.sessionRef);
      if (isolation !== undefined) {
        emitDiagnostic(this.#diagnostics, "attach.blocked_isolated", {
          sessionRef: candidate.sessionRef,
          isolation,
        });
        throw isolatedExistingSessionError(isolation);
      }
      selection = candidate;
      reused = true;
    } else {
      this.#assertRequestAuthorized(clientId, client, signal);
      const started = await this.#dependency.startAttach(targetId);
      this.#assertRequestAuthorized(clientId, client, signal);
      this.#currentTargetWorkspaceRoot(target.workspaceRoot);
      const registered = this.#sessions.findBySessionId(started.sessionId);
      if (registered === undefined || !registered.tracked) {
        throw attachFailedError();
      }
      // Resolve once now to ensure the API result still names a live entry.
      this.#sessions.resolveDebugSession(registered);
      selection = registered;
      reused = false;
    }

    const status = this.#attachedStatus(selection);
    this.#assertRequestAuthorized(clientId, client, signal);
    this.#rememberSelection(client, selection.sessionRef);
    return Object.freeze({
      ...status,
      reused,
    });
  }

  #status(
    input: Readonly<{ sessionRef?: string }>,
    clientId: string,
  ): AttachedStatus | NotAttachedStatus {
    if (input.sessionRef !== undefined) {
      return this.#attachedStatus(this.#sessions.select(input.sessionRef));
    }
    const resolved = this.#resolveImplicitSelection(clientId);
    if (resolved.kind === "selected") {
      return this.#attachedStatus(resolved.selection);
    }
    return notAttachedStatus();
  }

  async #disconnect(
    input: Readonly<{ sessionRef?: string; terminateSession: boolean }>,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<Readonly<{
    sessionRef: string;
    terminated: boolean;
  }>> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#requiredSelection(input.sessionRef, clientId);
    if (!input.terminateSession) {
      this.#sessions.resolveDebugSession(selection);
      this.#releaseSelection(client, selection.sessionRef);
      return Object.freeze({
        sessionRef: selection.sessionRef,
        terminated: false,
      });
    }

    // Explicit termination uses a dedicated path independent of the general
    // DAP SessionCommandQueue so a hung DAP request cannot block recovery.
    this.#assertRequestAuthorized(clientId, client, signal);
    const current = this.#sessions.select(selection.sessionRef);
    const liveSession = this.#sessions.resolveDebugSession(current);
    if (this.#terminatingSessions.has(selection.sessionRef)) {
      emitDiagnostic(this.#diagnostics, "disconnect.blocked_duplicate", {
        sessionRef: selection.sessionRef,
      });
      throw sessionTerminatingError();
    }
    const terminationToken = Symbol("terminating");
    this.#terminatingSessions.set(selection.sessionRef, terminationToken);
    await this.#awaitStopDebugging(
      selection.sessionRef,
      liveSession,
      terminationToken,
      signal,
    );
    if (this.#isCurrentClient(clientId, client)) {
      this.#releaseSelection(client, selection.sessionRef);
    }
    return Object.freeze({
      sessionRef: selection.sessionRef,
      terminated: true,
    });
  }

  async #setExceptionBreakpoints(
    input: Readonly<{
      sessionRef?: string;
      mode: ExceptionBreakpointMode;
    }>,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<Readonly<{ sessionRef: string; mode: ExceptionBreakpointMode }>> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#requiredSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(
      selection.sessionRef,
      "unity_debug_set_exception_breakpoints",
    );
    const filters = input.mode === "none" ? [] : [input.mode];
    const deadline = this.#toolDeadline();

    await this.#queue.write(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(
          selection.sessionRef,
          "unity_debug_set_exception_breakpoints",
        );
        // The queue may have waited behind another command; resolve again at the
        // point of use instead of trusting an earlier DebugSession object.
        const current = this.#sessions.select(selection.sessionRef);
        const liveSession = this.#sessions.resolveDebugSession(current);
        this.#assertRequestAuthorized(clientId, client, signal);
        await this.#dap.setExceptionBreakpoints(
          liveSession,
          filters,
          this.#dapOptions(
            selection.sessionRef,
            "unity_debug_set_exception_breakpoints",
            deadline,
            signal,
          ),
        );
      },
      this.#queueOptions(deadline, signal),
    );

    return Object.freeze({
      sessionRef: selection.sessionRef,
      mode: input.mode,
    });
  }

  async #threads(
    input: Readonly<{ sessionRef?: string }>,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(selection.sessionRef, "unity_debug_threads");
    const deadline = this.#toolDeadline();
    return this.#queue.read(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(selection.sessionRef, "unity_debug_threads");
        const context = this.#stoppedContext(selection.sessionRef);
        const threads = await this.#dap.threads(
          context.session,
          this.#dapOptions(
            selection.sessionRef,
            "unity_debug_threads",
            deadline,
            signal,
          ),
        );
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotUncertainOrTerminating(
          selection.sessionRef,
          "unity_debug_threads",
        );
        const freshState = this.#recheckStopped(context);
        const result = Object.freeze({
          ...this.#resultMetadata(selection.sessionRef, freshState),
          threads: Object.freeze(threads.map((thread) => this.#threadView(
            selection.sessionRef,
            freshState.stopGeneration,
            thread,
          ))),
        });
        return this.#boundedReferenceResult(result, ["threads"]);
      },
      this.#queueOptions(deadline, signal),
    );
  }

  async #stackTrace(
    input: StackTraceInput,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(
      selection.sessionRef,
      "unity_debug_stack_trace",
    );
    const deadline = this.#toolDeadline();
    return this.#queue.read(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(
          selection.sessionRef,
          "unity_debug_stack_trace",
        );
        const context = this.#stoppedContext(selection.sessionRef);
        const threadId = this.#references.resolve<number>(
          input.threadRef,
          selection.sessionRef,
          context.state.stopGeneration,
          "thread",
        );
        const stack = await this.#dap.stackTrace(
          context.session,
          threadId,
          input.startFrame,
          input.levels,
          this.#dapOptions(
            selection.sessionRef,
            "unity_debug_stack_trace",
            deadline,
            signal,
          ),
        );
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotUncertainOrTerminating(
          selection.sessionRef,
          "unity_debug_stack_trace",
        );
        const freshState = this.#recheckStopped(context);
        const frames = stack.stackFrames.slice(0, input.levels);
        const result = Object.freeze({
          ...this.#resultMetadata(selection.sessionRef, freshState),
          totalFrames: stack.totalFrames ?? frames.length,
          frames: Object.freeze(frames.map((frame) => this.#frameView(
            selection.sessionRef,
            freshState.stopGeneration,
            frame,
          ))),
        });
        return this.#boundedReferenceResult(result, ["frames"]);
      },
      this.#queueOptions(deadline, signal),
    );
  }

  async #scopes(
    input: ScopesInput,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(selection.sessionRef, "unity_debug_scopes");
    const deadline = this.#toolDeadline();
    return this.#queue.read(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(selection.sessionRef, "unity_debug_scopes");
        const context = this.#stoppedContext(selection.sessionRef);
        const frameId = this.#references.resolve<number>(
          input.frameRef,
          selection.sessionRef,
          context.state.stopGeneration,
          "frame",
        );
        const scopes = await this.#dap.scopes(
          context.session,
          frameId,
          this.#dapOptions(
            selection.sessionRef,
            "unity_debug_scopes",
            deadline,
            signal,
          ),
        );
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotUncertainOrTerminating(
          selection.sessionRef,
          "unity_debug_scopes",
        );
        const freshState = this.#recheckStopped(context);
        const result = Object.freeze({
          ...this.#resultMetadata(selection.sessionRef, freshState),
          scopes: Object.freeze(scopes.map((scope) => this.#scopeView(
            selection.sessionRef,
            freshState.stopGeneration,
            scope,
          ))),
        });
        return this.#boundedReferenceResult(result, ["scopes"]);
      },
      this.#queueOptions(deadline, signal),
    );
  }

  async #variables(
    input: VariablesInput,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(selection.sessionRef, "unity_debug_variables");
    const deadline = this.#toolDeadline();
    return this.#queue.read(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(
          selection.sessionRef,
          "unity_debug_variables",
        );
        const context = this.#stoppedContext(selection.sessionRef);
        const variablesReference = this.#resolveVariablesReference(
          input.variablesRef,
          selection.sessionRef,
          context.state.stopGeneration,
        );
        const variables = await this.#dap.variables(
          context.session,
          variablesReference,
          input.start,
          input.count,
          this.#dapOptions(
            selection.sessionRef,
            "unity_debug_variables",
            deadline,
            signal,
          ),
        );
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotUncertainOrTerminating(
          selection.sessionRef,
          "unity_debug_variables",
        );
        const freshState = this.#recheckStopped(context);
        const result = Object.freeze({
          ...this.#resultMetadata(selection.sessionRef, freshState),
          variables: Object.freeze(variables.slice(0, input.count).map((variable) =>
            this.#variableView(
              selection.sessionRef,
              freshState.stopGeneration,
              variable,
            )
          )),
        });
        return this.#boundedReferenceResult(result, ["variables"]);
      },
      this.#queueOptions(deadline, signal),
    );
  }

  async #snapshot(
    input: Readonly<{ sessionRef?: string }>,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(selection.sessionRef, "unity_debug_snapshot");
    const deadline = this.#toolDeadline();
    return this.#queue.read(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(
          selection.sessionRef,
          "unity_debug_snapshot",
        );
        const context = this.#stoppedContext(selection.sessionRef);
        const threads = await this.#dap.threads(
          context.session,
          this.#dapOptions(
            selection.sessionRef,
            "unity_debug_snapshot",
            deadline,
            signal,
          ),
        );
        this.#afterInspectionAwait(
          context,
          "unity_debug_snapshot",
          clientId,
          client,
          signal,
        );
        const selectedThread = selectStoppedThread(threads, context.state.threadId);
        let frames: readonly DapStackFrame[] = [];
        let scopes: readonly DapScope[] = [];
        let variables: readonly DapVariable[] = [];
        if (selectedThread !== undefined) {
          const stack = await this.#dap.stackTrace(
            context.session,
            selectedThread.id,
            0,
            20,
            this.#dapOptions(
              selection.sessionRef,
              "unity_debug_snapshot",
              deadline,
              signal,
            ),
          );
          this.#afterInspectionAwait(
            context,
            "unity_debug_snapshot",
            clientId,
            client,
            signal,
          );
          frames = stack.stackFrames.slice(0, 20);
        }
        if (frames[0] !== undefined) {
          scopes = await this.#dap.scopes(
            context.session,
            frames[0].id,
            this.#dapOptions(
              selection.sessionRef,
              "unity_debug_snapshot",
              deadline,
              signal,
            ),
          );
          this.#afterInspectionAwait(
            context,
            "unity_debug_snapshot",
            clientId,
            client,
            signal,
          );
        }
        const firstScope = scopes.find((scope) => !scope.expensive);
        if (firstScope !== undefined) {
          variables = await this.#dap.variables(
            context.session,
            firstScope.variablesReference,
            0,
            100,
            this.#dapOptions(
              selection.sessionRef,
              "unity_debug_snapshot",
              deadline,
              signal,
            ),
          );
          this.#afterInspectionAwait(
            context,
            "unity_debug_snapshot",
            clientId,
            client,
            signal,
          );
          variables = variables.slice(0, 100);
        }
        // No opaque reference is allocated until every requested DAP operation
        // has succeeded and the generation has passed its final check.
        const freshState = this.#afterInspectionAwait(
          context,
          "unity_debug_snapshot",
          clientId,
          client,
          signal,
        );
        const result = Object.freeze({
          ...this.#resultMetadata(selection.sessionRef, freshState),
          reason: freshState.reason,
          thread: selectedThread === undefined
            ? null
            : this.#threadView(
              selection.sessionRef,
              freshState.stopGeneration,
              selectedThread,
            ),
          frames: Object.freeze(frames.map((frame) => this.#frameView(
            selection.sessionRef,
            freshState.stopGeneration,
            frame,
          ))),
          scopes: Object.freeze(scopes.map((scope) => this.#scopeView(
            selection.sessionRef,
            freshState.stopGeneration,
            scope,
          ))),
          variables: Object.freeze(variables.map((variable) => this.#variableView(
            selection.sessionRef,
            freshState.stopGeneration,
            variable,
          ))),
        });
        return this.#boundedReferenceResult(result, ["frames", "scopes", "variables"]);
      },
      this.#queueOptions(deadline, signal),
    );
  }

  async #evaluate(
    input: EvaluateSafeInput | EvaluateExplicitInput,
    explicit: boolean,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const toolName = explicit
      ? "unity_debug_evaluate_explicit"
      : "unity_debug_evaluate_safe";
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(selection.sessionRef, toolName);
    const deadline = this.#toolDeadline();
    // Unity Debugger Pure evaluates both "hover" and "repl" with getter/method
    // invocation enabled, so serialize all evaluations through the write lane.
    return this.#queue.write(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(selection.sessionRef, toolName);
        const context = this.#stoppedContext(selection.sessionRef);
        const frameId = this.#references.resolve<number>(
          input.frameRef,
          selection.sessionRef,
          context.state.stopGeneration,
          "frame",
        );
        const dapOptions = this.#dapOptions(
          selection.sessionRef,
          toolName,
          deadline,
          signal,
        );
        const evaluation = explicit
          ? await this.#dap.evaluateExplicit(
            context.session,
            frameId,
            input.expression,
            dapOptions,
          )
          : await this.#dap.evaluateSafe(
            context.session,
            frameId,
            input.expression,
            dapOptions,
          );
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotUncertainOrTerminating(
          selection.sessionRef,
          toolName,
        );
        const freshState = this.#recheckStopped(context);
        return this.#evaluationView(
          selection.sessionRef,
          freshState,
          evaluation,
        );
      },
      this.#queueOptions(deadline, signal),
    );
  }

  async #pause(
    input: Readonly<{ sessionRef?: string }>,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(selection.sessionRef, "unity_debug_pause");
    const deadline = this.#toolDeadline();
    return this.#queue.write(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(selection.sessionRef, "unity_debug_pause");
        const session = this.#sessions.resolveDebugSession(
          this.#sessions.selectForInspection(selection.sessionRef),
        );
        const state = this.#currentState(session);
        this.#syncState(selection.sessionRef, state);
        this.#assertControlPhase(selection.sessionRef, state, "running");
        emitDiagnostic(this.#diagnostics, "control.thread_lookup", {
          sessionRef: selection.sessionRef,
          command: "pause",
          reason: "pause_initial",
        });
        const threads = await this.#dap.threads(
          session,
          this.#dapOptions(
            selection.sessionRef,
            "unity_debug_pause",
            deadline,
            signal,
          ),
        );
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#recheckControlState(selection.sessionRef, session, state, "running");
        const thread = threads[0];
        if (thread === undefined) {
          throw new Error("Debugger did not return a pausable thread.");
        }
        await this.#runSessionControlWithThreadRetry({
          sessionRef: selection.sessionRef,
          toolName: "unity_debug_pause",
          session,
          state,
          expectedPhase: "running",
          command: "pause",
          threadId: thread.id,
          threadSource: "threads",
          invalidateReferences: false,
          clientId,
          client,
          deadline,
          signal,
          send: (targetThreadId) =>
            this.#dap.pause(
              session,
              targetThreadId,
              this.#dapOptions(
                selection.sessionRef,
                "unity_debug_pause",
                deadline,
                signal,
              ),
            ),
        });
        this.#assertRequestAuthorized(clientId, client, signal);
        const completion = this.#completeControl(
          selection.sessionRef,
          session,
        );
        return Object.freeze({
          ...this.#resultMetadata(selection.sessionRef, completion.state),
          transitioning: completion.transitioning,
        });
      },
      this.#queueOptions(deadline, signal),
    );
  }

  async #resume(
    input: Readonly<{ sessionRef?: string }>,
    operation: "continue" | "in" | "over" | "out",
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const toolName = operation === "continue"
      ? "unity_debug_continue"
      : "unity_debug_step";
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    this.#assertSessionNotIsolated(selection.sessionRef, toolName);
    const deadline = this.#toolDeadline();
    return this.#queue.write(
      selection.sessionRef,
      async () => {
        this.#assertRequestAuthorized(clientId, client, signal);
        this.#assertSessionNotIsolated(selection.sessionRef, toolName);
        const session = this.#sessions.resolveDebugSession(
          this.#sessions.selectForInspection(selection.sessionRef),
        );
        const state = this.#currentState(session);
        this.#syncState(selection.sessionRef, state);
        this.#assertControlPhase(selection.sessionRef, state, "stopped");
        const dapCommand = operation === "continue"
          ? "continue"
          : operation === "in"
          ? "stepIn"
          : operation === "over"
          ? "next"
          : "stepOut";
        let threadId = validPositiveHandle(state.threadId) ? state.threadId : undefined;
        let threadSource: "state" | "threads_fallback" = "state";
        if (operation !== "continue") {
          // Stepping is tied to the stopped thread's execution context; fail closed
          // instead of guessing an arbitrary thread when the stopped thread is unavailable.
          if (threadId === undefined) {
            emitDiagnostic(this.#diagnostics, "control.step_rejected", {
              sessionRef: selection.sessionRef,
              command: dapCommand,
              reason: "stopped_thread_unavailable",
            });
            throw stepThreadUnavailableError();
          }
          this.#assertRequestAuthorized(clientId, client, signal);
          this.#recheckControlState(selection.sessionRef, session, state, "stopped");
          emitDiagnostic(this.#diagnostics, "control.request", {
            sessionRef: selection.sessionRef,
            command: dapCommand,
            threadId,
            threadSource,
            retry: false,
          });
          const transition = this.#beginControlTransition(selection.sessionRef, state);
          this.#references.invalidate(selection.sessionRef);
          const dapOptions = this.#dapOptions(
            selection.sessionRef,
            toolName,
            deadline,
            signal,
          );
          try {
            if (operation === "in") {
              await this.#dap.stepIn(session, threadId, dapOptions);
            } else if (operation === "over") {
              await this.#dap.next(session, threadId, dapOptions);
            } else {
              await this.#dap.stepOut(session, threadId, dapOptions);
            }
          } catch (error) {
            this.#clearFailedTransition(selection.sessionRef, transition);
            if (isThreadUnavailableDapError(error)) {
              emitDiagnostic(this.#diagnostics, "control.step_rejected", {
                sessionRef: selection.sessionRef,
                command: dapCommand,
                reason: "adapter_thread_unavailable",
                threadId,
              });
            }
            throw error;
          }
        } else {
          if (threadId === undefined) {
            emitDiagnostic(this.#diagnostics, "control.thread_lookup", {
              sessionRef: selection.sessionRef,
              command: "continue",
              reason: "state_thread_missing",
            });
            const threads = await this.#dap.threads(
              session,
              this.#dapOptions(
                selection.sessionRef,
                toolName,
                deadline,
                signal,
              ),
            );
            this.#assertRequestAuthorized(clientId, client, signal);
            this.#recheckControlState(selection.sessionRef, session, state, "stopped");
            threadId = threads[0]?.id;
            threadSource = "threads_fallback";
          }
          if (threadId === undefined) {
            throw new Error("Debugger did not return a resumable thread.");
          }
          this.#assertRequestAuthorized(clientId, client, signal);
          this.#recheckControlState(selection.sessionRef, session, state, "stopped");
          await this.#runSessionControlWithThreadRetry({
            sessionRef: selection.sessionRef,
            toolName,
            session,
            state,
            expectedPhase: "stopped",
            command: "continue",
            threadId,
            threadSource,
            invalidateReferences: true,
            clientId,
            client,
            deadline,
            signal,
            send: (targetThreadId) =>
              this.#dap.continue(
                session,
                targetThreadId,
                this.#dapOptions(
                  selection.sessionRef,
                  toolName,
                  deadline,
                  signal,
                ),
              ),
          });
        }
        this.#assertRequestAuthorized(clientId, client, signal);
        const completion = this.#completeControl(
          selection.sessionRef,
          session,
        );
        const result: Record<string, unknown> = {
          ...this.#resultMetadata(selection.sessionRef, completion.state),
          transitioning: completion.transitioning,
        };
        if (operation !== "continue") {
          result.kind = operation;
        }
        return Object.freeze(result);
      },
      this.#queueOptions(deadline, signal),
    );
  }

  async #runSessionControlWithThreadRetry(options: Readonly<{
    sessionRef: string;
    toolName: ToolName;
    session: vscode.DebugSession;
    state: DebugSessionState;
    expectedPhase: "running" | "stopped";
    command: "pause" | "continue";
    threadId: number;
    threadSource: "state" | "threads" | "threads_fallback";
    invalidateReferences: boolean;
    clientId: string;
    client: ClientState;
    deadline: number;
    signal?: AbortSignal;
    send: (targetThreadId: number) => Promise<void>;
  }>): Promise<void> {
    emitDiagnostic(this.#diagnostics, "control.request", {
      sessionRef: options.sessionRef,
      command: options.command,
      threadId: options.threadId,
      threadSource: options.threadSource,
      retry: false,
    });
    const transition = this.#beginControlTransition(options.sessionRef, options.state);
    if (options.invalidateReferences) {
      this.#references.invalidate(options.sessionRef);
    }
    try {
      await options.send(options.threadId);
      return;
    } catch (error) {
      this.#clearFailedTransition(options.sessionRef, transition);
      if (!isThreadUnavailableDapError(error)) {
        throw error;
      }
      // The adapter rejected the threadId before executing pause/continue.
      // Revalidate authorization, cancellation, session identity, phase, and
      // stopGeneration before and after refreshing the thread list, then retry at most once.
      this.#assertRequestAuthorized(options.clientId, options.client, options.signal);
      this.#recheckControlState(
        options.sessionRef,
        options.session,
        options.state,
        options.expectedPhase,
      );
      emitDiagnostic(this.#diagnostics, "control.thread_lookup", {
        sessionRef: options.sessionRef,
        command: options.command,
        reason: "thread_unavailable_retry",
        previousThreadId: options.threadId,
      });
      let refreshedThreads: readonly DapThread[];
      try {
        refreshedThreads = await this.#dap.threads(
          options.session,
          this.#dapOptions(
            options.sessionRef,
            options.toolName,
            options.deadline,
            options.signal,
          ),
        );
      } catch (refreshError) {
        emitDiagnostic(this.#diagnostics, "control.retry", {
          sessionRef: options.sessionRef,
          command: options.command,
          previousThreadId: options.threadId,
          outcome: "refresh_failed",
        });
        throw refreshError;
      }
      this.#assertRequestAuthorized(options.clientId, options.client, options.signal);
      this.#recheckControlState(
        options.sessionRef,
        options.session,
        options.state,
        options.expectedPhase,
      );
      const retryThread =
        refreshedThreads.find((candidate) => candidate.id !== options.threadId) ??
        refreshedThreads[0];
      if (retryThread === undefined) {
        emitDiagnostic(this.#diagnostics, "control.retry", {
          sessionRef: options.sessionRef,
          command: options.command,
          previousThreadId: options.threadId,
          outcome: "skipped_no_thread",
        });
        throw error;
      }
      emitDiagnostic(this.#diagnostics, "control.request", {
        sessionRef: options.sessionRef,
        command: options.command,
        threadId: retryThread.id,
        threadSource: "threads_retry",
        retry: true,
        previousThreadId: options.threadId,
      });
      const retryTransition = this.#beginControlTransition(
        options.sessionRef,
        options.state,
      );
      if (options.invalidateReferences) {
        this.#references.invalidate(options.sessionRef);
      }
      try {
        await options.send(retryThread.id);
      } catch (retryError) {
        this.#clearFailedTransition(options.sessionRef, retryTransition);
        emitDiagnostic(this.#diagnostics, "control.retry", {
          sessionRef: options.sessionRef,
          command: options.command,
          previousThreadId: options.threadId,
          retryThreadId: retryThread.id,
          outcome: "failed",
        });
        throw retryError;
      }
      emitDiagnostic(this.#diagnostics, "control.retry", {
        sessionRef: options.sessionRef,
        command: options.command,
        previousThreadId: options.threadId,
        retryThreadId: retryThread.id,
        outcome: "succeeded",
      });
    }
  }

  async #waitForEvent(
    input: WaitForEventInput,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#trackedSelection(input.sessionRef, clientId);
    const session = this.#sessions.resolveDebugSession(selection);
    this.#syncState(selection.sessionRef, this.#currentState(session));
    const buffer = this.#eventsForSession(selection.sessionRef);
    if (buffer === undefined) {
      throw notAttachedError();
    }
    const event = await buffer.waitFor(
      input.afterSequence,
      input.kinds as readonly NormalizedEventKind[] | undefined,
      input.timeoutMs,
      signal,
    );
    this.#assertRequestAuthorized(clientId, client, signal);
    const freshState = this.#freshLiveState(selection.sessionRef, session);
    return Object.freeze({
      ...this.#resultMetadata(selection.sessionRef, freshState),
      event,
    });
  }

  #trackedSelection(
    explicitSessionRef: string | undefined,
    clientId: string,
  ): SessionSelection {
    const selected = this.#requiredSelection(explicitSessionRef, clientId);
    return this.#sessions.selectForInspection(selected.sessionRef);
  }

  #currentState(session: vscode.DebugSession): DebugSessionState {
    return this.#stateForSession(session) ?? Object.freeze({
      phase: "starting",
      stopGeneration: 0,
      eventSequence: 0,
    });
  }

  #syncState(sessionRef: string, state: DebugSessionState): void {
    const previous = this.#observedStates.get(sessionRef);
    if (
      previous !== undefined &&
      (previous.phase !== state.phase ||
        previous.stopGeneration !== state.stopGeneration)
    ) {
      this.#references.invalidate(sessionRef);
    }
    this.#observedStates.set(sessionRef, Object.freeze({
      phase: state.phase,
      stopGeneration: state.stopGeneration,
    }));
    const transition = this.#controlTransitions.get(sessionRef);
    if (
      transition !== undefined &&
      (transition.phase !== state.phase ||
        transition.stopGeneration !== state.stopGeneration)
    ) {
      this.#controlTransitions.delete(sessionRef);
    }
  }

  #stoppedContext(sessionRef: string): StoppedContext {
    const selection = this.#sessions.selectForInspection(sessionRef);
    const session = this.#sessions.resolveDebugSession(selection);
    const state = this.#currentState(session);
    this.#syncState(sessionRef, state);
    this.#assertInspectableState(sessionRef, state);
    return Object.freeze({ selection, session, state });
  }

  #assertInspectableState(sessionRef: string, state: DebugSessionState): void {
    if (state.phase === "terminated") {
      throw notAttachedError();
    }
    if (state.phase === "reloading") {
      throw reloadingError();
    }
    if (
      state.phase !== "stopped" ||
      this.#controlTransitions.has(sessionRef)
    ) {
      throw notStoppedError();
    }
  }

  #recheckStopped(expected: StoppedContext): DebugSessionState {
    let currentSession: vscode.DebugSession;
    try {
      const currentSelection = this.#sessions.selectForInspection(
        expected.selection.sessionRef,
      );
      currentSession = this.#sessions.resolveDebugSession(currentSelection);
    } catch {
      this.#references.invalidate(expected.selection.sessionRef);
      throw staleReferenceError();
    }
    const currentState = this.#currentState(currentSession);
    this.#syncState(expected.selection.sessionRef, currentState);
    if (
      currentSession !== expected.session ||
      currentState.phase !== expected.state.phase ||
      currentState.stopGeneration !== expected.state.stopGeneration ||
      this.#controlTransitions.has(expected.selection.sessionRef)
    ) {
      this.#references.invalidate(expected.selection.sessionRef);
      throw staleReferenceError();
    }
    this.#assertInspectableState(expected.selection.sessionRef, currentState);
    return currentState;
  }

  #afterInspectionAwait(
    context: StoppedContext,
    toolName: ToolName,
    clientId: string,
    client: ClientState,
    signal?: AbortSignal,
  ): DebugSessionState {
    this.#assertRequestAuthorized(clientId, client, signal);
    this.#assertSessionNotUncertainOrTerminating(
      context.selection.sessionRef,
      toolName,
    );
    return this.#recheckStopped(context);
  }

  #freshLiveState(
    sessionRef: string,
    expectedSession: vscode.DebugSession,
  ): DebugSessionState {
    let currentSession: vscode.DebugSession;
    try {
      const selection = this.#sessions.selectForInspection(sessionRef);
      currentSession = this.#sessions.resolveDebugSession(selection);
    } catch {
      this.#cleanupSessionRuntime(sessionRef);
      throw notAttachedError();
    }
    if (currentSession !== expectedSession) {
      this.#cleanupSessionRuntime(sessionRef);
      throw staleReferenceError();
    }
    const freshState = this.#currentState(currentSession);
    this.#syncState(sessionRef, freshState);
    return freshState;
  }

  #completeControl(
    sessionRef: string,
    expectedSession: vscode.DebugSession,
  ): ControlCompletion {
    const state = this.#freshLiveState(sessionRef, expectedSession);
    return Object.freeze({
      state,
      transitioning: this.#controlTransitions.has(sessionRef),
    });
  }

  #cleanupSessionRuntime(sessionRef: string): void {
    const liveOtherRefs = this.#liveNonTerminatedSessionRefsExcluding(sessionRef);
    const recordedSiblings = this.#siblingsAtTermination.get(sessionRef);
    this.#siblingsAtTermination.delete(sessionRef);
    const survivingRefs = recordedSiblings === undefined
      ? liveOtherRefs
      : liveOtherRefs.filter((candidate) => recordedSiblings.has(candidate));
    for (const client of this.#clients.values()) {
      if (client.selectionRef === sessionRef) {
        client.selectionRef = undefined;
        if (survivingRefs.length > 0) {
          this.#suppressAutoSelect(client, survivingRefs);
          emitDiagnostic(this.#diagnostics, "selection.detached_on_termination", {
            sessionRef,
            survivingSiblingCount: survivingRefs.length,
            suppressedCount: survivingRefs.length,
            reason: "surviving_siblings_suppressed",
          });
        } else {
          emitDiagnostic(this.#diagnostics, "selection.detached_on_termination", {
            sessionRef,
            survivingSiblingCount: 0,
            suppressedCount: 0,
            reason: "sole_session_terminated",
          });
        }
      }
      if (client.suppressedAutoSelectRefs?.delete(sessionRef) === true) {
        if (client.suppressedAutoSelectRefs.size === 0) {
          client.suppressedAutoSelectRefs = undefined;
        }
        emitDiagnostic(this.#diagnostics, "selection.suppression_pruned", {
          sessionRef,
          remainingSuppressedCount: client.suppressedAutoSelectRefs?.size ?? 0,
        });
      }
      if (client.releasedSessionRef === sessionRef) {
        client.releasedSessionRef = undefined;
        emitDiagnostic(this.#diagnostics, "selection.release_cleared", {
          sessionRef,
        });
      }
    }
    this.#abortSessionRequests(sessionRef);
    this.#sessionAbortControllers.delete(sessionRef);
    const hadIsolation = this.#sessionIsolationKind(sessionRef);
    this.#terminatingSessions.delete(sessionRef);
    this.#dapHealthBySessionRef.delete(sessionRef);
    if (hadIsolation !== undefined) {
      emitDiagnostic(this.#diagnostics, "dap.session_isolation_cleared", {
        sessionRef,
        previousIsolation: hadIsolation,
      });
    }
    this.#references.invalidate(sessionRef);
    this.#observedStates.delete(sessionRef);
    this.#controlTransitions.delete(sessionRef);
    this.#startedConfigurationBySessionRef.delete(sessionRef);
  }

  #recordSiblingsAtTermination(sessionRef: string): void {
    if (this.#siblingsAtTermination.has(sessionRef)) {
      return;
    }
    this.#siblingsAtTermination.set(
      sessionRef,
      new Set(this.#liveNonTerminatedSessionRefsExcluding(sessionRef)),
    );
  }

  #liveNonTerminatedSessionRefsExcluding(excludedRef: string): string[] {
    const result: string[] = [];
    for (const selection of this.#sessions.list()) {
      if (selection.sessionRef === excludedRef) {
        continue;
      }
      let session: vscode.DebugSession;
      try {
        session = this.#sessions.resolveDebugSession(selection);
      } catch {
        continue;
      }
      if (this.#currentState(session).phase === "terminated") {
        continue;
      }
      result.push(selection.sessionRef);
    }
    return result;
  }

  #resultMetadata(
    sessionRef: string,
    state: DebugSessionState,
  ): Readonly<{
    sessionRef: string;
    state: DebugSessionState["phase"];
    stopGeneration: number;
    eventSequence: number;
  }> {
    return Object.freeze({
      sessionRef,
      state: this.#controlTransitions.has(sessionRef) ? "running" : state.phase,
      stopGeneration: state.stopGeneration,
      eventSequence: state.eventSequence,
    });
  }

  #boundedReferenceResult(
    result: Readonly<Record<string, unknown>>,
    collectionKeys: readonly string[],
  ): Readonly<Record<string, unknown>> {
    const bounded = boundedCollectionResult(result, collectionKeys);
    if (bounded === result) {
      return result;
    }
    const published = collectOpaqueReferences(bounded);
    for (const reference of collectOpaqueReferences(result)) {
      if (!published.has(reference)) {
        this.#references.revoke(reference);
      }
    }
    return bounded;
  }

  #assertControlPhase(
    sessionRef: string,
    state: DebugSessionState,
    expected: "running" | "stopped",
  ): void {
    if (state.phase === "terminated") {
      throw notAttachedError();
    }
    if (state.phase === "reloading") {
      throw reloadingError();
    }
    if (state.phase !== expected || this.#controlTransitions.has(sessionRef)) {
      throw notStoppedError();
    }
  }

  #recheckControlState(
    sessionRef: string,
    session: vscode.DebugSession,
    expected: DebugSessionState,
    phase: "running" | "stopped",
  ): void {
    const currentSelection = this.#sessions.selectForInspection(sessionRef);
    const currentSession = this.#sessions.resolveDebugSession(currentSelection);
    const current = this.#currentState(currentSession);
    this.#syncState(sessionRef, current);
    if (
      currentSession !== session ||
      current.phase !== expected.phase ||
      current.stopGeneration !== expected.stopGeneration
    ) {
      throw staleReferenceError();
    }
    this.#assertControlPhase(sessionRef, current, phase);
  }

  #beginControlTransition(
    sessionRef: string,
    state: DebugSessionState,
  ): ControlTransition {
    const transition = Object.freeze({
      phase: state.phase,
      stopGeneration: state.stopGeneration,
      token: {},
    });
    this.#controlTransitions.set(sessionRef, transition);
    return transition;
  }

  #clearFailedTransition(
    sessionRef: string,
    transition: ControlTransition,
  ): void {
    if (this.#controlTransitions.get(sessionRef) === transition) {
      this.#controlTransitions.delete(sessionRef);
    }
  }

  #resolveVariablesReference(
    variablesRef: string,
    sessionRef: string,
    generation: number,
  ): number {
    try {
      return this.#references.resolve<number>(
        variablesRef,
        sessionRef,
        generation,
        "scope",
      );
    } catch {
      return this.#references.resolve<number>(
        variablesRef,
        sessionRef,
        generation,
        "variable",
      );
    }
  }

  #threadView(
    sessionRef: string,
    generation: number,
    thread: DapThread,
  ): Readonly<Record<string, unknown>> {
    const name = truncateDisplay(thread.name);
    return Object.freeze({
      threadRef: this.#references.create(sessionRef, generation, "thread", thread.id),
      name: name.value,
      ...(name.truncated ? { truncated: true } : {}),
    });
  }

  #frameView(
    sessionRef: string,
    generation: number,
    frame: DapStackFrame,
  ): Readonly<Record<string, unknown>> {
    const name = truncateDisplay(frame.name);
    const result: Record<string, unknown> = {
      frameRef: this.#references.create(sessionRef, generation, "frame", frame.id),
      name: name.value,
      line: frame.line,
    };
    if (frame.column !== undefined) {
      result.column = frame.column;
    }
    if (frame.source?.name !== undefined) {
      const sourceName = truncateDisplay(frame.source.name);
      result.sourceName = sourceName.value;
      if (sourceName.truncated) {
        result.truncated = true;
      }
    }
    if (name.truncated) {
      result.truncated = true;
    }
    return Object.freeze(result);
  }

  #scopeView(
    sessionRef: string,
    generation: number,
    scope: DapScope,
  ): Readonly<Record<string, unknown>> {
    const name = truncateDisplay(scope.name);
    return Object.freeze({
      name: name.value,
      expensive: scope.expensive,
      variablesRef: this.#references.create(
        sessionRef,
        generation,
        "scope",
        scope.variablesReference,
      ),
      ...(name.truncated ? { truncated: true } : {}),
    });
  }

  #variableView(
    sessionRef: string,
    generation: number,
    variable: DapVariable,
  ): Readonly<Record<string, unknown>> {
    const name = truncateDisplay(variable.name);
    const value = truncateDisplay(variable.value);
    const result: Record<string, unknown> = {
      name: name.value,
      value: value.value,
    };
    if (variable.type !== undefined) {
      const type = truncateDisplay(variable.type);
      result.type = type.value;
      if (type.truncated) {
        result.truncated = true;
      }
    }
    if (variable.variablesReference > 0) {
      result.variablesRef = this.#references.create(
        sessionRef,
        generation,
        "variable",
        variable.variablesReference,
      );
    }
    if (name.truncated || value.truncated) {
      result.truncated = true;
    }
    return Object.freeze(result);
  }

  #evaluationView(
    sessionRef: string,
    state: DebugSessionState,
    evaluation: DapEvaluation,
  ): Readonly<Record<string, unknown>> {
    const display = truncateDisplay(evaluation.result);
    const result: Record<string, unknown> = {
      ...this.#resultMetadata(sessionRef, state),
      result: display.value,
    };
    if (evaluation.type !== undefined) {
      const type = truncateDisplay(evaluation.type);
      result.type = type.value;
      if (type.truncated) {
        result.truncated = true;
      }
    }
    if (evaluation.variablesReference > 0) {
      result.variablesRef = this.#references.create(
        sessionRef,
        state.stopGeneration,
        "variable",
        evaluation.variablesReference,
      );
    }
    if (display.truncated) {
      result.truncated = true;
    }
    return Object.freeze(result);
  }

  #requiredSelection(
    explicitSessionRef: string | undefined,
    clientId: string,
  ): SessionSelection {
    if (explicitSessionRef !== undefined) {
      return this.#sessions.select(explicitSessionRef);
    }
    const resolved = this.#resolveImplicitSelection(clientId);
    if (resolved.kind === "selected") {
      return resolved.selection;
    }
    if (resolved.kind === "stale") {
      throw resolved.error;
    }
    if (resolved.kind === "ambiguous") {
      throw ambiguousSessionError();
    }
    throw notAttachedError();
  }

  #resolveImplicitSelection(clientId: string): ImplicitSelection {
    const client = this.#clients.get(clientId);
    if (client?.selectionRef !== undefined) {
      const cachedRef = client.selectionRef;
      try {
        return Object.freeze({
          kind: "selected",
          selection: this.#sessions.select(cachedRef),
        });
      } catch (error) {
        const liveOtherRefs = this.#liveNonTerminatedSessionRefsExcluding(cachedRef);
        const recordedSiblings = this.#siblingsAtTermination.get(cachedRef);
        this.#siblingsAtTermination.delete(cachedRef);
        const survivingRefs = recordedSiblings === undefined
          ? liveOtherRefs
          : liveOtherRefs.filter((candidate) => recordedSiblings.has(candidate));
        if (survivingRefs.length > 0) {
          this.#suppressAutoSelect(client, survivingRefs);
        }
        client.selectionRef = undefined;
        emitDiagnostic(this.#diagnostics, "selection.stale_cleared", {
          sessionRef: cachedRef,
          suppressedCount: survivingRefs.length,
        });
        return Object.freeze({ kind: "stale", error });
      }
    }

    this.#forgetReleasedSession(client);
    this.#pruneSuppressedAutoSelect(client);
    const eligible = this.#eligibleTrackedSessions();
    if (eligible.length === 1) {
      const sole = eligible[0]!;
      if (client?.releasedSessionRef === sole.sessionRef) {
        emitDiagnostic(this.#diagnostics, "selection.auto_select_blocked", {
          sessionRef: sole.sessionRef,
          reason: "explicitly_released",
        });
        return Object.freeze({ kind: "none" });
      }
      if (client?.suppressedAutoSelectRefs?.has(sole.sessionRef) === true) {
        emitDiagnostic(this.#diagnostics, "selection.auto_select_blocked", {
          sessionRef: sole.sessionRef,
          reason: "suppressed_surviving_sibling",
        });
        return Object.freeze({ kind: "none" });
      }
      this.#rememberSelection(this.#clientState(clientId), sole.sessionRef);
      emitDiagnostic(this.#diagnostics, "selection.auto_selected", {
        sessionRef: sole.sessionRef,
      });
      return Object.freeze({ kind: "selected", selection: sole });
    }
    if (eligible.length > 1) {
      emitDiagnostic(this.#diagnostics, "selection.auto_select_blocked", {
        eligibleCount: eligible.length,
        reason: "multiple_eligible_sessions",
      });
      return Object.freeze({ kind: "ambiguous" });
    }
    return Object.freeze({ kind: "none" });
  }

  #listSessions(): Readonly<Record<string, unknown>> {
    const sessions = [];
    for (const selection of this.#sessions.list()) {
      const view = this.#accessibleSessionView(selection);
      if (view !== undefined) {
        sessions.push(view);
      }
    }
    return boundedCollectionResult(
      Object.freeze({ sessions: Object.freeze(sessions) }),
      ["sessions"],
    );
  }

  #selectSession(
    input: Readonly<{ sessionRef: string }>,
    clientId: string,
    signal?: AbortSignal,
  ): AttachedStatus {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    const selection = this.#sessions.select(input.sessionRef);
    const session = this.#sessions.resolveDebugSession(selection);
    if (!this.#sessionWorkspaceAllowed(session)) {
      throw sessionWorkspaceNotAllowedError();
    }
    this.#sessions.selectForInspection(selection.sessionRef);
    this.#assertRequestAuthorized(clientId, client, signal);
    this.#rememberSelection(client, selection.sessionRef);
    return this.#attachedStatus(selection);
  }

  async #listConfigurations(
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    const configurations = [];
    for (const configuration of await this.#readLaunchConfigurations(signal)) {
      configurations.push(publishedLaunchConfiguration(configuration));
    }
    return boundedCollectionResult(
      Object.freeze({ configurations: Object.freeze(configurations) }),
      ["configurations"],
    );
  }

  async #startConfiguration(
    input: StartConfigurationInput,
    clientId: string,
    signal?: AbortSignal,
  ): Promise<Readonly<AttachedStatus & { readonly reused: boolean }>> {
    const client = this.#clientState(clientId);
    this.#assertRequestAuthorized(clientId, client, signal);
    return this.#queue.write(ATTACH_QUEUE_KEY, async () =>
      this.#startConfigurationUnderGate(input, clientId, client, signal)
    );
  }

  async #startConfigurationUnderGate(
    input: StartConfigurationInput,
    clientId: string,
    client: ClientState,
    signal?: AbortSignal,
  ): Promise<Readonly<AttachedStatus & { readonly reused: boolean }>> {
    this.#assertRequestAuthorized(clientId, client, signal);
    const configuration = await this.#resolveLaunchConfiguration(input, signal);
    this.#assertRequestAuthorized(clientId, client, signal);
    const matching = this.#classifyMatchingSessions(configuration);
    if (matching.unverifiedSameConfig.length > 0) {
      emitDiagnostic(this.#diagnostics, "start_configuration.unverified_existing", {
        unverifiedCount: matching.unverifiedSameConfig.length,
        verifiedAttachedCount: matching.attached.length,
        verifiedStartingCount: matching.starting.length,
        request: configuration.request,
        explicitEndPoint: configuration.explicitEndPoint,
      });
      throw unverifiedExistingSessionError();
    }
    if (
      matching.attached.length > 1 ||
      matching.starting.length > 1 ||
      (matching.attached.length > 0 && matching.starting.length > 0)
    ) {
      throw ambiguousSessionError();
    }
    if (matching.attached.length === 1) {
      const selection = matching.attached[0]!;
      const isolation = this.#sessionIsolationKind(selection.sessionRef);
      if (isolation !== undefined) {
        emitDiagnostic(this.#diagnostics, "start_configuration.blocked_isolated", {
          sessionRef: selection.sessionRef,
          isolation,
          request: configuration.request,
          explicitEndPoint: configuration.explicitEndPoint,
        });
        throw isolatedExistingSessionError(isolation);
      }
      const status = this.#attachedStatus(selection);
      this.#assertRequestAuthorized(clientId, client, signal);
      this.#rememberSelection(client, selection.sessionRef);
      return Object.freeze({
        ...status,
        reused: true,
      });
    }
    if (matching.starting.length === 1) {
      const startingSelection = matching.starting[0]!;
      const isolation = this.#sessionIsolationKind(startingSelection.sessionRef);
      if (isolation !== undefined) {
        emitDiagnostic(this.#diagnostics, "start_configuration.blocked_isolated", {
          sessionRef: startingSelection.sessionRef,
          isolation,
          request: configuration.request,
          explicitEndPoint: configuration.explicitEndPoint,
        });
        throw isolatedExistingSessionError(isolation);
      }
      emitDiagnostic(this.#diagnostics, "start_configuration.already_starting", {
        sessionRef: startingSelection.sessionRef,
        request: configuration.request,
        explicitEndPoint: configuration.explicitEndPoint,
      });
      throw configurationStartInProgressError();
    }

    const configKey = configurationStartKey(configuration);
    if (this.#inFlightConfigStarts.has(configKey)) {
      emitDiagnostic(this.#diagnostics, "start_configuration.already_in_progress", {
        request: configuration.request,
        explicitEndPoint: configuration.explicitEndPoint,
      });
      throw configurationStartInProgressError();
    }

    const knownSessionRefs = new Set(
      this.#sessions.list().map((selection) => selection.sessionRef),
    );
    const startIssuedAt = this.#now();
    emitDiagnostic(this.#diagnostics, "start_configuration.begin", {
      request: configuration.request,
      explicitEndPoint: configuration.explicitEndPoint,
      knownSessionCount: knownSessionRefs.size,
      timeoutMs: this.#sessionTrackTimeoutMs,
    });
    let observed: Promise<MatchedStartedSession> | undefined;
    let outcome = "error";
    try {
      // The timeout covers tracker registration and attach completion after
      // VS Code accepts the configuration. External cancellation releases the
      // attach queue immediately while keeping the configuration marked
      // in-flight until VS Code's startDebugging promise settles.
      const started = await this.#awaitStartDebugging(
        configKey,
        configuration,
        startIssuedAt,
        signal,
      );
      emitDiagnostic(this.#diagnostics, "start_configuration.returned", {
        started: started === true,
        elapsedMs: Math.max(0, this.#now() - startIssuedAt),
        liveSessionCount: this.#sessions.list().length,
      });
      this.#assertRequestAuthorized(clientId, client, signal);
      if (started !== true) {
        outcome = "start_failed";
        throw configurationStartFailedError();
      }
      observed = this.#waitForStartedSession(configuration, knownSessionRefs, signal);
      const matched = await observed;
      const selection = matched.selection;
      const status = this.#attachedStatus(selection);
      this.#assertRequestAuthorized(clientId, client, signal);
      this.#recordStartedConfiguration(selection.sessionRef, configuration);
      this.#rememberSelection(client, selection.sessionRef);
      outcome = "matched";
      return Object.freeze({
        ...status,
        reused: false,
      });
    } catch (error) {
      if (outcome === "error" && isStructuredToolError(error)) {
        const structured = error as { readonly code: string };
        outcome = structured.code.toLowerCase();
      }
      this.#cancelSessionWaiters();
      if (observed !== undefined) {
        await observed.catch(() => undefined);
      }
      throw error;
    } finally {
      emitDiagnostic(this.#diagnostics, "start_configuration.queue_released", {
        elapsedMs: Math.max(0, this.#now() - startIssuedAt),
        outcome,
      });
    }
  }

  async #readLaunchConfigurations(
    signal?: AbortSignal,
  ): Promise<readonly UnityLaunchConfiguration[]> {
    const configurations: UnityLaunchConfiguration[] = [];
    for (const workspaceRoot of this.#workspaceRoots()) {
      this.#assertLaunchReadAllowed(signal);
      let text: string | undefined;
      try {
        text = await this.#launchConfigurations.read(workspaceRoot);
      } catch {
        throw launchConfigurationError();
      }
      this.#assertLaunchReadAllowed(signal);
      if (text === undefined) {
        continue;
      }
      configurations.push(...parseUnityLaunchConfigurations(text, workspaceRoot));
    }
    return Object.freeze(configurations);
  }

  async #resolveLaunchConfiguration(
    input: StartConfigurationInput,
    signal?: AbortSignal,
  ): Promise<UnityLaunchConfiguration> {
    const requestedRoot = input.workspaceRoot === undefined
      ? undefined
      : this.#allowedWorkspaceRoot(input.workspaceRoot);
    const matches = (await this.#readLaunchConfigurations(signal)).filter((configuration) => {
      if (configuration.name !== input.name) {
        return false;
      }
      return requestedRoot === undefined ||
        canonicalPathKey(configuration.workspaceRoot) === canonicalPathKey(requestedRoot);
    });
    if (matches.length === 0) {
      throw configurationNotFoundError();
    }
    if (matches.length > 1 || matches.some((configuration) => configuration.compoundName)) {
      throw ambiguousConfigurationError();
    }
    return matches[0]!;
  }

  #recordStartedConfiguration(
    sessionRef: string,
    configuration: UnityLaunchConfiguration,
  ): void {
    this.#startedConfigurationBySessionRef.set(
      sessionRef,
      Object.freeze({
        workspaceRootKey: canonicalPathKey(configuration.workspaceRoot),
        name: configuration.name,
        request: configuration.request,
        explicitEndPoint: configuration.explicitEndPoint,
        ...(configuration.endPoint === undefined
          ? {}
          : { endPoint: configuration.endPoint }),
      }),
    );
  }

  #classifyMatchingSessions(
    configuration: UnityLaunchConfiguration,
  ): Readonly<{
    attached: readonly SessionSelection[];
    starting: readonly SessionSelection[];
    unverifiedSameConfig: readonly SessionSelection[];
  }> {
    if (!configuration.explicitEndPoint || configuration.endPoint === undefined) {
      return Object.freeze({
        attached: Object.freeze([]),
        starting: Object.freeze([]),
        unverifiedSameConfig: Object.freeze([]),
      });
    }
    const workspaceRootKey = canonicalPathKey(configuration.workspaceRoot);
    const attached: SessionSelection[] = [];
    const starting: SessionSelection[] = [];
    const unverifiedSameConfig: SessionSelection[] = [];
    for (const selection of this.#eligibleTrackedSessions()) {
      let session: vscode.DebugSession;
      try {
        session = this.#sessions.resolveDebugSession(selection);
      } catch {
        continue;
      }
      const phase = this.#currentState(session).phase;
      if (phase === "terminated") {
        continue;
      }
      const match = diagnoseConfigurationMatch(
        session,
        configuration,
        "require_exact",
      );
      if (match === "matched") {
        if (isAttachedPhase(phase)) {
          attached.push(selection);
        } else if (phase === "starting") {
          starting.push(selection);
        }
        continue;
      }
      if (match !== "endpoint_missing") {
        continue;
      }
      // Unity Debugger Pure may omit endPoint from DebugSession.configuration.
      // Reuse only when MCP started this exact session with the same explicit
      // endpoint; never blindly reuse or duplicate an unverified session.
      const provenance = this.#startedConfigurationBySessionRef.get(
        selection.sessionRef,
      );
      if (
        provenance !== undefined &&
        provenance.explicitEndPoint &&
        provenance.endPoint !== undefined &&
        provenance.workspaceRootKey === workspaceRootKey &&
        provenance.name === configuration.name &&
        provenance.request === configuration.request
      ) {
        if (provenance.endPoint === configuration.endPoint) {
          if (isAttachedPhase(phase)) {
            attached.push(selection);
          } else if (phase === "starting") {
            starting.push(selection);
          }
        }
        continue;
      }
      unverifiedSameConfig.push(selection);
    }
    return Object.freeze({
      attached: Object.freeze(attached),
      starting: Object.freeze(starting),
      unverifiedSameConfig: Object.freeze(unverifiedSameConfig),
    });
  }

  #waitForStartedSession(
    configuration: UnityLaunchConfiguration,
    knownSessionRefs: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<MatchedStartedSession> {
    const waitStartedAt = this.#now();
    const reportedCandidates = new Set<string>();
    const observedStartingRefs = new Set<string>();
    const promise = new Promise<MatchedStartedSession>((resolve, reject) => {
      let settled = false;
      const finish = (settle: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.#sessionWaiters.delete(evaluate);
        this.#sessionWaitCancels.delete(cancel);
        signal?.removeEventListener("abort", onAbort);
        settle();
      };
      const cancel = (): void => finish(() => reject(cancelledError()));
      const onAbort = (): void => {
        emitDiagnostic(this.#diagnostics, "start_configuration.cancelled", {
          stage: "wait_for_session",
          elapsedMs: Math.max(0, this.#now() - waitStartedAt),
        });
        cancel();
      };
      const evaluate = (): void => {
        try {
          const matched = this.#matchStartedSession(
            configuration,
            knownSessionRefs,
            reportedCandidates,
            observedStartingRefs,
          );
          if (matched !== undefined) {
            emitDiagnostic(this.#diagnostics, "start_configuration.matched", {
              sessionRef: matched.selection.sessionRef,
              elapsedMs: Math.max(0, this.#now() - waitStartedAt),
              matchMode: matched.matchMode,
            });
            finish(() => resolve(matched));
          }
        } catch (error) {
          finish(() => reject(error));
        }
      };
      const timer = setTimeout(
        () => {
          const reason = this.#logStartTimeoutDiagnostics(
            configuration,
            knownSessionRefs,
            waitStartedAt,
          );
          finish(() => reject(sessionTrackingTimeoutError(reason)));
        },
        this.#sessionTrackTimeoutMs,
      );
      this.#sessionWaiters.add(evaluate);
      this.#sessionWaitCancels.add(cancel);
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      evaluate();
    });
    promise.catch(() => undefined);
    return promise;
  }

  #matchStartedSession(
    configuration: UnityLaunchConfiguration,
    knownSessionRefs: ReadonlySet<string>,
    reportedCandidates: Set<string>,
    observedStartingRefs: Set<string>,
  ): MatchedStartedSession | undefined {
    const endpointPolicy: EndpointMatchPolicy = configuration.explicitEndPoint
      ? "allow_missing"
      : "ignore";
    const matches: MatchedStartedSession[] = [];
    let liveNewMatchingCount = 0;
    let untrackedMatchingNewCount = 0;
    for (const selection of this.#sessions.list()) {
      if (knownSessionRefs.has(selection.sessionRef)) {
        continue;
      }
      let session: vscode.DebugSession;
      try {
        session = this.#sessions.resolveDebugSession(selection);
      } catch {
        continue;
      }
      const phase = this.#currentState(session).phase;
      const rawMatch = diagnoseConfigurationMatch(
        session,
        configuration,
        endpointPolicy,
      );
      const configMatches = rawMatch === "matched" ||
        rawMatch === "matched_without_endpoint";
      let matchResult: string = selection.tracked ? rawMatch : "not_tracked";
      if (!selection.tracked) {
        if (configMatches && phase !== "terminated") {
          untrackedMatchingNewCount += 1;
        }
      } else if (configMatches) {
        if (phase === "terminated") {
          matchResult = "session_terminated";
        } else if (phase === "starting" && configuration.request === "attach") {
          observedStartingRefs.add(selection.sessionRef);
          liveNewMatchingCount += 1;
          matchResult = "session_starting";
        } else {
          liveNewMatchingCount += 1;
        }
      }
      if (
        matchResult === "matched" ||
        matchResult === "matched_without_endpoint"
      ) {
        const matchMode = !configuration.explicitEndPoint
          ? "no_explicit_endpoint"
          : matchResult === "matched_without_endpoint"
          ? "new_session_without_endpoint"
          : "exact";
        matches.push(Object.freeze({ selection, matchMode }));
      } else {
        const key = `${selection.sessionRef}:${selection.tracked}:${phase}:${matchResult}`;
        if (!reportedCandidates.has(key)) {
          reportedCandidates.add(key);
          this.#emitCandidateDiagnostic(
            "start_configuration.candidate",
            selection,
            session,
            configuration,
            false,
            matchResult,
            phase,
          );
        }
      }
    }
    if (liveNewMatchingCount > 1) {
      throw ambiguousSessionError();
    }
    if (matches.length === 1) {
      if (untrackedMatchingNewCount > 0) {
        throw ambiguousSessionError();
      }
      return matches[0];
    }
    if (observedStartingRefs.size > 0 && liveNewMatchingCount === 0) {
      emitDiagnostic(this.#diagnostics, "start_configuration.candidate_terminated", {
        observedCount: observedStartingRefs.size,
      });
      throw configurationStartFailedError();
    }
    return undefined;
  }

  #logStartTimeoutDiagnostics(
    configuration: UnityLaunchConfiguration,
    knownSessionRefs: ReadonlySet<string>,
    waitStartedAt: number,
  ): SessionTrackingTimeoutReason {
    const endpointPolicy: EndpointMatchPolicy = configuration.explicitEndPoint
      ? "allow_missing"
      : "ignore";
    const live = this.#sessions.list();
    let newSessionCount = 0;
    for (const selection of live) {
      if (!knownSessionRefs.has(selection.sessionRef)) {
        newSessionCount += 1;
      }
    }
    emitDiagnostic(this.#diagnostics, "start_configuration.timeout", {
      elapsedMs: Math.max(0, this.#now() - waitStartedAt),
      timeoutMs: this.#sessionTrackTimeoutMs,
      liveSessionCount: live.length,
      newSessionCount,
    });
    let sawStartingMatch = false;
    let sawNewTrackedSession = false;
    for (const selection of live) {
      let session: vscode.DebugSession;
      try {
        session = this.#sessions.resolveDebugSession(selection);
      } catch {
        continue;
      }
      const phase = this.#currentState(session).phase;
      const knownBeforeStart = knownSessionRefs.has(selection.sessionRef);
      if (!knownBeforeStart && selection.tracked) {
        sawNewTrackedSession = true;
      }
      let matchResult = knownBeforeStart
        ? "known_before_start"
        : !selection.tracked
        ? "not_tracked"
        : diagnoseConfigurationMatch(
          session,
          configuration,
          endpointPolicy,
        );
      if (
        matchResult === "matched" ||
        matchResult === "matched_without_endpoint"
      ) {
        if (phase === "terminated") {
          matchResult = "session_terminated";
        } else if (phase === "starting" && configuration.request === "attach") {
          matchResult = "session_starting";
          sawStartingMatch = true;
        }
      }
      this.#emitCandidateDiagnostic(
        "start_configuration.timeout_candidate",
        selection,
        session,
        configuration,
        knownBeforeStart,
        matchResult,
        phase,
      );
    }
    if (sawStartingMatch) {
      return "starting";
    }
    if (sawNewTrackedSession) {
      return "mismatch";
    }
    return "no_session";
  }

  #emitCandidateDiagnostic(
    event: string,
    selection: SessionSelection,
    session: vscode.DebugSession,
    configuration: UnityLaunchConfiguration,
    knownBeforeStart: boolean,
    mismatch: string,
    phase: DebugSessionState["phase"],
  ): void {
    emitDiagnostic(this.#diagnostics, event, {
      sessionRef: selection.sessionRef,
      tracked: selection.tracked,
      phase,
      knownBeforeStart,
      mismatch,
      sessionNameMatches: session.name === configuration.name,
      ...sessionConfigurationSummary(session),
    });
  }

  async #awaitStartDebugging(
    configKey: string,
    configuration: UnityLaunchConfiguration,
    startIssuedAt: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted === true) {
      emitDiagnostic(this.#diagnostics, "start_configuration.cancelled", {
        stage: "start_debugging",
        elapsedMs: Math.max(0, this.#now() - startIssuedAt),
      });
      throw cancelledError();
    }
    const startPromise = this.#invokeStartDebugging(
      configuration.workspaceRoot,
      configuration.name,
    );
    let cancelled = false;
    const trackedPromise = startPromise.then(
      (started) => {
        if (cancelled) {
          emitDiagnostic(this.#diagnostics, "start_configuration.late_settled", {
            started: started === true,
            elapsedMs: Math.max(0, this.#now() - startIssuedAt),
          });
        }
        return started;
      },
      (error: unknown) => {
        emitDiagnostic(
          this.#diagnostics,
          cancelled ? "start_configuration.late_settled" : "start_configuration.start_error",
          {
            elapsedMs: Math.max(0, this.#now() - startIssuedAt),
            ...summarizeErrorForDiagnostics(error),
          },
        );
        throw error;
      },
    );
    this.#inFlightConfigStarts.set(configKey, trackedPromise);
    void trackedPromise.finally(() => {
      if (this.#inFlightConfigStarts.get(configKey) === trackedPromise) {
        this.#inFlightConfigStarts.delete(configKey);
      }
    }).catch(() => undefined);

    if (signal === undefined) {
      return await trackedPromise;
    }

    return await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cancelled = true;
        emitDiagnostic(this.#diagnostics, "start_configuration.cancelled", {
          stage: "start_debugging",
          elapsedMs: Math.max(0, this.#now() - startIssuedAt),
        });
        reject(cancelledError());
      };
      const cleanup = (): void => {
        signal.removeEventListener("abort", onAbort);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      trackedPromise.then(
        (started) => {
          cleanup();
          if (!settled) {
            settled = true;
            resolve(started);
          }
        },
        (error: unknown) => {
          cleanup();
          if (!settled) {
            settled = true;
            reject(error);
          }
        },
      );
    });
  }

  async #invokeStartDebugging(
    workspaceRoot: string,
    configurationName: string,
  ): Promise<boolean> {
    const startDebugging = this.#debug.startDebugging;
    if (startDebugging === undefined) {
      throw configurationStartFailedError();
    }
    return await startDebugging(workspaceRoot, configurationName);
  }

  #assertLaunchReadAllowed(signal?: AbortSignal): void {
    if (signal?.aborted === true) {
      throw cancelledError();
    }
    if (!this.#workspace.isTrusted()) {
      throw workspaceUntrustedError();
    }
  }

  #cancelSessionWaiters(): void {
    for (const cancel of [...this.#sessionWaitCancels]) {
      cancel();
    }
  }

  #notifySessionWaiters(): void {
    for (const waiter of [...this.#sessionWaiters]) {
      try {
        waiter();
      } catch {
        // Each waiter settles its own promise.
      }
    }
  }

  #accessibleSessionView(
    selection: SessionSelection,
  ): Readonly<Record<string, unknown>> | undefined {
    let session: vscode.DebugSession;
    try {
      session = this.#sessions.resolveDebugSession(selection);
    } catch {
      return undefined;
    }
    const workspaceRoot = this.#canonicalSessionWorkspace(session);
    if (workspaceRoot === undefined) {
      return undefined;
    }
    const rawName = typeof session.name === "string" && session.name.length > 0
      ? session.name
      : DEBUG_TYPE;
    const name = truncateDisplay(rawName);
    const state = this.#attachedStatus(selection);
    return Object.freeze({
      sessionRef: selection.sessionRef,
      tracked: selection.tracked,
      name: name.value,
      workspaceRoot,
      state: state.state,
      ...(name.truncated ? { truncated: true } : {}),
    });
  }

  #sessionWorkspaceAllowed(session: vscode.DebugSession): boolean {
    return this.#canonicalSessionWorkspace(session) !== undefined;
  }

  #canonicalSessionWorkspace(session: vscode.DebugSession): string | undefined {
    const folder = session.workspaceFolder?.uri.fsPath;
    if (folder === undefined) {
      return undefined;
    }
    return workspaceRootMap(this.#workspaceRoots()).get(canonicalPathKey(folder));
  }

  #allowedWorkspaceRoot(workspaceRoot: string): string {
    const current = workspaceRootMap(this.#workspaceRoots()).get(
      canonicalPathKey(workspaceRoot),
    );
    if (current === undefined) {
      throw configurationWorkspaceNotAllowedError();
    }
    return current;
  }

  #rememberSelection(client: ClientState, sessionRef: string): void {
    client.selectionRef = sessionRef;
    client.releasedSessionRef = undefined;
    client.suppressedAutoSelectRefs = undefined;
  }

  #suppressAutoSelect(
    client: ClientState,
    sessionRefs: readonly string[],
  ): void {
    if (sessionRefs.length === 0) {
      return;
    }
    const suppressed = client.suppressedAutoSelectRefs ?? new Set<string>();
    for (const ref of sessionRefs) {
      suppressed.add(ref);
    }
    client.suppressedAutoSelectRefs = suppressed;
  }

  #pruneSuppressedAutoSelect(client: ClientState | undefined): void {
    const suppressed = client?.suppressedAutoSelectRefs;
    if (suppressed === undefined) {
      return;
    }
    for (const ref of [...suppressed]) {
      try {
        this.#sessions.select(ref);
      } catch {
        suppressed.delete(ref);
      }
    }
    if (suppressed.size === 0) {
      client!.suppressedAutoSelectRefs = undefined;
    }
  }

  #releaseSelection(client: ClientState, sessionRef: string): void {
    if (client.selectionRef === sessionRef) {
      client.selectionRef = undefined;
      client.releasedSessionRef = sessionRef;
      emitDiagnostic(this.#diagnostics, "selection.released", {
        sessionRef,
      });
    }
  }

  #forgetReleasedSession(client: ClientState | undefined): void {
    if (client?.releasedSessionRef === undefined) {
      return;
    }
    try {
      this.#sessions.select(client.releasedSessionRef);
    } catch {
      client.releasedSessionRef = undefined;
    }
  }

  #eligibleTrackedSessions(): readonly SessionSelection[] {
    return this.#trackedSessionsIn(undefined);
  }

  #matchingTrackedSessions(workspaceRoot: string): readonly SessionSelection[] {
    return this.#trackedSessionsIn(canonicalPathKey(workspaceRoot));
  }

  #trackedSessionsIn(expectedRoot: string | undefined): readonly SessionSelection[] {
    const allowed = workspaceRootMap(this.#workspaceRoots());
    const result: SessionSelection[] = [];
    for (const selection of this.#sessions.list()) {
      if (!selection.tracked) {
        continue;
      }
      let session: vscode.DebugSession;
      try {
        session = this.#sessions.resolveDebugSession(selection);
      } catch {
        continue;
      }
      const candidateRoot = session.workspaceFolder?.uri.fsPath;
      if (candidateRoot === undefined) {
        continue;
      }
      const key = canonicalPathKey(candidateRoot);
      if (expectedRoot !== undefined) {
        if (key === expectedRoot) {
          result.push(selection);
        }
        continue;
      }
      if (allowed.has(key)) {
        result.push(selection);
      }
    }
    return result;
  }

  #attachedStatus(selection: SessionSelection): AttachedStatus {
    const liveSession = this.#sessions.resolveDebugSession(selection);
    const state = this.#currentState(liveSession);
    this.#syncState(selection.sessionRef, state);
    const phase = this.#controlTransitions.has(selection.sessionRef)
      ? "running" as const
      : state.phase;
    return Object.freeze({
      session: selection,
      state: phase,
      stopGeneration: state.stopGeneration,
      eventSequence: state.eventSequence,
    });
  }

  #workspaceRoots(): readonly string[] {
    const roots = new Map<string, string>();
    for (const workspaceRoot of this.#workspace.roots()) {
      const canonical = path.resolve(workspaceRoot);
      const key = canonicalPathKey(canonical);
      if (!roots.has(key)) {
        roots.set(key, canonical);
      }
    }
    return Object.freeze([...roots.values()]);
  }

  #currentTargetWorkspaceRoot(targetWorkspaceRoot: string): string {
    const current = workspaceRootMap(this.#workspaceRoots()).get(
      canonicalPathKey(targetWorkspaceRoot),
    );
    if (current === undefined) {
      throw targetWorkspaceNotAllowedError();
    }
    return current;
  }

  #clientState(clientId: string): ClientState {
    let state = this.#clients.get(clientId);
    if (state === undefined) {
      state = { active: true };
      this.#clients.set(clientId, state);
    }
    return state;
  }

  #isCurrentClient(clientId: string, state: ClientState): boolean {
    return state.active && this.#clients.get(clientId) === state;
  }

  #assertRequestAuthorized(
    clientId: string,
    state: ClientState,
    signal?: AbortSignal,
  ): void {
    if (signal?.aborted === true || !this.#isCurrentClient(clientId, state)) {
      throw cancelledError();
    }
    if (!this.#workspace.isTrusted()) {
      throw workspaceUntrustedError();
    }
  }

  #toolDeadline(): number {
    return this.#now() + this.#toolDeadlineMs;
  }

  #queueOptions(
    deadline: number,
    signal?: AbortSignal,
  ): QueueEnqueueOptions {
    return Object.freeze({
      signal,
      timeoutMs: Math.max(0, deadline - this.#now()),
      onTimeout: () => dapQueueTimeoutError(),
      onCancel: () => cancelledError(),
    });
  }

  #dapOptions(
    sessionRef: string,
    toolName: ToolName,
    deadline: number,
    signal?: AbortSignal,
  ): DapRequestOptions {
    return Object.freeze({
      signal,
      sessionSignal: this.#sessionSignal(sessionRef),
      timeoutMs: Math.max(0, deadline - this.#now()),
      sessionRef,
      beforeDispatch: () => {
        this.#assertSessionNotIsolated(sessionRef, toolName);
      },
      onOrphaned: (orphan: OrphanedDapRequest) => {
        this.#recordOrphanedRequest(sessionRef, orphan);
      },
    });
  }

  #sessionSignal(sessionRef: string): AbortSignal {
    let controller = this.#sessionAbortControllers.get(sessionRef);
    if (controller === undefined) {
      controller = new AbortController();
      this.#sessionAbortControllers.set(sessionRef, controller);
    }
    return controller.signal;
  }

  #abortSessionRequests(sessionRef: string): void {
    const controller = this.#sessionAbortControllers.get(sessionRef);
    if (controller !== undefined && !controller.signal.aborted) {
      controller.abort();
    }
  }

  #sessionIsolationKind(sessionRef: string): SessionIsolationKind | undefined {
    if (this.#terminatingSessions.has(sessionRef)) {
      return "terminating";
    }
    const health = this.#dapHealthBySessionRef.get(sessionRef);
    if (health === undefined) {
      return undefined;
    }
    if (health.mutationUncertain) {
      return "mutation_uncertain";
    }
    if (health.orphanedReads.size > 0) {
      return "read_in_flight";
    }
    return undefined;
  }

  #assertSessionNotIsolated(sessionRef: string, toolName: ToolName): void {
    const isolation = this.#sessionIsolationKind(sessionRef);
    if (isolation === undefined) {
      return;
    }
    emitDiagnostic(this.#diagnostics, "dap.session_blocked_isolated", {
      sessionRef,
      tool: toolName,
      isolation,
    });
    if (isolation === "terminating") {
      throw sessionTerminatingError();
    }
    if (isolation === "mutation_uncertain") {
      throw sessionMutationUncertainError();
    }
    throw sessionReadInFlightError();
  }

  #assertSessionNotUncertainOrTerminating(
    sessionRef: string,
    toolName: ToolName,
  ): void {
    const isolation = this.#sessionIsolationKind(sessionRef);
    if (isolation === "terminating") {
      emitDiagnostic(this.#diagnostics, "dap.session_blocked_isolated", {
        sessionRef,
        tool: toolName,
        isolation,
      });
      throw sessionTerminatingError();
    }
    if (isolation === "mutation_uncertain") {
      emitDiagnostic(this.#diagnostics, "dap.session_blocked_isolated", {
        sessionRef,
        tool: toolName,
        isolation,
      });
      throw sessionMutationUncertainError();
    }
  }

  /**
   * Guards MCP-initiated breakpoint mutations (add_breakpoint / remove_breakpoint)
   * because VS Code broadcasts breakpoint edits as DAP setBreakpoints requests to
   * live sessions. Applies only to MCP calls (cannot block IDE or other extensions)
   * and still allows pre-configuring breakpoints when no live session exists.
   */
  #assertNoIsolatedOrTerminatingSession(toolName: ToolName): void {
    let blocked: Readonly<{ sessionRef: string; isolation: SessionIsolationKind }> | undefined;
    for (const selection of this.#sessions.list()) {
      const isolation = this.#sessionIsolationKind(selection.sessionRef);
      if (isolation === undefined) {
        continue;
      }
      if (
        blocked === undefined ||
        isolationSeverity(isolation) > isolationSeverity(blocked.isolation)
      ) {
        blocked = Object.freeze({ sessionRef: selection.sessionRef, isolation });
      }
    }
    if (blocked === undefined) {
      return;
    }
    emitDiagnostic(this.#diagnostics, "dap.session_blocked_isolated", {
      sessionRef: blocked.sessionRef,
      tool: toolName,
      isolation: blocked.isolation,
      scope: "mcp_breakpoint_change",
    });
    if (blocked.isolation === "terminating") {
      throw sessionTerminatingError();
    }
    if (blocked.isolation === "mutation_uncertain") {
      throw sessionMutationUncertainError();
    }
    throw sessionReadInFlightError();
  }

  #recordOrphanedRequest(
    sessionRef: string,
    orphan: OrphanedDapRequest,
  ): void {
    let health = this.#dapHealthBySessionRef.get(sessionRef);
    if (health === undefined) {
      health = {
        orphanedReads: new Set<symbol>(),
        mutationUncertain: false,
      };
      this.#dapHealthBySessionRef.set(sessionRef, health);
    }
    if (orphan.category === "read") {
      const token = Symbol(orphan.command);
      health.orphanedReads.add(token);
      emitDiagnostic(this.#diagnostics, "dap.session_isolated", {
        sessionRef,
        isolation: health.mutationUncertain
          ? "mutation_uncertain"
          : "read_in_flight",
        command: orphan.command,
        category: orphan.category,
        reason: orphan.reason,
        orphanedReadCount: health.orphanedReads.size,
      });
      const trackedHealth = health;
      void orphan.settled.then((outcome) => {
        if (this.#dapHealthBySessionRef.get(sessionRef) !== trackedHealth) {
          return;
        }
        trackedHealth.orphanedReads.delete(token);
        if (
          trackedHealth.orphanedReads.size === 0 &&
          !trackedHealth.mutationUncertain
        ) {
          this.#dapHealthBySessionRef.delete(sessionRef);
          emitDiagnostic(this.#diagnostics, "dap.session_recovered", {
            sessionRef,
            command: orphan.command,
            outcome,
            remainingOrphanedReads: 0,
          });
        }
      });
      return;
    }
    health.mutationUncertain = true;
    emitDiagnostic(this.#diagnostics, "dap.session_isolated", {
      sessionRef,
      isolation: "mutation_uncertain",
      command: orphan.command,
      category: orphan.category,
      reason: orphan.reason,
      orphanedReadCount: health.orphanedReads.size,
    });
  }

  #clearTerminationToken(sessionRef: string, token: symbol): void {
    if (this.#terminatingSessions.get(sessionRef) === token) {
      this.#terminatingSessions.delete(sessionRef);
    }
  }

  #awaitStopDebugging(
    sessionRef: string,
    liveSession: vscode.DebugSession,
    terminationToken: symbol,
    signal?: AbortSignal,
  ): Promise<void> {
    const startedAt = this.#now();
    let stopPromise: Promise<void>;
    try {
      stopPromise = Promise.resolve(this.#debug.stopDebugging(liveSession));
    } catch (error) {
      this.#clearTerminationToken(sessionRef, terminationToken);
      return Promise.reject(error);
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
      };

      const onTimeout = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        emitDiagnostic(this.#diagnostics, "disconnect.timeout", {
          sessionRef,
          timeoutMs: this.#stopDebuggingTimeoutMs,
          elapsedMs: Math.max(0, this.#now() - startedAt),
        });
        reject(stopDebuggingTimeoutError());
      };

      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        emitDiagnostic(this.#diagnostics, "disconnect.cancelled", {
          sessionRef,
          dispatched: true,
          elapsedMs: Math.max(0, this.#now() - startedAt),
        });
        reject(stopDebuggingCancelledError());
      };

      stopPromise.then(
        () => {
          // Do NOT clear the termination token when stopDebugging resolves:
          // VS Code may resolve stopDebugging before the adapter emits
          // terminated or onDidTerminateDebugSession removes the session.
          // #cleanupSessionRuntime(sessionRef) releases the token once actual
          // session removal is observed.
          if (settled) {
            emitDiagnostic(this.#diagnostics, "disconnect.late_settled", {
              sessionRef,
              outcome: "resolved",
              elapsedMs: Math.max(0, this.#now() - startedAt),
            });
            return;
          }
          settled = true;
          cleanup();
          resolve();
        },
        (error: unknown) => {
          // Release only the terminating token so stopDebugging can be retried;
          // any existing DAP isolation (e.g. mutation_uncertain) remains intact.
          this.#clearTerminationToken(sessionRef, terminationToken);
          if (settled) {
            emitDiagnostic(this.#diagnostics, "disconnect.late_settled", {
              sessionRef,
              outcome: "rejected",
              elapsedMs: Math.max(0, this.#now() - startedAt),
            });
            return;
          }
          settled = true;
          cleanup();
          reject(error);
        },
      );

      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(onTimeout, this.#stopDebuggingTimeoutMs);
    });
  }
}

function isolationSeverity(kind: SessionIsolationKind): number {
  if (kind === "terminating") {
    return 3;
  }
  if (kind === "mutation_uncertain") {
    return 2;
  }
  return 1;
}

function positiveDurationOrDefault(
  value: number | undefined,
  fallback: number,
): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

function collectOpaqueReferences(
  value: unknown,
  references = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectOpaqueReferences(entry, references);
    }
    return references;
  }
  if (typeof value !== "object" || value === null) {
    return references;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (
      (key === "threadRef" || key === "frameRef" || key === "variablesRef") &&
      typeof entry === "string"
    ) {
      references.add(entry);
    } else {
      collectOpaqueReferences(entry, references);
    }
  }
  return references;
}

function notAttachedStatus(): NotAttachedStatus {
  return Object.freeze({
    session: null,
    state: "not-attached",
    eventSequence: 0,
  });
}

function publishedLaunchConfiguration(
  configuration: UnityLaunchConfiguration,
): Readonly<{
  workspaceRoot: string;
  name: string;
  request: "attach" | "launch";
  explicitEndPoint: boolean;
}> {
  return Object.freeze({
    workspaceRoot: configuration.workspaceRoot,
    name: configuration.name,
    request: configuration.request,
    explicitEndPoint: configuration.explicitEndPoint,
  });
}

function diagnoseConfigurationMatch(
  session: vscode.DebugSession,
  configuration: UnityLaunchConfiguration,
  endpointPolicy: EndpointMatchPolicy,
): string {
  const record = asRecord(session.configuration);
  if (record === undefined) {
    return "configuration_not_object";
  }
  if (record.type !== DEBUG_TYPE) {
    return "type_mismatch";
  }
  if (record.name !== configuration.name) {
    return "name_mismatch";
  }
  if (record.request !== configuration.request) {
    return "request_mismatch";
  }
  const folder = session.workspaceFolder?.uri.fsPath;
  if (folder === undefined) {
    return "workspace_folder_missing";
  }
  if (canonicalPathKey(folder) !== canonicalPathKey(configuration.workspaceRoot)) {
    return "workspace_root_mismatch";
  }
  if (endpointPolicy === "ignore") {
    return "matched";
  }
  if (configuration.endPoint === undefined) {
    return "endpoint_missing";
  }
  const sessionEndPoint = explicitEndpoint(record.endPoint);
  if (sessionEndPoint === undefined) {
    return endpointPolicy === "allow_missing"
      ? "matched_without_endpoint"
      : "endpoint_missing";
  }
  if (sessionEndPoint !== configuration.endPoint) {
    return "endpoint_mismatch";
  }
  return "matched";
}

function isStructuredToolError(error: unknown): boolean {
  try {
    return STRUCTURED_TOOL_ERROR_SCHEMA.safeParse(error).success;
  } catch {
    return false;
  }
}

function isAttachedPhase(phase: DebugSessionState["phase"]): boolean {
  return phase === "running" || phase === "stopped" || phase === "reloading";
}

function configurationStartKey(configuration: UnityLaunchConfiguration): string {
  return `${canonicalPathKey(configuration.workspaceRoot)}\0${configuration.name}`;
}

function explicitEndpoint(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function canonicalPathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function workspaceRootMap(
  workspaceRoots: readonly string[],
): ReadonlyMap<string, string> {
  const roots = new Map<string, string>();
  for (const workspaceRoot of workspaceRoots) {
    const key = canonicalPathKey(workspaceRoot);
    if (!roots.has(key)) {
      roots.set(key, workspaceRoot);
    }
  }
  return roots;
}

function safeTargetView(
  target: PublicEditorTarget,
  workspaceRoot: string,
): PublicEditorTarget {
  return Object.freeze({
    targetId: target.targetId,
    processId: target.processId,
    projectName: target.projectName,
    workspaceRoot,
    projectVersion: target.projectVersion,
    source: target.source,
  });
}

function assertExplicitConsent(input: unknown): void {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    (input as Record<string, unknown>).allowSideEffects !== true
  ) {
    throw sideEffectsNotAllowedError();
  }
}

function selectStoppedThread(
  threads: readonly DapThread[],
  stoppedThreadId: number | undefined,
): DapThread | undefined {
  if (validPositiveHandle(stoppedThreadId)) {
    const selected = threads.find((thread) => thread.id === stoppedThreadId);
    if (selected !== undefined) {
      return selected;
    }
  }
  return threads[0];
}

function validPositiveHandle(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function truncateDisplay(value: string): Readonly<{
  value: string;
  truncated: boolean;
}> {
  if (value.length <= 4_096) {
    return Object.freeze({ value, truncated: false });
  }
  let end = 4_096;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return Object.freeze({
    value: value.slice(0, end),
    truncated: true,
  });
}
