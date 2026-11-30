# Changelog

## Unreleased

- Added session listing and explicit session selection so an editor-started
  Unity Debugger Pure session can be used without target discovery.
- Select the only tracked session in the trusted workspace when a client has
  not chosen one, without overriding an explicit selection or guessing among
  several sessions.
- Added launch configuration listing and startup through VS Code, including
  configurations that attach to an explicit endpoint.
- Return serialized JSON in `content[0].text` alongside `structuredContent`
  (bounded by the bridge success-size limit), track IDE-initiated resume
  requests and empty control responses in state projection, add path-redacted
  diagnostic logging in the `Unity Debugger Pure MCP` output channel, and
  reclassify `unity_debug_evaluate_safe` as potentially side-effecting to match
  adapter hover evaluation behavior.
- Improve debug session startup and lifecycle handling by rejecting duplicate
  in-progress configuration starts, refusing to reuse existing sessions with
  unverified endpoints, and reporting specific session-tracking timeout states.
- Detect stale or exited stopped threads during execution control, retry
  `unity_debug_continue` once after refreshing threads, and explicitly reject
  `unity_debug_step` when the stopped thread is unavailable.
- Restore automatic selection of a newly connected sole session after a
  previous session terminates or disconnects, while keeping explicit disconnect
  suppression for an unchanged live session.
- Enforce bounded timeouts and cancellation across the command queue, DAP
  gateway, and tool dispatcher, and isolate sessions after unresponsive reads,
  uncertain post-dispatch mutations, or in-progress terminations until settled
  or explicitly terminated.

## 0.1.2

- Accept Windows short-path and junction aliases when configuring Codex or
  Claude Code, while rechecking workspace trust and membership before writes.

## 0.1.1

- Added a dedicated companion icon aligned with Unity Debugger Pure.
- Added repository discovery metadata and release-channel badges.
- Activate the companion after VS Code startup so external `uvx` clients can
  discover the live bridge without first opening the built-in MCP server.
- Added opt-in project commands for configuring Codex and Claude Code without
  overwriting unmanaged or conflicting client entries.
- Accept successful bodyless pause and step responses returned by VS Code as
  `null`, preserving control compatibility with the debugger Adapter.
- Accept compatible Node.js 26.5+ and uv 0.12.x local builds while retaining
  exact reviewed tool versions and SEA inventory for public releases.
- Kept the external `uvx` launcher pinned independently at version 0.1.0.

## 0.1.0

- Added the built-in VS Code MCP companion for Unity Debugger Pure 0.2.0/API v1.
- Added 19 debugger tools over a bundled Windows x64 stdio MCP executable.
- Added capability-protected current-user named-pipe transport and strict
  debugger/runtime package isolation.
- Added a zero-dependency Python launcher for pinned `uvx` use by Codex and
  other external MCP clients.
- Added live Host discovery, reload reconnection, dual-client serialization,
  and independently audited Windows wheel and source-distribution artifacts.
