import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";

import { SessionCommandQueue } from "../../src/debug/commandQueue.js";
import { DapGateway } from "../../src/debug/dapGateway.js";
import {
  formatDiagnosticLine,
  type DiagnosticFields,
} from "../../src/debug/diagnostics.js";
import { SessionRegistry } from "../../src/debug/sessionRegistry.js";
import type { DebugSessionState } from "../../src/debug/stateProjector.js";
import type { PublicEditorTarget } from "../../src/dependencyAdapter.js";
import { ToolDispatcher } from "../../src/tools/toolDispatcher.js";

const firstRoot = "H:\\workspace\\MyGame";
const secondRoot = "H:\\workspace\\OtherGame";
const endpoint = "203.0.113.10:4242";
const otherEndpoint = "203.0.113.11:4243";
const configurationName = "Attach to game";

const firstTarget: PublicEditorTarget = Object.freeze({
  targetId: "target-1",
  processId: 4312,
  projectName: "MyGame",
  workspaceRoot: firstRoot,
  projectVersion: "2022.3.50f1",
  source: "advertisement",
});

function configuration(options: {
  readonly name?: string;
  readonly request?: "attach" | "launch";
  readonly endPoint?: string;
} = {}): Record<string, unknown> {
  return {
    type: "unity-debugger-pure",
    name: options.name ?? configurationName,
    request: options.request ?? "attach",
    ...(options.endPoint === undefined ? {} : { endPoint: options.endPoint }),
  };
}

function debugSession(options: {
  readonly id: string;
  readonly workspaceRoot?: string | null;
  readonly name?: string;
  readonly configuration?: Record<string, unknown>;
  readonly customRequest?: (command: string, args?: unknown) => PromiseLike<unknown>;
}): vscode.DebugSession {
  const workspaceRoot = options.workspaceRoot === undefined
    ? firstRoot
    : options.workspaceRoot;
  return {
    id: options.id,
    type: "unity-debugger-pure",
    name: options.name ?? configurationName,
    ...(workspaceRoot === null ? {} : {
      workspaceFolder: {
        index: 0,
        name: path.win32.basename(workspaceRoot),
        uri: { fsPath: workspaceRoot },
      },
    }),
    configuration: options.configuration ?? {},
    customRequest: options.customRequest ?? vi.fn(async () => ({})),
    getDebugProtocolBreakpoint: vi.fn(),
  } as unknown as vscode.DebugSession;
}

function state(phase: DebugSessionState["phase"] = "stopped"): DebugSessionState {
  return Object.freeze({ phase, stopGeneration: 2, eventSequence: 4 });
}

function launchDocument(entries: readonly Record<string, unknown>[], compounds: readonly Record<string, unknown>[] = []): string {
  return JSON.stringify({
    version: "0.2.0",
    configurations: entries,
    compounds,
  });
}

function endpointLaunch(name = configurationName, target = endpoint): string {
  return launchDocument([configuration({ name, endPoint: target })]);
}

interface HarnessOptions {
  readonly trusted?: boolean;
  readonly roots?: readonly string[];
  readonly sessionTrackTimeoutMs?: number;
  readonly onDiagnostic?: (event: string, details?: DiagnosticFields) => void;
  readonly dap?: DapGateway;
  readonly stopDebugging?: (session: vscode.DebugSession) => PromiseLike<void>;
}

function harness(options: HarnessOptions = {}) {
  let trusted = options.trusted ?? true;
  let currentRoots = options.roots ?? [firstRoot, secondRoot];
  let entropy = 1;
  const sessions = new SessionRegistry(() => Buffer.alloc(16, entropy++));
  const states = new Map<string, DebugSessionState>();
  const launchFiles = new Map<string, string>();
  const readLaunchConfiguration = vi.fn(async (workspaceRoot: string) =>
    launchFiles.get(workspaceRoot)
  );
  const discoverTargets = vi.fn(async () => [firstTarget]);
  const startAttach = vi.fn(async (targetId: string) => {
    const session = debugSession({ id: `started-${targetId}` });
    sessions.register(session, true);
    states.set(session.id, state("starting"));
    return { sessionId: session.id, targetId };
  });
  const startDebugging = vi.fn(async (
    _workspaceRoot: string,
    _configurationName: string,
  ) => false);
  const stopDebugging = vi.fn(options.stopDebugging ?? (async () => undefined));
  const dispatcher = new ToolDispatcher({
    dependency: { discoverTargets, startAttach },
    sessions,
    queue: new SessionCommandQueue(options.onDiagnostic),
    breakpoints: { list: () => [], add: () => ({ breakpointRef: "breakpoint-1" }), remove: () => undefined },
    workspace: {
      isTrusted: () => trusted,
      roots: () => currentRoots,
    },
    debug: { stopDebugging, startDebugging },
    stateForSession: (session) => states.get(session.id),
    dap: options.dap,
    launchConfigurations: { read: readLaunchConfiguration },
    sessionTrackTimeoutMs: options.sessionTrackTimeoutMs ?? 5_000,
    diagnostics: options.onDiagnostic,
  });

  function track(session: vscode.DebugSession, tracked = true) {
    const selection = sessions.register(session, tracked)!;
    states.set(session.id, states.get(session.id) ?? state());
    dispatcher.onSessionStateChanged(selection.sessionRef);
    return selection;
  }

  return {
    dispatcher,
    sessions,
    states,
    launchFiles,
    readLaunchConfiguration,
    discoverTargets,
    startAttach,
    startDebugging,
    stopDebugging,
    track,
    setTrusted(value: boolean) {
      trusted = value;
    },
  };
}

