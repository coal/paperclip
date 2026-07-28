import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * SYN-2971 regression guard.
 *
 * The control plane runs on a postgres.js pool whose default `max` is 10. A
 * `db.transaction(...)` callback holds one of those connections for its whole
 * body. If any code reachable from inside that body issues a query through the
 * POOL-LEVEL `db` handle instead of the transaction's `tx`, it asks for a second
 * connection while still holding the first.
 *
 * At concurrency >= pool size that is a permanent deadlock: all 10 connections
 * sit `idle in transaction` waiting on an eleventh that can never be freed.
 * postgres.js 3.4.9 queues an unservable query with `queries.push(query)` —
 * unbounded and untimed (src/index.js:341) — so nothing ever times out and
 * nothing ever throws. The process stays up, logs nothing, and every request
 * hangs. That is exactly how the 2026-07-28T14:0xZ fleet-wide outage presented:
 * `GET /api/health` returned 0 bytes while the process was alive and healthy by
 * every other signal, 14 minutes after boot.
 *
 * This test is a STATIC check on purpose. The failure only reproduces under
 * concurrent load against a real pool, which is precisely why it survived a
 * 600-second stability watch four minutes before it took the fleet down. A
 * runtime test for it would be slow, flaky, and would still miss the paths that
 * happen not to be exercised.
 */

const HEARTBEAT_SOURCE = fileURLToPath(new URL("../services/heartbeat.ts", import.meta.url));

/** Query builders that acquire a connection. `transaction` is included: a nested transaction is the same defect. */
const ACQUIRING_METHODS = "select|insert|update|delete|execute|transaction|query";

type Span = { start: number; end: number };

function readSource(): string[] {
  return readFileSync(HEARTBEAT_SOURCE, "utf8").split("\n");
}

/** Brace-match forward from `startLine` (0-indexed) to the line that closes it. */
function blockEndingAt(lines: string[], startLine: number): number {
  let depth = 0;
  let opened = false;
  for (let i = startLine; i < lines.length; i += 1) {
    for (const ch of lines[i]) {
      if (ch === "{") {
        depth += 1;
        opened = true;
      } else if (ch === "}") {
        depth -= 1;
      }
    }
    if (opened && depth === 0) return i;
  }
  return lines.length - 1;
}

function transactionSpans(lines: string[]): Span[] {
  const spans: Span[] = [];
  lines.forEach((line, index) => {
    if (line.includes("db.transaction(async (tx)")) {
      spans.push({ start: index, end: blockEndingAt(lines, index) });
    }
  });
  return spans;
}

/** Named function definitions in the file: `async function f(`, `const f = (`, `const f = async (`. */
function functionSpans(lines: string[]): Map<string, Span> {
  const defs = new Map<string, Span>();
  lines.forEach((line, index) => {
    const match =
      /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line) ??
      /^\s*const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?\(/.exec(line);
    if (match && !defs.has(match[1])) {
      defs.set(match[1], { start: index, end: blockEndingAt(lines, index) });
    }
  });
  return defs;
}

/**
 * Root-`db` query sites inside a span.
 *
 * MULTILINE ON PURPOSE. The dominant shape in this file is
 *
 *     return db
 *       .select({ ... })
 *
 * and a line-oriented regex cannot see it. A line-oriented version of this exact
 * check reported ZERO findings against the live defect while it was taking the
 * fleet down — the sweep was broken, not the code clean.
 */
function rootDbSites(lines: string[], span: Span, alsoFlagExecutorParam: boolean): number[] {
  const body = lines.slice(span.start, span.end + 1).join("\n");
  const handle = alsoFlagExecutorParam ? "(?:db|dbOrTx)" : "db";
  const pattern = new RegExp(`(?<![\\w.$])${handle}\\s*\\.\\s*(?:${ACQUIRING_METHODS})\\b`, "gs");
  const hits: number[] = [];
  for (const match of body.matchAll(pattern)) {
    hits.push(span.start + body.slice(0, match.index).split("\n").length);
  }
  return hits;
}

