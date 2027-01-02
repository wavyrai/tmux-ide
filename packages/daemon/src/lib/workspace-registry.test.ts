import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TmuxError } from "@tmux-ide/tmux-bridge";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WorkspaceAlreadyExistsError,
  WorkspaceNotFoundError,
  WorkspaceRegistry,
  _setDefaultWorkspaceRegistryForTests,
  readWorkspaceRegistrySessionInventory,
} from "./workspace-registry.ts";

let dir: string;
const FIXED = new Date("2026-05-08T12:00:00.000Z");
const now = () => FIXED;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tmux-ide-wsreg-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  _setDefaultWorkspaceRegistryForTests(null);
});

describe("WorkspaceRegistry — add/list/get/remove round-trip", () => {
  it("starts empty when no file exists", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => [] });
    await reg.load();
    expect(reg.list()).toEqual([]);
    expect(reg.has("anything")).toBe(false);
    expect(reg.get("anything")).toBeNull();
  });

  it("add() persists to ~/.tmux-ide/workspaces.json and is round-trippable", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();

    const ws = reg.add({
      name: "alpha",
      projectDir: "/tmp/alpha",
      ideConfigPath: "/tmp/alpha/ide.yml",
      now,
    });
    expect(ws.name).toBe("alpha");
    expect(ws.sessionName).toBe("alpha");
    expect(ws.addedAt).toBe(FIXED.toISOString());

    const file = JSON.parse(readFileSync(join(dir, "workspaces.json"), "utf-8")) as {
      version: number;
      workspaces: unknown[];
    };
    expect(file.version).toBe(1);
    expect(file.workspaces).toHaveLength(1);

    // Reload from disk: data survives.
    const reg2 = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg2.load();
    expect(reg2.list()).toHaveLength(1);
    expect(reg2.get("alpha")?.projectDir).toBe("/tmp/alpha");
  });

  it("keeps volatile workspaces live without serializing them", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["benchmark"] });
    await reg.load();
    reg.add({
      name: "benchmark",
      projectDir: "/tmp/benchmark",
      persistence: "volatile",
      now,
    });
    expect(reg.has("benchmark")).toBe(true);
    const file = JSON.parse(readFileSync(join(dir, "workspaces.json"), "utf8")) as {
      workspaces: unknown[];
    };
    expect(file.workspaces).toEqual([]);

    const fresh = new WorkspaceRegistry({ dir, listSessions: () => ["benchmark"] });
    await fresh.load();
    expect(fresh.has("benchmark")).toBe(false);
  });

  it("persists explicit promotion of a volatile identity and preserves it on reload", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();
    const original = reg.add({
      name: "alpha",
      projectDir: "/tmp/alpha",
      persistence: "volatile",
      now,
    });
    expect(reg.persist("alpha")).toBe(original);
    expect(reg.isVolatile("alpha")).toBe(false);
    expect(reg.persist("alpha")).toBe(original);
    const fresh = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await fresh.load();
    expect(fresh.get("alpha")).toEqual(original);
  });

  it("saves what the catalog didn't know about a found workspace, and changes no saved one", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();
    const found = { name: "alpha", projectDir: "/tmp/alpha", persistence: "volatile" } as const;
    reg.add({ ...found, now });
    const config = { configKind: "none", configPath: null, hasWorkspaceConfig: false } as const;
    const saved = reg.persist("alpha", config);
    expect(saved).toMatchObject({ projectDir: "/tmp/alpha", ...config });
    expect(reg.list()).toEqual([saved]);
    expect(reg.persist("alpha", { configKind: "legacy" })).toBe(saved);
    const fresh = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await fresh.load();
    expect(fresh.get("alpha")).toEqual(saved);
  });

  it("retains volatile state if promotion persistence fails", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();
    const original = reg.add({
      name: "alpha",
      projectDir: "/tmp/alpha",
      persistence: "volatile",
      now,
    });
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "blocks directory recreation");
    expect(() => reg.persist("alpha")).toThrow();
    expect(() => reg.persist("alpha", { configKind: "none" })).toThrow();
    expect(reg.isVolatile("alpha")).toBe(true);
    expect(reg.get("alpha")).toBe(original);
  });

  it("add() rejects duplicates", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();
    reg.add({ name: "alpha", projectDir: "/tmp/alpha", now });
    expect(() => reg.add({ name: "alpha", projectDir: "/tmp/alpha", now })).toThrow(
      WorkspaceAlreadyExistsError,
    );
  });

  it("does not retain an in-memory workspace when persistence fails", async () => {
    const blocked = join(dir, "not-a-directory");
    writeFileSync(blocked, "blocked");
    const reg = new WorkspaceRegistry({ dir: blocked, listSessions: () => [] });

    expect(() => reg.add({ name: "alpha", projectDir: "/tmp/alpha", now })).toThrow();
    expect(reg.list()).toEqual([]);
    expect(reg.has("alpha")).toBe(false);
  });

  it("remove() drops the entry and persists", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha", "beta"] });
    await reg.load();
    reg.add({ name: "alpha", projectDir: "/tmp/alpha", now });
    reg.add({ name: "beta", projectDir: "/tmp/beta", now });

    reg.remove("alpha");
    expect(reg.list().map((w) => w.name)).toEqual(["beta"]);

    const reg2 = new WorkspaceRegistry({ dir, listSessions: () => ["alpha", "beta"] });
    await reg2.load();
    expect(reg2.list().map((w) => w.name)).toEqual(["beta"]);
  });

  it("remove() throws when the workspace doesn't exist", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => [] });
    await reg.load();
    expect(() => reg.remove("ghost")).toThrow(WorkspaceNotFoundError);
  });
});

