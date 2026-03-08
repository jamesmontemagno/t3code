# GitHub Copilot SDK Reference

This document is an internal implementation reference for t3code.
It is based on the cloned SDK repository at `/Volumes/ExData/GitHub/copilot-sdk` and is meant to be a durable summary of how the SDK works, which APIs it exposes, and which parts matter most for our integration work.

## Scope

- Primary focus: the Node.js / TypeScript SDK, because t3code integrates from `apps/server`.
- Secondary note: the repository also ships Python, Go, and .NET SDKs with the same overall JSON-RPC architecture.
- Current status: **Technical Preview**, not a stable production contract yet.

Primary upstream references:

- Repo overview: `/Volumes/ExData/GitHub/copilot-sdk/README.md`
- Node entrypoint exports: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/index.ts`
- Node client: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts`
- Node session: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/session.ts`
- Node types: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts`
- Generated RPC helpers: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/generated/rpc.ts`
- Generated session event schema: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/generated/session-events.ts`

## High-level architecture

The SDK is a client wrapper around the **Copilot CLI in server mode**.
The application talks to the SDK, and the SDK talks to the Copilot CLI over JSON-RPC.

```text
Your app
  -> CopilotClient / CopilotSession
  -> JSON-RPC transport
  -> Copilot CLI server
```

The Node SDK supports two transport shapes:

1. **stdio transport**
   - Default mode.
   - The SDK spawns the CLI process and communicates over stdin/stdout.
2. **TCP / external server transport**
   - The SDK connects to an already-running CLI server via `cliUrl`.
   - In this mode the SDK does not spawn the CLI itself.

Relevant sources:

- architecture statement: `/Volumes/ExData/GitHub/copilot-sdk/README.md`
- client setup and connection options: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts`

## Repository layout

Top-level SDK languages:

- `nodejs/`
- `python/`
- `go/`
- `dotnet/`

For t3code, the important Node files are:

- `nodejs/src/index.ts` — public exports
- `nodejs/src/client.ts` — `CopilotClient`
- `nodejs/src/session.ts` — `CopilotSession`
- `nodejs/src/types.ts` — all public config and metadata types
- `nodejs/src/generated/rpc.ts` — typed server/session RPC accessors
- `nodejs/src/generated/session-events.ts` — generated union of event payloads

## Public Node SDK surface

The Node package exports:

- `CopilotClient`
- `CopilotSession`
- `defineTool`
- `approveAll`
- public types including `SessionConfig`, `ResumeSessionConfig`, `MessageOptions`, `ModelInfo`, `GetStatusResponse`, `GetAuthStatusResponse`, `SessionEvent`, `SessionLifecycleEvent`, and related handler types

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/index.ts`

## CopilotClient

`CopilotClient` is the main entry point.
It owns the CLI process lifecycle, the JSON-RPC connection, session creation/resumption, auth inspection, model discovery, and session-lifecycle subscriptions.

Source:

- class declaration: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts:134`

### Constructor

```ts
new CopilotClient(options?: CopilotClientOptions)
```

Notable behaviors:

- Validates mutually exclusive options like `cliUrl` vs `useStdio` / `cliPath`
- Defaults to spawning the bundled CLI in stdio mode
- Defaults `autoStart` to `true`
- Defaults `autoRestart` to `true`
- Defaults `useLoggedInUser` to `false` if `githubToken` is supplied, otherwise `true`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts:198-245`

### Public methods

| Method | Purpose | Source |
| --- | --- | --- |
| `start()` | Start the CLI server and connect, or connect to an external server | `client.ts:296` |
| `stop()` | Gracefully disconnect sessions, close RPC, and stop the CLI process | `client.ts:345` |
| `forceStop()` | Force-kill the CLI process without graceful cleanup | `client.ts:458` |
| `createSession(config)` | Create a new session | `client.ts:532` |
| `resumeSession(sessionId, config)` | Resume an existing session with retained history | `client.ts:619` |
| `getState()` | Return connection state: `disconnected`, `connecting`, `connected`, or `error` | `client.ts:695` |
| `ping(message?)` | Basic server health ping | `client.ts:712` |
| `getStatus()` | Get CLI version + protocol version | `client.ts:730` |
| `getAuthStatus()` | Get auth state and auth type | `client.ts:742` |
| `listModels()` | Fetch available models and metadata; cached after first success | `client.ts:759` |
| `getLastSessionId()` | Get most recently updated session ID | `client.ts:843` |
| `deleteSession(sessionId)` | Permanently delete a session and its persisted data | `client.ts:869` |
| `listSessions(filter?)` | List session metadata, optionally filtered by cwd/git context | `client.ts:900` |
| `getForegroundSessionId()` | Get the TUI foreground session ID in TUI+server mode | `client.ts:944` |
| `setForegroundSessionId(sessionId)` | Set the TUI foreground session | `client.ts:969` |
| `on(eventType, handler)` / `on(handler)` | Subscribe to typed or wildcard session-lifecycle events | `client.ts:1003-1033` |

