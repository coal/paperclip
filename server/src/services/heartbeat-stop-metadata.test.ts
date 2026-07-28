import { describe, expect, it } from "vitest";
import {
  buildHeartbeatRunStopMetadata,
  mergeHeartbeatRunStopMetadata,
  resolveHeartbeatRunTimeoutPolicy,
} from "./heartbeat-stop-metadata.js";

describe("heartbeat stop metadata", () => {
  it("keeps local coding adapters at no timeout by default", () => {
    for (const adapterType of [
      "codex_local",
      "claude_local",
      "cursor",
      "gemini_local",
      "opencode_local",
      "pi_local",
      "process",
    ]) {
      expect(resolveHeartbeatRunTimeoutPolicy(adapterType, {})).toEqual({
        effectiveTimeoutSec: 0,
        timeoutConfigured: false,
        timeoutSource: "default",
      });
    }
  });

  it("records configured timeout policy and timeout stop reason", () => {
    const metadata = buildHeartbeatRunStopMetadata({
      adapterType: "codex_local",
      adapterConfig: { timeoutSec: 45 },
      outcome: "timed_out",
      errorCode: "timeout",
      errorMessage: "Timed out after 45s",
    });

    expect(metadata).toEqual({
      effectiveTimeoutSec: 45,
      timeoutConfigured: true,
      timeoutSource: "config",
      stopReason: "timeout",
      timeoutFired: true,
    });
  });

  it("distinguishes budget cancellation from manual cancellation", () => {
    expect(
      buildHeartbeatRunStopMetadata({
        adapterType: "codex_local",
        adapterConfig: {},
        outcome: "cancelled",
        errorCode: "cancelled",
        errorMessage: "Cancelled due to budget pause",
      }).stopReason,
    ).toBe("budget_paused");

    expect(
      buildHeartbeatRunStopMetadata({
        adapterType: "codex_local",
        adapterConfig: {},
        outcome: "cancelled",
        errorCode: "cancelled",
        errorMessage: "Cancelled by control plane",
      }).stopReason,
    ).toBe("cancelled");
  });

  it("normalizes max-turn exhaustion stop reasons", () => {
    expect(
      buildHeartbeatRunStopMetadata({
        adapterType: "claude_local",
        adapterConfig: {},
        outcome: "failed",
        errorCode: "turn_limit_exhausted",
        errorMessage: "turn limit reached",
      }).stopReason,
    ).toBe("max_turns_exhausted");

    const merged = mergeHeartbeatRunStopMetadata(
      { stopReason: "turn_limit_exhausted" },
      buildHeartbeatRunStopMetadata({
        adapterType: "claude_local",
        adapterConfig: {},
        outcome: "failed",
        errorCode: "adapter_failed",
      }),
    );
    expect(merged.stopReason).toBe("max_turns_exhausted");
  });

  it("prioritizes succeeded outcome over inconsistent max-turn error metadata", () => {
    expect(
      buildHeartbeatRunStopMetadata({
        adapterType: "claude_local",
        adapterConfig: {},
        outcome: "succeeded",
        errorCode: "max_turns_exhausted",
      }).stopReason,
    ).toBe("completed");
  });

  it("preserves existing result fields when merging stop metadata", () => {
    const result = mergeHeartbeatRunStopMetadata(
      { summary: "done" },
      buildHeartbeatRunStopMetadata({
        adapterType: "openclaw_gateway",
        adapterConfig: {},
        outcome: "succeeded",
      }),
    );

    expect(result).toMatchObject({
      summary: "done",
      stopReason: "completed",
      effectiveTimeoutSec: 120,
      timeoutConfigured: true,
      timeoutSource: "default",
      timeoutFired: false,
    });
  });

  describe("completed_dirty_exit survives persistence (SYN-2891)", () => {
    // Measured 2026-07-28: the adapter set stopReason correctly (dirtyExitCode
    // landed on 24/24 rows) and the merge clobbered it to "completed", leaving
    // a dirty exit indistinguishable from a clean success once stored.
    it("carries the adapter's completed_dirty_exit through a succeeded outcome", () => {
      const merged = mergeHeartbeatRunStopMetadata(
        { stopReason: "completed_dirty_exit", dirtyExitCode: 143, dirtyExitSignal: null },
        buildHeartbeatRunStopMetadata({
          adapterType: "claude_local",
          adapterConfig: {},
          outcome: "succeeded",
        }),
      );

      expect(merged.stopReason).toBe("completed_dirty_exit");
      expect(merged.dirtyExitCode).toBe(143);
      expect(merged.timeoutFired).toBe(false);
    });

    it("still reports completed for an ordinary clean success", () => {
      const merged = mergeHeartbeatRunStopMetadata(
        { summary: "done" },
        buildHeartbeatRunStopMetadata({
          adapterType: "claude_local",
          adapterConfig: {},
          outcome: "succeeded",
        }),
      );

      expect(merged.stopReason).toBe("completed");
    });

    it("never invents completed_dirty_exit from the outcome alone", () => {
      expect(
        buildHeartbeatRunStopMetadata({
          adapterType: "claude_local",
          adapterConfig: {},
          outcome: "succeeded",
        }).stopReason,
      ).toBe("completed");
    });

    it("does not let a dirty exit mask a genuine terminal reason", () => {
      // A timed-out run is a real failure; the adapter must not be able to
      // relabel it as a merely-dirty success.
      const merged = mergeHeartbeatRunStopMetadata(
        { stopReason: "timeout" },
        buildHeartbeatRunStopMetadata({
          adapterType: "claude_local",
          adapterConfig: {},
          outcome: "timed_out",
        }),
      );

      expect(merged.stopReason).toBe("timeout");
    });
  });
});
