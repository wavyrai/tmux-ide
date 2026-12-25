import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionsOfPaneRead } from "../../../test-support/tmux-shared-pane-read.ts";
import { WorkspaceRegistry } from "../../lib/workspace-registry.ts";
import {
  discoverWorkspaceRegistryTerminalInventory,
  type NativeTerminalInventoryReadRunner,
} from "./native-runtime.ts";

const FIELD = "|tmux-ide-field-v2|";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A server of one-pane sessions `s1`, `s2`, ...; `beforeRead(n)` runs ahead of the n-th pane read. */
function server(count: number, beforeRead: (read: number, fake: Fake) => void = () => undefined) {
  const root = mkdtempSync(join(tmpdir(), "tmux-ide-shared-read-"));
  roots.push(root);
  const registry = new WorkspaceRegistry({ dir: root, listSessions: () => [] });
  const fake: Fake = {
    sessions: new Map(),
    reads: [],
    overLimit: () => false,
    foreignRows: "",
  };
  for (let i = 1; i <= count; i += 1) {
    registry.add({ name: `w${i}`, sessionName: `s${i}`, projectDir: root });
    fake.sessions.set(`$${i}`, { name: `s${i}`, stamp: `pane.${i}` });
  }
  const row = (id: string) => {
    const session = fake.sessions.get(id)!;
    const n = id.slice(1);
    return [
      ...[session.name, id, `@${n}`, `%${n}`, "1", "1", session.stamp, "0", "t", "sh", "1", "1"],
      ...["", "", "", "", "/", `window.${n}`, "0", "", "", "tmux-ide-pane-v2"],
    ].join(FIELD);
  };
  const runner: NativeTerminalInventoryReadRunner = {
    async run({ argv }) {
      if (argv[0] === "list-sessions")
        return {
          status: "ok",
          stdout: [...fake.sessions]
            .map(([id, { name }]) => [name, id, "tmux-ide-session-v2"].join(FIELD))
            .join("\n"),
        };
      beforeRead(fake.reads.length + 1, fake);
      const shared = argv.includes("-a");
      const asked = sessionsOfPaneRead(argv);
      fake.reads.push({ shared, asked });
      if (shared && fake.overLimit(fake.reads.length)) return { status: "output-limit" };
      const live = asked.filter((id) => fake.sessions.has(id));
      if (!shared && live.length === 0) return { status: "not-found" };
      return {
        status: "ok",
        stdout: `${live.map(row).join("\n")}\n${shared ? fake.foreignRows : ""}`,
      };
    },
  };
  return { fake, discover: () => discoverWorkspaceRegistryTerminalInventory(registry, runner) };
}
interface Fake {
  readonly sessions: Map<string, { name: string; stamp: string }>;
  readonly reads: { readonly shared: boolean; readonly asked: readonly string[] }[];
  overLimit: (read: number) => boolean;
  foreignRows: string;
}
const churn = (fake: Fake, id: string, read: number) => {
  fake.sessions.get(id)!.stamp = `pane.moved-${read}`;
};
const names = (inventory: { panes: readonly { sessionName: string }[] }) =>
  inventory.panes.map((pane) => pane.sessionName);

describe("inventory reads shared by all sessions", () => {
  it("reads thirty quiet sessions with two pane reads", async () => {
    const { fake, discover } = server(30);
    expect(names(await discover())).toHaveLength(30);
    expect(fake.reads.map((read) => [read.shared, read.asked.length])).toEqual([
      [true, 30],
      [true, 30],
    ]);
  });

  it("reads again only the sessions that moved, and keeps those that matched", async () => {
    const { fake, discover } = server(30, (read, fake) => {
      if (read === 2) for (const id of ["$4", "$9"]) churn(fake, id, read);
      if (read === 3) churn(fake, "$9", read);
      // A session that already matched may move on: its published panes stand.
      if (read === 3) churn(fake, "$1", read);
    });
    const inventory = await discover();
    expect(fake.reads.map((read) => read.asked)).toEqual([
      expect.arrayContaining(["$1", "$30"]),
      expect.arrayContaining(["$1", "$30"]),
      ["$4", "$9"],
      ["$9"],
    ]);
    expect(inventory.panes.find((pane) => pane.sessionName === "s1")!.semanticPaneId).toBe(
      "pane.1",
    );
    expect(inventory.panes.find((pane) => pane.sessionName === "s9")!.semanticPaneId).toBe(
      "pane.moved-3",
    );
  });

  it("settles when a different session moves before every read", async () => {
    // One pane or another is nearly always being created with many sessions.
    const { fake, discover } = server(30, (read, fake) => churn(fake, `$${read}`, read));
    expect(names(await discover())).toHaveLength(30);
    expect(fake.reads).toHaveLength(3);
  });

  it("gives a session that never settles as many reads as it had alone", async () => {
    const { fake, discover } = server(3, (read, fake) => churn(fake, "$1", read));
    await expect(discover()).rejects.toMatchObject({
      code: "discovery-failed",
      detail: "topology-not-settled",
    });
    expect(fake.reads.map((read) => read.asked)).toEqual([
      ["$1", "$2", "$3"],
      ["$1", "$2", "$3"],
      ["$1"],
      ["$1"],
      ["$1"],
    ]);
  });

  it("leaves out a session that vanished before its first read", async () => {
    const { discover } = server(3, (read, fake) => {
      if (read === 1) fake.sessions.delete("$2");
    });
    expect(names(await discover())).toEqual(["s1", "s3"]);
  });

  it.each([
    ["vanished", undefined, "discovery-failed", "session-vanished-mid-read"],
    ["recreated under its name", "s2", "discovery-failed", "session-vanished-mid-read"],
  ])("fails for a session %s between its reads", async (_what, name, code, detail) => {
    const { discover } = server(3, (read, fake) => {
      if (read !== 2) return;
      fake.sessions.delete("$2");
      if (name) fake.sessions.set("$9", { name, stamp: "pane.new" });
    });
    await expect(discover()).rejects.toMatchObject({ code, detail });
  });

  it("fails for a session renamed between its reads", async () => {
    const { discover } = server(3, (read, fake) => {
      if (read === 2) fake.sessions.get("$2")!.name = "renamed";
    });
    await expect(discover()).rejects.toMatchObject({ code: "invalid-tmux-output" });
  });

  it("drops rows of a session nobody registered, however broken", async () => {
    const { fake, discover } = server(2);
    fake.foreignRows = `foreign${FIELD}$77${FIELD}broken\rrow\n`.repeat(5_000);
    expect(names(await discover())).toEqual(["s1", "s2"]);
  });

  it("refuses rows that name no session", async () => {
    const { fake, discover } = server(2);
    fake.foreignRows = "half a row\n";
    await expect(discover()).rejects.toMatchObject({ code: "invalid-tmux-output" });
  });

  it.each([1, 2])("reads session by session when shared read %i is too long", async (at) => {
    const { fake, discover } = server(3);
    fake.overLimit = (read) => read === at;
    expect(names(await discover())).toEqual(["s1", "s2", "s3"]);
    expect(fake.reads.slice(at)).toEqual(
      ["$1", "$1", "$2", "$2", "$3", "$3"].map((id) => ({ shared: false, asked: [id] })),
    );
  });
});