### Important client properties

- `rpc`
  - Typed server-scoped RPC accessor.
  - Built from `createServerRpc(connection)`.
  - Throws if the client is not connected.
- internal `modelsCache`
  - `listModels()` caches the first successful model list and reuses it until disconnect.

Source:

- `rpc` getter: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts:163-175`
- model cache behavior: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts:759-783`

## CopilotSession

`CopilotSession` represents one conversation.
It owns per-session event handlers, tool callbacks, permission callbacks, user-input callbacks, and session-scoped RPC helpers.

Source:

- class declaration: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/session.ts:59`

### Public properties

- `sessionId: string`
- `workspacePath?: string`
  - Present when infinite sessions are enabled.
  - Workspace includes `checkpoints/`, `plan.md`, and `files/`.
- `rpc`
  - Typed session-scoped RPC accessor from `createSessionRpc(connection, sessionId)`.

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/session.ts:77-100`

### Public methods

| Method | Purpose | Source |
| --- | --- | --- |
| `send(options)` | Send a message and get the message ID immediately | `session.ts:120` |
| `sendAndWait(options, timeout?)` | Send and wait until `session.idle`; returns the final `assistant.message` if one arrived | `session.ts:154` |
| `on(eventType, handler)` / `on(handler)` | Subscribe to typed or wildcard session events | `session.ts:230-257` |
| `getMessages()` | Fetch full session event history | `session.ts:599` |
| `disconnect()` | Release local session resources but keep persisted session data for later resumption | `session.ts:628` |
| `destroy()` | Deprecated alias; use `disconnect()` | `session.ts:647` |
| `abort()` | Abort current in-flight work | `session.ts:676` |

### Important behavior notes

- `sendAndWait()` waits for `session.idle`; it does **not** cancel in-flight work if the timeout elapses.
- The SDK explicitly registers the event handler before calling `send()` to avoid missing a fast `session.idle`.
- `disconnect()` is the persistence-safe close path; use `resumeSession()` later if you need the conversation back.

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/session.ts:132-207`

## Lower-level typed RPC accessors

The SDK also exposes typed RPC helpers through `client.rpc` and `session.rpc`.
These matter because they expose features that are not wrapped by first-class convenience methods.

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/generated/rpc.ts:493-570`

### `client.rpc`

Namespaces:

- `ping`
- `models.list`
- `tools.list`
- `account.getQuota`

### `session.rpc`

Namespaces:

- `model.getCurrent`
- `model.switchTo`
- `mode.get`
- `mode.set`
- `plan.read`
- `plan.update`
- `plan.delete`
- `workspace.listFiles`
- `workspace.readFile`
- `workspace.createFile`
- `fleet.start`
- `agent.list`
- `agent.getCurrent`
- `agent.select`
- `agent.deselect`
- `compaction.compact`
- `tools.handlePendingToolCall`
- `permissions.handlePendingPermissionRequest`

This is important for future t3code work because some advanced features may be easier to support via `session.rpc.*` than by waiting for a new convenience wrapper in `CopilotSession`.

## Core configuration types

## `CopilotClientOptions`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:16-99`

Important fields:

- `cliPath?: string`
- `cliArgs?: string[]`
- `cwd?: string`
- `port?: number`
- `useStdio?: boolean`
- `isChildProcess?: boolean`
- `cliUrl?: string`
- `logLevel?: "none" | "error" | "warning" | "info" | "debug" | "all"`
- `autoStart?: boolean`
- `autoRestart?: boolean`
- `env?: Record<string, string | undefined>`
- `githubToken?: string`
- `useLoggedInUser?: boolean`

Use this when you need to control whether the SDK spawns CLI itself or connects to an external server.

## `SessionConfig`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:623-751`

Important fields:

- identity / execution
  - `sessionId?: string`
  - `clientName?: string`
  - `workingDirectory?: string`
  - `configDir?: string`
- model selection
  - `model?: string`
  - `reasoningEffort?: "low" | "medium" | "high" | "xhigh"`
