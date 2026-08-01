import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { prunePluginLogs } from "./plugin-log-retention.js";

/**
 * SYN-2903 — payload retention for the two largest tables in the control plane.
 *
 * Measured 2026-07-28: `heartbeat_runs` and `heartbeat_run_events` were 1,026 MB
 * of a 1,803 MB database, and neither table has ever had any time-based
 * retention. The bytes are not row COUNT — they are a handful of very large
 * jsonb columns:
 *
 *   heartbeat_runs.context_snapshot     213 MB on disk (425 MB of raw text)
 *   heartbeat_run_events.payload        379 MB, 97% of it `adapter.invoke`
 *
 * This module TRIMS THE PAYLOAD AND KEEPS THE ROW. That distinction is
 * load-bearing, not stylistic: `context_snapshot->>'wakeReason'` is the only
 * surviving record of a wake's original reason once a run is promoted
 * (`agent_wakeup_requests.reason` is overwritten at promotion), so it is the
 * sole instrument behind every queue-attribution measurement we have. A naive
 * row-level prune of `heartbeat_runs` would destroy that signal permanently.
 *
 * Deliberately NOT done here: nulling `heartbeat_runs.stdout_excerpt`. It looks
 * free — 17,373 of 19,038 runs carry the full log on disk under `log_ref` — but
 * `data/run-logs` is 5.3 GB with no retention of its own and is an obvious
 * future cleanup target. Nulling the excerpt couples two independently-retained
 * stores while neither store records the dependency, so the day someone prunes
 * the log tree those runs have no surviving output at all. If it is revived it
 * needs run-log retention designed as ONE policy with this trim, plus a stat()
 * guard that skips nulling when the file is missing or empty.
 */

/** Default payload retention: trim run/event payloads older than this. */
export const DEFAULT_PAYLOAD_RETENTION_DAYS = 14;

/** Rows rewritten per statement, to keep each transaction and its WAL bounded. */
const UPDATE_BATCH_SIZE = 2_000;

/** Backstop against an unbounded loop if the idempotency predicate ever breaks. */
const MAX_ITERATIONS = 500;

/**
 * Keys preserved on `heartbeat_runs.context_snapshot`.
 *
 * `wakeReason` is the queue-attribution instrument described above. The other
 * three are the issue/task identity needed to join a trimmed run back to the
 * work it was doing. Together they are ~884 kB each across the whole table,
 * against 213 MB for the snapshot as a whole.
 */
const CONTEXT_SNAPSHOT_KEEP_KEYS = ["wakeReason", "issueId", "taskId", "taskKey"] as const;

/**
 * Keys preserved on `heartbeat_run_events.payload` for `adapter.invoke`.
 *
 * Dropped are exactly the three fat keys — `context` (392 MB), `prompt`
 * (197 MB) and `env` (115 MB), by content share. Everything retained here sums
 * to ~21 MB across the table, and it is what makes a historic invocation
 * legible after the fact: which adapter, which binary, which arguments, in
 * which directory, under which model profile, and how big the prompt was.
 *
 * `env` carries no forensic loss: `redactEnvForLogs` already replaces every
 * credential-shaped value, so 17,373 of 17,373 rows hold redaction
 * placeholders and non-sensitive values.
 *
 * This is a KEEP-list rather than a drop-list on purpose. A drop-list silently
 * stops working the day a new large key is added upstream; a keep-list bounds
 * the retained payload by construction. The cost is that a future key must be
 * added here to survive retention — which is the safer direction to fail.
 */
const ADAPTER_INVOKE_KEEP_KEYS = [
  "adapterType",
  "command",
  "commandArgs",
  "commandNotes",
  "promptMetrics",
  "cwd",
  "modelProfile",
] as const;

