import { pgTable, uuid, text, timestamp, jsonb, integer, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies.js";
import { agents } from "./agents.js";

export const agentWakeupRequests = pgTable(
  "agent_wakeup_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    agentId: uuid("agent_id").notNull().references(() => agents.id),
    source: text("source").notNull(),
    triggerDetail: text("trigger_detail"),
    reason: text("reason"),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    status: text("status").notNull().default("queued"),
    coalescedCount: integer("coalesced_count").notNull().default(0),
    requestedByActorType: text("requested_by_actor_type"),
    requestedByActorId: text("requested_by_actor_id"),
    idempotencyKey: text("idempotency_key"),
    runId: uuid("run_id"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyAgentStatusIdx: index("agent_wakeup_requests_company_agent_status_idx").on(
      table.companyId,
      table.agentId,
      table.status,
    ),
    companyRequestedIdx: index("agent_wakeup_requests_company_requested_idx").on(
      table.companyId,
      table.requestedAt,
    ),
    agentRequestedIdx: index("agent_wakeup_requests_agent_requested_idx").on(table.agentId, table.requestedAt),
    // SYN-2903: supports the coalesce lookup that replaced the unconditional
    // `issue_dependencies_blocked` insert. Without it that lookup seq-scans the
    // whole table on every refusal: companyAgentStatusIdx above is not usable
    // here because its prefix (company, agent, status='skipped') already selects
    // ~69k rows for a single agent, so the planner correctly rejects it and
    // scans instead — measured 124 ms and 636,699 rows filtered per call, versus
    // 0.019 ms on this index.
    //
    // `payload->>'issueId'` is indexed as an expression rather than left as a
    // filter because it is what makes the probe exact; the blocker-set equality
    // stays a filter, which is cheap once the scan is narrowed to one issue.
    blockedCoalesceIdx: index("agent_wakeup_requests_blocked_coalesce_idx")
      .on(table.companyId, table.agentId, table.source, sql`((${table.payload} ->> 'issueId'))`)
      .where(sql`${table.reason} = 'issue_dependencies_blocked' AND ${table.status} = 'skipped'`),
  }),
);
