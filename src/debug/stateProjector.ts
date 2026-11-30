export type DebugPhase =
  | "starting"
  | "running"
  | "stopped"
  | "reloading"
  | "terminated";

export interface DebugSessionState {
  readonly phase: DebugPhase;
  readonly stopGeneration: number;
  readonly eventSequence: number;
  readonly reason?: string;
  readonly threadId?: number;
}

export interface EventSequenceCursor {
  readonly current: number;
  next(): number;
}

export class EventSequencer implements EventSequenceCursor {
  #current = 0;

  public get current(): number {
    return this.#current;
  }

  public next(): number {
    this.#current += 1;
    return this.#current;
  }
}

export type NormalizedStateEventKind =
  | "stopped"
  | "continued"
  | "reload-started"
  | "reload-completed"
  | "terminated";

/**
 * A normalized state event whose sequence has already been allocated.
 * Event consumers must append this sequence as-is instead of calling next().
 */
export interface ProjectedStateEvent {
  readonly sequence: number;
  readonly kind: NormalizedStateEventKind;
  readonly state: DebugSessionState;
}

const RELOAD_DETECTED_PREFIX = "Domain Reload detected; waiting for assemblies.";
const RELOAD_COMPLETE_PREFIX = "Domain Reload complete;";
const MAX_PENDING_RESUME_REQUESTS = 64;
const RESUME_COMMANDS = new Set(["continue", "next", "stepIn", "stepOut"]);

interface PendingResumeRequest {
  readonly command: string;
  readonly stopGeneration: number | undefined;
  readonly threadId: number | undefined;
}

export class StateProjector {
  readonly #sequencer: EventSequenceCursor;
  readonly #pendingResumeRequests = new Map<number, PendingResumeRequest>();
  #state: DebugSessionState;

  public constructor(sequencer: EventSequenceCursor = new EventSequencer()) {
    this.#sequencer = sequencer;
    this.#state = frozenState("starting", 0, sequencer.current);
  }

