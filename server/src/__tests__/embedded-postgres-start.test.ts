import { describe, expect, it } from "vitest";
import {
  EmbeddedPostgresStartTimeoutError,
  normalizeEmbeddedPostgresStartError,
  resolveEmbeddedPostgresStartTimeoutMs,
  startEmbeddedPostgresWithReadinessGuard,
} from "../embedded-postgres-start.js";

/**
 * Virtual clock: `sleep` advances time instantly, so a 120 s timeout is
 * asserted in microseconds. Real timers here would make the suite the slowest
 * thing in CI and would make the timeout case untestable in practice.
 */
function createClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
      // Yield so pending microtasks (a settling start()) observe the new time.
      await Promise.resolve();
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const never = () => new Promise<void>(() => {});

describe("startEmbeddedPostgresWithReadinessGuard", () => {
  it("returns 'stderr' when the wrapper's readiness scrape works", async () => {
    const clock = createClock();
    let probes = 0;
    const signal = await startEmbeddedPostgresWithReadinessGuard({
      start: async () => {},
      probeReady: async () => {
        probes += 1;
        return true;
      },
      timeoutMs: 120_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(signal).toBe("stderr");
    // The happy path must not pay for the guard: no probe should be needed.
    expect(probes).toBe(0);
  });

  it("returns 'probe' when the stderr signal never arrives but Postgres is up", async () => {
    // This is the SYN-2795 shape: logging_collector=on silences the pipe, so
    // start() hangs forever even though the cluster is serving fine.
    const clock = createClock();
    let elapsedAtReady = -1;
    const signal = await startEmbeddedPostgresWithReadinessGuard({
      start: never,
      probeReady: async () => true,
      timeoutMs: 120_000,
      pollIntervalMs: 500,
      now: clock.now,
      sleep: clock.sleep,
      onProbeReady: (ms) => {
        elapsedAtReady = ms;
      },
    });

    expect(signal).toBe("probe");
    expect(elapsedAtReady).toBe(500);
  });

  it("keeps polling while Postgres is still starting up", async () => {
    const clock = createClock();
    let attempts = 0;
    const signal = await startEmbeddedPostgresWithReadinessGuard({
      start: never,
      probeReady: async () => {
        attempts += 1;
        return attempts >= 4;
      },
      timeoutMs: 120_000,
      pollIntervalMs: 250,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(signal).toBe("probe");
    expect(attempts).toBe(4);
    expect(clock.now()).toBe(1_000);
  });

  it("throws a diagnosable timeout instead of hanging forever", async () => {
    const clock = createClock();
    await expect(
      startEmbeddedPostgresWithReadinessGuard({
        start: never,
        probeReady: async () => false,
        timeoutMs: 10_000,
        pollIntervalMs: 1_000,
        port: 5433,
        dataDir: "/tmp/db",
        now: clock.now,
        sleep: clock.sleep,
      }),
    ).rejects.toThrow(EmbeddedPostgresStartTimeoutError);

    // The message has to name the cause, or the next person reads a bare
    // timeout and starts over from the outage.
    //
    // NOTE: `now` and `sleep` must come from the SAME clock. Handing the guard
    // two independent clocks freezes `now()` while `sleep()` advances, so the
    // deadline never arrives and the loop spins until the heap dies.
    const messageClock = createClock();
    try {
      await startEmbeddedPostgresWithReadinessGuard({
        start: never,
        probeReady: async () => false,
        timeoutMs: 10_000,
        pollIntervalMs: 1_000,
        port: 5433,
        dataDir: "/tmp/db",
        now: messageClock.now,
        sleep: messageClock.sleep,
      });
      expect.unreachable("should have timed out");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain("logging_collector");
      expect(message).toContain("/tmp/db/postgresql.conf");
      expect(message).toContain("127.0.0.1:5433");
    }
  });

  it("surfaces an early postmaster exit immediately, without waiting out the timeout", async () => {
    const clock = createClock();
    await expect(
      startEmbeddedPostgresWithReadinessGuard({
        start: async () => {
          throw new Error("postgres: could not access directory");
        },
        probeReady: async () => false,
        timeoutMs: 120_000,
        now: clock.now,
        sleep: clock.sleep,
      }),
    ).rejects.toThrow("could not access directory");
    expect(clock.now()).toBeLessThan(120_000);
  });

  it("normalizes the wrapper's bare reject() into a readable error", async () => {
    const clock = createClock();
    await expect(
      startEmbeddedPostgresWithReadinessGuard({
        // The wrapper's own `reject()` on early process close, verbatim.
        start: () => Promise.reject(undefined),
        probeReady: async () => true,
        timeoutMs: 120_000,
        now: clock.now,
        sleep: clock.sleep,
      }),
    ).rejects.toThrow(/exited during startup/);
  });

  it("does not treat a probe success as health when the postmaster died mid-probe", async () => {
    const clock = createClock();
    let rejectStart: (err: unknown) => void = () => {};
    const start = () =>
      new Promise<void>((_resolve, reject) => {
        rejectStart = reject;
      });

    await expect(
      startEmbeddedPostgresWithReadinessGuard({
        start,
        probeReady: async () => {
          // Simulate the race: the process closes while our probe is in flight.
          rejectStart(new Error("postmaster closed"));
          await Promise.resolve();
          return true;
        },
        timeoutMs: 120_000,
        pollIntervalMs: 100,
        now: clock.now,
        sleep: clock.sleep,
      }),
    ).rejects.toThrow("postmaster closed");
  });

  it("treats a hung probe as a failed attempt rather than a second hang", async () => {
    const clock = createClock();
    await expect(
      startEmbeddedPostgresWithReadinessGuard({
        start: never,
        probeReady: () => new Promise<boolean>(() => {}),
        timeoutMs: 1_000,
        pollIntervalMs: 500,
        probeTimeoutMs: 1,
        now: clock.now,
        sleep: clock.sleep,
      }),
    ).rejects.toThrow(EmbeddedPostgresStartTimeoutError);
  });

  it("treats a throwing probe as a failed attempt", async () => {
    const clock = createClock();
    await expect(
      startEmbeddedPostgresWithReadinessGuard({
        start: never,
        probeReady: async () => {
          throw new Error("probe blew up");
        },
        timeoutMs: 1_000,
        pollIntervalMs: 500,
        now: clock.now,
        sleep: clock.sleep,
      }),
    ).rejects.toThrow(EmbeddedPostgresStartTimeoutError);
  });
});

describe("normalizeEmbeddedPostgresStartError", () => {
  it("passes Errors through unchanged", () => {
    const err = new Error("boom");
    expect(normalizeEmbeddedPostgresStartError(err)).toBe(err);
  });

  it("stringifies non-Error rejections", () => {
    expect(normalizeEmbeddedPostgresStartError("nope").message).toBe("nope");
  });
});

describe("resolveEmbeddedPostgresStartTimeoutMs", () => {
  it("defaults when unset", () => {
    expect(resolveEmbeddedPostgresStartTimeoutMs(undefined)).toBe(120_000);
  });

  it("accepts a positive override", () => {
    expect(resolveEmbeddedPostgresStartTimeoutMs("45000")).toBe(45_000);
  });

  it("ignores junk and non-positive values rather than failing boot", () => {
    expect(resolveEmbeddedPostgresStartTimeoutMs("banana")).toBe(120_000);
    expect(resolveEmbeddedPostgresStartTimeoutMs("0")).toBe(120_000);
    expect(resolveEmbeddedPostgresStartTimeoutMs("-1")).toBe(120_000);
  });
});
