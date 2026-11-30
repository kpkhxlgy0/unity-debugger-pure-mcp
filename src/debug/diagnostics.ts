import type * as vscode from "vscode";

export type DiagnosticScalar = string | number | boolean;
export type DiagnosticFields = Readonly<Record<string, DiagnosticScalar | undefined>>;
export type DiagnosticSink = (event: string, details?: DiagnosticFields) => void;

const MAX_DIAGNOSTIC_VALUE_LENGTH = 160;
const CONTROL_CHARS = /[\x00-\x1f\x7f]+/g;
const WINDOWS_DRIVE_PATH = /\b[A-Za-z]:\\[^\s"'`,;)}\]]+/g;
const UNC_OR_PIPE_PATH = /\\\\[^\s"'`,;)}\]]+/g;
const POSIX_HOME_PATH = /\/(?:Users|home|var|tmp|etc)\/[^\s"'`,;)}\]]+/g;

export function emitDiagnostic(
  sink: DiagnosticSink | undefined,
  event: string,
  details?: DiagnosticFields,
): void {
  if (sink === undefined) {
    return;
  }
  try {
    sink(event, details);
  } catch {
    // Diagnostic sinks must never interfere with debugger operations.
  }
}

export function formatDiagnosticLine(
  event: string,
  details?: DiagnosticFields,
  timestamp = new Date().toISOString(),
): string {
  const parts = [`[${sanitizeDiagnosticText(timestamp)}]`, sanitizeDiagnosticText(event)];
  if (details !== undefined) {
    for (const [key, value] of Object.entries(details)) {
      if (value === undefined) {
        continue;
      }
      const safeKey = sanitizeDiagnosticText(key);
      if (safeKey.length === 0) {
        continue;
      }
      if (typeof value === "string") {
        const safeValue = sanitizeDiagnosticText(value);
        const encoded = /[\s="]/.test(safeValue) || safeValue.length === 0
          ? JSON.stringify(safeValue)
          : safeValue;
        parts.push(`${safeKey}=${encoded}`);
      } else {
        parts.push(`${safeKey}=${String(value)}`);
      }
    }
  }
  return parts.join(" ");
}

export function sanitizeDiagnosticText(value: string): string {
  const redacted = value
    .replace(CONTROL_CHARS, " ")
    .replace(UNC_OR_PIPE_PATH, "<path>")
    .replace(WINDOWS_DRIVE_PATH, "<path>")
    .replace(POSIX_HOME_PATH, "<path>")
    .replace(/\s+/g, " ")
    .trim();
  if (redacted.length <= MAX_DIAGNOSTIC_VALUE_LENGTH) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_DIAGNOSTIC_VALUE_LENGTH - 1)}…`;
}

export function describeValueType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

export function summarizeErrorForDiagnostics(
  error: unknown,
  options: { readonly includeMessage?: boolean } = {},
): DiagnosticFields {
  const includeMessage = options.includeMessage ?? true;
  try {
    if (error instanceof Error) {
      const errorCode = extractErrorCode(error);
      const isZod = error.name === "ZodError";
      const detail = includeMessage && !isZod && error.message.length > 0
        ? sanitizeDiagnosticText(error.message)
        : undefined;
      return Object.freeze({
        errorName: sanitizeDiagnosticText(error.name || "Error"),
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(detail === undefined ? {} : { detail }),
      });
    }
    if (typeof error === "object" && error !== null && !Array.isArray(error)) {
      const record = error as Record<string, unknown>;
      const name = typeof record.name === "string" && record.name.length > 0
        ? sanitizeDiagnosticText(record.name)
        : "ObjectError";
      const errorCode = extractErrorCode(record);
      const detail = includeMessage &&
        name !== "ZodError" &&
        typeof record.message === "string" &&
        record.message.length > 0
        ? sanitizeDiagnosticText(record.message)
        : undefined;
      return Object.freeze({
        errorName: name,
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(detail === undefined ? {} : { detail }),
      });
    }
    return Object.freeze({
      errorName: describeValueType(error),
    });
  } catch {
    return Object.freeze({ errorName: "UnreadableError" });
  }
}

export function sessionConfigurationSummary(
  session: vscode.DebugSession,
): DiagnosticFields {
  try {
    const hasWorkspaceFolder =
      typeof session.workspaceFolder?.uri?.fsPath === "string" &&
      session.workspaceFolder.uri.fsPath.length > 0;
    const rawConfig: unknown = session.configuration;
    const config =
      typeof rawConfig === "object" && rawConfig !== null && !Array.isArray(rawConfig)
        ? (rawConfig as Record<string, unknown>)
        : undefined;
    if (config === undefined) {
      return Object.freeze({
        hasWorkspaceFolder,
        hasConfiguration: false,
        configHasType: false,
        configHasName: false,
        configHasRequest: false,
        configHasEndPoint: false,
      });
    }
    return Object.freeze({
      hasWorkspaceFolder,
      hasConfiguration: true,
      configHasType: typeof config.type === "string" && config.type.length > 0,
      configHasName: typeof config.name === "string" && config.name.length > 0,
      configHasRequest: typeof config.request === "string" && config.request.length > 0,
      configHasEndPoint: typeof config.endPoint === "string" && config.endPoint.trim().length > 0,
    });
  } catch {
    return Object.freeze({
      hasWorkspaceFolder: false,
      hasConfiguration: false,
      configHasType: false,
      configHasName: false,
      configHasRequest: false,
      configHasEndPoint: false,
    });
  }
}

function extractErrorCode(value: object): string | number | undefined {
  if (!("code" in value)) {
    return undefined;
  }
  const code = (value as { readonly code?: unknown }).code;
  if (typeof code === "string" && code.length > 0) {
    return sanitizeDiagnosticText(code);
  }
  if (typeof code === "number" && Number.isFinite(code)) {
    return code;
  }
  return undefined;
}
