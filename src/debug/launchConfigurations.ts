import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";

import { parse, type ParseError } from "jsonc-parser";

import { launchConfigurationError } from "../tools/errors.js";
import { MAX_CONFIGURATION_NAME_LENGTH } from "../tools/schemas.js";

export const MAX_LAUNCH_JSON_BYTES = 256 * 1024;
const DEBUG_TYPE = "unity-debugger-pure";

export interface LaunchConfigurationSource {
  read(workspaceRoot: string): Promise<string | undefined>;
}

export interface UnityLaunchConfiguration {
  readonly workspaceRoot: string;
  readonly name: string;
  readonly request: "attach" | "launch";
  readonly explicitEndPoint: boolean;
  readonly endPoint?: string;
  readonly compoundName: boolean;
}

export async function readWorkspaceLaunchText(
  workspaceRoot: string,
): Promise<string | undefined> {
  if (typeof workspaceRoot !== "string" || !path.isAbsolute(workspaceRoot)) {
    throw new Error("Launch configuration workspace is invalid.");
  }
  const root = path.resolve(workspaceRoot);
  const vscodeDirectory = path.join(root, ".vscode");
  const launchPath = path.join(vscodeDirectory, "launch.json");
  const relative = path.relative(root, launchPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Launch configuration path escaped the workspace.");
  }

  let directoryStatus;
  try {
    directoryStatus = await fs.lstat(vscodeDirectory);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
  if (directoryStatus.isSymbolicLink() || !directoryStatus.isDirectory()) {
    throw new Error("Launch configuration directory is not a workspace directory.");
  }

  let fileStatus;
  try {
    fileStatus = await fs.lstat(launchPath);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
  if (fileStatus.isSymbolicLink() || !fileStatus.isFile()) {
    throw new Error("Launch configuration file is not a regular file.");
  }
  if (fileStatus.size > MAX_LAUNCH_JSON_BYTES) {
    throw new Error("Launch configuration file is too large.");
  }

  const handle = await fs.open(launchPath, fsConstants.O_RDONLY);
  try {
    const status = await handle.stat();
    if (!status.isFile() || status.size > MAX_LAUNCH_JSON_BYTES) {
      throw new Error("Launch configuration file is too large.");
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength > MAX_LAUNCH_JSON_BYTES) {
      throw new Error("Launch configuration file is too large.");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("Launch configuration file is not valid UTF-8.");
    }
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } finally {
    await handle.close();
  }
}

export function parseUnityLaunchConfigurations(
  text: string,
  workspaceRoot: string,
): readonly UnityLaunchConfiguration[] {
  const errors: ParseError[] = [];
  let value: unknown;
  try {
    value = parse(text, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    });
  } catch {
    throw launchConfigurationError();
  }
  if (errors.length > 0 || !isRecord(value)) {
    throw launchConfigurationError();
  }
  if (value.compounds !== undefined && !Array.isArray(value.compounds)) {
    throw launchConfigurationError();
  }
  const configurations = value.configurations;
  if (configurations === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(configurations)) {
    throw launchConfigurationError();
  }

  const compounds = compoundNames(value.compounds);
  const result: UnityLaunchConfiguration[] = [];
  for (const entry of configurations) {
    const configuration = supportedConfiguration(entry, workspaceRoot, compounds);
    if (configuration !== undefined) {
      result.push(configuration);
    }
  }
  return Object.freeze(result);
}

function supportedConfiguration(
  entry: unknown,
  workspaceRoot: string,
  compounds: ReadonlySet<string>,
): UnityLaunchConfiguration | undefined {
  if (!isRecord(entry) || entry.type !== DEBUG_TYPE) {
    return undefined;
  }
  const name = entry.name;
  const request = entry.request;
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > MAX_CONFIGURATION_NAME_LENGTH ||
    (request !== "attach" && request !== "launch")
  ) {
    return undefined;
  }
  const endPoint = explicitEndpoint(entry.endPoint);
  return Object.freeze({
    workspaceRoot,
    name,
    request,
    explicitEndPoint: endPoint !== undefined,
    ...(endPoint === undefined ? {} : { endPoint }),
    compoundName: compounds.has(name),
  });
}

function compoundNames(value: unknown): ReadonlySet<string> {
  const names = new Set<string>();
  if (!Array.isArray(value)) {
    return names;
  }
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.length === 0) {
      continue;
    }
    names.add(entry.name);
  }
  return names;
}

function explicitEndpoint(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT";
}
