/**
 * CopilotSdkManager - Manages the Copilot SDK client and session lifecycle.
 *
 * Wraps the `@github/copilot-sdk` CopilotClient behind an Effect-friendly
 * interface. Manages a Map of threadId → SDK Session, maps SDK session
 * events to canonical `ProviderRuntimeEvent` types, and handles the
 * approval / user-input flow via Deferred promise resolvers.
 *
 * @module CopilotSdkManager
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import {
  CopilotClient,
  type CopilotSession,
  type SessionEvent,
  type PermissionRequest,
  type PermissionRequestResult,
  type ModelInfo,
} from "@github/copilot-sdk";
import {
  ApprovalRequestId,
  CODEX_REASONING_EFFORT_OPTIONS,
  EventId,
  TurnId,
  RuntimeItemId,
  RuntimeRequestId,
  type CanonicalItemType,
  type CanonicalRequestType,
  type ProviderApprovalDecision,
  type ProviderKind,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderSessionStartInput,
  type ProviderSendTurnInput,
  type ProviderUserInputAnswers,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";

/** Inline types matching the SDK's UserInputRequest/UserInputResponse (not re-exported). */
interface SdkUserInputRequest {
  question: string;
  choices?: string[];
  allowFreeform?: boolean;
}

interface SdkUserInputResponse {
  answer: string;
  wasFreeform: boolean;
}

const PROVIDER: ProviderKind = "copilot";

// ── Session context stored per thread ──────────────────────────────────

interface SessionContext {
  readonly session: CopilotSession;
  readonly threadId: ThreadId;
  readonly sdkSessionId: string;
  readonly createdAt: string;
  model: string | undefined;
  cwd: string | undefined;
  runtimeMode: RuntimeMode;
  status: ProviderSession["status"];
  activeTurnId: TurnId | undefined;
  /** Pending permission request resolvers keyed by generated requestId. */
  readonly pendingApprovals: Map<
    string,
    {
      readonly resolve: (result: PermissionRequestResult) => void;
      readonly requestType: CanonicalRequestType;
      readonly runtimeRequestId: RuntimeRequestId;
    }
  >;
  /** Pending user-input request resolvers keyed by generated requestId. */
  readonly pendingUserInputs: Map<
    string,
    (result: SdkUserInputResponse) => void
  >;
  /** Unsubscribe function for the session event handler. */
  readonly unsubscribe: () => void;
}

// ── ID helpers ─────────────────────────────────────────────────────────

function makeEventId(): EventId {
  return EventId.makeUnsafe(randomUUID());
}

function makeRequestId(): ApprovalRequestId {
  return ApprovalRequestId.makeUnsafe(randomUUID());
}

function makeRuntimeItemId(id?: string): RuntimeItemId {
  return RuntimeItemId.makeUnsafe(id ?? randomUUID());
}

function makeRuntimeRequestId(id?: string): RuntimeRequestId {
  return RuntimeRequestId.makeUnsafe(id ?? randomUUID());
}

function nowIso(): string {
  return new Date().toISOString();
}

function parsePlanMarkdownToRuntimeSteps(
  planMarkdown: string,
): Array<{ step: string; status: "pending" | "inProgress" | "completed" }> {
  const steps = planMarkdown
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .flatMap((line) => {
      const checkboxMatch = /^[-*]\s+\[(?<checked>[ xX])\]\s+(?<step>.+)$/u.exec(line);
      const checked = checkboxMatch?.groups?.checked;
      if (checkboxMatch?.groups?.step && checked) {
        return [
          {
            step: checkboxMatch.groups.step.trim(),
            status: checked.toLowerCase() === "x" ? ("completed" as const) : ("pending" as const),
          },
        ];
      }

      const bulletMatch = /^(?:[-*]|\d+\.)\s+(?<step>.+)$/u.exec(line);
      if (bulletMatch?.groups?.step) {
        return [{ step: bulletMatch.groups.step.trim(), status: "pending" as const }];
      }

      return [];
    })
    .filter((entry) => entry.step.length > 0);

  return steps.length > 0 ? steps : [{ step: "Plan updated", status: "inProgress" }];
}

