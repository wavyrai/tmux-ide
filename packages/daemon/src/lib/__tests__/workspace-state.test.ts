import { describe, expect, it } from "vitest";

import { materializePaneCwd, normalizePaneCwd } from "../workspace-state.ts";

describe("pane folders", () => {
  it("writes a folder inside the project relative to it, and any other folder in full", () => {
    expect(normalizePaneCwd("/repo/apps/web", "/repo")).toEqual({
      kind: "project-relative",
      path: "apps/web",
    });
    expect(normalizePaneCwd("/repo", "/repo")).toEqual({ kind: "project-relative", path: "." });
    expect(normalizePaneCwd("/opt/shared-tool", "/repo")).toEqual({
      kind: "absolute",
      path: "/opt/shared-tool",
    });
    expect(normalizePaneCwd("/repo-other", "/repo")).toEqual({
      kind: "absolute",
      path: "/repo-other",
    });
    expect(normalizePaneCwd(null, "/repo")).toBeNull();
  });

  it("finds the same folder in another checkout", () => {
    expect(materializePaneCwd({ kind: "project-relative", path: "apps/web" }, "/linked/repo")).toBe(
      "/linked/repo/apps/web",
    );
    expect(materializePaneCwd({ kind: "project-relative", path: "." }, "/linked")).toBe("/linked");
    expect(materializePaneCwd({ kind: "absolute", path: "/opt/shared-tool" }, "/linked")).toBe(
      "/opt/shared-tool",
    );
    expect(materializePaneCwd(null, "/linked")).toBeNull();
  });

  it("refuses a relative folder that leaves the checkout, and a checkout without a full path", () => {
    expect(() =>
      materializePaneCwd({ kind: "project-relative", path: "nested/../../../outside" }, "/repo"),
    ).toThrow(/escapes checkout root/u);
    expect(() => materializePaneCwd({ kind: "project-relative", path: "." }, "repo")).toThrow(
      /must be absolute/u,
    );
  });
});