- tools and permissions
  - `tools?: Tool[]`
  - `availableTools?: string[]`
  - `excludedTools?: string[]`
  - `onPermissionRequest: PermissionHandler` (**required**)
  - `onUserInputRequest?: UserInputHandler`
- prompt and hooks
  - `systemMessage?: SystemMessageConfig`
  - `hooks?: SessionHooks`
- streaming and persistence
  - `streaming?: boolean`
  - `infiniteSessions?: InfiniteSessionConfig`
- extensions
  - `mcpServers?: Record<string, MCPServerConfig>`
  - `customAgents?: CustomAgentConfig[]`
  - `agent?: string`
  - `skillDirectories?: string[]`
  - `disabledSkills?: string[]`
  - `provider?: ProviderConfig`

## `ResumeSessionConfig`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:753-785`

`ResumeSessionConfig` is a `Pick<>` subset of `SessionConfig`, plus:

- `disableResume?: boolean`
  - Prevents emitting the `session.resume` event when reconnecting.

This is the correct type to use when reconnecting to an existing conversation.

## `MessageOptions`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:832-870`

Fields:

- `prompt: string`
- `attachments?: Attachment[]`
- `mode?: "enqueue" | "immediate"`

Attachment shapes:

- file
  - `{ type: "file", path, displayName? }`
- directory
  - `{ type: "directory", path, displayName? }`
- selection
  - `{ type: "selection", filePath, displayName, selection?, text? }`

## Tools, permissions, user input, and system message

### `defineTool()`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:151-178`

Purpose:

- Builds a typed tool definition.
- Preserves type inference when you use a Zod schema for `parameters`.

### `Tool`

Key fields:

- `name`
- `description?`
- `parameters?`
- `handler`
- `overridesBuiltInTool?`

### `PermissionRequest`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:227-243`

Kinds:

- `shell`
- `write`
- `mcp`
- `read`
- `url`
- `custom-tool`

Related APIs:

- `PermissionHandler`
- `PermissionRequestResult`
- `approveAll`

### `UserInputRequest` / `UserInputResponse`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:252-291`

These enable agent-driven user questioning:

- request
  - `question`
  - `choices?`
  - `allowFreeform?`
- response
  - `answer`
  - `wasFreeform`

### `SystemMessageConfig`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:191-222`

Modes:

- append mode
  - `{ mode?: "append", content?: string }`
- replace mode
  - `{ mode: "replace", content: string }`

`replace` removes SDK guardrails and gives full prompt control.

## Advanced extension points

### Hooks

Source:

- hook types start at `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:293`

The SDK defines hook input/output types for lifecycle interception.
These are available through `SessionConfig.hooks`.

Examples of hook areas:

- pre-tool
- post-tool
- prompt/lifecycle interception
- error-oriented hook outputs

For future integration work, this is the surface to inspect if we want richer telemetry or intervention around tool execution.

### MCP

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:501-549`

Supported MCP server config families:

- local / stdio servers
- remote HTTP servers
- remote SSE servers

### Custom agents

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:551-589`

`CustomAgentConfig` supports:

- `name`
- `displayName?`
- `description?`
- `tools?`
- `prompt`
- `mcpServers?`
- `infer?`

### Infinite sessions

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:596-616`

Important fields:

- `enabled?`
- `backgroundCompactionThreshold?`
- `bufferExhaustionThreshold?`

This is the persistence/compaction model behind session workspaces.

### BYOK / custom providers

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:790-827`

`ProviderConfig` supports:

- provider type: `openai`, `azure`, `anthropic`
- `baseUrl`
- `apiKey?`
- `bearerToken?`
- `wireApi?: "completions" | "responses"`
- Azure `apiVersion?`

## Models and model metadata

The simplest and correct runtime path for model discovery is:

```ts
const models = await client.listModels();
```

Source:

- method implementation: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts:759`
- model type: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:1004-1019`

### `ModelInfo`

Fields:

- `id`
- `name`
- `capabilities`
- `policy?`
- `billing?`
- `supportedReasoningEfforts?`
- `defaultReasoningEffort?`

### `ModelCapabilities`

Fields:

- `supports.vision`
- `supports.reasoningEffort`
- `limits.max_context_window_tokens`
- `limits.max_prompt_tokens?`
- `limits.vision?`

### Caching behavior