/** Callee names invoked in a span, with whether that call site forwards a transaction. */
function calleesWithExecutor(lines: string[], span: Span): Map<string, boolean> {
  const body = lines.slice(span.start, span.end + 1).join("\n");
  const found = new Map<string, boolean>();
  // Not just `await f(` — `return f(...)` propagates the promise identically, and
  // an await-only matcher missed resolveCompanyDefaultResponsibleUserId entirely.
  for (const match of body.matchAll(/(?:await|return|[=,(:]|^)\s*([A-Za-z_$][\w$]*)\s*\(/gm)) {
    const name = match[1];
    let depth = 0;
    let end = -1;
    for (let i = match.index + match[0].length - 1; i < body.length; i += 1) {
      if (body[i] === "(") depth += 1;
      else if (body[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const args = end > 0 ? body.slice(match.index + match[0].length, end) : "";
    // A transaction is forwarded either as the literal `tx` from a transaction
    // body, or as `dbOrTx` from a helper that itself received one. Recognising
    // only `tx` reports every correctly-threaded multi-hop chain as a defect.
    // `executorThreaded` below is monotonically false-absorbing, so a `dbOrTx`
    // forwarded along an already-unsafe chain cannot launder it back to safe.
    const forwardsTx = /(?<![\w.$])(?:tx|dbOrTx)(?![\w.$])/.test(args);
    found.set(name, (found.get(name) ?? false) || forwardsTx);
  }
  return found;
}

type Finding = { chain: string[]; line: number; reason: string };

function findNestedPoolAcquisitions(): Finding[] {
  const lines = readSource();
  const defs = functionSpans(lines);
  const findings: Finding[] = [];

  for (const tx of transactionSpans(lines)) {
    // Direct root-`db` use in the transaction body itself.
    for (const line of rootDbSites(lines, tx, false)) {
      // The `await db.transaction(async (tx) => {` header line is the span opener.
      if (line === tx.start + 1) continue;
      findings.push({ chain: ["<transaction body>"], line, reason: "root `db` query inside the transaction body" });
    }

    const seen = new Set<string>();
    const frontier: Array<{ name: string; chain: string[]; executorThreaded: boolean }> = [];
    for (const [name, forwardsTx] of calleesWithExecutor(lines, tx)) {
      if (defs.has(name)) frontier.push({ name, chain: [name], executorThreaded: forwardsTx });
    }

    while (frontier.length > 0) {
      const node = frontier.pop()!;
      const key = `${node.name}:${node.executorThreaded}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const span = defs.get(node.name)!;

      // If the call site did NOT forward `tx`, the callee's `dbOrTx` parameter
      // falls back to its `= db` default — so a `dbOrTx.` query is just as much a
      // pool acquisition as a `db.` one. Flag both in that case.
      for (const line of rootDbSites(lines, span, !node.executorThreaded)) {
        findings.push({
          chain: node.chain,
          line,
          reason: node.executorThreaded
            ? "callee received `tx` but still queries the pool-level `db` handle"
            : "callee reached from a transaction without `tx`; its executor defaults to the pool-level `db`",
        });
      }

      if (node.chain.length >= 4) continue;
      for (const [name, forwardsTx] of calleesWithExecutor(lines, span)) {
        if (!defs.has(name) || name === node.name) continue;
        frontier.push({
          name,
          chain: [...node.chain, name],
          // Once the chain is running on the pool handle, a downstream `tx` cannot appear.
          executorThreaded: node.executorThreaded && forwardsTx,
        });
      }
    }
  }
  return findings;
}

describe("heartbeat: no nested connection-pool acquisition inside a transaction (SYN-2971)", () => {
  it("finds no query on the pool-level `db` handle reachable from inside a `db.transaction`", () => {
    const findings = findNestedPoolAcquisitions();
    const report = findings
      .map((finding) => `  heartbeat.ts:${finding.line}  via ${finding.chain.join(" -> ")}\n    ${finding.reason}`)
      .join("\n");
    expect(findings, `nested pool acquisition(s) found:\n${report}`).toEqual([]);
  });

  it("detects a nested acquisition when one is reintroduced", () => {
    // Negative control. The check above passing is only meaningful if it can fail —
    // an earlier line-oriented version of this analysis returned a clean result
    // against the live defect. This proves the multiline matcher sees the shape
    // that actually occurs in this file.
    const shape = ["  async function leak(companyId: string) {", "    return db", "      .select({ id: issues.id })", "  }"];
    const sites = rootDbSites(shape, { start: 0, end: shape.length - 1 }, false);
    expect(sites).toHaveLength(1);
  });

  it("treats a defaulted executor parameter as a pool acquisition", () => {
    // `dbOrTx: any = db` is safe ONLY when the caller passes `tx`. A call site that
    // omits it silently runs on the pool handle, which is the whole defect wearing
    // a parameter.
    const shape = ["  async function threaded(companyId: string, dbOrTx: any = db) {", "    return dbOrTx", "      .select({ id: issues.id })", "  }"];
    expect(rootDbSites(shape, { start: 0, end: shape.length - 1 }, true)).toHaveLength(1);
    expect(rootDbSites(shape, { start: 0, end: shape.length - 1 }, false)).toHaveLength(0);
  });
});
