import { describe, expect, it } from "vitest";

import {
  ISSUE_LIST_DESCRIPTION_MAX_CHARS,
  isListPreviewDescriptionWriteback,
} from "../services/issues.js";

const CAP = ISSUE_LIST_DESCRIPTION_MAX_CHARS;

/**
 * SYN-2792 — `GET /companies/{id}/issues` caps `description` at CAP characters with no
 * marker on the value itself. The read-modify-write that follows from that response writes
 * the capped prefix back as the whole field and returns 200. These pin the predicate that
 * refuses exactly that shape, and only that shape.
 */
describe("isListPreviewDescriptionWriteback", () => {
  const stored = `${"a".repeat(CAP)}TAIL-THAT-ONLY-THE-SINGLE-GET-RETURNS`;
  const preview = stored.slice(0, CAP);

  it("rejects the shape Ra hit on SYN-2778: list preview + an appended edit", () => {
    expect(isListPreviewDescriptionWriteback(stored, `${preview}\n\n- [ ] new acceptance line`)).toBe(true);
  });

  it("rejects a bare writeback of the preview with nothing appended", () => {
    expect(isListPreviewDescriptionWriteback(stored, preview)).toBe(true);
  });

  it("allows an append built on the FULL value from GET /issues/{id}", () => {
    expect(isListPreviewDescriptionWriteback(stored, `${stored}\n\n- [ ] new acceptance line`)).toBe(false);
  });

  it("allows an unchanged write", () => {
    expect(isListPreviewDescriptionWriteback(stored, stored)).toBe(false);
  });

  it("allows a genuine rewrite that does not reproduce the preview verbatim", () => {
    expect(isListPreviewDescriptionWriteback(stored, `${"b".repeat(CAP)} rewritten`)).toBe(false);
  });

  it("allows a deliberate shortening below the cap", () => {
    expect(isListPreviewDescriptionWriteback(stored, "short replacement")).toBe(false);
  });

  it("is inert when the stored value was never truncated by the list serializer", () => {
    const short = "a".repeat(CAP);
    expect(isListPreviewDescriptionWriteback(short, `${short} appended`)).toBe(false);
    expect(isListPreviewDescriptionWriteback(short, short.slice(0, 10))).toBe(false);
  });

  it("is inert for null/undefined on either side", () => {
    expect(isListPreviewDescriptionWriteback(null, "anything")).toBe(false);
    expect(isListPreviewDescriptionWriteback(stored, null)).toBe(false);
    expect(isListPreviewDescriptionWriteback(undefined, undefined)).toBe(false);
  });

  it("measures the cap in code points, not UTF-16 units", () => {
    // 1200 astral code points is 2400 UTF-16 units; a length-based cap would mis-slice here.
    const astralStored = `${"𝍖".repeat(CAP)}TAIL`;
    const astralPreview = Array.from(astralStored).slice(0, CAP).join("");
    expect(Array.from(astralPreview).length).toBe(CAP);
    expect(isListPreviewDescriptionWriteback(astralStored, `${astralPreview} edit`)).toBe(true);
    expect(isListPreviewDescriptionWriteback(astralStored, `${astralStored} edit`)).toBe(false);
  });
});
