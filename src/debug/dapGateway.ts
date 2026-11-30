import type * as vscode from "vscode";

import {
  cancelledError,
  dapFailureError,
  dapMutationTimeoutError,
  dapQueueTimeoutError,
  dapReadTimeoutError,
  notAttachedError,
  uncertainMutationCancelledError,
} from "../tools/errors.js";
import {
  describeValueType,
  emitDiagnostic,
  summarizeErrorForDiagnostics,
  type DiagnosticSink,
} from "./diagnostics.js";

export const DEFAULT_LIGHT_DAP_TIMEOUT_MS = 10_000;
export const DEFAULT_INSPECTION_DAP_TIMEOUT_MS = 15_000;

export type DapOperationCategory =
  | "read"
  | "mutation_control"
  | "mutation_side_effect";

export interface OrphanedDapRequest {
  readonly command: string;
  readonly category: DapOperationCategory;
  readonly reason: "timeout" | "cancelled";
  readonly settled: Promise<"resolved" | "rejected">;
}

export interface DapRequestOptions {
  readonly signal?: AbortSignal;
  readonly sessionSignal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly sessionRef?: string;
  readonly beforeDispatch?: () => void;
  readonly onOrphaned?: (orphan: OrphanedDapRequest) => void;
}

export interface DapGatewayOptions {
  readonly diagnostics?: DiagnosticSink;
  readonly lightTimeoutMs?: number;
  readonly inspectionTimeoutMs?: number;
  readonly now?: () => number;
}

export interface DapThread {
  readonly id: number;
  readonly name: string;
}

export interface DapSource {
  readonly name?: string;
  readonly path?: string;
}

export interface DapStackFrame {
  readonly id: number;
  readonly name: string;
  readonly line: number;
  readonly column: number;
  readonly source?: DapSource;
}

export interface DapStackTrace {
  readonly stackFrames: readonly DapStackFrame[];
  readonly totalFrames?: number;
}

export interface DapScope {
  readonly name: string;
  readonly variablesReference: number;
  readonly expensive: boolean;
}

export interface DapVariable {
  readonly name: string;
  readonly value: string;
  readonly type?: string;
  readonly variablesReference: number;
}

export interface DapEvaluation {
  readonly result: string;
  readonly type?: string;
  readonly variablesReference: number;
}

const THREAD_UNAVAILABLE_DAP_ERRORS = new WeakSet<object>();

/**
 * Returns true only when DapGateway caught an adapter rejection at the
 * customRequest stage explicitly indicating the target thread is no longer
 * available before execution control ran.
 */
export function isThreadUnavailableDapError(error: unknown): boolean {
  return typeof error === "object" &&
    error !== null &&
    THREAD_UNAVAILABLE_DAP_ERRORS.has(error);
}

/** The only component which sends and validates raw Debug Adapter Protocol. */
export class DapGateway {
  readonly #diagnostics: DiagnosticSink | undefined;
  readonly #lightTimeoutMs: number;
  readonly #inspectionTimeoutMs: number;
  readonly #now: () => number;