describe("WorkspaceRegistry — reconcile against tmux list-sessions", () => {
  it("distinguishes an authoritative empty inventory from unavailable and ambiguous reads", () => {
    expect(readWorkspaceRegistrySessionInventory(() => "")).toEqual({
      status: "authoritative",
      sessions: [],
    });
    expect(
      readWorkspaceRegistrySessionInventory(() => {
        throw Object.assign(new Error("no server running on /private/socket"), {
          code: "TMUX_UNAVAILABLE",
        });
      }),
    ).toEqual({
      status: "unavailable",
      detail: "no server running on /private/socket",
    });
    expect(
      readWorkspaceRegistrySessionInventory(() => {
        throw new TypeError("Unix socket authority changed before use");
      }),
    ).toEqual({
      status: "ambiguous",
      detail: "Unix socket authority changed before use",
    });
  });

  it("preserves durable rows when tmux doesn't answer in time", async () => {
    const seed = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await seed.load();
    seed.add({ name: "alpha", projectDir: "/tmp/alpha", now });

    const timedOut = Object.assign(new Error("tmux timed out"), { code: "ETIMEDOUT" });
    const reg = new WorkspaceRegistry({
      dir,
      listSessions: () =>
        readWorkspaceRegistrySessionInventory(() => {
          throw new TmuxError("tmux did not answer", "TMUX_TIMEOUT", { cause: timedOut });
        }),
    });

    await reg.load();

    expect(reg.list().map((workspace) => workspace.name)).toEqual(["alpha"]);
  });

  it("drops workspaces whose tmux session disappeared", async () => {
    // Seed the disk with two workspaces; tmux only reports one alive.
    const seed = new WorkspaceRegistry({ dir, listSessions: () => ["alpha", "beta"] });
    await seed.load();
    seed.add({ name: "alpha", projectDir: "/tmp/alpha", now });
    seed.add({ name: "beta", projectDir: "/tmp/beta", now });
    expect(seed.list()).toHaveLength(2);

    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();
    expect(reg.list().map((w) => w.name)).toEqual(["alpha"]);

    // The cleanup is persisted so a fresh registry stays clean even if
    // tmux later reports beta again.
    const file = JSON.parse(readFileSync(join(dir, "workspaces.json"), "utf-8")) as {
      workspaces: { name: string }[];
    };
    expect(file.workspaces.map((w) => w.name)).toEqual(["alpha"]);
  });

  it("keeps all workspaces when tmux throws (defers cleanup until tmux is reachable)", async () => {
    const seed = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await seed.load();
    seed.add({ name: "alpha", projectDir: "/tmp/alpha", now });

    const reg = new WorkspaceRegistry({
      dir,
      listSessions: () => {
        throw new Error("tmux unreachable");
      },
    });
    await reg.load();
    expect(reg.list().map((w) => w.name)).toEqual(["alpha"]);
  });

  it("preserves durable rows on explicit unavailable and ambiguous inventories", async () => {
    const seed = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await seed.load();
    seed.add({ name: "alpha", projectDir: "/tmp/alpha", now });

    for (const inventory of [
      { status: "unavailable" as const, detail: "private socket is down" },
      { status: "ambiguous" as const, detail: "socket identity changed" },
    ]) {
      const registry = new WorkspaceRegistry({ dir, listSessions: () => inventory });
      await expect(registry.load()).resolves.toEqual({
        status: "preserved",
        reason: inventory.status,
      });
      expect(registry.list().map((workspace) => workspace.name)).toEqual(["alpha"]);
      expect(
        JSON.parse(readFileSync(join(dir, "workspaces.json"), "utf8")).workspaces.map(
          (workspace: { name: string }) => workspace.name,
        ),
      ).toEqual(["alpha"]);
    }
  });

  it("treats a successful empty inventory as authoritative cleanup", async () => {
    const seed = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await seed.load();
    seed.add({ name: "alpha", projectDir: "/tmp/alpha", now });

    const registry = new WorkspaceRegistry({
      dir,
      listSessions: () => ({ status: "authoritative", sessions: [] }),
    });
    await expect(registry.load()).resolves.toEqual({
      status: "authoritative",
      sessions: [],
      removed: ["alpha"],
    });
    expect(registry.list()).toEqual([]);
  });

  it("file write is atomic — no .tmp file lingering after add()", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();
    reg.add({ name: "alpha", projectDir: "/tmp/alpha", now });

    expect(existsSync(join(dir, "workspaces.json"))).toBe(true);
    expect(existsSync(join(dir, "workspaces.json.tmp"))).toBe(false);
  });
});

