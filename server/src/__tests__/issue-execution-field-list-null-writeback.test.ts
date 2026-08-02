import { describe, expect, it } from "vitest";

import {
  EXECUTION_LIST_OMITTED_FIELDS,
  executionFieldsClearedByWrite,
} from "../services/issues.js";

/**
 * SYN-2792 (residual) — `issueListSelect` projects `executionPolicy`, `executionState` and
 * `executionWorkspaceSettings` as literal `null` for every row rather than omitting them.
 * A read-modify-write against `GET /companies/{id}/issues` therefore clears all three and
 * returns 200.
 *
 * This is worse than the description case: description loses its TAIL, these lose
 * EVERYTHING. `executionState.monitor` is one of the five paths that make `in_review` a
 * legitimate disposition, so clearing it removes an issue's only dispatch path while every
 * field on the row still reads healthy.
 *
 * These pin the predicate that reports exactly that shape, and only that shape.
 */
describe("executionFieldsClearedByWrite", () => {
  const live = {
    executionPolicy: { mode: "normal", monitor: { nextCheckAt: "2026-08-04T18:00:00Z" } },
    executionState: { monitor: { status: "scheduled" }, currentStageId: null },
    executionWorkspaceSettings: { environmentId: "env-1" },
  };

  it("reports the exact shape a list-row spread produces: all three nulled at once", () => {
    const listRow = {
      executionPolicy: null,
      executionState: null,
      executionWorkspaceSettings: null,
      status: "todo",
    };
    expect(executionFieldsClearedByWrite(live, listRow)).toEqual([
      "executionPolicy",
      "executionState",
      "executionWorkspaceSettings",
    ]);
  });

  it("reports only the fields that are actually losing a value", () => {
    const partiallyLive = { ...live, executionWorkspaceSettings: null };
    const listRow = { executionPolicy: null, executionState: null, executionWorkspaceSettings: null };
    // executionWorkspaceSettings was already null, so that key loses nothing.
    expect(executionFieldsClearedByWrite(partiallyLive, listRow)).toEqual([
      "executionPolicy",
      "executionState",
    ]);
  });

  it("is inert when the keys are OMITTED — an absent key must never count as a clear", () => {
    // This is the behaviour a list-row spread should have had, and the remedy the guard names.
    expect(executionFieldsClearedByWrite(live, { status: "todo" })).toEqual([]);
    expect(executionFieldsClearedByWrite(live, { executionPolicy: undefined })).toEqual([]);
  });

  it("is inert when nothing is stored — clearing an already-empty field loses nothing", () => {
    const empty = { executionPolicy: null, executionState: null, executionWorkspaceSettings: null };
    const listRow = { executionPolicy: null, executionState: null, executionWorkspaceSettings: null };
    expect(executionFieldsClearedByWrite(empty, listRow)).toEqual([]);
  });

  it("is inert for a write that carries the real values forward", () => {
    expect(executionFieldsClearedByWrite(live, { ...live })).toEqual([]);
  });

  it("treats a stored undefined as nothing to lose", () => {
    expect(executionFieldsClearedByWrite({}, { executionPolicy: null })).toEqual([]);
  });

  it("ignores unrelated fields being nulled", () => {
    // The guard must not become a general-purpose null blocker; only these three columns are
    // hard-nulled by the list serializer, so only these three can be lost this way.
    expect(executionFieldsClearedByWrite(live, { description: null, assigneeAgentId: null })).toEqual([]);
  });

  it("covers exactly the fields the list serializer hard-nulls", () => {
    // Pins the set against issueListSelect. If a fourth column is ever projected as
    // `sql<null>` this test is the thing that says the guard did not follow it.
    expect([...EXECUTION_LIST_OMITTED_FIELDS]).toEqual([
      "executionPolicy",
      "executionState",
      "executionWorkspaceSettings",
    ]);
  });
});
