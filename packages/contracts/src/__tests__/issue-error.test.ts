import { describe, expect, it } from "vitest";

import {
  LEGACY_TERMINAL_ISSUE_ERROR_CODES,
  PaneStreamIssueErrorSchemaZ,
  PaneStreamIssueReadSchemaZ,
  PaneStreamIssueResultSchemaZ,
  TERMINAL_ISSUE_ERROR_CODES,
  paneStreamRefusalCode,
  TerminalAttachmentIssueErrorCodeSchemaZ,
  TerminalAttachmentIssueErrorSchemaZ,
  TerminalIssueErrorCodeSchemaZ,
  TerminalIssueErrorSchemaZ,
} from "../index.ts";

describe("the shared issue-error vocabulary", () => {
  it("is one enum wearing two names", () => {
    expect(TerminalAttachmentIssueErrorCodeSchemaZ).toBe(TerminalIssueErrorCodeSchemaZ);
    expect(TerminalAttachmentIssueErrorSchemaZ).toBe(TerminalIssueErrorSchemaZ);
    for (const code of TERMINAL_ISSUE_ERROR_CODES) {
      expect(TerminalIssueErrorCodeSchemaZ.parse(code)).toBe(code);
    }
  });

  it("gives the pane-stream path the members it used to lack", () => {
    for (const code of [
      "daemon-degraded",
      "request-timeout",
      "response-too-large",
      "invalid-response",
      "pane-not-attachable",
      "preview-only",
    ]) {
      expect(
        PaneStreamIssueErrorSchemaZ.parse({
          code,
          reason: "A pane stream could not be issued.",
          retryable: false,
        }).code,
      ).toBe(code);
    }
  });

  it("accepts a pre-merge daemon's legacy pane-stream literal and normalizes it", () => {
    expect(LEGACY_TERMINAL_ISSUE_ERROR_CODES["stream-unavailable"]).toBe("attachment-unavailable");
    expect(
      PaneStreamIssueResultSchemaZ.parse({
        status: "error",
        error: {
          code: "stream-unavailable",
          reason: "Pane streaming is unavailable.",
          retryable: true,
        },
      }),
    ).toMatchObject({ error: { code: "attachment-unavailable" } });
    // The attachment path never spoke the legacy literal, so it never accepts it.
    expect(
      TerminalAttachmentIssueErrorSchemaZ.safeParse({
        code: "stream-unavailable",
        reason: "Pane streaming is unavailable.",
        retryable: true,
      }).success,
    ).toBe(false);
  });

  it("keeps one credential-redaction discipline for both lease families", () => {
    for (const reason of [
      "Authorization was Bearer owner-secret",
      `The redemptionTicket was ta1_${"A".repeat(43)}`,
      `The redemptionTicket was ps2_${"A".repeat(43)}`,
      "ownerToken=secret",
    ]) {
      for (const schema of [TerminalAttachmentIssueErrorSchemaZ, PaneStreamIssueErrorSchemaZ]) {
        expect(schema.safeParse({ code: "request-failed", reason, retryable: false }).success).toBe(
          false,
        );
      }
    }
  });
});

describe("a refusal with a code of a later daemon (#1245)", () => {
  const refusal = (error: object) => ({
    status: "error",
    error: { code: "from_the_future", reason: "ps2_private text", retryable: true, ...error },
  });

  it("gives a general reason, and the code only for the logs", () => {
    const read = PaneStreamIssueReadSchemaZ.parse(refusal({}));
    expect(read).toEqual({
      status: "error",
      error: {
        code: "request-failed",
        reason: expect.stringContaining("for a reason this version does not know"),
        retryable: true,
        laterCode: "from_the_future",
      },
    });
    expect(paneStreamRefusalCode(read)).toBe("from_the_future");
    for (const code of ["", "Bearer secret", "a".repeat(65)])
      expect(paneStreamRefusalCode(PaneStreamIssueReadSchemaZ.parse(refusal({ code })))).toBe(
        "unreadable",
      );
    expect(PaneStreamIssueResultSchemaZ.safeParse(refusal({})).success).toBe(false);
  });

  it("leaves the refusals of today as they are, and excuses nothing else", () => {
    for (const code of [...TERMINAL_ISSUE_ERROR_CODES, "stream-unavailable"]) {
      const today = refusal({ code, reason: "Busy" });
      const read = PaneStreamIssueReadSchemaZ.parse(today);
      expect(read).toEqual(PaneStreamIssueResultSchemaZ.parse(today));
      expect(paneStreamRefusalCode(read)).toBe(
        code === "stream-unavailable" ? "attachment-unavailable" : code,
      );
    }
    for (const wrong of [
      { code: "request-failed" },
      { code: 1 },
      { reason: undefined },
      { retryable: "yes" },
    ])
      expect(PaneStreamIssueReadSchemaZ.safeParse(refusal(wrong)).success).toBe(false);
  });

  it("drops a field of a later daemon, which a daemon of today may not send", () => {
    for (const code of ["request-failed", "stream-unavailable", "from_the_future"]) {
      const today = refusal({ code, reason: "Busy" });
      const later = { ...refusal({ code, reason: "Busy", later: 1 }), later: 1 };
      expect(PaneStreamIssueReadSchemaZ.parse(later)).toEqual(
        PaneStreamIssueReadSchemaZ.parse(today),
      );
      expect(PaneStreamIssueResultSchemaZ.safeParse(later).success).toBe(false);
    }
  });
});
