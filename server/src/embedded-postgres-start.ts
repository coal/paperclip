/**
 * Readiness guard for the embedded PostgreSQL boot step.
 *
 * The `embedded-postgres` wrapper decides that the cluster is up by scraping
 * the postmaster's stderr pipe for `database system is ready to accept
 * connections`. That makes a *logging* setting load-bearing for whether the
 * control plane boots at all: `logging_collector = on` redirects the line into
 * `db/log/postgresql-%a.log`, the pipe goes silent, and `start()` never
 * settles. Boot hangs forever with no error, no timeout, and nothing in the
 * logs that mentions logging. (SYN-2872; the outage was SYN-2795.)
 *
 * This guard removes the dependency instead of documenting it:
 *
 *   1. It races the wrapper's stderr scrape against a direct probe of the
 *      server itself. If Postgres is genuinely accepting connections, boot
 *      proceeds regardless of where the postmaster sends its log lines.
 *   2. If neither signal arrives inside `timeoutMs`, it throws. A boot step
 *      that cannot succeed must fail loudly; hanging is the one outcome that
 *      cannot be alarmed on, because nothing that could report it is up yet.
 *
 * The module is deliberately dependency-free (the caller injects `start` and
 * `probeReady`) so the timing behaviour is unit-testable without a cluster.
 */

export type EmbeddedPostgresReadySignal = "stderr" | "probe";

export interface EmbeddedPostgresReadinessGuardOptions {
  /** Invokes the wrapper's `start()`. Called exactly once. */
  start: () => Promise<void>;
  /**
   * Resolves true when a Postgres that owns *our* data directory answers on
   * the configured port. Must not throw; a failed probe is `false`.
   */
  probeReady: () => Promise<boolean>;
  /** Hard ceiling on the whole start step before boot is aborted. */
  timeoutMs: number;
  /** How often to probe while waiting. */
  pollIntervalMs?: number;
  /** Per-attempt ceiling so a hung probe cannot itself become the hang. */
  probeTimeoutMs?: number;
  /** Context used only to build a diagnosable timeout message. */
  port?: number;
  dataDir?: string;
  /** Called when the probe (not the stderr scrape) is what let boot proceed. */
  onProbeReady?: (elapsedMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class EmbeddedPostgresStartTimeoutError extends Error {
  readonly elapsedMs: number;

  constructor(message: string, elapsedMs: number) {
    super(message);
    this.name = "EmbeddedPostgresStartTimeoutError";
    this.elapsedMs = elapsedMs;
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The wrapper rejects with a bare `reject()` when the postmaster closes early,
 * so the rejection value is `undefined`. Turn that into something a reader can
 * act on rather than an empty `[object Undefined]` in the log.
 */
export function normalizeEmbeddedPostgresStartError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (err === undefined || err === null) {
    return new Error(
      "embedded PostgreSQL exited during startup (the wrapper rejected without a reason; see the buffered postgres log for the actual cause)",
    );
  }
  return new Error(String(err));
}

function buildTimeoutMessage(options: EmbeddedPostgresReadinessGuardOptions, elapsedMs: number): string {
  const target = options.port ? `127.0.0.1:${options.port}` : "the configured port";
  const dataDir = options.dataDir ?? "the embedded data directory";
  return [
    `Embedded PostgreSQL did not become ready within ${options.timeoutMs} ms (waited ${elapsedMs} ms).`,
    `Neither signal arrived: the postmaster never wrote "database system is ready to accept connections" to its stderr pipe, and no Postgres serving ${dataDir} answered on ${target}.`,
    `If the postmaster is in fact running, its stderr was most likely redirected away from the pipe the readiness check reads -- check "logging_collector" and "log_destination" in ${dataDir}/postgresql.conf (this exact setting caused a 29-minute fleet outage; see SYN-2872).`,
    "Aborting boot instead of hanging.",
  ].join(" ");
}

/**
 * Starts embedded PostgreSQL and returns which signal proved it ready.
 *
 * Throws the wrapper's error if the postmaster exits early, or an
 * {@link EmbeddedPostgresStartTimeoutError} if it neither becomes reachable
 * nor fails within `timeoutMs`.
 */
export async function startEmbeddedPostgresWithReadinessGuard(
  options: EmbeddedPostgresReadinessGuardOptions,
): Promise<EmbeddedPostgresReadySignal> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const probeTimeoutMs = options.probeTimeoutMs ?? 5_000;

  const startedAt = now();
  let settled: "resolved" | "rejected" | null = null;
  let startError: unknown;

  // Never let this reject: an unhandled rejection here would take down the
  // process on a path whose whole purpose is to report failures cleanly.
  const startSettled = options.start().then(
    () => {
      settled = "resolved";
    },
    (err) => {
      settled = "rejected";
      startError = err;
    },
  );

  const probeOnce = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolvePromise) => {
      timer = setTimeout(() => resolvePromise(false), probeTimeoutMs);
    });
    try {
      // probeReady is contracted not to throw, but a caller bug must not turn
      // a diagnosable timeout into an opaque crash.
      return await Promise.race([options.probeReady().catch(() => false), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  for (;;) {
    await Promise.race([startSettled, sleep(pollIntervalMs)]);

    if (settled === "rejected") {
      throw normalizeEmbeddedPostgresStartError(startError);
    }
    if (settled === "resolved") {
      return "stderr";
    }

    if (await probeOnce()) {
      // Re-check: a rejection that landed while the probe was in flight means
      // the postmaster died, and a stale accept is not evidence of health.
      if (settled === "rejected") {
        throw normalizeEmbeddedPostgresStartError(startError);
      }
      options.onProbeReady?.(now() - startedAt);
      return "probe";
    }

    const elapsedMs = now() - startedAt;
    if (elapsedMs >= options.timeoutMs) {
      throw new EmbeddedPostgresStartTimeoutError(buildTimeoutMessage(options, elapsedMs), elapsedMs);
    }
  }
}

/** Parses the env override, ignoring junk rather than failing boot on it. */
export function resolveEmbeddedPostgresStartTimeoutMs(
  raw: string | undefined,
  fallbackMs = 120_000,
): number {
  if (!raw) return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMs;
  return Math.floor(parsed);
}
