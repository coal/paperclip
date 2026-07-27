import { describe, expect, it } from "vitest";
import {
  RECONCILE_RELEASE_COOLDOWN_MS,
  RELEASE_ACTIVITY_ACTIONS,
  buildOrphanBlockerComment,
  releaseCooldownMinutes,
  shouldDeferReconcileForRecentRelease,
} from "./unassigned-blocker-reconcile.js";

const NOW = new Date("2026-07-27T01:30:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe("SYN-2774: orphan-blocker reconcile discriminates release from orphan", () => {
  // NEGATIVE CONTROL — mandatory per the SYN-2774 acceptance criteria. A fix
  // that narrows the sweep into silence fails here. A genuinely orphaned
  // blocker has no release activity row at all, so it must still reconcile.
  it("still reconciles a genuine orphan (never released)", () => {
    expect(shouldDeferReconcileForRecentRelease(null, NOW)).toBe(false);
    expect(shouldDeferReconcileForRecentRelease(undefined, NOW)).toBe(false);
  });

  // POSITIVE ARM — the defect. On SYN-2671 four deliberate releases were each
  // reverted 15 to 27 seconds later. Every one of those is inside the window.
  it("defers on a deliberate release, at the exact SYN-2671 measured latencies", () => {
    for (const seconds of [15, 21, 14, 23, 27]) {
      expect(shouldDeferReconcileForRecentRelease(ago(seconds * 1000), NOW)).toBe(true);
    }
  });

  it("defers for the whole cooldown and resumes after it lapses", () => {
    expect(shouldDeferReconcileForRecentRelease(ago(RECONCILE_RELEASE_COOLDOWN_MS - 1), NOW)).toBe(true);
    // Boundary: at exactly the cooldown the release is spent, not honoured.
    expect(shouldDeferReconcileForRecentRelease(ago(RECONCILE_RELEASE_COOLDOWN_MS), NOW)).toBe(false);
  });

  // The sweep must not become a permanent opt-out. A blocker released and then
  // abandoned is the SYN-2360 stall class, and has to be recovered eventually.
  it("reconciles a released-then-abandoned blocker once the window lapses", () => {
    expect(shouldDeferReconcileForRecentRelease(ago(RECONCILE_RELEASE_COOLDOWN_MS + 1_000), NOW)).toBe(false);
    expect(shouldDeferReconcileForRecentRelease(ago(24 * 60 * 60 * 1000), NOW)).toBe(false);
  });

  it("treats a future-stamped release (clock skew) as deliberate rather than expired", () => {
    expect(shouldDeferReconcileForRecentRelease(new Date(NOW.getTime() + 5_000), NOW)).toBe(true);
  });

  it("ignores an unparseable release timestamp instead of deferring forever", () => {
    expect(shouldDeferReconcileForRecentRelease(new Date(Number.NaN), NOW)).toBe(false);
  });

  it("counts board force-release as a deliberate release, not an orphan", () => {
    expect(RELEASE_ACTIVITY_ACTIONS).toContain("issue.released");
    expect(RELEASE_ACTIVITY_ACTIONS).toContain("issue.admin_force_release");
  });
});

describe("SYN-2774 option 3: the orphan-blocker comment names the mechanism", () => {
  const comment = buildOrphanBlockerComment({ blockingLinks: "[SYN-1](/issues/SYN-1)" });

  it("says the assignment was an automatic sweep, not a person's decision", () => {
    expect(comment).toContain("automatic sweep");
  });

  it("says plainly that retrying release is futile, and for how long it is honoured", () => {
    expect(comment).toContain("Releasing this again will not hold");
    expect(comment).toContain(`${releaseCooldownMinutes()} minutes`);
  });

  it("names the durable escapes: resolve, assign a named owner, or clear the edge", () => {
    expect(comment).toContain("assigneeAgentId");
    expect(comment).toContain("`done`");
    expect(comment).toContain("blocking edge");
  });

  it("still states what happened and what it blocks", () => {
    expect(comment).toContain("## Assigned Orphan Blocker");
    expect(comment).toContain("[SYN-1](/issues/SYN-1)");
  });
});
