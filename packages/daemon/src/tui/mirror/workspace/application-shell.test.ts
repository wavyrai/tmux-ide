import { describe, expect, it } from "vitest";
import {
  applicationShellHitTest,
  projectApplicationShell,
  type ApplicationShellInput,
} from "./application-shell.ts";
import { shellProjection } from "../../../../test-support/application-shell-projection.ts";

function semantic() {
  return shellProjection({
    workspaceName: "web",
    dockMode: "open",
    focusZone: "canvas",
    sessions: [
      { name: "web", status: "working" },
      { name: "api", status: "blocked" },
    ],
    activeSession: "web",
    message: "live",
  });
}

function input(overrides: Partial<ApplicationShellInput> = {}): ApplicationShellInput {
  return {
    width: 120,
    height: 40,
    preferredSidebarWidth: 28,
    shell: semantic(),
    hoveredTabIndex: null,
    quitHint: "^q quit",
    ...overrides,
  };
}

describe("application shell projection", () => {
  it.each([
    [80, 24, "compact"],
    [120, 40, "standard"],
    [200, 60, "wide"],
  ] as const)("projects one bounded %sx%s %s workspace", (width, height, variant) => {
    const projection = projectApplicationShell(input({ width, height }));
    expect(projection.layout.variant).toBe(variant);
    expect(projection.layout.width).toBe(width);
    expect(projection.layout.height).toBe(height);
    expect(projection.content.width).toBe(projection.layout.main.width);
    expect(projection.content.height + projection.layout.status.height).toBe(
      projection.layout.main.height,
    );
    expect(projection.tabs.map(({ id }) => id)).toEqual(["home", "terminals"]);
    expect(projection.tabs.find((tab) => tab.id === "terminals")?.selected).toBe(true);
  });

  it.each([
    [80, 24],
    [120, 40],
    [200, 60],
  ] as const)(
    "subtracts the %sx%s status row exactly once from terminal truth",
    (width, height) => {
      const { content, layout } = projectApplicationShell(input({ width, height }));

      expect(content.height).toBe(height - layout.tabbar.height - layout.status.height);
      expect(content.y + content.height).toBe(layout.status.y);
    },
  );

  it("routes canonical tabs, sessions, palette, and status-strip ownership", () => {
    const projection = projectApplicationShell(input());
    const terminals = projection.tabs.find((tab) => tab.id === "terminals")!;
    expect(
      applicationShellHitTest(
        projection,
        terminals.span.start + Math.floor(terminals.span.width / 2),
        0,
      ),
    ).toEqual({ kind: "view", viewId: "terminals", index: 1 });

    expect(applicationShellHitTest(projection, 2, projection.layout.sidebar.y + 1)).toEqual({
      kind: "session",
      session: "web",
      index: 0,
    });

    const hint = projection.sidebarHint.buttonSpan;
    expect(
      applicationShellHitTest(
        projection,
        projection.layout.sidebar.x + hint.start,
        projection.layout.sidebar.y + projection.layout.sidebar.height - 1,
      ),
    ).toEqual({ kind: "palette" });
    expect(
      applicationShellHitTest(projection, projection.layout.status.x, projection.layout.status.y),
    ).toEqual({ kind: "status-strip" });
  });

  it("leaves only content and out-of-bounds cells to child surfaces", () => {
    const projection = projectApplicationShell(input());
    expect(
      applicationShellHitTest(projection, projection.content.x + 2, projection.content.y + 2),
    ).toBeNull();
    expect(applicationShellHitTest(projection, -1, 0)).toBeNull();
    expect(applicationShellHitTest(projection, projection.layout.width, 0)).toBeNull();
  });
});
