import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_LAUNCH_JSON_BYTES,
  parseUnityLaunchConfigurations,
  readWorkspaceLaunchText,
} from "../../src/debug/launchConfigurations.js";

const temporaryRoots: string[] = [];
const workspaceRoot = "H:\\workspace\\MyGame";

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) =>
    fs.rm(root, { recursive: true, force: true })));
});

async function temporaryRoot(): Promise<string> {
  const created = await fs.mkdtemp(path.join(os.tmpdir(), "udp-mcp-launch-"));
  const root = await fs.realpath(created);
  temporaryRoots.push(root);
  return root;
}

describe("Unity launch configuration files", () => {
  it("returns undefined when launch.json is absent", async () => {
    const root = await temporaryRoot();

    await expect(readWorkspaceLaunchText(root)).resolves.toBeUndefined();
  });

  it("reads a regular launch.json without following a non-file path", async () => {
    const root = await temporaryRoot();
    const launchPath = path.join(root, ".vscode", "launch.json");
    await fs.mkdir(path.dirname(launchPath));
    await fs.writeFile(launchPath, "{\r\n  \"version\": \"0.2.0\"\r\n}\r\n", "utf8");

    await expect(readWorkspaceLaunchText(root)).resolves.toContain("\"version\": \"0.2.0\"");

    await fs.rm(launchPath);
    await fs.mkdir(launchPath);
    await expect(readWorkspaceLaunchText(root)).rejects.toThrow(/regular file/i);
  });

  it("rejects an oversized launch.json before returning its text", async () => {
    const root = await temporaryRoot();
    const launchPath = path.join(root, ".vscode", "launch.json");
    await fs.mkdir(path.dirname(launchPath));
    await fs.writeFile(launchPath, Buffer.alloc(MAX_LAUNCH_JSON_BYTES + 1, 0x20));

    await expect(readWorkspaceLaunchText(root)).rejects.toThrow(/too large/i);
  });

  it("parses jsonc and keeps only supported Unity configurations", () => {
    const secret = "203.0.113.10:4242";
    const parsed = parseUnityLaunchConfigurations(`{
      // comment
      "version": "0.2.0",
      "configurations": [
        {
          "name": "Attach to game",
          "type": "unity-debugger-pure",
          "request": "attach",
          "endPoint": "  ${secret}  ",
        },
        {
          "name": "Launch game",
          "type": "unity-debugger-pure",
          "request": "launch",
        },
        { "name": "Node", "type": "node", "request": "launch", "password": "SECRET_NODE" },
        { "name": "Custom", "type": "unity-debugger-pure", "request": "custom" },
        { "type": "unity-debugger-pure", "request": "attach" },
        {
          "name": "Compound shadow",
          "type": "unity-debugger-pure",
          "request": "attach",
          "endPoint": "${secret}",
        },
      ],
      "compounds": [
        { "name": "Both", "configurations": ["Attach to game"] },
        { "name": "Compound shadow", "configurations": ["Attach to game"] },
      ],
    }`, workspaceRoot);

    expect(parsed.map(({ name, request, explicitEndPoint, compoundName }) => ({
      name,
      request,
      explicitEndPoint,
      compoundName,
    }))).toEqual([
      {
        name: "Attach to game",
        request: "attach",
        explicitEndPoint: true,
        compoundName: false,
      },
      {
        name: "Launch game",
        request: "launch",
        explicitEndPoint: false,
        compoundName: false,
      },
      {
        name: "Compound shadow",
        request: "attach",
        explicitEndPoint: true,
        compoundName: true,
      },
    ]);
    expect(parsed[0]?.endPoint).toBe(secret);
    expect(JSON.stringify(parsed.map(({ endPoint: _endPoint, ...view }) => view)))
      .not.toContain(secret);
    expect(JSON.stringify(parsed)).not.toContain("SECRET_NODE");
  });

  it("fails closed when launch.json cannot be parsed", () => {
    expect(() => parseUnityLaunchConfigurations("{", workspaceRoot)).toThrowError(
      expect.objectContaining({
        code: "DAP_FAILURE",
        message: "The workspace launch configuration could not be read.",
      }),
    );
    expect(() => parseUnityLaunchConfigurations("{}", workspaceRoot)).not.toThrow();
    expect(parseUnityLaunchConfigurations("{}", workspaceRoot)).toEqual([]);
  });
});