/**
 * Rows affected by a raw `db.execute()`.
 *
 * The postgres.js driver returns a `Result` that carries `count` and has NO
 * `rowCount` field at all, so the obvious `result.rowCount ?? 0` silently
 * evaluates to 0 for every statement. That is not a cosmetic reporting bug in a
 * batched loop: the loop terminates on `affected < BATCH_SIZE`, so a constant
 * zero makes every sweep stop after a single batch, and the summary log is
 * guarded on `> 0`, so the sweep also never announces itself. The result is a
 * retention job that appears never to have run while it is in fact draining at
 * one batch per hour.
 *
 * `plugin-database.ts` already had this right (`Number(result.count ?? 0)`).
 * Both spellings are read here so this keeps working if the driver is ever
 * swapped for node-postgres, which does expose `rowCount`.
 */
function rowsAffected(result: unknown): number {
  const r = result as { rowCount?: number | string | null; count?: number | string | null };
  return Number(r?.rowCount ?? r?.count ?? 0);
}

function cutoffFor(retentionDays: number) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  return cutoff;
}

/**
 * Rewrite a jsonb column down to `keepKeys` for rows older than the cutoff.
 *
 * The `exists (... k <> all(keep))` predicate is what makes this idempotent and
 * what terminates the loop: a row that has already been trimmed no longer
 * matches, so a second sweep is a genuine no-op rather than a rewrite of the
 * same rows. Without it the loop would re-select the same batch forever.
 *
 * `coalesce(..., '{}'::jsonb)` matters because `jsonb_object_agg` over an empty
 * set returns NULL, which would turn a trimmed payload into a null column and
 * make "trimmed" indistinguishable from "never had one".
 */
async function trimJsonbColumn(
  db: Db,
  opts: {
    table: string;
    column: string;
    keepKeys: readonly string[];
    cutoff: Date;
    /** Extra SQL predicate ANDed into the row selection, e.g. an event_type filter. */
    extraPredicate?: string;
    label: string;
  },
): Promise<number> {
  const { table, column, keepKeys, cutoff, extraPredicate, label } = opts;
  const keepArray = `array[${keepKeys.map((k) => `'${k}'`).join(",")}]::text[]`;
  const extra = extraPredicate ? `and ${extraPredicate}` : "";

  let totalTrimmed = 0;
  let iterations = 0;

  while (iterations < MAX_ITERATIONS) {
    iterations += 1;

    const statement = sql.raw(`
      with victims as (
        select id
        from ${table}
        where created_at < '${cutoff.toISOString()}'::timestamptz
          and ${column} is not null
          and exists (
            select 1 from jsonb_object_keys(${column}) k
            where k <> all(${keepArray})
          )
          ${extra}
        limit ${UPDATE_BATCH_SIZE}
      )
      update ${table} t
      set ${column} = coalesce(
        (
          select jsonb_object_agg(k, t.${column} -> k)
          from unnest(${keepArray}) k
          where t.${column} ? k
        ),
        '{}'::jsonb
      )
      from victims v
      where t.id = v.id
    `);

    const result = await db.execute(statement);
    const trimmed = rowsAffected(result);
    totalTrimmed += trimmed;

    if (trimmed < UPDATE_BATCH_SIZE) break;
  }

  if (iterations >= MAX_ITERATIONS) {
    logger.warn(
      { label, totalTrimmed, iterations, cutoff },
      "db retention hit iteration limit; some payloads remain untrimmed",
    );
  }

  return totalTrimmed;
}

/** Trim `heartbeat_runs.context_snapshot` on runs older than `retentionDays`. */
export async function pruneHeartbeatRunContextSnapshots(
  db: Db,
  retentionDays: number = DEFAULT_PAYLOAD_RETENTION_DAYS,
): Promise<number> {
  return trimJsonbColumn(db, {
    table: "heartbeat_runs",
    column: "context_snapshot",
    keepKeys: CONTEXT_SNAPSHOT_KEEP_KEYS,
    cutoff: cutoffFor(retentionDays),
    label: "heartbeat_runs.context_snapshot",
  });
}

