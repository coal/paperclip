import { logger } from "../middleware/logger.js";

/**
 * SYN-2788 cause 1 — agent-run dispatch must not start before the HTTP listener
 * is bound.
 *
 * Startup recovery (`resumeQueuedRuns` and friends, server/src/index.ts) runs
 * *before* `server.listen()` resolves. On a cold boot that means the scheduler
 * spawns agent processes against an API that will not accept a connection for
 * minutes. Measured 2026-07-26: 19 runs dispatched at 19:41:41, :3100 bound at
 * ~19:46:20. Every one of those runs burned tokens against `connection
 * refused` — and worse, a refused request can parse as an empty result, so an
 * agent reports "no assignments" or "clean" from a check that could not look.
 *
 * The gate is DEFAULT-OPEN. It only closes once someone explicitly declares
 * that an HTTP listener is expected (`armDispatchReadiness()`), which only the
 * server entrypoint does. Tests and embedded/library uses of the heartbeat
 * service that never bind a socket are therefore unaffected — a gate that
 * fails closed when nobody arms it would deadlock the queue forever, which is a
 * worse failure than the one it prevents.
 */

let armed = false;
let ready = false;

/** Declare that dispatch must wait for {@link markDispatchReady}. */
export function armDispatchReadiness() {
  armed = true;
  ready = false;
}

/** Called from the `server.listen` callback once the socket is accepting. */
export function markDispatchReady() {
  if (!armed) return;
  if (ready) return;
  ready = true;
  logger.info("dispatch readiness gate opened: HTTP listener is bound");
}

/** True when agent runs may be dispatched. Open unless armed-and-not-yet-ready. */
export function isDispatchReady() {
  return !armed || ready;
}

export function describeDispatchReadiness() {
  return { armed, ready };
}

/** Test-only. Restores the default-open state. */
export function resetDispatchReadinessForTests() {
  armed = false;
  ready = false;
}