describe("WorkspaceRegistry — events", () => {
  it("emits workspace.added on add()", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();
    let received: { name: string } | null = null;
    reg.on("workspace.added", (ws) => {
      received = ws as { name: string };
    });
    reg.add({ name: "alpha", projectDir: "/tmp/alpha", now });
    expect(received).not.toBeNull();
    expect(received!.name).toBe("alpha");
  });

  it("emits workspace.removed on remove()", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => ["alpha"] });
    await reg.load();
    reg.add({ name: "alpha", projectDir: "/tmp/alpha", now });

    let removedName: string | null = null;
    reg.on("workspace.removed", (name) => {
      removedName = name as string;
    });
    reg.remove("alpha");
    expect(removedName).toBe("alpha");
  });
});

describe("WorkspaceRegistry — load idempotence + isLoaded", () => {
  it("_isLoaded() reports false before load() and true after", async () => {
    const reg = new WorkspaceRegistry({ dir, listSessions: () => [] });
    expect(reg._isLoaded()).toBe(false);
    await reg.load();
    expect(reg._isLoaded()).toBe(true);
  });

  it("calling load() twice re-reconciles", async () => {
    const seed = new WorkspaceRegistry({ dir, listSessions: () => ["alpha", "beta"] });
    await seed.load();
    seed.add({ name: "alpha", projectDir: "/tmp/alpha", now });
    seed.add({ name: "beta", projectDir: "/tmp/beta", now });

    let live = ["alpha", "beta"];
    const reg = new WorkspaceRegistry({ dir, listSessions: () => live });
    await reg.load();
    expect(reg.list()).toHaveLength(2);

    live = ["alpha"];
    await reg.load();
    expect(reg.list().map((w) => w.name)).toEqual(["alpha"]);
  });
});
