import { describe, expect, it } from "vitest";
import { projectActivateHandler } from "./project-activate.ts";
import type { RegisteredProject } from "../../../schemas/registry.ts";
import { setActivationBackend } from "../../../lib/active-projects.ts";

const fakeProject = (): RegisteredProject =>
  ({
    name: "demo",
    dir: "/tmp/demo",
    detected: { frameworks: [], packageManager: null },
    registeredAt: "2026-01-01T00:00:00Z",
  }) as RegisteredProject;

describe("projectActivateHandler", () => {
  it("activates a registered project", async () => {
    const activated: string[] = [];
    const result = await projectActivateHandler(
      { name: "demo" },
      {
        getProject: fakeProject,
        activateProject: async (name) => {
          activated.push(name);
        },
      },
    );

    expect(result).toEqual({ active: true, projectName: "demo" });
    expect(activated).toEqual(["demo"]);
  });

  it("raises project_not_found for unknown projects", async () => {
    await expect(
      projectActivateHandler(
        { name: "ghost" },
        { getProject: () => null, activateProject: async () => {} },
      ),
    ).rejects.toMatchObject({ code: "project_not_found" });
  });

  it("is idempotent when activation backend is idempotent", async () => {
    let calls = 0;
    setActivationBackend({
      activateProject: async () => {
        calls++;
      },
      deactivateProject: async () => {},
    });

    try {
      await projectActivateHandler({ name: "demo" }, { getProject: fakeProject });
      await projectActivateHandler({ name: "demo" }, { getProject: fakeProject });
    } finally {
      setActivationBackend(null);
    }

    expect(calls).toBe(1);
  });
});
