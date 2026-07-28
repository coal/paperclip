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
    const trimmed = Number((result as { rowCount?: number | null }).rowCount ?? 0);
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

export type DatabaseRetentionResult = {
  contextSnapshotsTrimmed: number;
  eventPayloadsTrimmed: number;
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
  const pluginLogsDeleted = await prunePluginLogs(db, opts.pluginLogRetentionDays);

  if (contextSnapshotsTrimmed > 0 || eventPayloadsTrimmed > 0 || pluginLogsDeleted > 0) {
    logger.info(
      { contextSnapshotsTrimmed, eventPayloadsTrimmed, pluginLogsDeleted, payloadRetentionDays },
      "database retention sweep completed",
    );
  }

  return { contextSnapshotsTrimmed, eventPayloadsTrimmed, pluginLogsDeleted };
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
