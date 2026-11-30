import { z } from "zod";

export const TOOL_ERROR_CODES = [
  "BRIDGE_UNAVAILABLE",
  "AMBIGUOUS_BRIDGE",
  "INCOMPATIBLE_DEBUGGER_API",
  "WORKSPACE_NOT_ALLOWED",
  "WORKSPACE_UNTRUSTED",
  "NO_TARGET",
  "AMBIGUOUS_TARGET",
  "TARGET_EXPIRED",
  "ATTACH_FAILED",
  "SESSION_UNTRACKED",
  "NOT_ATTACHED",
  "NOT_STOPPED",
  "STALE_REFERENCE",
  "RELOADING",
  "SIDE_EFFECTS_NOT_ALLOWED",
  "DAP_FAILURE",
  "TIMEOUT",
  "CANCELLED",
  "RESULT_TOO_LARGE",
] as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export interface StructuredToolError {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly currentState: string;
  readonly action: string;
}

export const TOOL_ERROR_CODE_SCHEMA = z.enum(TOOL_ERROR_CODES);

export const STRUCTURED_TOOL_ERROR_SCHEMA: z.ZodType<StructuredToolError> = z.strictObject({
  code: TOOL_ERROR_CODE_SCHEMA,
  message: z.string(),
  retryable: z.boolean(),
  currentState: z.string(),
  action: z.string(),
});

export function bridgeUnavailableError(): StructuredToolError {
  return {
    code: "BRIDGE_UNAVAILABLE",
    message: "The debugger bridge is unavailable.",
    retryable: true,
    currentState: "disconnected",
    action: "Reconnect to the debugger bridge and retry the request.",
  };
}

export function ambiguousBridgeError(): StructuredToolError {
  return Object.freeze({
    code: "AMBIGUOUS_BRIDGE",
    message: "More than one live debugger bridge matches this workspace.",
    retryable: false,
    currentState: "multiple_bridges",
    action: "Close the extra VS Code window and retry the request.",
  });
}

export function cancelledError(): StructuredToolError {
  return Object.freeze({
    code: "CANCELLED",
    message: "The debugger request was cancelled.",
    retryable: true,
    currentState: "unchanged",
    action: "Retry the request if it is still needed.",
  });
}

export function uncertainMutationCancelledError(): StructuredToolError {
  return Object.freeze({
    code: "CANCELLED",
    message: "The debugger request was cancelled after it was sent to the adapter, so its execution outcome is uncertain.",
    retryable: false,
    currentState: "uncertain_after_cancel",
    action: "Check debugger status and disconnect with terminateSession: true before retrying instead of repeating the operation automatically.",
  });
}

export function dapReadTimeoutError(): StructuredToolError {
  return Object.freeze({
    code: "TIMEOUT",
    message: "The debugger read request timed out while waiting for the debug adapter.",
    retryable: true,
    currentState: "adapter_unresponsive",
    action: "Wait briefly and check debugger status before retrying, or disconnect with terminateSession: true if the adapter remains unresponsive.",
  });
}

export function dapMutationTimeoutError(): StructuredToolError {
  return Object.freeze({
    code: "TIMEOUT",
    message: "The debugger state-changing request timed out after it was sent to the adapter, so its execution outcome is uncertain.",
    retryable: false,
    currentState: "uncertain_after_timeout",
    action: "Do not automatically retry; check debugger status and disconnect with terminateSession: true before starting a new session.",
  });
}

export function dapQueueTimeoutError(): StructuredToolError {
  return Object.freeze({
    code: "TIMEOUT",
    message: "The debugger request timed out before it could be sent to the debug adapter.",
    retryable: true,
    currentState: "queue_timeout",
    action: "Check debugger status before retrying the request.",
  });
}

export function sessionReadInFlightError(): StructuredToolError {
  return Object.freeze({
    code: "TIMEOUT",
    message: "The debug adapter still has an unanswered read request in flight for this session.",
    retryable: true,
    currentState: "adapter_unresponsive",
    action: "Wait for the in-flight request to settle or disconnect with terminateSession: true to reset the session.",
  });
}

export function sessionMutationUncertainError(): StructuredToolError {
  return Object.freeze({
    code: "DAP_FAILURE",
    message: "This debug session is isolated because an earlier state-changing request timed out or was cancelled after dispatch.",
    retryable: false,
    currentState: "uncertain_after_timeout",
    action: "Disconnect this session with terminateSession: true and start a new session before issuing further debugger commands.",
  });
}

export function sessionTerminatingError(): StructuredToolError {
  return Object.freeze({
    code: "DAP_FAILURE",
    message: "This debug session is currently terminating.",
    retryable: true,
    currentState: "terminating",
    action: "Wait for the in-progress session termination to complete before issuing further commands.",
  });
}

export function stopDebuggingTimeoutError(): StructuredToolError {
  return Object.freeze({
    code: "TIMEOUT",
    message: "The session disconnect request timed out before VS Code confirmed termination.",
    retryable: true,
    currentState: "terminating_unconfirmed",
    action: "Do not assume the session terminated; check debugger status or stop the session in VS Code.",
  });
}