  public constructor(diagnosticsOrOptions?: DiagnosticSink | DapGatewayOptions) {
    if (typeof diagnosticsOrOptions === "function" || diagnosticsOrOptions === undefined) {
      this.#diagnostics = diagnosticsOrOptions;
      this.#lightTimeoutMs = DEFAULT_LIGHT_DAP_TIMEOUT_MS;
      this.#inspectionTimeoutMs = DEFAULT_INSPECTION_DAP_TIMEOUT_MS;
      this.#now = Date.now;
      return;
    }
    this.#diagnostics = diagnosticsOrOptions.diagnostics;
    this.#lightTimeoutMs = positiveTimeoutOrDefault(
      diagnosticsOrOptions.lightTimeoutMs,
      DEFAULT_LIGHT_DAP_TIMEOUT_MS,
    );
    this.#inspectionTimeoutMs = positiveTimeoutOrDefault(
      diagnosticsOrOptions.inspectionTimeoutMs,
      DEFAULT_INSPECTION_DAP_TIMEOUT_MS,
    );
    this.#now = diagnosticsOrOptions.now ?? Date.now;
  }

  public threads(
    session: vscode.DebugSession,
    options?: DapRequestOptions,
  ): Promise<readonly DapThread[]> {
    return this.#request(
      session,
      "threads",
      "read",
      this.#lightTimeoutMs,
      () => ({}),
      parseThreads,
      options,
    );
  }

  public stackTrace(
    session: vscode.DebugSession,
    threadId: number,
    startFrame: number,
    levels: number,
    options?: DapRequestOptions,
  ): Promise<DapStackTrace> {
    return this.#request(
      session,
      "stackTrace",
      "read",
      this.#inspectionTimeoutMs,
      () => ({
        threadId: positiveHandle(threadId),
        startFrame: nonNegativeInteger(startFrame),
        levels: boundedPositiveInteger(levels, 20),
      }),
      parseStackTrace,
      options,
    );
  }

  public scopes(
    session: vscode.DebugSession,
    frameId: number,
    options?: DapRequestOptions,
  ): Promise<readonly DapScope[]> {
    return this.#request(
      session,
      "scopes",
      "read",
      this.#inspectionTimeoutMs,
      () => ({ frameId: positiveHandle(frameId) }),
      parseScopes,
      options,
    );
  }

  public variables(
    session: vscode.DebugSession,
    variablesReference: number,
    start: number,
    count: number,
    options?: DapRequestOptions,
  ): Promise<readonly DapVariable[]> {
    return this.#request(
      session,
      "variables",
      "read",
      this.#inspectionTimeoutMs,
      () => ({
        variablesReference: positiveHandle(variablesReference),
        start: nonNegativeInteger(start),
        count: boundedPositiveInteger(count, 100),
      }),
      parseVariables,
      options,
    );
  }

  /**
   * Unity Debugger Pure v0.3.3 evaluates both "hover" and "repl" contexts using
   * Mono.Debugging EvaluationOptions.DefaultOptions (AllowTargetInvoke=true,
   * AllowMethodEvaluation=true, AllowToStringCalls=true), so getter/method side
   * effects cannot be ruled out. Classify conservatively as mutation_side_effect.
   */
  public evaluateSafe(
    session: vscode.DebugSession,
    frameId: number,
    expression: string,
    options?: DapRequestOptions,
  ): Promise<DapEvaluation> {
    return this.#evaluate(session, frameId, expression, "hover", options);
  }

  public evaluateExplicit(
    session: vscode.DebugSession,
    frameId: number,
    expression: string,
    options?: DapRequestOptions,
  ): Promise<DapEvaluation> {
    return this.#evaluate(session, frameId, expression, "repl", options);
  }

  public setExceptionBreakpoints(
    session: vscode.DebugSession,
    filters: readonly string[],
    options?: DapRequestOptions,
  ): Promise<void> {
    return this.#request(
      session,
      "setExceptionBreakpoints",
      "mutation_side_effect",
      this.#lightTimeoutMs,
      () => ({ filters: filters.map(nonEmptyString) }),
      parseEmptyOrObjectResponse,
      options,
    );
  }

  public pause(
    session: vscode.DebugSession,
    threadId: number,
    options?: DapRequestOptions,
  ): Promise<void> {
    return this.#control(session, "pause", threadId, options);
  }

  public continue(
    session: vscode.DebugSession,
    threadId: number,
    options?: DapRequestOptions,
  ): Promise<void> {
    return this.#control(session, "continue", threadId, options);
  }

  public stepIn(
    session: vscode.DebugSession,
    threadId: number,
    options?: DapRequestOptions,
  ): Promise<void> {
    return this.#control(session, "stepIn", threadId, options);
  }

  public next(
    session: vscode.DebugSession,
    threadId: number,
    options?: DapRequestOptions,
  ): Promise<void> {
    return this.#control(session, "next", threadId, options);
  }

  public stepOut(
    session: vscode.DebugSession,
    threadId: number,
    options?: DapRequestOptions,
  ): Promise<void> {
    return this.#control(session, "stepOut", threadId, options);
  }

  async #evaluate(
    session: vscode.DebugSession,
    frameId: number,
    expression: string,
    context: "hover" | "repl",
    options?: DapRequestOptions,
  ): Promise<DapEvaluation> {
    return this.#request(
      session,
      "evaluate",
      "mutation_side_effect",
      this.#inspectionTimeoutMs,
      () => ({
        frameId: positiveHandle(frameId),
        expression: boundedExpression(expression),
        context,
      }),
      parseEvaluation,
      options,
    );
  }

  async #control(
    session: vscode.DebugSession,
    command: "pause" | "continue" | "stepIn" | "next" | "stepOut",
    threadId: number,
    options?: DapRequestOptions,
  ): Promise<void> {
    await this.#request(
      session,
      command,
      "mutation_control",
      this.#lightTimeoutMs,
      () => ({ threadId: positiveHandle(threadId) }),
      parseControlResponse,
      options,
    );
  }

  #request<T>(
    session: vscode.DebugSession,
    command: string,
    category: DapOperationCategory,
    defaultTimeoutMs: number,
    buildBody: () => Readonly<Record<string, unknown>>,
    parse: (value: unknown) => T,
    options?: DapRequestOptions,
  ): Promise<T> {
    let body: Readonly<Record<string, unknown>>;
    try {
      body = buildBody();
    } catch (error) {
      emitDiagnostic(this.#diagnostics, "dap.failure", {
        command,
        stage: "validate_args",
        ...summarizeErrorForDiagnostics(error),
      });
      return Promise.reject(Object.freeze(dapFailureError()));
    }

    const signal = options?.signal;
    const sessionSignal = options?.sessionSignal;
    const sessionRef = options?.sessionRef;

    if (sessionSignal?.aborted === true) {
      emitDiagnostic(this.#diagnostics, "dap.cancelled", {
        sessionRef,
        command,
        category,
        reason: "session_terminated",
        dispatched: false,
      });
      return Promise.reject(notAttachedError());
    }
    if (signal?.aborted === true) {
      emitDiagnostic(this.#diagnostics, "dap.cancelled", {
        sessionRef,
        command,
        category,
        reason: "client_abort",
        dispatched: false,
      });
      return Promise.reject(cancelledError());
    }

    const effectiveTimeoutMs = options?.timeoutMs !== undefined
      ? Math.min(defaultTimeoutMs, options.timeoutMs)
      : defaultTimeoutMs;
    if (!Number.isFinite(effectiveTimeoutMs) || effectiveTimeoutMs <= 0) {
      emitDiagnostic(this.#diagnostics, "dap.timeout", {
        sessionRef,
        command,
        category,
        timeoutMs: 0,
        elapsedMs: 0,
        dispatched: false,
      });
      return Promise.reject(dapQueueTimeoutError());
    }

    // Run synchronous isolation / termination gate with zero await gap before
    // invoking session.customRequest so concurrent transitions cannot race in.
    try {
      options?.beforeDispatch?.();
    } catch (error) {
      return Promise.reject(error);
    }

    const startedAt = this.#now();
    let rawPromise: Promise<unknown>;
    try {
      rawPromise = Promise.resolve(session.customRequest(command, body));
    } catch (error) {
      return Promise.reject(this.#wrapCustomRequestFailure(command, error));
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let resolveLateSettled: ((outcome: "resolved" | "rejected") => void) | undefined;

      const createLateSettledPromise = (): Promise<"resolved" | "rejected"> =>
        new Promise<"resolved" | "rejected">((done) => {
          resolveLateSettled = done;
        });

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onClientAbort);
        sessionSignal?.removeEventListener("abort", onSessionAbort);
      };

      const onSessionAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        emitDiagnostic(this.#diagnostics, "dap.cancelled", {
          sessionRef,
          command,
          category,
          reason: "session_terminated",
          dispatched: true,
          elapsedMs: Math.max(0, this.#now() - startedAt),
        });
        reject(notAttachedError());
      };

      const onClientAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        const lateSettled = createLateSettledPromise();
        options?.onOrphaned?.(Object.freeze({
          command,
          category,
          reason: "cancelled",
          settled: lateSettled,
        }));
        emitDiagnostic(this.#diagnostics, "dap.cancelled", {
          sessionRef,
          command,
          category,
          reason: "client_abort",
          dispatched: true,
          elapsedMs: Math.max(0, this.#now() - startedAt),
        });
        reject(
          category === "read"
            ? cancelledError()
            : uncertainMutationCancelledError(),
        );
      };

      const onTimeout = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        const lateSettled = createLateSettledPromise();
        options?.onOrphaned?.(Object.freeze({
          command,
          category,
          reason: "timeout",
          settled: lateSettled,
        }));
        emitDiagnostic(this.#diagnostics, "dap.timeout", {
          sessionRef,
          command,
          category,
          timeoutMs: effectiveTimeoutMs,
          dispatched: true,
          elapsedMs: Math.max(0, this.#now() - startedAt),
        });
        reject(
          category === "read"
            ? dapReadTimeoutError()
            : dapMutationTimeoutError(),
        );
      };

      // Always attach both resolution and rejection handlers to rawPromise so
      // late rejections after timeout/cancellation never surface as unhandled.
      rawPromise.then(
        (value) => {
          if (settled) {
            emitDiagnostic(this.#diagnostics, "dap.late_settled", {
              sessionRef,
              command,
              category,
              outcome: "resolved",
              elapsedMs: Math.max(0, this.#now() - startedAt),
            });
            resolveLateSettled?.("resolved");
            return;
          }
          settled = true;
          cleanup();
          try {
            resolve(parse(value));
          } catch (error) {
            emitDiagnostic(this.#diagnostics, "dap.failure", {
              command,
              stage: "parse_response",
              responseType: describeValueType(value),
              ...summarizeErrorForDiagnostics(error),
            });
            reject(Object.freeze(dapFailureError()));
          }
        },
        (error: unknown) => {
          if (settled) {
            emitDiagnostic(this.#diagnostics, "dap.late_settled", {
              sessionRef,
              command,
              category,
              outcome: "rejected",
              elapsedMs: Math.max(0, this.#now() - startedAt),
            });
            resolveLateSettled?.("rejected");
            return;
          }
          settled = true;
          cleanup();
          reject(this.#wrapCustomRequestFailure(command, error));
        },
      );

      if (sessionSignal !== undefined) {
        if (sessionSignal.aborted) {
          onSessionAbort();
          return;
        }
        sessionSignal.addEventListener("abort", onSessionAbort, { once: true });
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          onClientAbort();
          return;
        }
        signal.addEventListener("abort", onClientAbort, { once: true });
      }
      timer = setTimeout(onTimeout, effectiveTimeoutMs);
    });
  }

  #wrapCustomRequestFailure(command: string, error: unknown): unknown {
    emitDiagnostic(this.#diagnostics, "dap.failure", {
      command,
      stage: "custom_request",
      ...summarizeErrorForDiagnostics(error, {
        includeMessage: command !== "evaluate",
      }),
    });
    const failure = Object.freeze(dapFailureError());
    if (isAdapterThreadUnavailableRejection(command, error)) {
      THREAD_UNAVAILABLE_DAP_ERRORS.add(failure);
    }
    return failure;
  }
}