function isReasoningEffort(value: unknown): value is (typeof CODEX_REASONING_EFFORT_OPTIONS)[number] {
  return typeof value === "string" && CODEX_REASONING_EFFORT_OPTIONS.includes(value as never);
}

// ── Event-base builder ─────────────────────────────────────────────────

function eventBase(
  threadId: ThreadId,
  turnId?: TurnId,
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  return {
    eventId: makeEventId(),
    provider: PROVIDER,
    threadId,
    createdAt: nowIso(),
    ...(turnId !== undefined ? { turnId } : {}),
  };
}

function eventBaseWithItem(
  threadId: ThreadId,
  turnId?: TurnId,
  itemId?: RuntimeItemId,
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  return {
    eventId: makeEventId(),
    provider: PROVIDER,
    threadId,
    createdAt: nowIso(),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
  };
}

function eventBaseWithRequest(
  threadId: ThreadId,
  turnId?: TurnId,
  requestId?: RuntimeRequestId,
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  return {
    eventId: makeEventId(),
    provider: PROVIDER,
    threadId,
    createdAt: nowIso(),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

// ── Canonical type mappers ─────────────────────────────────────────────

function toCanonicalItemType(toolName: unknown): CanonicalItemType {
  const name = typeof toolName === "string" ? toolName.toLowerCase() : "";
  if (name.includes("shell") || name.includes("exec") || name.includes("command")) {
    return "command_execution";
  }
  if (name.includes("write") || name.includes("patch") || name.includes("edit")) {
    return "file_change";
  }
  if (name.includes("read") || name.includes("view") || name.includes("cat")) {
    return "file_change";
  }
  if (name.includes("search") || name.includes("web") || name.includes("fetch")) {
    return "web_search";
  }
  if (name.includes("agent") || name.includes("subagent") || name.includes("skill")) {
    return "collab_agent_tool_call";
  }
  return "unknown";
}

function toCanonicalRequestType(kind: unknown): CanonicalRequestType {
  const k = typeof kind === "string" ? kind.toLowerCase() : "";
  if (k === "shell") return "exec_command_approval";
  if (k === "write") return "file_change_approval";
  if (k === "read") return "file_read_approval";
  return "unknown";
}

// ── SDK event → ProviderRuntimeEvent mapper ─────────────────────────────

function makeSdkEventRaw(sdkEvent: SessionEvent): ProviderRuntimeEvent["raw"] {
  return {
    source: "copilot.sdk.session-event" as const,
    method: sdkEvent.type,
    payload: sdkEvent,
  };
}

function mapSessionEvent(
  event: SessionEvent,
  threadId: ThreadId,
  ctx: SessionContext,
): ReadonlyArray<ProviderRuntimeEvent> {
  switch (event.type) {
    case "session.start":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "session.started",
          payload: { message: "Copilot SDK session started" },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "session.error":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "runtime.error",
          payload: {
            message: (event.data as { message?: string })?.message ?? "Unknown SDK session error",
            class: "provider_error",
          },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "session.idle":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "turn.completed",
          payload: { state: "completed" },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "assistant.turn_start":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "turn.started",
          payload: {},
          raw: makeSdkEventRaw(event),
        },
      ];

    case "assistant.message_delta": {
      const data = event.data as { messageId?: string; deltaContent?: string };
      if (!data?.deltaContent) return [];
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, makeRuntimeItemId(data?.messageId)),
          type: "content.delta",
          payload: { streamKind: "assistant_text", delta: data.deltaContent },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "assistant.message": {
      const data = event.data as { messageId?: string; content?: string };
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, makeRuntimeItemId(data?.messageId)),
          type: "item.completed",
          payload: {
            itemType: "assistant_message",
            status: "completed",
            title: "Assistant message",
            ...(data?.content ? { detail: data.content } : {}),
            data: event.data,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "assistant.reasoning_delta": {
      const data = event.data as { reasoningId?: string; deltaContent?: string };
      if (!data?.deltaContent) return [];
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, makeRuntimeItemId(data?.reasoningId)),
          type: "content.delta",
          payload: { streamKind: "reasoning_text", delta: data.deltaContent },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "assistant.reasoning": {
      const data = event.data as { reasoningId?: string; content?: string };
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, makeRuntimeItemId(data?.reasoningId)),
          type: "item.completed",
          payload: {
            itemType: "reasoning",
            status: "completed",
            title: "Reasoning",
            ...(data?.content ? { detail: data.content } : {}),
            data: event.data,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "tool.execution_start": {
      const data = event.data as { toolName?: string; toolCallId?: string };
      const itemId = makeRuntimeItemId(data?.toolCallId);
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, itemId),
          type: "item.started",
          payload: {
            itemType: toCanonicalItemType(data?.toolName),
            status: "inProgress",
            title: data?.toolName ?? "Tool execution",
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "tool.execution_complete": {
      const data = event.data as { toolName?: string; toolCallId?: string };
      const itemId = makeRuntimeItemId(data?.toolCallId);
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, itemId),
          type: "item.completed",
          payload: {
            itemType: toCanonicalItemType(data?.toolName),
            status: "completed",
            title: data?.toolName ?? "Tool execution",
            data: event.data,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "permission.requested": {
      const data = event.data as Record<string, unknown> | undefined;
      const requestId = makeRuntimeRequestId(data?.toolCallId as string | undefined);
      return [
        {
          ...eventBaseWithRequest(threadId, ctx.activeTurnId, requestId),
          type: "request.opened",
          payload: {
            requestType: toCanonicalRequestType(data?.kind),
            detail: data?.command as string | undefined,
            args: event.data,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "permission.completed": {
      const data = event.data as Record<string, unknown> | undefined;
      const requestId = makeRuntimeRequestId(data?.requestId as string | undefined);
      return [
        {
          ...eventBaseWithRequest(threadId, ctx.activeTurnId, requestId),
          type: "request.resolved",
          payload: {
            requestType: "unknown",
            decision: data?.result as string | undefined,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "assistant.turn_end":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "turn.completed",
          payload: { state: "completed" },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "assistant.usage": {
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "thread.token-usage.updated",
          payload: { usage: event.data },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "session.title_changed": {
      const data = event.data as { title?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "thread.metadata.updated",
          payload: {
            ...(data?.title ? { name: data.title } : {}),
            metadata: event.data as Record<string, unknown>,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "tool.execution_partial_result":
    case "tool.execution_progress": {
      const data = event.data as { toolName?: string; toolCallId?: string };
      const itemId = makeRuntimeItemId(data?.toolCallId);
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, itemId),
          type: "tool.progress",
          payload: {
            toolName: data?.toolName,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "user_input.requested": {
      const data = event.data as { question?: string; toolCallId?: string };
      const requestId = makeRuntimeRequestId(data?.toolCallId);
      return [
        {
          ...eventBaseWithRequest(threadId, ctx.activeTurnId, requestId),
          type: "user-input.requested",
          payload: {
            questions: [
              {
                id: data?.toolCallId ?? randomUUID(),
                header: "User Input",
                question: data?.question ?? "Input requested",
                options: [],
              },
            ],
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "user_input.completed": {
      const data = event.data as { toolCallId?: string; answer?: string };
      const requestId = makeRuntimeRequestId(data?.toolCallId);
      return [
        {
          ...eventBaseWithRequest(threadId, ctx.activeTurnId, requestId),
          type: "user-input.resolved",
          payload: {
            answers: { answer: data?.answer ?? "" },
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "assistant.streaming_delta": {
      const data = event.data as { content?: string };
      if (!data?.content) return [];
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "content.delta",
          payload: { streamKind: "assistant_text", delta: data.content },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    // ── Newly mapped events ────────────────────────────────────────

    case "session.resume":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "session.started",
          payload: { message: "Copilot SDK session resumed" },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "session.info": {
      const data = event.data as { infoType?: string; message?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "runtime.warning",
          payload: { message: data?.message ?? "Info", detail: data?.infoType },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "session.warning": {
      const data = event.data as { warningType?: string; message?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "runtime.warning",
          payload: { message: data?.message ?? "Warning", detail: data?.warningType },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "session.model_change": {
      const data = event.data as { previousModel?: string; newModel?: string };
      ctx.model = data?.newModel;
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "thread.metadata.updated",
          payload: {
            metadata: { model: data?.newModel, previousModel: data?.previousModel },
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "session.mode_changed": {
      const data = event.data as { previousMode?: string; newMode?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "thread.metadata.updated",
          payload: {
            metadata: { mode: data?.newMode, previousMode: data?.previousMode },
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "session.plan_changed": {
      const data = event.data as { operation?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "turn.plan.updated",
          payload: {
            explanation: `Plan ${data?.operation ?? "updated"}`,
            plan: [{ step: `Plan ${data?.operation ?? "updated"}`, status: "inProgress" as const }],
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "session.workspace_file_changed": {
      const data = event.data as { path?: string; operation?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "item.completed",
          payload: {
            itemType: "file_change",
            status: "completed",
            title: `File ${data?.operation ?? "changed"}: ${data?.path ?? "unknown"}`,
            data: event.data,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "session.compaction_start":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "item.started",
          payload: {
            itemType: "context_compaction",
            status: "inProgress",
            title: "Context compaction",
          },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "session.compaction_complete":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "item.completed",
          payload: {
            itemType: "context_compaction",
            status: "completed",
            title: "Context compaction",
            data: event.data,
          },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "session.task_complete":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "turn.completed",
          payload: { state: "completed" },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "session.context_changed":
    case "session.usage_info":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "runtime.warning",
          payload: {
            message: (event.data as { message?: string })?.message ?? event.type,
          },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "session.shutdown":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "session.exited",
          payload: { reason: "shutdown" },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "assistant.intent": {
      const data = event.data as { intent?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "item.updated",
          payload: {
            itemType: "reasoning",
            status: "inProgress",
            title: data?.intent ?? "Thinking...",
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "tool.user_requested": {
      const data = event.data as { toolName?: string; toolCallId?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "item.started",
          payload: {
            itemType: toCanonicalItemType(data?.toolName),
            status: "inProgress",
            title: `User requested: ${data?.toolName ?? "tool"}`,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "abort":
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "turn.aborted",
          payload: { reason: "user_cancelled" },
          raw: makeSdkEventRaw(event),
        },
      ];

    case "skill.invoked": {
      const data = event.data as { skillName?: string; toolCallId?: string };
      const itemId = makeRuntimeItemId(data?.toolCallId);
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, itemId),
          type: "item.started",
          payload: {
            itemType: "collab_agent_tool_call",
            status: "inProgress",
            title: `Skill: ${data?.skillName ?? "unknown"}`,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "subagent.started": {
      const data = event.data as {
        toolCallId?: string;
        agentDisplayName?: string;
        agentName?: string;
        agentDescription?: string;
      };
      const itemId = makeRuntimeItemId(data?.toolCallId);
      const agentName = data?.agentDisplayName ?? data?.agentName ?? "subagent";
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, itemId),
          type: "item.started",
          payload: {
            itemType: "collab_agent_tool_call",
            status: "inProgress",
            title: `Subagent: ${agentName}`,
            ...(data?.agentDescription ? { detail: data.agentDescription } : {}),
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "subagent.completed": {
      const data = event.data as { toolCallId?: string; agentDisplayName?: string; agentName?: string };
      const itemId = makeRuntimeItemId(data?.toolCallId);
      const agentName = data?.agentDisplayName ?? data?.agentName ?? "subagent";
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, itemId),
          type: "item.completed",
          payload: {
            itemType: "collab_agent_tool_call",
            status: "completed",
            title: `Subagent finished: ${agentName}`,
            data: event.data,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "subagent.failed": {
      const data = event.data as { toolCallId?: string; agentDisplayName?: string; agentName?: string; error?: string };
      const itemId = makeRuntimeItemId(data?.toolCallId);
      const agentName = data?.agentDisplayName ?? data?.agentName ?? "subagent";
      return [
        {
          ...eventBaseWithItem(threadId, ctx.activeTurnId, itemId),
          type: "item.completed",
          payload: {
            itemType: "collab_agent_tool_call",
            status: "completed",
            title: `Subagent failed: ${agentName}`,
            ...(data?.error ? { detail: data.error } : {}),
            data: event.data,
          },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    case "system.message": {
      const data = event.data as { content?: string };
      return [
        {
          ...eventBase(threadId, ctx.activeTurnId),
          type: "runtime.warning",
          payload: { message: data?.content ?? "System message" },
          raw: makeSdkEventRaw(event),
        },
      ];
    }

    default:
      // Remaining events (hook.*, elicitation.*, external_tool.*, command.*,
      // exit_plan_mode.*, pending_messages.*, session.handoff, session.truncation,
      // session.snapshot_rewind, subagent.selected/deselected, user.message)
      // are logged but not mapped to runtime events.
      return [];
  }
}

// ── Manager class ──────────────────────────────────────────────────────

export interface CopilotSdkManagerConfig {
  readonly cliPath?: string;
  readonly cwd?: string;
  readonly githubToken?: string;
}

export interface CopilotSdkManagerEvents {
  runtimeEvent: [event: ProviderRuntimeEvent];
}

export class CopilotSdkManager extends EventEmitter<CopilotSdkManagerEvents> {
  private client: CopilotClient | undefined;
  private readonly sessions = new Map<string, SessionContext>();
  private readonly config: CopilotSdkManagerConfig;

  constructor(config?: CopilotSdkManagerConfig) {
    super();
    this.config = config ?? {};
  }

  // ── Client lifecycle ──────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.client) return;
    this.client = new CopilotClient({
      ...(this.config.cliPath ? { cliPath: this.config.cliPath } : {}),
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      ...(this.config.githubToken ? { githubToken: this.config.githubToken } : {}),
      autoStart: true,
    });
    await this.client.start();
  }

  async stop(): Promise<void> {
    if (!this.client) return;
    for (const threadId of Array.from(this.sessions.keys())) {
      this.stopSession(threadId as ThreadId);
    }
    try {
      await this.client.stop();
    } catch {
      try {
        await this.client.forceStop();
      } catch {
        // Swallow finalizer failures.
      }
    }
    this.client = undefined;
  }

  // ── Model listing ─────────────────────────────────────────────────

  async listModels(): Promise<ModelInfo[]> {
    await this.ensureClient();
    return this.client!.listModels();
  }

  // ── Session management ────────────────────────────────────────────

  async createSession(
    input: ProviderSessionStartInput,
  ): Promise<ProviderSession> {
    await this.ensureClient();
    const threadId = input.threadId;

    const reasoningEffort = input.modelOptions?.copilot?.reasoningEffort;

    const session = await this.client!.createSession({
      clientName: "t3code",
      ...(input.model ? { model: input.model } : {}),
      ...(input.cwd ? { workingDirectory: input.cwd } : {}),
      ...(isReasoningEffort(reasoningEffort) ? { reasoningEffort } : {}),
      streaming: input.assistantDeliveryMode === "streaming",
      onPermissionRequest: (request: PermissionRequest, invocation) => {
        return this.handlePermissionRequest(threadId, request, invocation);
      },
      onUserInputRequest: (request: SdkUserInputRequest, invocation: { sessionId: string }) => {
        return this.handleUserInputRequest(threadId, request, invocation);
      },
    });

    const now = nowIso();
    const ctx: SessionContext = {
      session,
      threadId,
      sdkSessionId: session.sessionId,
      createdAt: now,
      model: input.model,
      cwd: input.cwd,
      runtimeMode: input.runtimeMode,
      status: "ready",
      activeTurnId: undefined,
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      unsubscribe: session.on((event: SessionEvent) => {
        this.handleSessionEvent(threadId, event);
      }),
    };

    this.sessions.set(threadId, ctx);

    return {
      provider: PROVIDER,
      status: "ready",
      runtimeMode: input.runtimeMode,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.model ? { model: input.model } : {}),
      threadId,
      createdAt: now,
      updatedAt: now,
    };
  }

  async sendTurn(
    input: ProviderSendTurnInput,
  ): Promise<{ turnId: TurnId; resumeCursor?: unknown }> {
    const ctx = this.getSessionContext(input.threadId);
    const turnId = TurnId.makeUnsafe(randomUUID());
    ctx.activeTurnId = turnId;
    ctx.status = "running";

    // Map attachments — currently only image attachments in contracts, SDK supports file/directory/selection
    const sdkAttachments: Array<{ type: "file"; path: string; displayName?: string }> = [];
    if (input.attachments) {
      for (const att of input.attachments) {
        // Currently ChatAttachment only contains image type — forward name as best-effort
        if ("name" in att) {
          sdkAttachments.push({
            type: "file",
            path: att.name,
            displayName: att.name,
          });
        }
      }
    }

    const messageId = await ctx.session.send({
      prompt: input.input ?? "",
      ...(sdkAttachments.length > 0 ? { attachments: sdkAttachments } : {}),
    });

    return { turnId, resumeCursor: messageId };
  }

  async interruptTurn(threadId: ThreadId, _turnId?: TurnId): Promise<void> {
    const ctx = this.getSessionContext(threadId);
    await ctx.session.abort();
    ctx.status = "ready";
  }

  respondToApproval(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ): void {
    const ctx = this.getSessionContext(threadId);
    const pendingRequest = ctx.pendingApprovals.get(requestId);
    if (!pendingRequest) {
      throw new Error(`No pending approval for request ${requestId} on thread ${threadId}`);
    }
    ctx.pendingApprovals.delete(requestId);

    const result: PermissionRequestResult =
      decision === "accept" || decision === "acceptForSession"
        ? { kind: "approved" }
        : { kind: "denied-interactively-by-user" };
    this.emit("runtimeEvent", {
      ...eventBaseWithRequest(threadId, ctx.activeTurnId, pendingRequest.runtimeRequestId),
      type: "request.resolved",
      payload: {
        requestType: pendingRequest.requestType,
        decision: result.kind,
      },
    } satisfies ProviderRuntimeEvent);
    pendingRequest.resolve(result);
  }

  respondToUserInput(
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
  ): void {
    const ctx = this.getSessionContext(threadId);
    const resolver = ctx.pendingUserInputs.get(requestId);
    if (!resolver) {
      throw new Error(`No pending user input for request ${requestId} on thread ${threadId}`);
    }
    ctx.pendingUserInputs.delete(requestId);

    const firstAnswer =
      typeof answers === "object" && answers !== null
        ? (Object.values(answers)[0] as string) ?? ""
        : String(answers ?? "");

    resolver({ answer: firstAnswer, wasFreeform: true });
  }

  stopSession(threadId: ThreadId): void {
    const ctx = this.sessions.get(threadId);
    if (!ctx) return;
    ctx.unsubscribe();
    ctx.status = "closed";
    // Reject all pending approvals
    for (const pendingRequest of ctx.pendingApprovals.values()) {
      pendingRequest.resolve({ kind: "denied-interactively-by-user" });
    }
    ctx.pendingApprovals.clear();
    // Fire-and-forget disconnect
    ctx.session.disconnect().catch(() => {});
    this.sessions.delete(threadId);
  }

  hasSession(threadId: ThreadId): boolean {
    return this.sessions.has(threadId);
  }

  listSessions(): ReadonlyArray<ProviderSession> {
    const result: ProviderSession[] = [];
    for (const ctx of this.sessions.values()) {
      result.push({
        provider: PROVIDER,
        status: ctx.status,
        runtimeMode: ctx.runtimeMode,
        ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
        ...(ctx.model ? { model: ctx.model } : {}),
        threadId: ctx.threadId,
        ...(ctx.activeTurnId !== undefined ? { activeTurnId: ctx.activeTurnId } : {}),
        createdAt: ctx.createdAt,
        updatedAt: nowIso(),
      });
    }
    return result;
  }

  stopAll(): void {
    for (const threadId of Array.from(this.sessions.keys())) {
      this.stopSession(threadId as ThreadId);
    }
  }

  // ── Thread history ───────────────────────────────────────────────

  async readThread(threadId: ThreadId): Promise<{
    threadId: ThreadId;
    turns: ReadonlyArray<{ id: TurnId; items: ReadonlyArray<unknown> }>;
  }> {
    const ctx = this.getSessionContext(threadId);
    const events = await ctx.session.getMessages();

    // Group events into turns by assistant.turn_start / assistant.turn_end boundaries
    const turns: Array<{ id: TurnId; items: unknown[] }> = [];
    let currentTurn: { id: TurnId; items: unknown[] } | null = null;

    for (const event of events) {
      if (event.type === "assistant.turn_start") {
        currentTurn = { id: TurnId.makeUnsafe(event.id), items: [] };
        turns.push(currentTurn);
      } else if (event.type === "assistant.turn_end") {
        currentTurn = null;
      } else if (currentTurn) {
        currentTurn.items.push(event);
      }
    }

    return { threadId, turns };
  }

  // ── Session resumption ───────────────────────────────────────────

  async resumeSession(
    threadId: ThreadId,
    sdkSessionId: string,
    input: ProviderSessionStartInput,
  ): Promise<ProviderSession> {
    await this.ensureClient();

    const reasoningEffort = input.modelOptions?.copilot?.reasoningEffort;

    const session = await this.client!.resumeSession(sdkSessionId, {
      clientName: "t3code",
      ...(input.model ? { model: input.model } : {}),
      ...(isReasoningEffort(reasoningEffort) ? { reasoningEffort } : {}),
      streaming: input.assistantDeliveryMode === "streaming",
      onPermissionRequest: (request: PermissionRequest, invocation) => {
        return this.handlePermissionRequest(threadId, request, invocation);
      },
      onUserInputRequest: (request: SdkUserInputRequest, invocation: { sessionId: string }) => {
        return this.handleUserInputRequest(threadId, request, invocation);
      },
    });

    const now = nowIso();
    const ctx: SessionContext = {
      session,
      threadId,
      sdkSessionId: session.sessionId,
      createdAt: now,
      model: input.model,
      cwd: input.cwd,
      runtimeMode: input.runtimeMode,
      status: "ready",
      activeTurnId: undefined,
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      unsubscribe: session.on((event: SessionEvent) => {
        this.handleSessionEvent(threadId, event);
      }),
    };

    this.sessions.set(threadId, ctx);

    return {
      provider: PROVIDER,
      status: "ready",
      runtimeMode: input.runtimeMode,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.model ? { model: input.model } : {}),
      threadId,
      createdAt: now,
      updatedAt: now,
    };
  }

  /** Get the SDK session ID for a given thread, useful for persistence. */
  getSdkSessionId(threadId: ThreadId): string | undefined {
    return this.sessions.get(threadId)?.sdkSessionId;
  }

  // ── Internal helpers ──────────────────────────────────────────────

  private async ensureClient(): Promise<void> {
    if (!this.client) {
      await this.start();
    }
  }

  private getSessionContext(threadId: ThreadId): SessionContext {
    const ctx = this.sessions.get(threadId);
    if (!ctx) {
      throw new Error(`Unknown provider session: ${threadId}`);
    }
    return ctx;
  }

  private handleSessionEvent(
    threadId: ThreadId,
    event: SessionEvent,
  ): void {
    const ctx = this.sessions.get(threadId);
    if (!ctx) return;
    if (event.type === "session.plan_changed") {
      void this.handlePlanChangedEvent(threadId, event, ctx);
      return;
    }
    const runtimeEvents = mapSessionEvent(event, threadId, ctx);
    if (runtimeEvents.length === 0) return;

    for (const re of runtimeEvents) {
      this.emit("runtimeEvent", re);
    }
  }

  private async handlePlanChangedEvent(
    threadId: ThreadId,
    event: Extract<SessionEvent, { type: "session.plan_changed" }>,
    ctx: SessionContext,
  ): Promise<void> {
    const operation = (event.data as { operation?: string })?.operation ?? "updated";
    try {
      const planState = await ctx.session.rpc.plan.read();
      const planMarkdown = typeof planState.content === "string" ? planState.content.trim() : "";
      const plan =
        operation === "delete" || planMarkdown.length === 0
          ? [{ step: "Plan deleted", status: "completed" as const }]
          : parsePlanMarkdownToRuntimeSteps(planMarkdown);
      this.emit("runtimeEvent", {
        ...eventBase(threadId, ctx.activeTurnId),
        type: "turn.plan.updated",
        payload: {
          explanation: operation === "delete" ? "Plan deleted" : `Plan ${operation}`,
          plan,
        },
        raw: makeSdkEventRaw(event),
      } satisfies ProviderRuntimeEvent);
      return;
    } catch {
      for (const runtimeEvent of mapSessionEvent(event, threadId, ctx)) {
        this.emit("runtimeEvent", runtimeEvent);
      }
    }
  }

  private handlePermissionRequest(
    threadId: ThreadId,
    request: PermissionRequest,
    _invocation: { sessionId: string },
  ): Promise<PermissionRequestResult> {
    const ctx = this.sessions.get(threadId);
    if (!ctx) {
      return Promise.resolve({ kind: "denied-interactively-by-user" });
    }
    if (ctx.runtimeMode === "full-access") {
      return Promise.resolve({ kind: "approved" });
    }

    const requestId = makeRequestId();
    const runtimeRequestId = makeRuntimeRequestId(requestId);
    const requestType = toCanonicalRequestType(request.kind);

    const runtimeEvent: ProviderRuntimeEvent = {
      ...eventBaseWithRequest(threadId, ctx.activeTurnId, runtimeRequestId),
      type: "request.opened",
      payload: {
        requestType,
        detail: JSON.stringify(request),
        args: request,
      },
    };
    this.emit("runtimeEvent", runtimeEvent);

    return new Promise<PermissionRequestResult>((resolve) => {
      ctx.pendingApprovals.set(requestId, {
        resolve,
        requestType,
        runtimeRequestId,
      });
    });
  }

  private handleUserInputRequest(
    threadId: ThreadId,
    request: SdkUserInputRequest,
    _invocation: { sessionId: string },
  ): Promise<SdkUserInputResponse> {
    const ctx = this.sessions.get(threadId);
    if (!ctx) {
      return Promise.resolve({ answer: "", wasFreeform: true });
    }

    const requestId = makeRequestId();
    const runtimeRequestId = makeRuntimeRequestId(requestId);

    const runtimeEvent: ProviderRuntimeEvent = {
      ...eventBaseWithRequest(threadId, ctx.activeTurnId, runtimeRequestId),
      type: "user-input.requested",
      payload: {
        questions: [
          {
            id: requestId,
            header: "User Input",
            question: request.question,
            options:
              request.choices?.map((c: string) => ({
                label: c,
                description: c,
              })) ?? [],
          },
        ],
      },
    };
    this.emit("runtimeEvent", runtimeEvent);

    return new Promise<SdkUserInputResponse>((resolve) => {
      ctx.pendingUserInputs.set(requestId, resolve);
    });
  }
}