export function stopDebuggingCancelledError(): StructuredToolError {
  return Object.freeze({
    code: "CANCELLED",
    message: "The session disconnect request was cancelled after termination was requested, so termination is not confirmed.",
    retryable: false,
    currentState: "terminating_unconfirmed",
    action: "Check debugger status before retrying instead of assuming the session terminated.",
  });
}

export type SessionIsolationKind =
  | "read_in_flight"
  | "mutation_uncertain"
  | "terminating";

export function isolatedExistingSessionError(
  kind: SessionIsolationKind,
): StructuredToolError {
  if (kind === "read_in_flight") {
    return Object.freeze({
      code: "TIMEOUT",
      message: "A matching debug session already exists, but it is isolated because an adapter read request is still in flight.",
      retryable: true,
      currentState: "adapter_unresponsive",
      action: "Wait for the in-flight read to settle or explicitly disconnect the existing session with terminateSession: true before starting again.",
    });
  }
  if (kind === "terminating") {
    return Object.freeze({
      code: "DAP_FAILURE",
      message: "A matching debug session is currently terminating.",
      retryable: true,
      currentState: "terminating",
      action: "Wait for the existing session to finish terminating before starting again.",
    });
  }
  return Object.freeze({
    code: "DAP_FAILURE",
    message: "A matching debug session already exists, but it is isolated after an uncertain state-changing request.",
    retryable: false,
    currentState: "uncertain_after_timeout",
    action: "Explicitly disconnect the isolated session with terminateSession: true before starting a new session.",
  });
}

export function dapFailureError(): StructuredToolError {
  return {
    code: "DAP_FAILURE",
    message: "The debugger request failed.",
    retryable: false,
    currentState: "unknown",
    action: "Check debugger status before retrying the request.",
  };
}

export function stepThreadUnavailableError(): StructuredToolError {
  return Object.freeze({
    code: "DAP_FAILURE",
    message: "Cannot step because the stopped thread is no longer available.",
    retryable: false,
    currentState: "stopped",
    action: "Inspect debugger status and threads, or continue execution instead of stepping.",
  });
}

export function resultTooLargeError(): StructuredToolError {
  return {
    code: "RESULT_TOO_LARGE",
    message: "The debugger result exceeded the bridge response limit.",
    retryable: false,
    currentState: "unchanged",
    action: "Request a smaller debugger collection when the tool supports a count limit.",
  };
}

export function workspaceUntrustedError(): StructuredToolError {
  return Object.freeze({
    code: "WORKSPACE_UNTRUSTED",
    message: "Trust this workspace before controlling the debugger.",
    retryable: false,
    currentState: "not-attached",
    action: "Use Workspace: Manage Workspace Trust, then retry.",
  });
}

export function workspaceNotAllowedError(): StructuredToolError {
  return Object.freeze({
    code: "WORKSPACE_NOT_ALLOWED",
    message: "The requested debugger resource is outside the current workspace.",
    retryable: false,
    currentState: "workspace_not_allowed",
    action: "Use a source file from the current trusted workspace.",
  });
}

export function targetWorkspaceNotAllowedError(): StructuredToolError {
  return Object.freeze({
    code: "WORKSPACE_NOT_ALLOWED",
    message: "The selected debugger target is outside the current workspace.",
    retryable: false,
    currentState: "workspace_not_allowed",
    action: "List debugger targets again from the current trusted workspace.",
  });
}

export function noTargetError(): StructuredToolError {
  return Object.freeze({
    code: "NO_TARGET",
    message: "No matching Unity debugger target is available.",
    retryable: true,
    currentState: "target_unavailable",
    action: "List debugger targets again and retry with a returned target reference.",
  });
}

export function ambiguousTargetError(): StructuredToolError {
  return Object.freeze({
    code: "AMBIGUOUS_TARGET",
    message: "More than one matching Unity debugger session is attached.",
    retryable: false,
    currentState: "multiple_sessions",
    action: "Disconnect an extra session and retry the attach request.",
  });
}

export function attachFailedError(): StructuredToolError {
  return Object.freeze({
    code: "ATTACH_FAILED",
    message: "The debugger attach request did not create a tracked session.",
    retryable: true,
    currentState: "not_attached",
    action: "Check debugger status, list targets again, and retry the attach request.",
  });
}

export function staleReferenceError(): StructuredToolError {
  return Object.freeze({
    code: "STALE_REFERENCE",
    message: "The debugger reference is stale or invalid.",
    retryable: false,
    currentState: "reference_invalid",
    action: "Request fresh debugger data and retry with its opaque reference.",
  });
}

export function notStoppedError(): StructuredToolError {
  return Object.freeze({
    code: "NOT_STOPPED",
    message: "The debugger session is not stopped at an inspectable generation.",
    retryable: true,
    currentState: "not_stopped",
    action: "Wait for a stopped event, then request fresh debugger data.",
  });
}

export function reloadingError(): StructuredToolError {
  return Object.freeze({
    code: "RELOADING",
    message: "The Unity domain is reloading.",
    retryable: true,
    currentState: "reloading",
    action: "Wait for reload completion before retrying the request.",
  });
}