function positiveTimeoutOrDefault(
  value: number | undefined,
  fallback: number,
): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

function parseThreads(value: unknown): readonly DapThread[] {
  const input = record(value);
  const threads = array(input.threads);
  return Object.freeze(threads.map((entry) => {
    const thread = record(entry);
    return Object.freeze({
      id: positiveHandle(thread.id),
      name: nonEmptyString(thread.name),
    });
  }));
}

function parseStackTrace(value: unknown): DapStackTrace {
  const input = record(value);
  const stackFrames = Object.freeze(array(input.stackFrames).map((entry) => {
    const frame = record(entry);
    const result: {
      id: number;
      name: string;
      line: number;
      column: number;
      source?: DapSource;
    } = {
      id: positiveHandle(frame.id),
      name: nonEmptyString(frame.name),
      line: nonNegativeInteger(frame.line),
      column: nonNegativeInteger(frame.column),
    };
    if (frame.source !== undefined) {
      const source = record(frame.source);
      const parsed: { name?: string; path?: string } = {};
      if (source.name !== undefined) {
        parsed.name = nonEmptyString(source.name);
      }
      if (source.path !== undefined) {
        parsed.path = nonEmptyString(source.path);
      }
      result.source = Object.freeze(parsed);
    }
    return Object.freeze(result);
  }));
  const result: { stackFrames: readonly DapStackFrame[]; totalFrames?: number } = {
    stackFrames,
  };
  if (input.totalFrames !== undefined) {
    result.totalFrames = nonNegativeInteger(input.totalFrames);
  }
  return Object.freeze(result);
}