`listModels()` caches the first successful result and returns a copy of the cached array on later calls.
The cache is cleared when the client disconnects.

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts:759-783`

### Reasoning effort

Do not assume every model supports reasoning effort.
Check:

- `model.capabilities.supports.reasoningEffort`
- `model.supportedReasoningEfforts`
- `model.defaultReasoningEffort`

## Event model

The full event union is generated from schema and exposed as `SessionEvent`.

Sources:

- event union type: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:10-11`
- event schema: `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/generated/session-events.ts`

### Event groups a UI should care about

#### Session lifecycle and state

- `session.resume`
- `session.idle`
- `session.error`
- `session.plan_changed`
- `session.compaction_start`
- `session.compaction_complete`
- `session.task_complete`

#### Assistant output

- `assistant.reasoning_delta`
- `assistant.message_delta`
- `assistant.message`

#### Skills and subagents

- `skill.invoked`
- `subagent.started`
- `subagent.completed`
- `subagent.failed`
- `subagent.selected`
- `subagent.deselected`

#### Aborts and control flow

- `abort`

There are many more event types in `generated/session-events.ts`; the file is the source of truth whenever we expand projection coverage.

## Session lifecycle events on the client

These are distinct from per-session `SessionEvent`.
They are emitted by `CopilotClient.on(...)` and track multi-session lifecycle:

- `session.created`
- `session.deleted`
- `session.updated`
- `session.foreground`
- `session.background`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:1025-1062`

## Session listing and foreground session support

The SDK has extra APIs that matter if we ever support more of the CLI/TUI lifecycle:

- `listSessions(filter?)`
- `getLastSessionId()`
- `deleteSession(sessionId)`
- `getForegroundSessionId()`
- `setForegroundSessionId(sessionId)`

Supporting types:

- `SessionListFilter`
- `SessionMetadata`
- `ForegroundSessionInfo`
- `SessionContext`

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts:899-1072`
- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts:843-969`

## Reliability and lifecycle details

Important operational behavior:

1. `autoStart` is on by default.
   - Creating or resuming a session can implicitly start the client.
2. `autoRestart` is on by default.
   - The SDK can recover from CLI crashes.
3. `stop()` is graceful.
   - Prefer this for normal shutdown.
4. `forceStop()` is the hard kill path.
   - Use only when graceful shutdown fails.
5. `disconnect()` preserves resumability.
   - Use it to release live resources without deleting the conversation.
6. `deleteSession()` is destructive.
   - It removes persisted session data.

## Technical preview caveats

The upstream repo explicitly says the SDK is in **Technical Preview**.
That means:

- APIs may still move
- event coverage can expand
- behavior should be treated as evolving rather than frozen

Source:

- `/Volumes/ExData/GitHub/copilot-sdk/README.md`

## Minimal Node example

```ts
import { CopilotClient } from "@github/copilot-sdk";

const client = new CopilotClient();

await client.start();

const models = await client.listModels();

const session = await client.createSession({
  clientName: "t3code",
  model: models[0]?.id,
  streaming: true,
  onPermissionRequest: () => ({ kind: "approved" }),
});

session.on("assistant.message_delta", (event) => {
  console.log(event);
});

await session.send({ prompt: "Summarize this repository." });
```

## Guidance for future t3code work

When updating our integration, prefer these upstream truths:

1. **Use `client.listModels()` for Copilot models**
   - Do not maintain a static SDK catalog unless it is only a fallback.
2. **Treat `generated/session-events.ts` as the source of truth for event coverage**
   - If we are missing a UI behavior, search that file first.
3. **Use `ResumeSessionConfig` instead of reusing raw `SessionConfig` assumptions**
   - Resume has extra semantics like `disableResume`.
4. **Remember that `session.rpc` exposes capabilities beyond the top-level wrapper**
   - Especially plan, model switching, workspace, agent selection, and compaction.
5. **Model capabilities should drive UI**
   - Vision, reasoning effort, and limits should come from runtime metadata.

## Quick lookup summary

### Most important methods

- `client.start()`
- `client.stop()`
- `client.createSession()`
- `client.resumeSession()`
- `client.listModels()`
- `client.getStatus()`
- `client.getAuthStatus()`
- `client.listSessions()`
- `session.send()`
- `session.sendAndWait()`
- `session.getMessages()`
- `session.abort()`
- `session.disconnect()`

### Most important files

- `/Volumes/ExData/GitHub/copilot-sdk/README.md`
- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/index.ts`
- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/client.ts`
- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/session.ts`
- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/types.ts`
- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/generated/rpc.ts`
- `/Volumes/ExData/GitHub/copilot-sdk/nodejs/src/generated/session-events.ts`
