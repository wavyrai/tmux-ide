import { describe, expect, it } from "vitest";

import {
  WorkspaceObservationSchemaZ,
  WorkspacePaneCwdSchemaZ,
  WorkspacePaneTopologySchemaZ,
  WorkspacePaneTreeNodeSchemaZ,
} from "../workspace-state.ts";

function observedPane(semanticPaneId: string, runtimePaneId: string) {
  return {
    semanticPaneId,
    runtimePaneId,
    role: "agent",
    harness: "codex",
    title: "Implementer",
    command: "codex --yolo",
    cwd: "/repo",
    rect: { left: 0, top: 0, width: 80, height: 40 },
  };
}

function observation(panes: ReturnType<typeof observedPane>[]) {
  return {
    checkoutKey: "checkout-main",
    projectRoot: "/repo",
    observedAt: "2026-07-20T10:00:00.000Z",
    sessionName: "tmux-ide",
    windowIndex: 0,
    windowName: "workspace",
    panes,
    focusedPaneId: panes[0]!.semanticPaneId,
    workbench: {
      canvasPanel: "terminals",
      dock: { activeTab: "files", mode: "open", preferredHeight: 12, focusZone: "canvas" },
    },
  };
}

describe("workspace state shapes", () => {
  it("accepts a project-relative folder only when it stays inside the project", () => {
    const accepts = (path: string) =>
      WorkspacePaneCwdSchemaZ.safeParse({ kind: "project-relative", path }).success;
    for (const path of [
      "nested/../../../outside",
      "nested\\..\\..\\outside",
      "C:\\outside",
      "/outside",
    ]) {
      expect(accepts(path), path).toBe(false);
    }
    for (const path of ["apps/web", ".", "apps/../web", "apps\\..\\web"]) {
      expect(accepts(path), path).toBe(true);
    }
  });

  it("refuses two observed panes with the same semantic or runtime id", () => {
    const accepts = (...panes: ReturnType<typeof observedPane>[]) =>
      WorkspaceObservationSchemaZ.safeParse(observation(panes)).success;
    expect(accepts(observedPane("agent-a", "%1"), observedPane("agent-b", "%2"))).toBe(true);
    expect(accepts(observedPane("agent", "%1"), observedPane("agent", "%2"))).toBe(false);
    expect(accepts(observedPane("agent-a", "%1"), observedPane("agent-b", "%1"))).toBe(false);
  });

  it("refuses a pane whose parent is not the split that holds it", () => {
    const pane = (id: string, parentId: string) => ({
      id,
      parentId,
      role: "agent",
      harness: "codex",
      title: "Implementer",
      command: "codex --yolo",
      cwd: { kind: "project-relative", path: "." },
      rect: { left: 0, top: 0, width: 80, height: 40 },
    });
    const topology = (parentId: string) => ({
      panes: { lead: pane("lead", parentId), helper: pane("helper", "split-root") },
      root: {
        type: "split",
        nodeId: "split-root",
        axis: "horizontal",
        children: [
          { type: "pane", nodeId: "leaf-lead", paneId: "lead" },
          { type: "pane", nodeId: "leaf-helper", paneId: "helper" },
        ],
        weights: [1, 1],
      },
    });
    expect(WorkspacePaneTopologySchemaZ.safeParse(topology("split-root")).success).toBe(true);
    expect(WorkspacePaneTopologySchemaZ.safeParse(topology("wrong-parent")).success).toBe(false);
  });

  it("refuses a pane tree that is too deep without running out of stack", () => {
    let deepTree: unknown = { type: "pane", nodeId: "leaf-root", paneId: "lead" };
    for (let depth = 0; depth < 40; depth += 1) {
      deepTree = {
        type: "split",
        nodeId: `split-${depth}`,
        axis: "horizontal",
        children: [deepTree, { type: "pane", nodeId: `leaf-${depth}`, paneId: "lead" }],
        weights: [1, 1],
      };
    }
    expect(() => WorkspacePaneTreeNodeSchemaZ.safeParse(deepTree)).not.toThrow();
    expect(WorkspacePaneTreeNodeSchemaZ.safeParse(deepTree).success).toBe(false);
  });

  it("refuses a pane tree with too many nodes", () => {
    let sequence = 0;
    const broadTree = (remaining: number): unknown => {
      const id = sequence++;
      if (remaining === 0) return { type: "pane", nodeId: `leaf-${id}`, paneId: `pane-${id}` };
      return {
        type: "split",
        nodeId: `split-${id}`,
        axis: "vertical",
        children: [broadTree(remaining - 1), broadTree(remaining - 1)],
        weights: [1, 1],
      };
    };
    expect(WorkspacePaneTreeNodeSchemaZ.safeParse(broadTree(3)).success).toBe(true);
    expect(WorkspacePaneTreeNodeSchemaZ.safeParse(broadTree(8)).success).toBe(false);
  });
});