function parseScopes(value: unknown): readonly DapScope[] {
  const input = record(value);
  return Object.freeze(array(input.scopes).map((entry) => {
    const scope = record(entry);
    if (typeof scope.expensive !== "boolean") {
      throw new TypeError("invalid scope");
    }
    return Object.freeze({
      name: nonEmptyString(scope.name),
      variablesReference: positiveHandle(scope.variablesReference),
      expensive: scope.expensive,
    });
  }));
}

function parseVariables(value: unknown): readonly DapVariable[] {
  const input = record(value);
  return Object.freeze(array(input.variables).map((entry) => {
    const variable = record(entry);
    const result: {
      name: string;
      value: string;
      type?: string;
      variablesReference: number;
    } = {
      name: nonEmptyString(variable.name),
      value: requiredString(variable.value),
      variablesReference: childHandle(variable.variablesReference),
    };
    if (variable.type !== undefined) {
      result.type = requiredString(variable.type);
    }
    return Object.freeze(result);
  }));
}

function parseEvaluation(value: unknown): DapEvaluation {
  const input = record(value);
  const result: {
    result: string;
    type?: string;
    variablesReference: number;
  } = {
    result: requiredString(input.result),
    variablesReference: childHandle(input.variablesReference),
  };
  if (input.type !== undefined) {
    result.type = requiredString(input.type);
  }
  return Object.freeze(result);
}