/** Trim `heartbeat_run_events.payload` for `adapter.invoke` events older than `retentionDays`. */
export async function pruneHeartbeatRunEventPayloads(
  db: Db,
  retentionDays: number = DEFAULT_PAYLOAD_RETENTION_DAYS,
): Promise<number> {
  return trimJsonbColumn(db, {
    table: "heartbeat_run_events",
    column: "payload",
    keepKeys: ADAPTER_INVOKE_KEEP_KEYS,
    cutoff: cutoffFor(retentionDays),
    extraPredicate: "event_type = 'adapter.invoke'",
    label: "heartbeat_run_events.payload",
  });
}

/**
 * Wakeup statuses that are terminal and carry no dispatch meaning.
 *
 * This is a DELETE-list, which is the opposite of the KEEP-list used for the
 * jsonb trims above, and the inversion is deliberate. When you are trimming the
 * CONTENT of a row, an unknown future key must fail toward being dropped, so a
 * keep-list is safe. When you are deleting the ROW, an unknown future status
 * must fail toward being KEPT — a keep-list here would delete any status added
 * upstream that nobody remembered to list, and the row it deleted might be a
 * live wake. Both lists are chosen so the unknown case fails toward retention.
 *
 * Excluded on purpose, and none of these three is an oversight:
 *
 *   queued, claimed              in flight; deleting one drops a real wake.
 *   deferred_issue_execution     load-bearing. `hasActiveExecutionPath()` reads
 *                                these with NO age bound, so an old row still
 *                                suppresses dispatch for its issue (SYN-2676).
 *                                Ageing them out would change dispatch
 *                                behaviour — arguably fixing that defect — but
 *                                that is SYN-2676's ruling to make explicitly,
 *                                not a side effect smuggled in under retention.
 */
const DELETABLE_WAKEUP_STATUSES = [
  "skipped",
  "completed",
  "coalesced",
  "failed",
  "cancelled",
] as const;

/**
 * Delete terminal `agent_wakeup_requests` rows older than `retentionDays`.
 *
 * Unlike the two tables above this is a pure ROW COUNT problem — 649,130 rows in
 * 264 MB of heap against 1.9 MB of TOAST, ~430 B/row — so trimming payloads
 * would reclaim nothing and the rows themselves have to go. 617,810 of them
 * (95%) are `issue_dependencies_blocked` refusals generated by the dispatch loop
 * that Fixes A and B stopped; they never produced a run and have no forensic
 * value.
 *
 * WHY 14 DAYS IS THE RIGHT CUTOFF, rather than a number chosen to match the
 * payload trim: `ISSUE_WAKE_DIAGNOSTICS_LOOKBACK_DAYS` is 14, and the wake
 * diagnostics endpoint is the only consumer that reads historical wakeup rows.
 * It already refuses to look past 14 days, so this deletes nothing any consumer
 * could have surfaced. The queue-attribution instrument is unaffected for a
 * different reason: `agent_wakeup_requests.reason` is overwritten at promotion,
 * so the surviving record of a wake's original reason is
 * `heartbeat_runs.context_snapshot->>'wakeReason'` (SYN-2854), which the trim
 * above preserves indefinitely.
 *
 * THE `NOT EXISTS` IS NOT OPTIONAL. `heartbeat_runs.wakeup_request_id` is a FK
 * onto this table, so any wakeup row that produced a run cannot be deleted while
 * that run exists — and runs are never row-deleted here, by design. Without this
 * predicate the very first batch raises a foreign key violation, the sweep's
 * catch() logs a warning, and retention silently never runs. That failure was
 * found by executing the delete, not by reading the schema.
 */
