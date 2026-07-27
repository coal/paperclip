/**
 * SYN-2774: the unassigned-blocking-issue reconciler could not tell an ORPHANED
 * blocker (nobody ever owned it — the case the sweep exists for) from a
 * DELIBERATELY RELEASED one (the owner just handed it off on purpose via
 * `POST /issues/{id}/release`, the self-serve escape named in the SYN-1894
 * protocol). Both look identical in the `issues` row: assignee null, status
 * todo, still blocking open work.
 *
 * The discriminator lives in the activity log, not in the issue row: a
 * deliberate release writes an `issue.released` row, an orphan never does. So
 * the sweep honours a recent release for a bounded cooldown and then resumes.
 * That preserves the orphan case exactly (a blocker released and abandoned is
 * still picked up, just one cooldown later) while making "park it briefly while
 * I write the handover comment" actually work.
 */

/** Activity-log actions that mean a human or agent deliberately gave the issue up. */
export const RELEASE_ACTIVITY_ACTIONS = [
  "issue.released",
  "issue.admin_force_release",
] as const;

/**
 * How long a deliberate release suppresses reconciliation.
 *
 * Long enough to write a handover comment and re-route the work; short enough
 * that a blocker released and then abandoned still gets a heartbeat inside the
 * hour rather than stalling its dependents silently (the SYN-2360 failure this
 * sweep exists to prevent).
 */
export const RECONCILE_RELEASE_COOLDOWN_MS = 30 * 60 * 1000;

export function releaseCooldownMinutes(cooldownMs: number = RECONCILE_RELEASE_COOLDOWN_MS) {
  return Math.max(1, Math.round(cooldownMs / 60_000));
}

/**
 * True when the candidate was deliberately released recently enough that the
 * sweep must stand down. `releasedAt` is the most recent release activity row
 * for the issue, or null when the issue has never been released (the orphan
 * case) — which always reconciles.
 */
export function shouldDeferReconcileForRecentRelease(
  releasedAt: Date | null | undefined,
  now: Date = new Date(),
  cooldownMs: number = RECONCILE_RELEASE_COOLDOWN_MS,
) {
  if (!releasedAt) return false;
  const elapsed = now.getTime() - releasedAt.getTime();
  if (!Number.isFinite(elapsed)) return false;
  // A release stamped in the future (clock skew) is still a deliberate release.
  if (elapsed < 0) return true;
  return elapsed < cooldownMs;
}

/**
 * SYN-2774 option 3, mandatory regardless of the cooldown: the comment has to
 * name the MECHANISM and the escape hatch. The old text said what happened but
 * not that retrying release is futile, so agents burned heartbeats releasing in
 * a loop and concluded release was broken.
 */
export function buildOrphanBlockerComment(options: {
  blockingLinks: string;
  cooldownMs?: number;
}) {
  const minutes = releaseCooldownMinutes(options.cooldownMs ?? RECONCILE_RELEASE_COOLDOWN_MS);
  return [
    "## Assigned Orphan Blocker",
    "",
    `Paperclip found this issue is blocking ${options.blockingLinks} but had no assignee, so no heartbeat could pick it up.`,
    "",
    "- Assigned it back to the agent that created the blocker.",
    "- **This is an automatic sweep, not a person's decision.** No one chose you; the recovery reconciler picked the creator because there was nobody else to pick.",
    `- **Releasing this again will not hold.** While this issue blocks open work and has no assignee, the sweep re-assigns it to its creator and wakes them each time. A deliberate \`POST /api/issues/{id}/release\` is honoured for ${minutes} minutes and then the sweep resumes — that window is for parking the issue while you write a handover, not for giving it up.`,
    "- **Durable moves — pick one:**",
    "  - Resolve the blocker: move it to `done` or `cancelled`.",
    "  - Hand it to a named owner: `PATCH /api/issues/{id}` with `assigneeAgentId`. An issue with an assignee is never swept. Note this is a one-way door (SYN-1894) — comment the handover context first.",
    "  - Clear the blocking edge if the dependency is no longer real, so nothing is waiting on this issue.",
  ].join("\n");
}