function parseControlResponse(value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  const input = record(value);
  if (
    input.allThreadsContinued !== undefined &&
    typeof input.allThreadsContinued !== "boolean"
  ) {
    throw new TypeError("invalid control response");
  }
}

function parseEmptyOrObjectResponse(value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  record(value);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("invalid DAP response");
  }
  return value as Record<string, unknown>;
}

function array(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError("invalid DAP response array");
  }
  return value;
}

function positiveHandle(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError("invalid DAP handle");
  }
  return value as number;
}

function childHandle(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError("invalid DAP child handle");
  }
  return value as number;
}

function boundedPositiveInteger(value: unknown, maximum: number): number {
  const result = positiveHandle(value);
  if (result > maximum) {
    throw new TypeError("invalid bounded DAP integer");
  }
  return result;
}

function nonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError("invalid DAP integer");
  }
  return value as number;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("invalid DAP string");
  }
  return value;
}

function nonEmptyString(value: unknown): string {
  const result = requiredString(value);
  if (result.length === 0) {
    throw new TypeError("invalid empty DAP string");
  }
  return result;
}

function boundedExpression(value: unknown): string {
  const expression = nonEmptyString(value);
  if (expression.length > 4_096) {
    throw new TypeError("invalid expression length");
  }
  return expression;
}

const CONTROL_THREAD_LOOKUP_COMMANDS = new Set([
  "pause",
  "continue",
  "stepIn",
  "next",
  "stepOut",
]);

function isAdapterThreadUnavailableRejection(
  command: string,
  error: unknown,
): boolean {
  if (!CONTROL_THREAD_LOOKUP_COMMANDS.has(command)) {
    return false;
  }
  const message = extractErrorMessage(error);
  if (message === undefined) {
    return false;
  }
  return /\bthread is no longer available\b/i.test(message);
}

function extractErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error && typeof error.message === "string") {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return undefined;
}
