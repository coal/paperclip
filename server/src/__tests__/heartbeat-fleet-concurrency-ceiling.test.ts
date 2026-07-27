import { afterEach, describe, expect, it } from "vitest";
import {
  DEPENDENCY_NOT_READY_RANK,
  FLEET_CONCURRENCY_CEILING_MAX,
  FLEET_CONCURRENCY_CEILING_MIN,
  QUEUE_AGING_PROMOTION_MS_DEFAULT,
  compareQueuedRunsForAdmission,
  resolveFleetConcurrencyCeiling,
  resolveQueueAgingPromotionMs,
  type QueuedRunAdmissionDescriptor,
} from "../services/heartbeat.ts";
import {
  armDispatchReadiness,
  describeDispatchReadiness,
  isDispatchReady,
  markDispatchReady,
  resetDispatchReadinessForTests,
} from "../services/dispatch-readiness.ts";

/**
 * SYN-2788. Causes 1 and 2 — the runtime half.
 *
 * These cover the pure decision functions. The DB-backed admission path is
 * exercised by the embedded-postgres heartbeat suites; what is asserted here is
 * the part that decides *whether* to dispatch, which is where both defects
 * lived.
 */

describe("SYN-2788 cause 1 — dispatch readiness gate", () => {
  afterEach(() => {
    resetDispatchReadinessForTests();
  });

  it("is open by default so a runtime that never binds a socket is unaffected", () => {
    expect(isDispatchReady()).toBe(true);
    expect(describeDispatchReadiness()).toEqual({ armed: false, ready: false });
  });

  it("closes when armed and opens only once the listener is marked bound", () => {
    armDispatchReadiness();
    expect(isDispatchReady()).toBe(false);

    markDispatchReady();
    expect(isDispatchReady()).toBe(true);
    expect(describeDispatchReadiness()).toEqual({ armed: true, ready: true });
  });

  it("ignores markDispatchReady when nothing armed the gate", () => {
    markDispatchReady();
    expect(describeDispatchReadiness()).toEqual({ armed: false, ready: false });
    // Still open — unarmed is open, it just never transitions to `ready`.
    expect(isDispatchReady()).toBe(true);
  });

  it("re-arming re-closes the gate (a second boot in one process)", () => {
    armDispatchReadiness();
    markDispatchReady();
    expect(isDispatchReady()).toBe(true);

    armDispatchReadiness();
    expect(isDispatchReady()).toBe(false);
  });
});

describe("SYN-2788 cause 2 — fleet concurrency ceiling", () => {
  it("defaults to one run per core", () => {
    expect(resolveFleetConcurrencyCeiling({}, 10)).toBe(10);
    expect(resolveFleetConcurrencyCeiling({}, 4)).toBe(4);
  });

  it("clamps the host-derived default into the supported band", () => {
    expect(resolveFleetConcurrencyCeiling({}, 1)).toBe(FLEET_CONCURRENCY_CEILING_MIN);
    expect(resolveFleetConcurrencyCeiling({}, 512)).toBe(FLEET_CONCURRENCY_CEILING_MAX);
    expect(resolveFleetConcurrencyCeiling({}, 0)).toBe(FLEET_CONCURRENCY_CEILING_MIN);
    expect(resolveFleetConcurrencyCeiling({}, Number.NaN)).toBe(FLEET_CONCURRENCY_CEILING_MIN);
  });

  it("honours an explicit override", () => {
    expect(resolveFleetConcurrencyCeiling({ PAPERCLIP_MAX_CONCURRENT_RUNS_FLEET: "6" }, 10)).toBe(6);
    expect(resolveFleetConcurrencyCeiling({ PAPERCLIP_MAX_CONCURRENT_RUNS_FLEET: " 3 " }, 10)).toBe(3);
  });

  it("treats a non-positive override as an explicit opt-out", () => {
    expect(resolveFleetConcurrencyCeiling({ PAPERCLIP_MAX_CONCURRENT_RUNS_FLEET: "0" }, 10)).toBeNull();
    expect(resolveFleetConcurrencyCeiling({ PAPERCLIP_MAX_CONCURRENT_RUNS_FLEET: "-1" }, 10)).toBeNull();
  });

  it("falls back to the host default on garbage rather than silently disabling the bound", () => {
    // The dangerous failure is a typo that reads as "no ceiling". It must not.
    expect(resolveFleetConcurrencyCeiling({ PAPERCLIP_MAX_CONCURRENT_RUNS_FLEET: "eight" }, 10)).toBe(10);
    expect(resolveFleetConcurrencyCeiling({ PAPERCLIP_MAX_CONCURRENT_RUNS_FLEET: "2.5" }, 10)).toBe(10);
    expect(resolveFleetConcurrencyCeiling({ PAPERCLIP_MAX_CONCURRENT_RUNS_FLEET: "" }, 10)).toBe(10);
  });

  it("clamps an over-large override to the max", () => {
    expect(resolveFleetConcurrencyCeiling({ PAPERCLIP_MAX_CONCURRENT_RUNS_FLEET: "9999" }, 10)).toBe(
      FLEET_CONCURRENCY_CEILING_MAX,
    );
  });
});