export async function pruneAgentWakeupRequests(
  db: Db,
  retentionDays: number = DEFAULT_PAYLOAD_RETENTION_DAYS,
): Promise<number> {
  const cutoff = cutoffFor(retentionDays);
  const statuses = DELETABLE_WAKEUP_STATUSES.map((s) => `'${s}'`).join(",");

  let totalDeleted = 0;
  let iterations = 0;

  while (iterations < MAX_ITERATIONS) {
    iterations += 1;

    const statement = sql.raw(`
      delete from agent_wakeup_requests
      where id in (
        select w.id
        from agent_wakeup_requests w
        where w.created_at < '${cutoff.toISOString()}'::timestamptz
          and w.status in (${statuses})
          and not exists (
            select 1 from heartbeat_runs r where r.wakeup_request_id = w.id
          )
        limit ${UPDATE_BATCH_SIZE}
      )
    `);

    const result = await db.execute(statement);
    const deleted = rowsAffected(result);
    totalDeleted += deleted;

    if (deleted < UPDATE_BATCH_SIZE) break;
  }

  if (iterations >= MAX_ITERATIONS) {
    logger.warn(
      { totalDeleted, iterations, cutoff },
      "agent_wakeup_requests retention hit iteration limit; some rows remain",
    );
  }

  return totalDeleted;
}

export type DatabaseRetentionResult = {
  contextSnapshotsTrimmed: number;
  eventPayloadsTrimmed: number;
  wakeupRequestsDeleted: number;
  pluginLogsDeleted: number;
};

/**
 * One retention sweep across every table that has a policy.
 *
 * `plugin-log-retention.ts` shipped its pruner with ZERO call sites — it has
 * never executed, which is why `plugin_logs` held rows 56 days old against its
 * own 7-day default. It is registered here rather than given a second timer of
 * its own: one hook, one place to reason about retention, no second pattern to
 * maintain for the same job.
 */
export async function runDatabaseRetentionSweep(
  db: Db,
  opts: { payloadRetentionDays?: number; pluginLogRetentionDays?: number } = {},
): Promise<DatabaseRetentionResult> {
  const payloadRetentionDays = opts.payloadRetentionDays ?? DEFAULT_PAYLOAD_RETENTION_DAYS;

  const contextSnapshotsTrimmed = await pruneHeartbeatRunContextSnapshots(db, payloadRetentionDays);
  const eventPayloadsTrimmed = await pruneHeartbeatRunEventPayloads(db, payloadRetentionDays);
  // Ordered after the run trims deliberately: this delete is FK-constrained by
  // heartbeat_runs, so it must not race the statements that rewrite those rows.
  const wakeupRequestsDeleted = await pruneAgentWakeupRequests(db, payloadRetentionDays);
  const pluginLogsDeleted = await prunePluginLogs(db, opts.pluginLogRetentionDays);

  if (
    contextSnapshotsTrimmed > 0 ||
    eventPayloadsTrimmed > 0 ||
    wakeupRequestsDeleted > 0 ||
    pluginLogsDeleted > 0
  ) {
    logger.info(
      {
        contextSnapshotsTrimmed,
        eventPayloadsTrimmed,
        wakeupRequestsDeleted,
        pluginLogsDeleted,
        payloadRetentionDays,
      },
      "database retention sweep completed",
    );
  }

  return { contextSnapshotsTrimmed, eventPayloadsTrimmed, wakeupRequestsDeleted, pluginLogsDeleted };
}

/**
 * Start the periodic retention sweep and return a stop function.
 *
 * The first sweep is deferred rather than run at boot: the backlog pass rewrites
 * tens of thousands of rows, and startup is exactly when the control plane is
 * least able to absorb that. Steady-state sweeps after the backlog clears touch
 * only the rows that aged past the cutoff since the last one.
 */
export function startDatabaseRetention(
  db: Db,
  opts: {
    intervalMs?: number;
    initialDelayMs?: number;
    payloadRetentionDays?: number;
    pluginLogRetentionDays?: number;
  } = {},
): () => void {
  const intervalMs = opts.intervalMs ?? 60 * 60 * 1_000;
  const initialDelayMs = opts.initialDelayMs ?? 5 * 60 * 1_000;

  const sweep = () => {
    runDatabaseRetentionSweep(db, opts).catch((err) => {
      logger.warn({ err }, "database retention sweep failed");
    });
  };

  const initialTimer = setTimeout(sweep, initialDelayMs);
  const timer = setInterval(sweep, intervalMs);

  return () => {
    clearTimeout(initialTimer);
    clearInterval(timer);
  };
}