  public snapshot(): DebugSessionState {
    if (this.#state.eventSequence !== this.#sequencer.current) {
      this.#state = frozenState(
        this.#state.phase,
        this.#state.stopGeneration,
        this.#sequencer.current,
        this.#state.reason,
        this.#state.threadId,
      );
    }
    return this.#state;
  }

  public observeClientMessage(message: unknown): void {
    if (this.#state.phase === "terminated") {
      return;
    }
    try {
      this.#observeClientMessage(message);
    } catch {
      // Ignore malformed client-side DAP messages.
    }
  }

  public acceptAdapterMessage(message: unknown): ProjectedStateEvent | undefined {
    if (this.#state.phase === "terminated") {
      return undefined;
    }
    try {
      return this.#acceptAdapterMessage(message);
    } catch {
      return undefined;
    }
  }

  #observeClientMessage(message: unknown): void {
    if (!isRecord(message) || message.type !== "request") {
      return;
    }
    const command = message.command;
    const seq = message.seq;
    if (
      typeof command !== "string" ||
      !RESUME_COMMANDS.has(command) ||
      !Number.isSafeInteger(seq)
    ) {
      return;
    }
    const args = isRecord(message.arguments) ? message.arguments : undefined;
    const threadId = args !== undefined && Number.isSafeInteger(args.threadId)
      ? (args.threadId as number)
      : undefined;
    const requestSeq = seq as number;
    this.#pendingResumeRequests.delete(requestSeq);
    if (this.#pendingResumeRequests.size >= MAX_PENDING_RESUME_REQUESTS) {
      const oldest = this.#pendingResumeRequests.keys().next().value;
      if (oldest !== undefined) {
        this.#pendingResumeRequests.delete(oldest);
      }
    }
    this.#pendingResumeRequests.set(
      requestSeq,
      Object.freeze({
        command,
        stopGeneration: this.#state.phase === "stopped"
          ? this.#state.stopGeneration
          : undefined,
        threadId,
      }),
    );
  }

  #acceptAdapterMessage(message: unknown): ProjectedStateEvent | undefined {
    if (!isRecord(message)) {
      return undefined;
    }

    const type = message.type;
    if (type === "response") {
      if (
        this.#state.phase === "starting" &&
        message.command === "attach" &&
        message.success === true
      ) {
        this.#state = frozenState(
          "running",
          this.#state.stopGeneration,
          this.#sequencer.current,
        );
        return undefined;
      }
      if (typeof message.command === "string" && RESUME_COMMANDS.has(message.command)) {
        return this.#acceptResumeResponse(message.command, message);
      }
      return undefined;
    }

    const event = message.event;
    if (type !== "event" || typeof event !== "string") {
      return undefined;
    }
    const body = message.body;

    switch (event) {
      case "stopped":
        return this.#acceptStopped(body);
      case "thread":
        this.#acceptThread(body);
        return undefined;
      case "continued":
        if (this.#state.phase === "stopped" && validOptionalBody(body)) {
          return this.#transition(
            "continued",
            "running",
            this.#state.stopGeneration + 1,
          );
        }
        return undefined;
      case "terminated":
        if (validOptionalBody(body)) {
          this.#pendingResumeRequests.clear();
          const invalidatesLiveGeneration =
            this.#state.phase === "stopped" || this.#state.phase === "reloading";
          return this.#transition(
            "terminated",
            "terminated",
            this.#state.stopGeneration + (invalidatesLiveGeneration ? 1 : 0),
          );
        }
        return undefined;
      case "output":
        return this.#acceptOutput(body);
      default:
        return undefined;
    }
  }

  #acceptResumeResponse(
    command: string,
    message: Record<string, unknown>,
  ): ProjectedStateEvent | undefined {
    const requestSeq = message.request_seq;
    if (!Number.isSafeInteger(requestSeq)) {
      return undefined;
    }
    const seq = requestSeq as number;
    const pending = this.#pendingResumeRequests.get(seq);
    this.#pendingResumeRequests.delete(seq);
    if (
      message.success !== true ||
      pending === undefined ||
      pending.command !== command ||
      this.#state.phase !== "stopped" ||
      pending.stopGeneration !== this.#state.stopGeneration
    ) {
      return undefined;
    }
    const body = message.body;
    if (!validOptionalResponseBody(body)) {
      return undefined;
    }
    if (command === "continue" && isRecord(body)) {
      if (
        body.allThreadsContinued !== undefined &&
        typeof body.allThreadsContinued !== "boolean"
      ) {
        return undefined;
      }
      if (
        body.allThreadsContinued === false &&
        pending.threadId !== undefined &&
        this.#state.threadId !== undefined &&
        pending.threadId !== this.#state.threadId
      ) {
        return undefined;
      }
    }
    return this.#transition(
      "continued",
      "running",
      this.#state.stopGeneration + 1,
    );
  }

  #acceptStopped(body: unknown): ProjectedStateEvent | undefined {
    if (
      (this.#state.phase !== "starting" &&
        this.#state.phase !== "running" &&
        this.#state.phase !== "stopped") ||
      !isRecord(body)
    ) {
      return undefined;
    }
    const reason = body.reason;
    const threadId = body.threadId;
    if (!isNonEmptyString(reason)) {
      return undefined;
    }
    if (threadId !== undefined && !Number.isSafeInteger(threadId)) {
      return undefined;
    }

    return this.#transition(
      "stopped",
      "stopped",
      this.#state.stopGeneration + 1,
      reason,
      threadId as number | undefined,
    );
  }

  #acceptThread(body: unknown): void {
    if (!isRecord(body) || body.reason !== "exited") {
      return;
    }
    const threadId = body.threadId;
    if (!Number.isSafeInteger(threadId)) {
      return;
    }
    if (this.#state.phase === "stopped" && this.#state.threadId === threadId) {
      this.#state = frozenState(
        this.#state.phase,
        this.#state.stopGeneration,
        this.#state.eventSequence,
        this.#state.reason,
      );
    }
  }

  #acceptOutput(body: unknown): ProjectedStateEvent | undefined {
    if (
      (this.#state.phase !== "running" && this.#state.phase !== "reloading") ||
      !isRecord(body)
    ) {
      return undefined;
    }
    const category = body.category;
    const output = body.output;
    if (category !== "console" || typeof output !== "string") {
      return undefined;
    }
    if (
      this.#state.phase === "running" &&
      output.startsWith(RELOAD_DETECTED_PREFIX)
    ) {
      return this.#transition(
        "reload-started",
        "reloading",
        this.#state.stopGeneration,
      );
    }
    if (
      this.#state.phase === "reloading" &&
      output.startsWith(RELOAD_COMPLETE_PREFIX)
    ) {
      return this.#transition(
        "reload-completed",
        "running",
        this.#state.stopGeneration + 1,
      );
    }
    return undefined;
  }

  #transition(
    kind: NormalizedStateEventKind,
    phase: DebugPhase,
    stopGeneration: number,
    reason?: string,
    threadId?: number,
  ): ProjectedStateEvent {
    const sequence = this.#sequencer.next();
    this.#state = frozenState(
      phase,
      stopGeneration,
      sequence,
      reason,
      threadId,
    );
    return Object.freeze({ sequence, kind, state: this.#state });
  }
}

function frozenState(
  phase: DebugPhase,
  stopGeneration: number,
  eventSequence: number,
  reason?: string,
  threadId?: number,
): DebugSessionState {
  const state: {
    phase: DebugPhase;
    stopGeneration: number;
    eventSequence: number;
    reason?: string;
    threadId?: number;
  } = { phase, stopGeneration, eventSequence };
  if (reason !== undefined) {
    state.reason = reason;
  }
  if (threadId !== undefined) {
    state.threadId = threadId;
  }
  return Object.freeze(state);
}

function validOptionalBody(body: unknown): boolean {
  return body === undefined || isRecord(body);
}

function validOptionalResponseBody(body: unknown): boolean {
  return body === undefined || body === null || isRecord(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
