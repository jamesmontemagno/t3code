/**
 * CopilotSdkAdapterLive - Scoped live implementation for the Copilot SDK provider adapter.
 *
 * Wraps `CopilotSdkManager` behind the `CopilotSdkAdapter` service contract and
 * maps manager failures into the shared `ProviderAdapterError` algebra.
 *
 * @module CopilotSdkAdapterLive
 */
import { type ProviderRuntimeEvent } from "@t3tools/contracts";
import { Effect, Layer, Queue, Stream } from "effect";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import {
  CopilotSdkAdapter,
  type CopilotSdkAdapterShape,
  type CopilotModelInfo,
} from "../Services/CopilotSdkAdapter.ts";
import { CopilotSdkManager, type CopilotSdkManagerConfig } from "../../copilotSdkManager.ts";
import { type EventNdjsonLogger } from "./EventNdjsonLogger.ts";

const PROVIDER = "copilot" as const;

export interface CopilotSdkAdapterLiveOptions {
  readonly manager?: CopilotSdkManager;
  readonly managerConfig?: CopilotSdkManagerConfig;
  readonly nativeEventLogger?: EventNdjsonLogger;
}

function toMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  return fallback;
}

function toSessionError(
  threadId: string,
  cause: unknown,
): ProviderAdapterSessionNotFoundError | undefined {
  const normalized = toMessage(cause, "").toLowerCase();
  if (
    normalized.includes("unknown provider session") ||
    normalized.includes("unknown session")
  ) {
    return new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  return undefined;
}

function toRequestError(
  threadId: string,
  method: string,
  cause: unknown,
): ProviderAdapterError {
  const sessionError = toSessionError(threadId, cause);
  if (sessionError) return sessionError;
  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method,
    detail: toMessage(cause, `${method} failed`),
    cause,
  });
}

const makeCopilotSdkAdapter = (options?: CopilotSdkAdapterLiveOptions) =>
  Effect.gen(function* () {
    const manager = yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (options?.manager) {
          return options.manager;
        }
        return new CopilotSdkManager(options?.managerConfig);
      }),
      (mgr) =>
        Effect.sync(() => {
          try {
            mgr.stopAll();
          } catch {
            // Finalizers should never fail and block shutdown.
          }
        }),
    );

    // ── Adapter method implementations ────────────────────────────────

    const startSession: CopilotSdkAdapterShape["startSession"] = (input) => {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return Effect.fail(
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          }),
        );
      }

      return Effect.tryPromise({
        try: () => manager.createSession(input),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: input.threadId,
            detail: toMessage(cause, "Failed to start Copilot SDK adapter session."),
            cause,
          }),
      });
    };

    const sendTurn: CopilotSdkAdapterShape["sendTurn"] = (input) =>
      Effect.tryPromise({
        try: () => manager.sendTurn(input),
        catch: (cause) => toRequestError(input.threadId, "turn/start", cause),
      }).pipe(
        Effect.map((result) => ({
          ...result,
          threadId: input.threadId,
        })),
      );

    const interruptTurn: CopilotSdkAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.tryPromise({
        try: () => manager.interruptTurn(threadId, turnId),
        catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
      });

    const readThread: CopilotSdkAdapterShape["readThread"] = (threadId) =>
      Effect.tryPromise({
        try: () => manager.readThread(threadId),
        catch: (cause) => toRequestError(threadId, "thread/read", cause),
      });

    const rollbackThread: CopilotSdkAdapterShape["rollbackThread"] = (_threadId) =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "thread/rollback",
          detail: "Thread rollback is not supported by the Copilot SDK adapter.",
        }),
      );

    const respondToRequest: CopilotSdkAdapterShape["respondToRequest"] = (
      threadId,
      requestId,
      decision,
    ) =>
      Effect.try({
        try: () => manager.respondToApproval(threadId, requestId, decision),
        catch: (cause) =>
          toRequestError(threadId, "item/requestApproval/decision", cause),
      });

    const respondToUserInput: CopilotSdkAdapterShape["respondToUserInput"] = (
      threadId,
      requestId,
      answers,
    ) =>
      Effect.try({
        try: () => manager.respondToUserInput(threadId, requestId, answers),
        catch: (cause) =>
          toRequestError(threadId, "item/tool/requestUserInput", cause),
      });

    const stopSession: CopilotSdkAdapterShape["stopSession"] = (threadId) =>
      Effect.sync(() => {
        manager.stopSession(threadId);
      });

    const listSessions: CopilotSdkAdapterShape["listSessions"] = () =>
      Effect.sync(() => manager.listSessions());

    const hasSession: CopilotSdkAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => manager.hasSession(threadId));

    const stopAll: CopilotSdkAdapterShape["stopAll"] = () =>
      Effect.sync(() => {
        manager.stopAll();
      });

    // ── Event streaming (same pattern as CodexAdapter) ──────────────

    const runtimeEventQueue = yield* Queue.sliding<ProviderRuntimeEvent>(4096);

    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const services = yield* Effect.services<never>();
        const listener = (event: ProviderRuntimeEvent) =>
          Queue.offer(runtimeEventQueue, event).pipe(Effect.runPromiseWith(services));
        manager.on("runtimeEvent", listener);
        return listener;
      }),
      (listener) =>
        Effect.gen(function* () {
          yield* Effect.sync(() => {
            manager.off("runtimeEvent", listener);
          });
          yield* Queue.shutdown(runtimeEventQueue);
        }),
    );

    const listModels: CopilotSdkAdapterShape["listModels"] = () =>
      Effect.tryPromise({
        try: async () => {
          const sdkModels = await manager.listModels();
          return sdkModels.map((m): CopilotModelInfo => {
            const raw = m as unknown as Record<string, unknown>;
            const model: {
              id: string;
              name: string;
              capabilities?: Record<string, unknown>;
              supportedReasoningEfforts?: string[];
              defaultReasoningEffort?: string;
            } = {
              id: (raw.id as string) ?? (raw.name as string) ?? "unknown",
              name: (raw.name as string) ?? (raw.id as string) ?? "unknown",
            };
            if (raw.capabilities != null) {
              model.capabilities = raw.capabilities as Record<string, unknown>;
            }
            if (Array.isArray(raw.supportedReasoningEfforts)) {
              model.supportedReasoningEfforts = raw.supportedReasoningEfforts.filter(
                (entry): entry is string => typeof entry === "string",
              );
            }
            if (typeof raw.defaultReasoningEffort === "string") {
              model.defaultReasoningEffort = raw.defaultReasoningEffort;
            }
            return model;
          });
        },
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "listModels",
            detail: toMessage(cause, "Failed to list models"),
            cause,
          }),
      });

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "restart-session",
      },
      startSession,
      sendTurn,
      interruptTurn,
      readThread,
      rollbackThread,
      respondToRequest,
      respondToUserInput,
      stopSession,
      listSessions,
      hasSession,
      stopAll,
      listModels,
      streamEvents: Stream.fromQueue(runtimeEventQueue),
    } satisfies CopilotSdkAdapterShape;
  });

export const CopilotSdkAdapterLive = Layer.effect(
  CopilotSdkAdapter,
  makeCopilotSdkAdapter(),
);

export function makeCopilotSdkAdapterLive(options?: CopilotSdkAdapterLiveOptions) {
  return Layer.effect(CopilotSdkAdapter, makeCopilotSdkAdapter(options));
}
