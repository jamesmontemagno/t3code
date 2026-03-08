import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";

import { ThreadId } from "@t3tools/contracts";

vi.mock("@github/copilot-sdk", () => ({
  CopilotClient: vi.fn(),
}));

import { CopilotSdkManager } from "./copilotSdkManager.ts";

const asThreadId = (value: string): ThreadId => ThreadId.makeUnsafe(value);

describe("CopilotSdkManager", () => {
  it("auto-approves permission requests for full-access sessions", async () => {
    const manager = new CopilotSdkManager();
    const threadId = asThreadId("thread-full-access");
    const runtimeEventListener = vi.fn();
    manager.on("runtimeEvent", runtimeEventListener);

    const sessions = (manager as unknown as { sessions: Map<string, unknown> }).sessions;
    sessions.set(threadId, {
      threadId,
      sdkSessionId: "sdk-session-1",
      createdAt: "2026-03-08T00:00:00.000Z",
      model: undefined,
      cwd: undefined,
      runtimeMode: "full-access",
      status: "ready",
      activeTurnId: undefined,
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      unsubscribe: () => {},
      session: {},
    });

    const result = await (
      manager as unknown as {
        handlePermissionRequest: (
          threadId: ThreadId,
          request: { kind: string; command?: string[] },
          invocation: { sessionId: string },
        ) => Promise<{ kind: string }>;
      }
    ).handlePermissionRequest(
      threadId,
      { kind: "shell", command: ["bun", "lint"] },
      { sessionId: "sdk-session-1" },
    );

    expect(result).toEqual({ kind: "approved" });
    expect(runtimeEventListener).not.toHaveBeenCalled();
    assert.equal(
      (sessions.get(threadId) as { pendingApprovals: Map<string, unknown> }).pendingApprovals.size,
      0,
    );
  });
});