export function sideEffectsNotAllowedError(): StructuredToolError {
  return Object.freeze({
    code: "SIDE_EFFECTS_NOT_ALLOWED",
    message: "Explicit evaluation requires side-effect consent.",
    retryable: false,
    currentState: "unchanged",
    action: "Set allowSideEffects to literal true only if target execution is intended.",
  });
}

export function notAttachedError(): StructuredToolError {
  return Object.freeze({
    code: "NOT_ATTACHED",
    message: "No matching Unity debugger session is attached.",
    retryable: true,
    currentState: "detached",
    action: "Attach to a debugger target and retry the request.",
  });
}

export function sessionWorkspaceNotAllowedError(): StructuredToolError {
  return Object.freeze({
    code: "WORKSPACE_NOT_ALLOWED",
    message: "The selected debugger session is outside the current workspace.",
    retryable: false,
    currentState: "workspace_not_allowed",
    action: "List debugger sessions again from the current trusted workspace.",
  });
}

export function configurationWorkspaceNotAllowedError(): StructuredToolError {
  return Object.freeze({
    code: "WORKSPACE_NOT_ALLOWED",
    message: "The requested debugger configuration is outside the current workspace.",
    retryable: false,
    currentState: "workspace_not_allowed",
    action: "List debugger configurations again from the current trusted workspace.",
  });
}

export function ambiguousSessionError(): StructuredToolError {
  return Object.freeze({
    code: "AMBIGUOUS_TARGET",
    message: "More than one Unity debugger session is available.",
    retryable: false,
    currentState: "multiple_sessions",
    action: "List debugger sessions and retry with the opaque session reference for the intended session.",
  });
}

export function ambiguousConfigurationError(): StructuredToolError {
  return Object.freeze({
    code: "AMBIGUOUS_TARGET",
    message: "The debugger configuration name is ambiguous.",
    retryable: false,
    currentState: "unchanged",
    action: "Choose a name that is unique in one workspace and is not also a compound configuration.",
  });
}

export function configurationNotFoundError(): StructuredToolError {
  return Object.freeze({
    code: "NO_TARGET",
    message: "No matching Unity debugger launch configuration is available.",
    retryable: true,
    currentState: "target_unavailable",
    action: "List debugger configurations again and retry with a returned name.",
  });
}

export function configurationStartFailedError(): StructuredToolError {
  return Object.freeze({
    code: "ATTACH_FAILED",
    message: "The debug configuration did not start a tracked session.",
    retryable: true,
    currentState: "not_attached",
    action: "Check the Debug Console and launch configuration, then retry.",
  });
}

export function configurationStartInProgressError(): StructuredToolError {
  return Object.freeze({
    code: "ATTACH_FAILED",
    message: "A debug session for this configuration is already starting.",
    retryable: true,
    currentState: "starting",
    action: "Wait for the in-progress debug session to finish starting or stop it before retrying.",
  });
}

export function unverifiedExistingSessionError(): StructuredToolError {
  return Object.freeze({
    code: "AMBIGUOUS_TARGET",
    message: "A Unity debugger session for this configuration already exists, but its target endpoint cannot be verified.",
    retryable: false,
    currentState: "existing_session",
    action: "List debugger sessions and select the existing session explicitly, or stop it before starting again.",
  });
}

export type SessionTrackingTimeoutReason = "no_session" | "starting" | "mismatch";

export function sessionTrackingTimeoutError(
  reason: SessionTrackingTimeoutReason = "no_session",
): StructuredToolError {
  if (reason === "starting") {
    return Object.freeze({
      code: "TIMEOUT",
      message: "The debug configuration started a tracked session, but it did not finish attaching before the timeout.",
      retryable: true,
      currentState: "starting",
      action: "Check the Debug Console and debugger status, then retry or select the session explicitly.",
    });
  }
  if (reason === "mismatch") {
    return Object.freeze({
      code: "TIMEOUT",
      message: "The debug configuration started, but no new tracked session matched the requested configuration before the timeout.",
      retryable: true,
      currentState: "unknown",
      action: "Check the Debug Console and debugger status, then retry or select the session explicitly.",
    });
  }
  return Object.freeze({
    code: "TIMEOUT",
    message: "The debug configuration started, but no matching tracked session was registered before the timeout.",
    retryable: true,
    currentState: "unknown",
    action: "Check the Debug Console and debugger status, then retry or select the session explicitly.",
  });
}

export function launchConfigurationError(): StructuredToolError {
  return Object.freeze({
    code: "DAP_FAILURE",
    message: "The workspace launch configuration could not be read.",
    retryable: false,
    currentState: "unchanged",
    action: "Check .vscode/launch.json in the current trusted workspace and retry.",
  });
}

export function sanitizedToolError(error: unknown): StructuredToolError {
  try {
    const parsed = STRUCTURED_TOOL_ERROR_SCHEMA.safeParse(error);
    if (parsed.success) {
      return Object.freeze(parsed.data);
    }
  } catch {
    // Fall through to one generic error without touching the original again.
  }
  return Object.freeze(dapFailureError());
}