describe("existing debugger sessions", () => {
  it("keeps the detached status when no tracked session exists", async () => {
    const { dispatcher, track } = harness();
    track(debugSession({ id: "untracked" }), false);

    await expect(dispatcher.call("unity_debug_status", {})).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
    await expect(dispatcher.call("unity_debug_threads", {})).rejects.toMatchObject({
      code: "NOT_ATTACHED",
    });
  });

  it("auto-selects the only tracked session and keeps that explicit selection", async () => {
    const { dispatcher, track } = harness();
    const selected = track(debugSession({ id: "f5-session", name: "Attach to game" }));

    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: selected.sessionRef, tracked: true },
      state: "stopped",
    });
    const later = track(debugSession({ id: "second-session", name: "Other" }));

    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: selected.sessionRef },
    });
    expect(later.sessionRef).not.toBe(selected.sessionRef);
    await expect(dispatcher.call("unity_debug_disconnect", {}, "client-1")).resolves.toEqual({
      sessionRef: selected.sessionRef,
      terminated: false,
    });
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: null,
      state: "not-attached",
    });
  });

  it("does not choose one session when several tracked sessions exist", async () => {
    const customRequest = vi.fn(async () => {
      throw new Error("private debugger call");
    });
    const { dispatcher, track } = harness();
    const first = track(debugSession({ id: "session-a", customRequest }));
    const second = track(debugSession({ id: "session-b", customRequest }));

    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
    await expect(dispatcher.call("unity_debug_threads", {}, "client-1")).rejects.toMatchObject({
      code: "AMBIGUOUS_TARGET",
    });
    expect(customRequest).not.toHaveBeenCalled();
    await expect(dispatcher.call("unity_debug_status", {
      sessionRef: second.sessionRef,
    }, "client-1")).resolves.toMatchObject({
      session: { sessionRef: second.sessionRef },
    });
    expect(first.tracked).toBe(true);
  });

  it("lists workspace sessions and selects one without changing execution", async () => {
    const { dispatcher, track, startDebugging, stopDebugging } = harness();
    const visible = track(debugSession({
      id: "raw-vscode-session-id",
      name: "Attach to game",
    }));
    track(debugSession({ id: "untracked-raw-id", name: "Starting" }), false);
    const other = track(debugSession({ id: "other-raw-id", name: "Other game" }));
    const outside = track(debugSession({
      id: "outside-raw-id",
      workspaceRoot: "C:\\private\\Other",
      name: "Outside",
    }));
    track(debugSession({
      id: "folderless-raw-id",
      workspaceRoot: null,
      name: "Folderless",
    }));

    const listed = await dispatcher.call("unity_debug_list_sessions", {}, "client-1");

    expect(listed).toEqual({
      sessions: [
        {
          sessionRef: visible.sessionRef,
          tracked: true,
          name: "Attach to game",
          workspaceRoot: firstRoot,
          state: "stopped",
        },
        {
          sessionRef: expect.any(String),
          tracked: false,
          name: "Starting",
          workspaceRoot: firstRoot,
          state: "stopped",
        },
        {
          sessionRef: other.sessionRef,
          tracked: true,
          name: "Other game",
          workspaceRoot: firstRoot,
          state: "stopped",
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain("raw-vscode-session-id");
    expect(JSON.stringify(listed)).not.toContain("outside-raw-id");
    expect(JSON.stringify(listed)).not.toContain("C:\\\\private");
    await expect(dispatcher.call("unity_debug_select_session", {
      sessionRef: outside.sessionRef,
    }, "client-2")).rejects.toMatchObject({ code: "WORKSPACE_NOT_ALLOWED" });
    await expect(dispatcher.call("unity_debug_select_session", {
      sessionRef: "missing-session",
    }, "client-2")).rejects.toMatchObject({ code: "NOT_ATTACHED" });
    const untrackedRef = (listed as { sessions: Array<{ sessionRef: string; tracked: boolean }> })
      .sessions[1]!.sessionRef;
    await expect(dispatcher.call("unity_debug_select_session", {
      sessionRef: untrackedRef,
    }, "client-2")).rejects.toMatchObject({ code: "SESSION_UNTRACKED" });

    await expect(dispatcher.call("unity_debug_select_session", {
      sessionRef: visible.sessionRef,
    }, "client-2")).resolves.toMatchObject({
      session: { sessionRef: visible.sessionRef, tracked: true },
      state: "stopped",
    });
    expect(startDebugging).not.toHaveBeenCalled();
    expect(stopDebugging).not.toHaveBeenCalled();
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: null,
    });
    await expect(dispatcher.call("unity_debug_status", {}, "client-2")).resolves.toMatchObject({
      session: { sessionRef: visible.sessionRef },
    });
  });

  it("auto-selects a replacement after the released session is gone", async () => {
    const { dispatcher, sessions, track } = harness();
    const original = debugSession({ id: "original" });
    const selected = track(original);
    await dispatcher.call("unity_debug_status", {}, "client-1");
    await dispatcher.call("unity_debug_disconnect", {}, "client-1");
    const replacement = track(debugSession({ id: "replacement", name: "Replacement" }));

    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: null,
    });
    sessions.remove(original);
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: replacement.sessionRef, tracked: true },
    });
    expect(selected.sessionRef).not.toBe(replacement.sessionRef);
  });
});

