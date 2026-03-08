/**
 * CopilotSdkAdapter - Copilot SDK implementation of the generic provider adapter contract.
 *
 * This service owns the Copilot SDK client lifecycle and emits Copilot provider
 * events. It does not perform cross-provider routing, shared event fan-out,
 * or checkpoint orchestration.
 *
 * Uses Effect `ServiceMap.Service` for dependency injection and returns the
 * shared provider-adapter error channel with `provider: "copilot"` context.
 *
 * @module CopilotSdkAdapter
 */
import { ServiceMap, type Effect } from "effect";

import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "./ProviderAdapter.ts";

export interface CopilotModelInfo {
  readonly id: string;
  readonly name: string;
  readonly capabilities?: Record<string, unknown>;
  readonly supportedReasoningEfforts?: ReadonlyArray<string>;
  readonly defaultReasoningEffort?: string;
}

/**
 * CopilotSdkAdapterShape - Service API for the Copilot SDK provider adapter.
 */
export interface CopilotSdkAdapterShape extends ProviderAdapterShape<ProviderAdapterError> {
  readonly provider: "copilot";
  readonly listModels: () => Effect.Effect<ReadonlyArray<CopilotModelInfo>, ProviderAdapterError>;
}

/**
 * CopilotSdkAdapter - Service tag for Copilot SDK provider adapter operations.
 */
export class CopilotSdkAdapter extends ServiceMap.Service<CopilotSdkAdapter, CopilotSdkAdapterShape>()(
  "t3/provider/Services/CopilotSdkAdapter",
) {}
