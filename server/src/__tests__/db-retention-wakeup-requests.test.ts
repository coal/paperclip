import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { pruneAgentWakeupRequests } from "../services/db-retention.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres wakeup retention tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

/**
 * SYN-2903 scope item 2 — retention for `agent_wakeup_requests`.
 *
 * These tests exist to pin the two things a naive row-delete gets wrong, both of
 * which were found by executing the delete against real data rather than by
 * reading the schema:
 *
 *   1. `heartbeat_runs.wakeup_request_id` is a FK onto this table, so a wakeup
 *      row that produced a run cannot be deleted. Without the `not exists`
 *      guard the first batch raises a FK violation, the sweep's catch() logs a
 *      warning, and retention silently never deletes anything ever again.
 *   2. `deferred_issue_execution` rows carry live dispatch meaning with no age
 *      bound (SYN-2676), so ageing them out would silently change dispatch
 *      behaviour under cover of a retention change.
 */
describeEmbeddedPostgres("agent_wakeup_requests retention", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-db-retention-wakeups-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const OLD = new Date(Date.now() - 40 * 24 * 60 * 60 * 1_000);
  const RECENT = new Date(Date.now() - 1 * 24 * 60 * 60 * 1_000);

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    return { companyId, agentId };
  }

  async function insertWake(input: {
    companyId: string;
    agentId: string;
    status: string;
    createdAt: Date;
    reason?: string;
  }) {
    const id = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id,
      companyId: input.companyId,
      agentId: input.agentId,
      reason: input.reason ?? "issue_dependencies_blocked",
      source: "recovery",
      status: input.status as never,
      payload: {},
    });
    // created_at has a defaultNow(); age it explicitly.
    await db.execute(
      sql`update agent_wakeup_requests set created_at = ${input.createdAt.toISOString()}::timestamptz where id = ${id}`,
    );
    return id;
  }

  async function survivingIds() {
    const rows = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests);
    return new Set(rows.map((r) => r.id));
  }

  it("deletes old terminal rows and keeps recent, live and FK-pinned ones", async () => {
    const { companyId, agentId } = await seed();

    // Should be deleted: old + terminal + unreferenced.
    const oldSkipped = await insertWake({ companyId, agentId, status: "skipped", createdAt: OLD });
    const oldCompleted = await insertWake({ companyId, agentId, status: "completed", createdAt: OLD });
    const oldCoalesced = await insertWake({ companyId, agentId, status: "coalesced", createdAt: OLD });
    const oldFailed = await insertWake({ companyId, agentId, status: "failed", createdAt: OLD });
    const oldCancelled = await insertWake({ companyId, agentId, status: "cancelled", createdAt: OLD });

    // Should survive: recent, even though terminal.
    const recentSkipped = await insertWake({
      companyId,
      agentId,
      status: "skipped",
      createdAt: RECENT,
    });

    // Should survive: live statuses, however old.
    const oldQueued = await insertWake({ companyId, agentId, status: "queued", createdAt: OLD });
    const oldClaimed = await insertWake({ companyId, agentId, status: "claimed", createdAt: OLD });
    const oldDeferred = await insertWake({
      companyId,
      agentId,
      status: "deferred_issue_execution",
      createdAt: OLD,
    });

    // Should survive: terminal and old, but FK-referenced by a run.
    const oldButReferenced = await insertWake({
      companyId,
      agentId,
      status: "completed",
      createdAt: OLD,
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "succeeded",
      wakeupRequestId: oldButReferenced,
    });

    const deleted = await pruneAgentWakeupRequests(db, 14);
    expect(deleted).toBe(5);

    const surviving = await survivingIds();
    for (const gone of [oldSkipped, oldCompleted, oldCoalesced, oldFailed, oldCancelled]) {
      expect(surviving.has(gone)).toBe(false);
    }
    for (const kept of [
      recentSkipped,
      oldQueued,
      oldClaimed,
      oldDeferred,
      oldButReferenced,
    ]) {
      expect(surviving.has(kept)).toBe(true);
    }
  });

  it("does not raise a foreign key violation when every old row is referenced", async () => {
    // The regression this pins: a delete written without the `not exists` guard
    // throws here, and the sweep swallows it, so retention silently stops.
    const { companyId, agentId } = await seed();

    for (let i = 0; i < 3; i += 1) {
      const wakeId = await insertWake({
        companyId,
        agentId,
        status: "completed",
        createdAt: OLD,
      });
      await db.insert(heartbeatRuns).values({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        wakeupRequestId: wakeId,
      });
    }

    await expect(pruneAgentWakeupRequests(db, 14)).resolves.toBe(0);
    const remaining = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests);
    expect(remaining).toHaveLength(3);
  });

  it("is idempotent: a second sweep is a no-op", async () => {
    const { companyId, agentId } = await seed();
    await insertWake({ companyId, agentId, status: "skipped", createdAt: OLD });
    await insertWake({ companyId, agentId, status: "skipped", createdAt: OLD });

    expect(await pruneAgentWakeupRequests(db, 14)).toBe(2);
    expect(await pruneAgentWakeupRequests(db, 14)).toBe(0);
  });

  it("honours the retention window", async () => {
    const { companyId, agentId } = await seed();
    const twentyDaysOld = new Date(Date.now() - 20 * 24 * 60 * 60 * 1_000);
    const id = await insertWake({
      companyId,
      agentId,
      status: "skipped",
      createdAt: twentyDaysOld,
    });

    // 30-day window: too young to delete.
    expect(await pruneAgentWakeupRequests(db, 30)).toBe(0);
    expect((await survivingIds()).has(id)).toBe(true);

    // 14-day window: now eligible.
    expect(await pruneAgentWakeupRequests(db, 14)).toBe(1);
    expect((await survivingIds()).has(id)).toBe(false);
  });
});