describe("launch configuration tools", () => {
  it("lists supported configurations without revealing endpoint text or unrelated entries", async () => {
    const secret = "SECRET_NODE_PASSWORD";
    const { dispatcher, launchFiles, readLaunchConfiguration } = harness();
    launchFiles.set(firstRoot, `{
      // comment
      "configurations": [
        {
          "name": "${configurationName}",
          "type": "unity-debugger-pure",
          "request": "attach",
          "endPoint": "${endpoint}",
        },
        {
          "name": "Launch game",
          "type": "unity-debugger-pure",
          "request": "launch",
        },
        { "name": "Node", "type": "node", "request": "launch", "password": "${secret}" },
        { "name": "Custom", "type": "unity-debugger-pure", "request": "custom" }
      ],
      "compounds": [
        { "name": "Both", "configurations": ["${configurationName}", "Launch game"] }
      ]
    }`);
    launchFiles.set(secondRoot, endpointLaunch(configurationName, otherEndpoint));

    const listed = await dispatcher.call("unity_debug_list_configurations", {});

    expect(listed).toEqual({
      configurations: [
        {
          workspaceRoot: firstRoot,
          name: configurationName,
          request: "attach",
          explicitEndPoint: true,
        },
        {
          workspaceRoot: firstRoot,
          name: "Launch game",
          request: "launch",
          explicitEndPoint: false,
        },
        {
          workspaceRoot: secondRoot,
          name: configurationName,
          request: "attach",
          explicitEndPoint: true,
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain(endpoint);
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(listed)).not.toContain("Both");
    expect(readLaunchConfiguration.mock.calls.map(([root]) => root)).toEqual([
      firstRoot,
      secondRoot,
    ]);
  });

  it("does not read launch configurations or start debugging when the workspace is untrusted", async () => {
    const { dispatcher, readLaunchConfiguration, startDebugging } = harness({ trusted: false });

    await expect(dispatcher.call("unity_debug_list_configurations", {})).rejects.toMatchObject({
      code: "WORKSPACE_UNTRUSTED",
    });
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    })).rejects.toMatchObject({ code: "WORKSPACE_UNTRUSTED" });
    expect(readLaunchConfiguration).not.toHaveBeenCalled();
    expect(startDebugging).not.toHaveBeenCalled();
  });

  it("hides launch file contents when the document cannot be read", async () => {
    const { dispatcher, launchFiles } = harness({ roots: [firstRoot] });
    launchFiles.set(firstRoot, `{ "secret": "SECRET_LAUNCH_TEXT"`);

    const error = await dispatcher.call("unity_debug_list_configurations", {}).catch((value) => value);

    expect(error).toMatchObject({
      code: "DAP_FAILURE",
      message: "The workspace launch configuration could not be read.",
    });
    expect(JSON.stringify(error)).not.toContain("SECRET_LAUNCH_TEXT");
  });

  it("starts one named configuration through VS Code and selects the tracked session", async () => {
    const { dispatcher, launchFiles, sessions, startDebugging, track } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 20,
    });
    launchFiles.set(firstRoot, endpointLaunch());
    startDebugging.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      track(debugSession({
        id: "started-session",
        name: configurationName,
        configuration: configuration({ endPoint: endpoint }),
      }));
      return true;
    });

    const started = await dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1") as { session: { sessionRef: string }; reused: boolean };

    expect(startDebugging).toHaveBeenCalledTimes(1);
    expect(startDebugging.mock.calls[0]).toEqual([firstRoot, configurationName]);
    expect(started.reused).toBe(false);
    expect(sessions.findBySessionId("started-session")?.sessionRef).toBe(started.session.sessionRef);
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: started.session.sessionRef, tracked: true },
    });
  });

  it("waits for delayed tracker registration and times out without selecting a session", async () => {
    const { dispatcher, launchFiles, sessions, states, startDebugging, track } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 300,
    });
    launchFiles.set(firstRoot, endpointLaunch());
    const session = debugSession({
      id: "delayed-session",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
    });
    let releaseStart: (() => void) | undefined;
    startDebugging.mockImplementation(async () => {
      sessions.register(session, false);
      await new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      return true;
    });
    const pending = dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1");
    await vi.waitFor(() => expect(releaseStart).toEqual(expect.any(Function)));
    releaseStart!();
    await new Promise((resolve) => setImmediate(resolve));
    const selection = sessions.register(session, true)!;
    states.set(session.id, state("running"));
    dispatcher.onSessionStateChanged(selection.sessionRef);

    await expect(pending).resolves.toMatchObject({
      reused: false,
      session: { sessionRef: selection.sessionRef, tracked: true },
    });

    startDebugging.mockResolvedValue(true);
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: "Missing",
    }, "client-2")).rejects.toMatchObject({ code: "NO_TARGET" });
    launchFiles.set(firstRoot, endpointLaunch("Fresh"));
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: "Fresh",
    }, "client-2")).rejects.toMatchObject({ code: "TIMEOUT" });
    track(debugSession({ id: "second-existing", name: "Other" }));
    await expect(dispatcher.call("unity_debug_status", {}, "client-2")).resolves.toMatchObject({
      session: null,
    });
  });

  it("does not start when more than one tracked session has the same explicit endpoint", async () => {
    const { dispatcher, launchFiles, startDebugging, track } = harness({ roots: [firstRoot] });
    launchFiles.set(firstRoot, endpointLaunch());
    track(debugSession({
      id: "matching-a",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
    }));
    track(debugSession({
      id: "matching-b",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
    }));

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
    expect(startDebugging).not.toHaveBeenCalled();
  });

  it("reuses one certain session and starts a new session when identity is not certain", async () => {
    const certain = harness({ roots: [firstRoot] });
    certain.launchFiles.set(firstRoot, endpointLaunch());
    const existing = certain.track(debugSession({
      id: "certain-session",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
    }));
    certain.track(debugSession({
      id: "untracked-same-endpoint",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
    }), false);

    await expect(certain.dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).resolves.toMatchObject({
      reused: true,
      session: { sessionRef: existing.sessionRef, tracked: true },
    });
    expect(certain.startDebugging).not.toHaveBeenCalled();

    const discovered = harness({ roots: [firstRoot] });
    discovered.launchFiles.set(firstRoot, launchDocument([configuration()]));
    const oldSession = discovered.track(debugSession({
      id: "same-name-no-endpoint",
      name: configurationName,
      configuration: configuration(),
    }));
    discovered.startDebugging.mockImplementation(async () => {
      discovered.track(debugSession({
        id: "newly-started",
        name: configurationName,
        configuration: configuration(),
      }));
      return true;
    });

    const started = await discovered.dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1") as { session: { sessionRef: string }; reused: boolean };

    expect(discovered.startDebugging).toHaveBeenCalledWith(firstRoot, configurationName);
    expect(started.reused).toBe(false);
    expect(started.session.sessionRef).not.toBe(oldSession.sessionRef);
  });

  it("does not reuse a same-workspace session whose endpoint differs", async () => {
    const { dispatcher, launchFiles, startDebugging, track } = harness({ roots: [firstRoot] });
    launchFiles.set(firstRoot, endpointLaunch());
    const existing = track(debugSession({
      id: "other-endpoint",
      name: configurationName,
      configuration: configuration({ endPoint: otherEndpoint }),
    }));
    startDebugging.mockImplementation(async () => {
      track(debugSession({
        id: "endpoint-match",
        name: configurationName,
        configuration: configuration({ endPoint: endpoint }),
      }));
      return true;
    });

    const started = await dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1") as { session: { sessionRef: string }; reused: boolean };

    expect(started.reused).toBe(false);
    expect(started.session.sessionRef).not.toBe(existing.sessionRef);
    expect(startDebugging).toHaveBeenCalledOnce();
  });

  it("requires a workspace root when the same name exists in more than one workspace", async () => {
    const { dispatcher, launchFiles, startDebugging, track } = harness();
    launchFiles.set(firstRoot, endpointLaunch());
    launchFiles.set(secondRoot, endpointLaunch());
    startDebugging.mockImplementation(async (workspaceRoot: string) => {
      track(debugSession({
        id: `started-${workspaceRoot}`,
        workspaceRoot,
        name: configurationName,
        configuration: configuration({ endPoint: endpoint }),
      }));
      return true;
    });

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    })).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
    expect(startDebugging).not.toHaveBeenCalled();
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
      workspaceRoot: "C:\\secret\\workspace",
    })).rejects.toMatchObject({ code: "WORKSPACE_NOT_ALLOWED" });
    expect(startDebugging).not.toHaveBeenCalled();

    const started = await dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
      workspaceRoot: secondRoot,
    }) as { reused: boolean };

    expect(started.reused).toBe(false);
    expect(startDebugging).toHaveBeenCalledWith(secondRoot, configurationName);
  });

  it("does not start a compound name or a duplicated configuration name", async () => {
    const { dispatcher, launchFiles, startDebugging } = harness({ roots: [firstRoot] });
    launchFiles.set(firstRoot, launchDocument([
      configuration({ name: "Compound shadow", endPoint: endpoint }),
      configuration({ name: configurationName, endPoint: endpoint }),
      configuration({ name: configurationName, endPoint: otherEndpoint }),
    ], [
      { name: "Compound shadow", configurations: [configurationName] },
    ]));

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: "Compound shadow",
    })).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    })).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
    expect(startDebugging).not.toHaveBeenCalled();
  });

  it("reports a failed or cancelled configuration start without selecting a session", async () => {
    const { dispatcher, launchFiles, startDebugging } = harness({ roots: [firstRoot] });
    launchFiles.set(firstRoot, endpointLaunch());
    startDebugging.mockResolvedValue(false);

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({ code: "ATTACH_FAILED" });
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: null,
    });

    const controller = new AbortController();
    let releaseStart: ((value: boolean) => void) | undefined;
    startDebugging.mockImplementation(() => new Promise<boolean>((resolve) => {
      releaseStart = resolve;
    }));
    const pending = dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1", controller.signal);
    await vi.waitFor(() => expect(releaseStart).toEqual(expect.any(Function)));
    controller.abort();
    releaseStart!(true);

    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: null,
    });
  });

  it("serializes configuration startup behind an in-flight target attach", async () => {
    let finishAttach: ((value: { sessionId: string; targetId: string }) => void) | undefined;
    const { dispatcher, launchFiles, sessions, startAttach, startDebugging, track } = harness({
      roots: [firstRoot],
    });
    launchFiles.set(firstRoot, endpointLaunch());
    startAttach.mockImplementation(() => new Promise((resolve) => {
      finishAttach = resolve;
    }));
    startDebugging.mockImplementation(async () => {
      track(debugSession({
        id: "after-attach",
        name: configurationName,
        configuration: configuration({ endPoint: endpoint }),
      }));
      return true;
    });
    await dispatcher.call("unity_debug_list_targets", {}, "client-1");
    const attaching = dispatcher.call("unity_debug_attach", {
      targetId: firstTarget.targetId,
    }, "client-1");
    const starting = dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-2");
    await vi.waitFor(() => expect(startAttach).toHaveBeenCalledOnce());
    await new Promise((resolve) => setImmediate(resolve));
    expect(startDebugging).not.toHaveBeenCalled();
    const attached = debugSession({ id: "attached-session" });
    sessions.register(attached, true);
    finishAttach?.({ sessionId: attached.id, targetId: firstTarget.targetId });

    await expect(attaching).resolves.toMatchObject({ reused: false });
    await expect(starting).resolves.toMatchObject({ reused: false });
    expect(startDebugging).toHaveBeenCalledOnce();
  });

  it("keeps discovered target attach independent of launch configuration startup", async () => {
    const { dispatcher, startAttach, startDebugging } = harness({ roots: [firstRoot] });
    await dispatcher.call("unity_debug_list_targets", {}, "client-1");

    await expect(dispatcher.call("unity_debug_attach", {
      targetId: firstTarget.targetId,
    }, "client-1")).resolves.toMatchObject({
      reused: false,
      session: { tracked: true },
    });

    expect(startAttach).toHaveBeenCalledWith(firstTarget.targetId);
    expect(startDebugging).not.toHaveBeenCalled();
  });

  it("emits sanitized start and timeout diagnostics with candidate mismatch reasons", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    const { dispatcher, launchFiles, startDebugging, track } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 25,
      onDiagnostic: (event, details) => events.push({ event, details }),
    });
    launchFiles.set(firstRoot, endpointLaunch());
    const rawId = "raw-vscode-id-must-not-leak";
    startDebugging.mockImplementation(async () => {
      track(debugSession({
        id: rawId,
        name: configurationName,
        configuration: {
          type: "unity-debugger-pure",
          name: configurationName,
          request: "attach",
          endPoint: otherEndpoint,
          secretToken: "SUPER_SECRET_TOKEN",
        },
      }));
      return true;
    });

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      message: expect.stringContaining("matched the requested configuration"),
    });

    expect(events.map((entry) => entry.event)).toEqual([
      "start_configuration.begin",
      "start_configuration.returned",
      "start_configuration.candidate",
      "start_configuration.timeout",
      "start_configuration.timeout_candidate",
      "start_configuration.queue_released",
    ]);
    expect(events[0]?.details).toMatchObject({
      request: "attach",
      explicitEndPoint: true,
      knownSessionCount: 0,
      timeoutMs: 25,
    });
    expect(events[1]?.details).toMatchObject({
      started: true,
      liveSessionCount: 1,
    });
    expect(events[2]?.details).toMatchObject({
      tracked: true,
      knownBeforeStart: false,
      mismatch: "endpoint_mismatch",
      sessionNameMatches: true,
      hasWorkspaceFolder: true,
      hasConfiguration: true,
      configHasType: true,
      configHasName: true,
      configHasRequest: true,
      configHasEndPoint: true,
    });
    expect(events[3]?.details).toMatchObject({
      timeoutMs: 25,
      liveSessionCount: 1,
      newSessionCount: 1,
    });
    expect(events[4]?.details).toMatchObject({
      tracked: true,
      mismatch: "endpoint_mismatch",
      configHasEndPoint: true,
    });

    const formatted = events.map((entry) =>
      formatDiagnosticLine(entry.event, entry.details, "2026-12-01T00:00:00.000Z")
    ).join("\n");
    expect(formatted).not.toContain(rawId);
    expect(formatted).not.toContain(endpoint);
    expect(formatted).not.toContain(otherEndpoint);
    expect(formatted).not.toContain("SUPER_SECRET_TOKEN");
    expect(formatted).not.toContain(firstRoot);
  });

  it("matches a newly started running session when DebugSession.configuration omits endPoint", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    const { dispatcher, launchFiles, sessions, states, startDebugging } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 200,
      onDiagnostic: (event, details) => events.push({ event, details }),
    });
    launchFiles.set(firstRoot, endpointLaunch());

    const startedSession = debugSession({
      id: "new-no-endpoint-running",
      name: configurationName,
      configuration: {
        type: "unity-debugger-pure",
        name: configurationName,
        request: "attach",
      },
    });
    let expectedRef = "";
    startDebugging.mockImplementationOnce(async () => {
      expectedRef = sessions.register(startedSession, true)!.sessionRef;
      states.set(startedSession.id, state("starting"));
      dispatcher.onSessionStateChanged(expectedRef);
      queueMicrotask(() => {
        states.set(startedSession.id, state("running"));
        dispatcher.onSessionStateChanged(expectedRef);
      });
      return true;
    });

    const startedResult = await dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1");
    expect(startedResult).toMatchObject({
      reused: false,
      state: "running",
      session: { sessionRef: expectedRef, tracked: true },
    });
    expect(events.some((entry) =>
      entry.event === "start_configuration.matched" &&
      entry.details?.sessionRef === expectedRef &&
      entry.details?.matchMode === "new_session_without_endpoint"
    )).toBe(true);
  });

  it("does not treat a newly started starting session with omitted endPoint as attached", async () => {
    const { dispatcher, launchFiles, sessions, states, startDebugging } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 30,
    });
    launchFiles.set(firstRoot, endpointLaunch());
    const stuckSession = debugSession({
      id: "stuck-no-endpoint-starting",
      name: configurationName,
      configuration: {
        type: "unity-debugger-pure",
        name: configurationName,
        request: "attach",
      },
    });
    startDebugging.mockImplementationOnce(async () => {
      const selection = sessions.register(stuckSession, true)!;
      states.set(stuckSession.id, state("starting"));
      dispatcher.onSessionStateChanged(selection.sessionRef);
      return true;
    });

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      currentState: "starting",
      message: expect.stringContaining("did not finish attaching"),
    });
  });

  it("rejects newly started sessions when workspace, name, type, or request mismatches even if endPoint is omitted", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly expectedMismatch: string;
      readonly sessionFactory: () => vscode.DebugSession;
    }> = [
      {
        label: "workspace",
        expectedMismatch: "workspace_root_mismatch",
        sessionFactory: () => debugSession({
          id: "mismatch-workspace",
          name: configurationName,
          workspaceRoot: secondRoot,
          configuration: {
            type: "unity-debugger-pure",
            name: configurationName,
            request: "attach",
          },
        }),
      },
      {
        label: "name",
        expectedMismatch: "name_mismatch",
        sessionFactory: () => debugSession({
          id: "mismatch-name",
          name: "Other Config",
          configuration: {
            type: "unity-debugger-pure",
            name: "Other Config",
            request: "attach",
          },
        }),
      },
      {
        label: "type",
        expectedMismatch: "type_mismatch",
        sessionFactory: () => debugSession({
          id: "mismatch-type",
          name: configurationName,
          configuration: {
            type: "coreclr",
            name: configurationName,
            request: "attach",
          },
        }),
      },
      {
        label: "request",
        expectedMismatch: "request_mismatch",
        sessionFactory: () => debugSession({
          id: "mismatch-request",
          name: configurationName,
          configuration: {
            type: "unity-debugger-pure",
            name: configurationName,
            request: "launch",
          },
        }),
      },
    ];

    for (const testCase of cases) {
      const events: Array<{ event: string; details?: DiagnosticFields }> = [];
      const { dispatcher, launchFiles, states, startDebugging, track } = harness({
        roots: [firstRoot, secondRoot],
        sessionTrackTimeoutMs: 25,
        onDiagnostic: (event, details) => events.push({ event, details }),
      });
      launchFiles.set(firstRoot, endpointLaunch());
      startDebugging.mockImplementationOnce(async () => {
        const session = testCase.sessionFactory();
        const selection = track(session);
        states.set(session.id, state("running"));
        dispatcher.onSessionStateChanged(selection.sessionRef);
        return true;
      });

      await expect(
        dispatcher.call("unity_debug_start_configuration", {
          name: configurationName,
          workspaceRoot: firstRoot,
        }, "client-1"),
        testCase.label,
      ).rejects.toMatchObject({
        code: "TIMEOUT",
        message: expect.stringContaining("matched the requested configuration"),
      });
      expect(events.some((entry) =>
        entry.event === "start_configuration.timeout_candidate" &&
        entry.details?.mismatch === testCase.expectedMismatch
      ), testCase.label).toBe(true);
    }
  });

  it("never mistakes a pre-existing session for a newly started configuration result", async () => {
    const { dispatcher, launchFiles, states, startDebugging, track } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 25,
    });
    launchFiles.set(firstRoot, launchDocument([
      configuration({ name: configurationName }),
    ]));
    const existingSession = debugSession({
      id: "pre-existing-no-endpoint",
      name: configurationName,
      configuration: {
        type: "unity-debugger-pure",
        name: configurationName,
        request: "attach",
      },
    });
    const existingSelection = track(existingSession);
    states.set(existingSession.id, state("running"));
    dispatcher.onSessionStateChanged(existingSelection.sessionRef);
    startDebugging.mockResolvedValueOnce(true);

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      message: expect.stringContaining("no matching tracked session was registered"),
    });
    expect(startDebugging).toHaveBeenCalledTimes(1);
  });

  it("fails closed when multiple newly started sessions match the configuration", async () => {
    // Case A: two new running sessions with omitted endPoint.
    {
      const { dispatcher, launchFiles, states, startDebugging, track } = harness({
        roots: [firstRoot],
        sessionTrackTimeoutMs: 200,
      });
      launchFiles.set(firstRoot, endpointLaunch());
      startDebugging.mockImplementationOnce(async () => {
        const first = debugSession({
          id: "dup-new-1",
          name: configurationName,
          configuration: {
            type: "unity-debugger-pure",
            name: configurationName,
            request: "attach",
          },
        });
        const second = debugSession({
          id: "dup-new-2",
          name: configurationName,
          configuration: {
            type: "unity-debugger-pure",
            name: configurationName,
            request: "attach",
          },
        });
        const firstSel = track(first);
        const secondSel = track(second);
        states.set(first.id, state("running"));
        states.set(second.id, state("running"));
        dispatcher.onSessionStateChanged(firstSel.sessionRef);
        dispatcher.onSessionStateChanged(secondSel.sessionRef);
        return true;
      });

      await expect(dispatcher.call("unity_debug_start_configuration", {
        name: configurationName,
      }, "client-1")).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
    }

    // Case B: one new running session plus a concurrent new starting session.
    {
      const { dispatcher, launchFiles, sessions, states, startDebugging } = harness({
        roots: [firstRoot],
        sessionTrackTimeoutMs: 200,
      });
      launchFiles.set(firstRoot, endpointLaunch());
      startDebugging.mockImplementationOnce(async () => {
        const runningSession = debugSession({
          id: "concurrent-running",
          name: configurationName,
          configuration: {
            type: "unity-debugger-pure",
            name: configurationName,
            request: "attach",
          },
        });
        const startingSession = debugSession({
          id: "concurrent-starting",
          name: configurationName,
          configuration: {
            type: "unity-debugger-pure",
            name: configurationName,
            request: "attach",
          },
        });
        const runningRef = sessions.register(runningSession, true)!.sessionRef;
        states.set(runningSession.id, state("running"));
        const startingRef = sessions.register(startingSession, true)!.sessionRef;
        states.set(startingSession.id, state("starting"));
        dispatcher.onSessionStateChanged(runningRef);
        dispatcher.onSessionStateChanged(startingRef);
        return true;
      });

      await expect(dispatcher.call("unity_debug_start_configuration", {
        name: configurationName,
      }, "client-1")).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
    }

    // Case C: one new running tracked session plus a concurrent untracked matching session.
    {
      const { dispatcher, launchFiles, sessions, states, startDebugging } = harness({
        roots: [firstRoot],
        sessionTrackTimeoutMs: 200,
      });
      launchFiles.set(firstRoot, endpointLaunch());
      startDebugging.mockImplementationOnce(async () => {
        const trackedSession = debugSession({
          id: "concurrent-tracked",
          name: configurationName,
          configuration: {
            type: "unity-debugger-pure",
            name: configurationName,
            request: "attach",
          },
        });
        const untrackedSession = debugSession({
          id: "concurrent-untracked",
          name: configurationName,
          configuration: {
            type: "unity-debugger-pure",
            name: configurationName,
            request: "attach",
          },
        });
        const trackedRef = sessions.register(trackedSession, true)!.sessionRef;
        states.set(trackedSession.id, state("running"));
        sessions.register(untrackedSession, false);
        dispatcher.onSessionStateChanged(trackedRef);
        return true;
      });

      await expect(dispatcher.call("unity_debug_start_configuration", {
        name: configurationName,
      }, "client-1")).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
    }
  });

  it("refuses blind reuse and duplicate start when an existing session lacks endPoint without MCP provenance", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    const { dispatcher, launchFiles, states, startDebugging, track } = harness({
      roots: [firstRoot],
      onDiagnostic: (event, details) => events.push({ event, details }),
    });
    launchFiles.set(firstRoot, endpointLaunch());
    const existingSession = debugSession({
      id: "external-f5-session-no-endpoint",
      name: configurationName,
      configuration: {
        type: "unity-debugger-pure",
        name: configurationName,
        request: "attach",
      },
    });
    const existing = track(existingSession);
    states.set(existingSession.id, state("running"));
    dispatcher.onSessionStateChanged(existing.sessionRef);

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "AMBIGUOUS_TARGET",
      retryable: false,
      currentState: "existing_session",
    });
    expect(startDebugging).not.toHaveBeenCalled();
    expect(events.some((entry) =>
      entry.event === "start_configuration.unverified_existing" &&
      entry.details?.unverifiedCount === 1
    )).toBe(true);

    // Explicit selection remains available for the user/caller.
    await expect(dispatcher.call("unity_debug_select_session", {
      sessionRef: existing.sessionRef,
    }, "client-1")).resolves.toMatchObject({
      session: { sessionRef: existing.sessionRef, tracked: true },
      state: "running",
    });
  });

  it("reuses an MCP-started session whose configuration omitted endPoint only while the requested endpoint matches", async () => {
    const { dispatcher, launchFiles, sessions, states, startDebugging, track } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 200,
    });
    launchFiles.set(firstRoot, endpointLaunch(configurationName, endpoint));

    const firstSession = debugSession({
      id: "mcp-started-no-endpoint-1",
      name: configurationName,
      configuration: {
        type: "unity-debugger-pure",
        name: configurationName,
        request: "attach",
      },
    });
    let firstRef = "";
    startDebugging.mockImplementationOnce(async () => {
      firstRef = track(firstSession).sessionRef;
      states.set(firstSession.id, state("running"));
      dispatcher.onSessionStateChanged(firstRef);
      return true;
    });

    const firstResult = await dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1");
    expect(firstResult).toMatchObject({
      reused: false,
      state: "running",
      session: { sessionRef: firstRef, tracked: true },
    });
    expect(startDebugging).toHaveBeenCalledTimes(1);

    // Repeating start_configuration for the same endpoint reuses the MCP-started session
    // instead of spawning a duplicate attach.
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-2")).resolves.toMatchObject({
      reused: true,
      state: "running",
      session: { sessionRef: firstRef, tracked: true },
    });
    expect(startDebugging).toHaveBeenCalledTimes(1);

    // Changing launch.json to a different endpoint must NOT reuse the first session;
    // provenance proves it targeted a different endpoint, so a new session is started cleanly.
    launchFiles.set(firstRoot, endpointLaunch(configurationName, otherEndpoint));
    const secondSession = debugSession({
      id: "mcp-started-no-endpoint-2",
      name: configurationName,
      configuration: {
        type: "unity-debugger-pure",
        name: configurationName,
        request: "attach",
      },
    });
    let secondRef = "";
    startDebugging.mockImplementationOnce(async () => {
      secondRef = track(secondSession).sessionRef;
      states.set(secondSession.id, state("running"));
      dispatcher.onSessionStateChanged(secondRef);
      return true;
    });

    const secondResult = await dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-2");
    expect(secondResult).toMatchObject({
      reused: false,
      state: "running",
      session: { sessionRef: secondRef, tracked: true },
    });
    expect(secondRef).not.toBe(firstRef);
    expect(startDebugging).toHaveBeenCalledTimes(2);

    // Cleaning up the sessions clears their provenance.
    sessions.remove(firstSession);
    dispatcher.onSessionStateChanged(firstRef);
    sessions.remove(secondSession);
    dispatcher.onSessionStateChanged(secondRef);

    // A later externally started session without endPoint must still be rejected as unverified.
    launchFiles.set(firstRoot, endpointLaunch(configurationName, endpoint));
    const laterExternal = debugSession({
      id: "later-external-no-endpoint",
      name: configurationName,
      configuration: {
        type: "unity-debugger-pure",
        name: configurationName,
        request: "attach",
      },
    });
    const laterSelection = track(laterExternal);
    states.set(laterExternal.id, state("running"));
    dispatcher.onSessionStateChanged(laterSelection.sessionRef);
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "AMBIGUOUS_TARGET",
      currentState: "existing_session",
    });
    expect(startDebugging).toHaveBeenCalledTimes(2);
  });

  it("distinguishes starting sessions from attached sessions without removing or duplicating them", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    const { dispatcher, launchFiles, sessions, states, startDebugging } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 40,
      onDiagnostic: (event, details) => events.push({ event, details }),
    });
    launchFiles.set(firstRoot, endpointLaunch());
    const stuckSession = debugSession({
      id: "stuck-starting-session",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
    });
    startDebugging.mockImplementationOnce(async () => {
      const sel = sessions.register(stuckSession, true)!;
      states.set(stuckSession.id, state("starting"));
      dispatcher.onSessionStateChanged(sel.sessionRef);
      return true;
    });

    // A session that remains in "starting" must time out rather than report attached.
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(events.some((entry) =>
      entry.event === "start_configuration.timeout_candidate" &&
      entry.details?.mismatch === "session_starting" &&
      entry.details?.phase === "starting"
    )).toBe(true);
    // The starting session must remain visible in the registry (not arbitrarily deleted)
    // and must NOT have been selected by client-1 on timeout.
    const listed = await dispatcher.call("unity_debug_list_sessions", {}) as {
      sessions: Array<{ sessionRef: string; state: string }>;
    };
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]!.state).toBe("starting");

    // Calling start_configuration again while the matching session is still "starting"
    // must neither reuse it as success nor start a duplicate debug session.
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "ATTACH_FAILED",
      currentState: "starting",
      retryable: true,
    });
    expect(startDebugging).toHaveBeenCalledTimes(1);

    // Once that session actually transitions to "running", reuse succeeds cleanly.
    states.set(stuckSession.id, state("running"));
    dispatcher.onSessionStateChanged(listed.sessions[0]!.sessionRef);
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).resolves.toMatchObject({
      reused: true,
      state: "running",
      session: { sessionRef: listed.sessions[0]!.sessionRef, tracked: true },
    });
    expect(startDebugging).toHaveBeenCalledTimes(1);
  });

  it("waits until a newly started attach session leaves starting and fails promptly if it terminates", async () => {
    const { dispatcher, launchFiles, sessions, states, startDebugging } = harness({
      roots: [firstRoot],
      sessionTrackTimeoutMs: 500,
    });
    launchFiles.set(firstRoot, endpointLaunch());

    // Case 1: transitions starting -> running and then resolves.
    const attaching = debugSession({
      id: "attaching-session",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
    });
    let attachingRef = "";
    startDebugging.mockImplementationOnce(async () => {
      attachingRef = sessions.register(attaching, true)!.sessionRef;
      states.set(attaching.id, state("starting"));
      dispatcher.onSessionStateChanged(attachingRef);
      return true;
    });
    const pendingAttach = dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1");
    let settled = false;
    void pendingAttach.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);

    states.set(attaching.id, state("running"));
    dispatcher.onSessionStateChanged(attachingRef);
    await expect(pendingAttach).resolves.toMatchObject({
      reused: false,
      state: "running",
      session: { sessionRef: attachingRef, tracked: true },
    });

    // Clean up first session, then test Case 2: starting session dies before attach completes.
    sessions.remove(attaching);
    dispatcher.onSessionStateChanged(attachingRef);

    const dying = debugSession({
      id: "dying-starting-session",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
    });
    let dyingRef = "";
    startDebugging.mockImplementationOnce(async () => {
      dyingRef = sessions.register(dying, true)!.sessionRef;
      states.set(dying.id, state("starting"));
      dispatcher.onSessionStateChanged(dyingRef);
      return true;
    });
    const pendingDying = dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-2");
    await vi.waitFor(() => expect(dyingRef).not.toBe(""));
    sessions.remove(dying);
    dispatcher.onSessionStateChanged(dyingRef);

    await expect(pendingDying).rejects.toMatchObject({ code: "ATTACH_FAILED" });
  });

  it("releases the attach queue on external cancel while preventing duplicate starts of the same configuration", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    const { dispatcher, launchFiles, startAttach, startDebugging, track } = harness({
      roots: [firstRoot],
      onDiagnostic: (event, details) => events.push({ event, details }),
    });
    launchFiles.set(firstRoot, launchDocument([
      configuration({ name: "NoEndpoint Config" }),
      configuration({ name: "Other Config", endPoint: otherEndpoint }),
    ]));

    let releaseFirstStart: ((value: boolean) => void) | undefined;
    startDebugging.mockImplementationOnce(() => new Promise<boolean>((resolve) => {
      releaseFirstStart = resolve;
    }));
    const controller = new AbortController();
    const firstCall = dispatcher.call("unity_debug_start_configuration", {
      name: "NoEndpoint Config",
    }, "client-1", controller.signal);

    await vi.waitFor(() => expect(releaseFirstStart).toEqual(expect.any(Function)));
    // Abort BEFORE startDebugging settles (simulating external MCP -32001 timeout).
    controller.abort();
    await expect(firstCall).rejects.toMatchObject({ code: "CANCELLED" });
    expect(events.some((entry) =>
      entry.event === "start_configuration.cancelled" &&
      entry.details?.stage === "start_debugging"
    )).toBe(true);
    expect(events.some((entry) =>
      entry.event === "start_configuration.queue_released" &&
      entry.details?.outcome === "cancelled"
    )).toBe(true);

    // Same configuration (even without explicitEndPoint) must NOT invoke startDebugging a second time
    // while the previous startDebugging promise is still in flight.
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: "NoEndpoint Config",
    }, "client-2")).rejects.toMatchObject({
      code: "ATTACH_FAILED",
      currentState: "starting",
    });
    expect(startDebugging).toHaveBeenCalledTimes(1);

    // A DIFFERENT configuration or target attach MUST NOT be deadlocked on the attach queue.
    startDebugging.mockImplementationOnce(async () => {
      track(debugSession({
        id: "other-config-session",
        name: "Other Config",
        configuration: configuration({ name: "Other Config", endPoint: otherEndpoint }),
      }));
      return true;
    });
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: "Other Config",
    }, "client-3")).resolves.toMatchObject({
      reused: false,
      session: { tracked: true },
    });
    expect(startDebugging).toHaveBeenCalledTimes(2);
    expect(startAttach).not.toHaveBeenCalled();

    // Once the cancelled startDebugging finally settles, late settlement is logged and retry works.
    releaseFirstStart!(false);
    await vi.waitFor(() => expect(events.some((entry) =>
      entry.event === "start_configuration.late_settled"
    )).toBe(true));

    startDebugging.mockImplementationOnce(async () => {
      track(debugSession({
        id: "retried-no-endpoint",
        name: "NoEndpoint Config",
        configuration: configuration({ name: "NoEndpoint Config" }),
      }));
      return true;
    });
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: "NoEndpoint Config",
    }, "client-2")).resolves.toMatchObject({
      reused: false,
      session: { tracked: true },
    });
  });

  it("does not implicitly switch to a surviving sibling session when the selected session terminates", async () => {
    const continueA = vi.fn(async () => ({}));
    const continueB = vi.fn(async () => ({}));
    const { dispatcher, sessions, track } = harness({ roots: [firstRoot] });
    const sessionA = debugSession({
      id: "multi-a",
      name: "Session A",
      customRequest: continueA,
    });
    const sessionB = debugSession({
      id: "multi-b",
      name: "Session B",
      customRequest: continueB,
    });
    const selA = track(sessionA);
    const selB = track(sessionB);

    await dispatcher.call("unity_debug_select_session", {
      sessionRef: selA.sessionRef,
    }, "client-1");

    // Terminate A while B is still alive.
    sessions.remove(sessionA);
    dispatcher.onSessionStateChanged(selA.sessionRef);

    // First control call fails with NOT_ATTACHED (stale selection) and never touches B.
    await expect(dispatcher.call("unity_debug_continue", {}, "client-1")).rejects.toMatchObject({
      code: "NOT_ATTACHED",
    });
    expect(continueB).not.toHaveBeenCalled();

    // Checking status also stays not-attached instead of jumping to B.
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });

    // Subsequent control call STILL refuses to implicitly target surviving sibling B.
    await expect(dispatcher.call("unity_debug_continue", {}, "client-1")).rejects.toMatchObject({
      code: "NOT_ATTACHED",
    });
    expect(continueB).not.toHaveBeenCalled();

    // Explicit selection of B works as expected.
    await expect(dispatcher.call("unity_debug_select_session", {
      sessionRef: selB.sessionRef,
    }, "client-1")).resolves.toMatchObject({
      session: { sessionRef: selB.sessionRef, tracked: true },
    });

    // Contrast: when B also terminates (0 surviving siblings) and a brand-new session C starts
    // without any intervening status call, client-1 auto-selects C immediately on control or status.
    sessions.remove(sessionB);
    dispatcher.onSessionStateChanged(selB.sessionRef);
    const selC = track(debugSession({ id: "fresh-c", name: "Session C" }));
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: selC.sessionRef, tracked: true },
    });
  });

  it("auto-selects a newly registered sole session immediately after the selected session terminates and across repeated reconnects", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    const { dispatcher, sessions, states, track } = harness({
      roots: [firstRoot],
      onDiagnostic: (event, details) => events.push({ event, details }),
    });

    for (let cycle = 1; cycle <= 3; cycle += 1) {
      const pauseMock = vi.fn(async (command: string) =>
        command === "threads"
          ? { threads: [{ id: cycle, name: `Main #${cycle}` }] }
          : undefined
      );
      const currentSession = debugSession({
        id: `reconnect-session-${cycle}`,
        name: "Attach to Unity Player",
        customRequest: pauseMock,
      });
      const selection = track(currentSession);
      states.set(currentSession.id, state("running"));
      dispatcher.onSessionStateChanged(selection.sessionRef);

      // Without any intermediate status or select_session call, pause auto-selects the new sole session.
      await expect(dispatcher.call("unity_debug_pause", {}, "client-1")).resolves.toMatchObject({
        sessionRef: selection.sessionRef,
        state: "running",
        transitioning: true,
      });
      expect(pauseMock).toHaveBeenCalledWith("pause", { threadId: cycle });

      // Status also reflects the newly auto-selected session.
      await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
        session: { sessionRef: selection.sessionRef, tracked: true },
        state: "running",
      });

      // IDE disconnects / terminates the session before the next F5 reconnect.
      states.set(currentSession.id, state("terminated"));
      dispatcher.onSessionStateChanged(selection.sessionRef);
      sessions.remove(currentSession);
      dispatcher.onSessionStateChanged(selection.sessionRef);
    }

    expect(events.filter((entry) => entry.event === "selection.auto_selected")).toHaveLength(3);
    expect(events.filter((entry) =>
      entry.event === "selection.detached_on_termination" &&
      entry.details?.reason === "sole_session_terminated" &&
      entry.details?.suppressedCount === 0
    )).toHaveLength(3);
    expect(events.some((entry) => entry.event === "selection.auto_select_blocked")).toBe(false);
  });

  it("does not suppress a replacement session that registers while the previous sole session is finalizing termination", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    const { dispatcher, sessions, states, track } = harness({
      roots: [firstRoot],
      onDiagnostic: (event, details) => events.push({ event, details }),
    });

    const firstSession = debugSession({ id: "race-old-session", name: "Attach to Unity Player" });
    const firstSel = track(firstSession);
    states.set(firstSession.id, state("running"));
    dispatcher.onSessionStateChanged(firstSel.sessionRef);
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: firstSel.sessionRef, tracked: true },
    });

    // Old session enters terminated phase while it is still the sole live session.
    states.set(firstSession.id, state("terminated"));
    dispatcher.onSessionStateChanged(firstSel.sessionRef);

    // New session registers BEFORE the old session's microtask removal runs.
    const nextPause = vi.fn(async (command: string) =>
      command === "threads" ? { threads: [{ id: 1, name: "Thread #1" }] } : undefined
    );
    const secondSession = debugSession({
      id: "race-new-session",
      name: "Attach to Unity Player",
      customRequest: nextPause,
    });
    const secondSel = track(secondSession);
    states.set(secondSession.id, state("running"));
    dispatcher.onSessionStateChanged(secondSel.sessionRef);

    // Now the old session is actually removed from SessionRegistry.
    sessions.remove(firstSession);
    dispatcher.onSessionStateChanged(firstSel.sessionRef);

    // New session must NOT be falsely suppressed as a surviving sibling of the old session.
    await expect(dispatcher.call("unity_debug_pause", {}, "client-1")).resolves.toMatchObject({
      sessionRef: secondSel.sessionRef,
      state: "running",
      transitioning: true,
    });
    expect(nextPause).toHaveBeenCalledWith("pause", { threadId: 1 });
    expect(events.some((entry) =>
      entry.event === "selection.detached_on_termination" &&
      entry.details?.sessionRef === firstSel.sessionRef &&
      entry.details?.suppressedCount === 0
    )).toBe(true);
  });

  it("keeps explicit MCP disconnect suppression distinct from termination cleanup and emits diagnostics", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    const { dispatcher, sessions, states, track } = harness({
      roots: [firstRoot],
      onDiagnostic: (event, details) => events.push({ event, details }),
    });

    const firstSession = debugSession({ id: "explicit-disconnect-a", name: "Attach to Unity Player" });
    const firstSel = track(firstSession);
    states.set(firstSession.id, state("running"));
    dispatcher.onSessionStateChanged(firstSel.sessionRef);
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: firstSel.sessionRef, tracked: true },
    });

    // Explicit MCP disconnect suppresses auto-select while the same session stays alive.
    await expect(dispatcher.call("unity_debug_disconnect", {}, "client-1")).resolves.toEqual({
      sessionRef: firstSel.sessionRef,
      terminated: false,
    });
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toEqual({
      session: null,
      state: "not-attached",
      eventSequence: 0,
    });
    await expect(dispatcher.call("unity_debug_pause", {}, "client-1")).rejects.toMatchObject({
      code: "NOT_ATTACHED",
    });

    // Explicit select_session still works cleanly.
    await expect(dispatcher.call("unity_debug_select_session", {
      sessionRef: firstSel.sessionRef,
    }, "client-1")).resolves.toMatchObject({
      session: { sessionRef: firstSel.sessionRef, tracked: true },
    });

    // Disconnect again, then terminate the released session and start a fresh one.
    await dispatcher.call("unity_debug_disconnect", {}, "client-1");
    sessions.remove(firstSession);
    dispatcher.onSessionStateChanged(firstSel.sessionRef);

    const secondSession = debugSession({ id: "explicit-disconnect-b", name: "Attach to Unity Player" });
    const secondSel = track(secondSession);
    states.set(secondSession.id, state("running"));
    dispatcher.onSessionStateChanged(secondSel.sessionRef);
    await expect(dispatcher.call("unity_debug_status", {}, "client-1")).resolves.toMatchObject({
      session: { sessionRef: secondSel.sessionRef, tracked: true },
      state: "running",
    });

    expect(events.some((entry) =>
      entry.event === "selection.released" && entry.details?.sessionRef === firstSel.sessionRef
    )).toBe(true);
    expect(events.some((entry) =>
      entry.event === "selection.auto_select_blocked" &&
      entry.details?.sessionRef === firstSel.sessionRef &&
      entry.details?.reason === "explicitly_released"
    )).toBe(true);
    expect(events.some((entry) =>
      entry.event === "selection.release_cleared" && entry.details?.sessionRef === firstSel.sessionRef
    )).toBe(true);
  });

  it("refuses to reuse or duplicate a read_in_flight, mutation_uncertain, or terminating session in start_configuration", async () => {
    const events: Array<{ event: string; details?: DiagnosticFields }> = [];
    let settleRead!: (value: unknown) => void;
    let finishStop!: () => void;
    const customRequest = vi.fn(async (command: string) => {
      if (command === "threads") {
        return await new Promise((resolve) => { settleRead = resolve; });
      }
      if (command === "setExceptionBreakpoints") {
        return await new Promise(() => undefined);
      }
      return {};
    });
    const {
      dispatcher,
      launchFiles,
      sessions,
      states,
      startDebugging,
      track,
    } = harness({
      roots: [firstRoot],
      dap: new DapGateway({ lightTimeoutMs: 25, inspectionTimeoutMs: 25 }),
      stopDebugging: () => new Promise<void>((resolve) => { finishStop = resolve; }),
      onDiagnostic: (event, details) => events.push({ event, details }),
    });
    launchFiles.set(firstRoot, endpointLaunch());

    const live = debugSession({
      id: "isolated-config-session",
      name: configurationName,
      configuration: configuration({ endPoint: endpoint }),
      customRequest,
    });
    const sel = track(live);
    states.set(live.id, state("stopped"));
    dispatcher.onSessionStateChanged(sel.sessionRef);

    // 1. Trigger read_in_flight via threads timeout.
    await expect(dispatcher.call("unity_debug_threads", {
      sessionRef: sel.sessionRef,
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      currentState: "adapter_unresponsive",
    });

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      currentState: "adapter_unresponsive",
    });
    expect(startDebugging).not.toHaveBeenCalled();

    // Recover read_in_flight so we can test mutation_uncertain on the same session.
    settleRead({ threads: [{ id: 1, name: "Main" }] });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 2. Trigger mutation_uncertain via setExceptionBreakpoints timeout.
    await expect(dispatcher.call("unity_debug_set_exception_breakpoints", {
      sessionRef: sel.sessionRef,
      mode: "uncaught",
    }, "client-1")).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: false,
      currentState: "uncertain_after_timeout",
    });
    expect(startDebugging).not.toHaveBeenCalled();

    // 3. Begin explicit termination; while terminating, start_configuration also fails closed.
    const terminating = dispatcher.call("unity_debug_disconnect", {
      sessionRef: sel.sessionRef,
      terminateSession: true,
    }, "client-1");
    await Promise.resolve();

    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: true,
      currentState: "terminating",
    });
    expect(startDebugging).not.toHaveBeenCalled();

    finishStop();
    await expect(terminating).resolves.toEqual({
      sessionRef: sel.sessionRef,
      terminated: true,
    });
    // Even after stopDebugging resolves, the terminating token remains active until
    // the session is actually removed from SessionRegistry.
    await expect(dispatcher.call("unity_debug_start_configuration", {
      name: configurationName,
    }, "client-1")).rejects.toMatchObject({
      code: "DAP_FAILURE",
      retryable: true,
      currentState: "terminating",
    });
    expect(startDebugging).not.toHaveBeenCalled();

    sessions.remove(live);
    dispatcher.onSessionStateChanged(sel.sessionRef);

    expect(events.filter((entry) => entry.event === "start_configuration.blocked_isolated").map(
      (entry) => entry.details?.isolation,
    )).toEqual(["read_in_flight", "mutation_uncertain", "terminating", "terminating"]);
  });
});
