import { cancelledError, dapQueueTimeoutError } from "../tools/errors.js";
import { emitDiagnostic, type DiagnosticSink } from "./diagnostics.js";

type CommandOperation<T> = () => T | PromiseLike<T>;

export interface QueueEnqueueOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onTimeout?: () => unknown;
  readonly onCancel?: () => unknown;
}

interface QueuedCommand {
  readonly mode: "read" | "write";
  readonly operation: CommandOperation<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason?: unknown) => void;
  cleanupWait: () => void;
}

interface SessionQueueState {
  readonly pending: QueuedCommand[];
  activeReaders: number;
  activeWriter: boolean;
}

/** A fair reader/writer scheduler shared by every MCP client of a session. */
export class SessionCommandQueue {
  readonly #sessions = new Map<string, SessionQueueState>();
  readonly #diagnostics: DiagnosticSink | undefined;

  public constructor(diagnostics?: DiagnosticSink) {
    this.#diagnostics = diagnostics;
  }

  public get activeSessionCount(): number {
    return this.#sessions.size;
  }

  public read<T>(
    sessionId: string,
    operation: CommandOperation<T>,
    options?: QueueEnqueueOptions,
  ): Promise<T> {
    return this.#enqueue(sessionId, "read", operation, options);
  }

  public write<T>(
    sessionId: string,
    operation: CommandOperation<T>,
    options?: QueueEnqueueOptions,
  ): Promise<T> {
    return this.#enqueue(sessionId, "write", operation, options);
  }

  #enqueue<T>(
    sessionId: string,
    mode: "read" | "write",
    operation: CommandOperation<T>,
    options?: QueueEnqueueOptions,
  ): Promise<T> {
    if (options?.signal?.aborted === true) {
      return Promise.reject(options.onCancel?.() ?? cancelledError());
    }
    if (
      options?.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      return Promise.reject(options.onTimeout?.() ?? dapQueueTimeoutError());
    }

    let state = this.#sessions.get(sessionId);
    if (state === undefined) {
      state = { pending: [], activeReaders: 0, activeWriter: false };
      this.#sessions.set(sessionId, state);
    }

    const activeState = state;
    let entry!: QueuedCommand;
    const promise = new Promise<T>((resolve, reject) => {
      entry = {
        mode,
        operation,
        resolve: (value: unknown) => resolve(value as T),
        reject,
        cleanupWait: () => undefined,
      };
      activeState.pending.push(entry);
    });

    this.#drain(sessionId, activeState);

    // Only arm queue-wait abort/timeout watchers if the entry remained queued
    // behind another active operation. Once started, the operation itself owns
    // signal and deadline handling.
    if (activeState.pending.includes(entry)) {
      this.#armPendingWaitWatchers(sessionId, activeState, entry, options);
    }

    return promise;
  }

  #armPendingWaitWatchers(
    sessionId: string,
    state: SessionQueueState,
    entry: QueuedCommand,
    options?: QueueEnqueueOptions,
  ): void {
    const signal = options?.signal;
    const timeoutMs = options?.timeoutMs;
    if (signal === undefined && timeoutMs === undefined) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (!this.#evictPending(sessionId, state, entry)) {
        return;
      }
      emitDiagnostic(this.#diagnostics, "queue.wait_cancelled", {
        mode: entry.mode,
        pendingCount: state.pending.length,
      });
      entry.reject(options?.onCancel?.() ?? cancelledError());
    };
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    entry.cleanupWait = cleanup;

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (!this.#evictPending(sessionId, state, entry)) {
          return;
        }
        emitDiagnostic(this.#diagnostics, "queue.wait_timed_out", {
          mode: entry.mode,
          timeoutMs,
          pendingCount: state.pending.length,
        });
        entry.reject(options?.onTimeout?.() ?? dapQueueTimeoutError());
      }, timeoutMs);
    }
  }

  #evictPending(
    sessionId: string,
    state: SessionQueueState,
    entry: QueuedCommand,
  ): boolean {
    const index = state.pending.indexOf(entry);
    if (index === -1) {
      return false;
    }
    state.pending.splice(index, 1);
    entry.cleanupWait();
    entry.cleanupWait = () => undefined;
    this.#drain(sessionId, state);
    return true;
  }

  #drain(sessionId: string, state: SessionQueueState): void {
    if (state.activeWriter) {
      return;
    }

    if (state.activeReaders > 0) {
      while (state.pending[0]?.mode === "read") {
        this.#startRead(sessionId, state, state.pending.shift()!);
      }
      return;
    }

    const next = state.pending[0];
    if (next === undefined) {
      if (this.#sessions.get(sessionId) === state) {
        this.#sessions.delete(sessionId);
      }
      return;
    }

    if (next.mode === "write") {
      state.pending.shift();
      this.#startWrite(sessionId, state, next);
      return;
    }

    while (state.pending[0]?.mode === "read") {
      this.#startRead(sessionId, state, state.pending.shift()!);
    }
  }

  #startRead(
    sessionId: string,
    state: SessionQueueState,
    command: QueuedCommand,
  ): void {
    command.cleanupWait();
    command.cleanupWait = () => undefined;
    state.activeReaders += 1;
    this.#run(command, () => {
      state.activeReaders -= 1;
      this.#drain(sessionId, state);
    });
  }

  #startWrite(
    sessionId: string,
    state: SessionQueueState,
    command: QueuedCommand,
  ): void {
    command.cleanupWait();
    command.cleanupWait = () => undefined;
    state.activeWriter = true;
    this.#run(command, () => {
      state.activeWriter = false;
      this.#drain(sessionId, state);
    });
  }

  #run(command: QueuedCommand, complete: () => void): void {
    void Promise.resolve()
      .then(command.operation)
      .then(
        (value) => {
          complete();
          command.resolve(value);
        },
        (error: unknown) => {
          complete();
          command.reject(error);
        },
      );
  }
}
