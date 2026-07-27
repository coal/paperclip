import { logger } from "../middleware/logger.js";

const AGENT_START_LOCK_STALE_MS = 30_000;
const startLocksByAgent = new Map<string, { promise: Promise<void>; startedAtMs: number }>();

async function waitForAgentStartLock(agentId: string, lock: { promise: Promise<void>; startedAtMs: number }) {
  const elapsedMs = Date.now() - lock.startedAtMs;
  const remainingMs = AGENT_START_LOCK_STALE_MS - elapsedMs;
  if (remainingMs <= 0) {
    logger.warn({ agentId, staleMs: elapsedMs }, "agent start lock stale; continuing queued-run start");
    return;
  }

  let timedOut = false;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    lock.promise,
    new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        timedOut = true;
        resolve();
      }, remainingMs);
    }),
  ]);
  if (timeout) clearTimeout(timeout);

  if (timedOut) {
    logger.warn({ agentId, staleMs: AGENT_START_LOCK_STALE_MS }, "agent start lock timed out; continuing queued-run start");
  }
}

/**
 * SYN-2788 cause 2 — the fleet-wide admission section.
 *
 * `withAgentStartLock` only serialises one agent against itself, so two agents
 * admitting concurrently would both read the same fleet running-count and both
 * claim, overshooting the ceiling. This sentinel key reuses the same queueing +
 * staleness machinery to serialise the (count -> claim) section across all
 * agents. It is always taken INSIDE an agent lock and never takes one itself,
 * so the lock order is total and cannot deadlock.
 *
 * The key is not a UUID, so it cannot collide with a real agent id.
 */
const FLEET_ADMISSION_LOCK_KEY = "__fleet_admission__";

export async function withFleetStartLock<T>(fn: () => Promise<T>) {
  return withAgentStartLock(FLEET_ADMISSION_LOCK_KEY, fn);
}

export async function withAgentStartLock<T>(agentId: string, fn: () => Promise<T>) {
  const previous = startLocksByAgent.get(agentId);
  const waitForPrevious = previous ? waitForAgentStartLock(agentId, previous) : Promise.resolve();
  const run = waitForPrevious.then(fn);
  const marker = run.then(
    () => undefined,
    () => undefined,
  );
  startLocksByAgent.set(agentId, { promise: marker, startedAtMs: Date.now() });
  try {
    return await run;
  } finally {
    if (startLocksByAgent.get(agentId)?.promise === marker) {
      startLocksByAgent.delete(agentId);
    }
  }
}