describe("SYN-2788 — queue aging window", () => {
  it("defaults to the two-hour window", () => {
    expect(resolveQueueAgingPromotionMs({})).toBe(QUEUE_AGING_PROMOTION_MS_DEFAULT);
  });

  it("honours an override and treats non-positive as disabled", () => {
    expect(resolveQueueAgingPromotionMs({ PAPERCLIP_QUEUE_AGING_PROMOTION_MS: "60000" })).toBe(60_000);
    expect(resolveQueueAgingPromotionMs({ PAPERCLIP_QUEUE_AGING_PROMOTION_MS: "0" })).toBeNull();
  });

  it("falls back to the default on garbage", () => {
    expect(resolveQueueAgingPromotionMs({ PAPERCLIP_QUEUE_AGING_PROMOTION_MS: "soon" })).toBe(
      QUEUE_AGING_PROMOTION_MS_DEFAULT,
    );
  });
});

describe("SYN-2788 — anti-starvation aging term in the admission comparator", () => {
  const NOW = 1_700_000_000_000;
  const AGING_MS = 2 * 60 * 60 * 1000;
  const opts = { nowMs: NOW, agingPromotionMs: AGING_MS };

  const run = (over: Partial<QueuedRunAdmissionDescriptor>): QueuedRunAdmissionDescriptor => ({
    rank: 1,
    priorityRank: 2,
    createdAtMs: NOW,
    ...over,
  });

  const order = (runs: Array<[string, QueuedRunAdmissionDescriptor]>, options = opts) =>
    [...runs]
      .sort(([, left], [, right]) => compareQueuedRunsForAdmission(left, right, options))
      .map(([name]) => name);

  it("preserves rank > priority > FIFO ordering for runs inside the aging window", () => {
    expect(
      order([
        ["fifo-second", run({ createdAtMs: NOW - 2000 })],
        ["low-priority", run({ priorityRank: 4 })],
        ["in-progress", run({ rank: 0 })],
        ["fifo-first", run({ createdAtMs: NOW - 5000 })],
      ]),
    ).toEqual(["in-progress", "fifo-first", "fifo-second", "low-priority"]);
  });

  it("reproduces the starvation: without aging, an old run loses to every newer high-rank arrival", () => {
    const starved = run({ rank: 1, priorityRank: 4, createdAtMs: NOW - 29 * 60 * 60 * 1000 });
    const fresh = run({ rank: 0, priorityRank: 0, createdAtMs: NOW });
    expect(order([["starved", starved], ["fresh", fresh]], { nowMs: NOW, agingPromotionMs: null })).toEqual([
      "fresh",
      "starved",
    ]);
  });

  it("promotes a run that has waited past the aging window above every younger run", () => {
    const starved = run({ rank: 1, priorityRank: 4, createdAtMs: NOW - 29 * 60 * 60 * 1000 });
    const fresh = run({ rank: 0, priorityRank: 0, createdAtMs: NOW });
    expect(order([["fresh", fresh], ["starved", starved]])).toEqual(["starved", "fresh"]);
  });

  it("orders the starved set among itself by rank, then priority, then FIFO", () => {
    const old = (ms: number, over: Partial<QueuedRunAdmissionDescriptor> = {}) =>
      run({ createdAtMs: NOW - ms, ...over });
    expect(
      order([
        ["aged-low", old(3 * 60 * 60 * 1000, { priorityRank: 4 })],
        ["aged-oldest", old(9 * 60 * 60 * 1000)],
        ["aged-in-progress", old(3 * 60 * 60 * 1000, { rank: 0 })],
        ["aged-newer", old(3 * 60 * 60 * 1000)],
      ]),
    ).toEqual(["aged-in-progress", "aged-oldest", "aged-newer", "aged-low"]);
  });

  it("never promotes a dependency-blocked run, however old", () => {
    // Promoting one only walks it into claimQueuedRun's blocked-dependency
    // cancellation sooner; it would burn admission attempts, not deliver work.
    const blocked = run({ rank: DEPENDENCY_NOT_READY_RANK, createdAtMs: NOW - 40 * 60 * 60 * 1000 });
    const fresh = run({ rank: 1, createdAtMs: NOW });
    expect(order([["blocked", blocked], ["fresh", fresh]])).toEqual(["fresh", "blocked"]);
  });

  it("treats the aging boundary as inclusive", () => {
    const atBoundary = run({ priorityRank: 4, createdAtMs: NOW - AGING_MS });
    const justInside = run({ priorityRank: 4, createdAtMs: NOW - AGING_MS + 1 });
    const fresh = run({ rank: 0, priorityRank: 0, createdAtMs: NOW });
    expect(order([["fresh", fresh], ["at-boundary", atBoundary]])).toEqual(["at-boundary", "fresh"]);
    expect(order([["fresh", fresh], ["just-inside", justInside]])).toEqual(["fresh", "just-inside"]);
  });

  it("is a consistent comparator (antisymmetric, and equal descriptors tie)", () => {
    const a = run({ rank: 0, createdAtMs: NOW - 5 * 60 * 60 * 1000 });
    const b = run({ rank: 1, createdAtMs: NOW - 60 * 1000 });
    expect(Math.sign(compareQueuedRunsForAdmission(a, b, opts))).toBe(
      -Math.sign(compareQueuedRunsForAdmission(b, a, opts)),
    );
    expect(compareQueuedRunsForAdmission(a, { ...a }, opts)).toBe(0);
  });
});
