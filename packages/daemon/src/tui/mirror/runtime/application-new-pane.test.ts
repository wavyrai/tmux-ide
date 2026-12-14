import { describe, expect, it, vi } from "vitest";
import { createRoot } from "solid-js";
import { DaemonActionInvocationError } from "@tmux-ide/daemon-client/owner-action-client";

import { createApplicationNewPane } from "./application-new-pane.ts";
import { createApplicationPaletteSearchOwner } from "./application-palette-search-owner.ts";
import { applicationPaletteCommands } from "./application-palette-input.ts";
import { createApplicationPaletteCommandOwner } from "./application-palette-command-owner.ts";
import { createApplicationPaneMenuOwner } from "./application-pane-menu-owner.ts";
import {
  applicationCommandDescription,
  type ApplicationNewPanePaletteCommand,
  type ApplicationPaletteCommand,
} from "../workspace/application-command-description.ts";
import { paletteSection } from "../workspace/palette-list-layout.ts";
import {
  PANE_ACTION_MENU_ITEMS,
  paneMenuPaletteCommand,
} from "../workspace/pane-action-menu-model.ts";

type Command = { name: string; input: Record<string, unknown>; operationId?: string };

function fixture(
  options: {
    focused?: string | null;
    status?: string;
    split?: (command: Command) => Promise<unknown>;
    send?: (command: Command) => Promise<unknown>;
  } = {},
) {
  const dispatch = vi.fn(async (command: Command) => {
    if (command.name === "workspace.window.split") {
      if (options.split) return options.split(command);
      return {
        kind: "owner-action",
        operationId: command.operationId,
        result: { semanticPaneId: "pane.new" },
      };
    }
    if (options.send) return options.send(command);
    return { kind: "owner-action", operationId: command.operationId, result: { applied: true } };
  });
  const generation = {
    status: options.status ?? "live",
    connection: { workspaceName: "workspace.alpha" },
    client: { dispatch },
  };
  const selectPane = vi.fn();
  const newChat = vi.fn(async (_placement: string) => "Started a chat");
  let next = 0;
  const newPane = createApplicationNewPane({
    generation: () => generation as never,
    focusedPane: () => (options.focused === undefined ? "pane.main" : options.focused),
    selectPane,
    newChat,
    createOperationId: () => `op-${++next}`,
  });
  return { dispatch, selectPane, newChat, newPane };
}

const choice = (
  pane: ApplicationNewPanePaletteCommand["pane"],
  direction: "right" | "down" = "right",
  text?: string,
): ApplicationNewPanePaletteCommand => ({
  kind: "new-pane",
  pane,
  direction,
  ...(text === undefined ? {} : { text }),
});

describe("new pane: what each choice asks the daemon for", () => {
  it.each(["right", "down"] as const)(
    "Terminal splits the focused pane %s and focuses the new pane",
    async (direction) => {
      const f = fixture();
      await expect(f.newPane(choice("terminal", direction))).resolves.toBe(
        `split pane ${direction}`,
      );
      expect(f.dispatch.mock.calls.map(([command]) => command)).toEqual([
        {
          kind: "owner-action",
          name: "workspace.window.split",
          input: { workspaceName: "workspace.alpha", semanticPaneId: "pane.main", direction },
          operationId: "op-1",
        },
      ]);
      expect(f.selectPane).toHaveBeenCalledExactlyOnceWith("pane.new");
    },
  );

  it("Terminal is a plain split: it types nothing, whatever the row carries", async () => {
    const f = fixture();
    await f.newPane(choice("terminal", "right", "rm -rf ."));
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    expect(f.dispatch.mock.calls[0]![0].name).toBe("workspace.window.split");
  });

  it.each(["right", "down"] as const)(
    "Chat with an agent opens a chat %s of the focused pane",
    async (direction) => {
      const f = fixture();
      await expect(f.newPane(choice("chat", direction))).resolves.toBe("Started a chat");
      expect(f.newChat).toHaveBeenCalledExactlyOnceWith(direction);
      expect(f.dispatch).not.toHaveBeenCalled();
    },
  );

  it("Agent in a terminal splits, types claude and Enter in the new pane, then focuses it", async () => {
    const f = fixture();
    await expect(f.newPane(choice("agent", "down"))).resolves.toBe("Started claude in a terminal");
    expect(f.dispatch.mock.calls.map(([command]) => command)).toEqual([
      {
        kind: "owner-action",
        name: "workspace.window.split",
        input: {
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.main",
          direction: "down",
        },
        operationId: "op-1",
      },
      {
        kind: "owner-action",
        name: "workspace.pane.send",
        input: {
          workspaceName: "workspace.alpha",
          semanticPaneId: "pane.new",
          text: "claude",
          submit: true,
          origin: "tui",
        },
        operationId: "op-2",
      },
    ]);
    expect(f.selectPane).toHaveBeenCalledExactlyOnceWith("pane.new");
  });

  it("Run <text> splits and runs the typed text in the new pane", async () => {
    const f = fixture();
    await expect(f.newPane(choice("run", "right", "npm run dev"))).resolves.toBe(
      "Ran npm run dev in a terminal",
    );
    const send = f.dispatch.mock.calls[1]![0];
    expect(send).toMatchObject({
      name: "workspace.pane.send",
      input: { semanticPaneId: "pane.new", text: "npm run dev", submit: true },
    });
    expect(f.selectPane).toHaveBeenCalledExactlyOnceWith("pane.new");
  });

  it("gives each action its own fresh UUID v4 operation id by default", async () => {
    const dispatch = vi.fn(async (command: Command) => ({
      kind: "owner-action",
      operationId: command.operationId,
      result: { semanticPaneId: "pane.new" },
    }));
    const generation = {
      status: "live",
      connection: { workspaceName: "workspace.alpha" },
      client: { dispatch },
    };
    const newPane = createApplicationNewPane({
      generation: () => generation as never,
      focusedPane: () => "pane.main",
      selectPane: () => undefined,
    });
    await newPane(choice("agent"));
    await newPane(choice("terminal"));
    const ids = dispatch.mock.calls.map(([command]) => command.operationId);
    expect(dispatch.mock.calls.map(([command]) => command.name)).toEqual([
      "workspace.window.split",
      "workspace.pane.send",
      "workspace.window.split",
    ]);
    for (const id of ids)
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(new Set(ids).size).toBe(3);
  });

  it("types nothing and moves no focus when the workspace reconnected during the split", async () => {
    let generation = {
      status: "live",
      connection: { workspaceName: "workspace.alpha" },
      client: { dispatch: vi.fn() },
    };
    const dispatch = vi.fn(async (command: Command) => {
      generation = {
        ...generation,
        connection: { workspaceName: "workspace.alpha" },
        client: { dispatch: vi.fn() },
      };
      return {
        kind: "owner-action",
        operationId: command.operationId,
        result: { semanticPaneId: "pane.new" },
      };
    });
    generation.client.dispatch = dispatch;
    const selectPane = vi.fn();
    const newPane = createApplicationNewPane({
      generation: () => generation as never,
      focusedPane: () => "pane.main",
      selectPane,
      createOperationId: () => "op",
    });
    await expect(newPane(choice("agent"))).resolves.toBe(
      "New pane not confirmed: terminal workspace reconnected",
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(selectPane).not.toHaveBeenCalled();
  });

  it("moves no focus when the workspace reconnected while the command was sent", async () => {
    let generation = {
      status: "live",
      connection: { workspaceName: "workspace.alpha" },
      client: { dispatch: vi.fn() },
    };
    const dispatch = vi.fn(async (command: Command) => {
      if (command.name === "workspace.pane.send")
        generation = {
          ...generation,
          connection: { workspaceName: "workspace.alpha" },
          client: { dispatch: vi.fn() },
        };
      return {
        kind: "owner-action",
        operationId: command.operationId,
        result: { semanticPaneId: "pane.new" },
      };
    });
    generation.client.dispatch = dispatch;
    const selectPane = vi.fn();
    const newPane = createApplicationNewPane({
      generation: () => generation as never,
      focusedPane: () => "pane.main",
      selectPane,
      createOperationId: () => "op",
    });
    await expect(newPane(choice("agent"))).resolves.toBe(
      "Started claude in a terminal; the workspace reconnected, so the focus stays",
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(selectPane).not.toHaveBeenCalled();
  });

  it("still focuses the new pane when the split only swapped the runtime (#518 review 2)", async () => {
    // The split adds a pane, and the client swaps in a runtime for the new
    // inventory: the host publishes new snapshot objects, with the same
    // client and connection. That is not a reconnect.
    let generation = {
      status: "live",
      connection: { workspaceName: "workspace.alpha" },
      client: { dispatch: vi.fn() },
    };
    const dispatch = vi.fn(async (command: Command) => {
      generation = { ...generation };
      return {
        kind: "owner-action",
        operationId: command.operationId,
        result: { semanticPaneId: "pane.new", applied: true },
      };
    });
    generation.client.dispatch = dispatch;
    const selectPane = vi.fn();
    const newPane = createApplicationNewPane({
      generation: () => generation as never,
      focusedPane: () => "pane.main",
      selectPane,
      createOperationId: () => "op",
    });
    await expect(newPane(choice("agent"))).resolves.toBe("Started claude in a terminal");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(selectPane).toHaveBeenCalledExactlyOnceWith("pane.new");
  });

  it("runs nothing for the too-long row", async () => {
    const f = fixture();
    await expect(
      f.newPane({
        kind: "new-pane",
        pane: "run",
        direction: "right",
        disabledReason: "Too long to run from here; paste it into a terminal",
      }),
    ).resolves.toBe("Too long to run from here; paste it into a terminal");
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("sends nothing without a focused pane", async () => {
    const f = fixture({ focused: null });
    await expect(f.newPane(choice("agent"))).resolves.toBe("New pane: select a pane first.");
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.newChat).not.toHaveBeenCalled();
  });

  it("sends nothing while the session is not live", async () => {
    const f = fixture({ status: "connecting" });
    await expect(f.newPane(choice("terminal"))).resolves.toBe(
      "New pane: open a live session first.",
    );
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("shows a refused split and types nothing", async () => {
    const f = fixture({
      split: async () => {
        throw new DaemonActionInvocationError({ code: "pane_not_found", message: "No pane." });
      },
    });
    await expect(f.newPane(choice("agent"))).resolves.toBe("New pane failed: No pane.");
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    expect(f.selectPane).not.toHaveBeenCalled();
  });

  it("types nothing when the split is not confirmed", async () => {
    const f = fixture({ split: async () => ({ kind: "owner-action", result: null }) });
    await expect(f.newPane(choice("run", "right", "ls"))).resolves.toBe(
      "The daemon did not confirm the split.",
    );
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    expect(f.selectPane).not.toHaveBeenCalled();
  });

  it("keeps the new terminal focused and says so when the command could not be typed", async () => {
    const f = fixture({
      send: async () => {
        throw new Error("socket closed");
      },
    });
    await expect(f.newPane(choice("agent"))).resolves.toBe(
      "Opened a terminal, but claude was not started: socket closed",
    );
    expect(f.selectPane).toHaveBeenCalledExactlyOnceWith("pane.new");
  });

  it("says so when the daemon does not confirm the typed command", async () => {
    const f = fixture({ send: async () => ({ kind: "owner-action", result: null }) });
    await expect(f.newPane(choice("agent"))).resolves.toBe(
      "Opened a terminal, but claude was not confirmed.",
    );
    expect(f.selectPane).toHaveBeenCalledExactlyOnceWith("pane.new");
  });
});

const key = (name: string) => ({ name, ctrl: false, meta: false, shift: false });

describe("new pane: the palette list", () => {
  const searchOwner = (commands: readonly ApplicationPaletteCommand[]) =>
    createRoot(() =>
      createApplicationPaletteSearchOwner({
        commands: () => commands,
        open: () => true,
        activate: vi.fn(),
        close: vi.fn(),
        onChange: vi.fn(),
      }),
    );

  it("offers Terminal, Chat with an agent and Agent in a terminal, right and below, under New pane", () => {
    const rows = applicationPaletteCommands(null).filter(
      (command): command is ApplicationNewPanePaletteCommand =>
        typeof command === "object" && command.kind === "new-pane",
    );
    expect(rows.map((row) => applicationCommandDescription(row).label)).toEqual([
      "Terminal · split right",
      "Chat with an agent · split right",
      "Agent in a terminal · split right",
      "Terminal · split down",
      "Chat with an agent · split down",
      "Agent in a terminal · split down",
    ]);
    expect(rows.map((row) => [row.pane, row.direction])).toEqual([
      ["terminal", "right"],
      ["chat", "right"],
      ["agent", "right"],
      ["terminal", "down"],
      ["chat", "down"],
      ["agent", "down"],
    ]);
    expect(new Set(rows.map(paletteSection))).toEqual(new Set(["New pane"]));
    expect(new Set(rows.map((row) => applicationCommandDescription(row).id)).size).toBe(6);
  });

  it.each(["right", "down"] as const)(
    "opened from split %s, it lists that split's choices, and typed text that matches nothing runs there (#922 PM)",
    (direction) => {
      const owner = searchOwner(applicationPaletteCommands(null));
      owner.openSplit(direction);
      expect(owner.query()).toBe("");
      expect(owner.commands()).toEqual([
        { kind: "new-pane", pane: "terminal", direction },
        { kind: "new-pane", pane: "chat", direction },
        { kind: "new-pane", pane: "agent", direction },
      ]);
      owner.setQuery("chat");
      expect(owner.commands()).toEqual([{ kind: "new-pane", pane: "chat", direction }]);
      owner.setQuery("");
      for (const name of ["q", "z", "x"]) owner.handleKey(key(name));
      expect(owner.commands()).toEqual([{ kind: "new-pane", pane: "run", direction, text: "qzx" }]);
      owner.setQuery(">qzx");
      expect(owner.commands()).toEqual([{ kind: "new-pane", pane: "run", direction, text: "qzx" }]);
      owner.setQuery(">chat");
      expect(owner.commands()).toEqual([
        { kind: "new-pane", pane: "run", direction, text: "chat" },
      ]);
    },
  );

  it.each(["right", "down"] as const)(
    "from split %s, a typed word picks a row only at a word start, so a command runs (#922 PM)",
    (direction) => {
      for (const command of ["ls", "top", "htop", "rm", "w", "at", "in"]) {
        const owner = searchOwner(applicationPaletteCommands(null));
        owner.openSplit(direction);
        owner.setQuery(command);
        expect(owner.commands(), command).toEqual([
          { kind: "new-pane", pane: "run", direction, text: command },
        ]);
        expect(owner.commands()[owner.selection()], command).toMatchObject({ pane: "run" });
      }
      for (const [typed, pane] of [
        ["te", "terminal"],
        ["term", "terminal"],
        ["ch", "chat"],
        ["agent", "chat"],
        ["ag te", "agent"],
      ] as const) {
        const owner = searchOwner(applicationPaletteCommands(null));
        owner.openSplit(direction);
        owner.setQuery(typed);
        expect(owner.commands()[owner.selection()], typed).toEqual({
          kind: "new-pane",
          pane,
          direction,
        });
      }
    },
  );

  it("forgets the split when the palette is opened again", () => {
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.setQuery("qzx");
    owner.openSplit("down");
    expect(owner.query()).toBe("");
    owner.reset(0);
    owner.setQuery("qzx");
    expect(owner.commands()).toEqual([]);
  });

  it.each(["right", "down"] as const)(
    "narrows to the three choices for split %s, Terminal first",
    (direction) => {
      const owner = searchOwner(applicationPaletteCommands(null));
      owner.setQuery(`split ${direction}`);
      expect(owner.commands().slice(0, 3)).toEqual([
        { kind: "new-pane", pane: "terminal", direction },
        { kind: "new-pane", pane: "chat", direction },
        { kind: "new-pane", pane: "agent", direction },
      ]);
      expect(owner.commands()[owner.selection()]).toEqual({
        kind: "new-pane",
        pane: "terminal",
        direction,
      });
    },
  );

  it("in the palette, typed text that matches nothing is an empty list, not a Run row (#922 PM)", () => {
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.setQuery("qzx --watch");
    expect(owner.commands()).toEqual([]);
    owner.setQuery(">");
    expect(owner.commands()).toEqual([]);
  });

  it("in the palette, a query that starts with > offers Run <text> in a terminal, right and below (#922 PM)", () => {
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.setQuery(">  qzx --watch  ");
    expect(owner.commands()).toEqual([
      { kind: "new-pane", pane: "run", direction: "right", text: "qzx --watch" },
      { kind: "new-pane", pane: "run", direction: "down", text: "qzx --watch" },
    ]);
    expect(applicationCommandDescription(owner.commands()[0]!).label).toBe(
      "Run qzx --watch in a terminal · split right",
    );
  });

  const LONG =
    "rm -rf /Users/someone/projects/website/build/output/static/assets/generated-thumbnails-cache";
  const TOO_LONG = {
    kind: "new-pane",
    pane: "run",
    direction: "right",
    disabledReason: "Too long to run from here; paste it into a terminal",
  };

  it("never offers to run a pasted command that the query cut short", () => {
    expect([...LONG]).toHaveLength(92);
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.openSplit("right");
    owner.handlePaste(Buffer.from(LONG));
    expect([...owner.query()]).toHaveLength(80);
    expect(owner.commands()).toEqual([TOO_LONG]);
    expect(applicationCommandDescription(owner.commands()[0]!).label).toBe(
      "Too long to run from here; paste it into a terminal",
    );
  });

  it("keeps a cut query unrunnable while it is edited, until it is cleared", () => {
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.openSplit("right");
    owner.handlePaste(Buffer.from(LONG));
    owner.handleKey(key("backspace"));
    expect(owner.commands()).toEqual([TOO_LONG]);
    owner.handleKey({ ...key("u"), ctrl: true });
    owner.handlePaste(Buffer.from("qzx"));
    expect(owner.commands()[0]).toMatchObject({ pane: "run", text: "qzx" });
  });

  it("refuses a command typed past the limit, but runs one of exactly 80 characters", () => {
    const exact = `qzx ${"a".repeat(76)}`;
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.openSplit("right");
    for (const character of exact) owner.handleKey(key(character === " " ? "space" : character));
    expect(owner.query()).toBe(exact);
    expect(owner.commands()[0]).toEqual({
      kind: "new-pane",
      pane: "run",
      direction: "right",
      text: exact,
    });
    owner.handleKey(key("b"));
    expect(owner.query()).toBe(exact);
    expect(owner.commands()).toEqual([TOO_LONG]);
    const pasted = searchOwner(applicationPaletteCommands(null));
    pasted.openSplit("right");
    pasted.handlePaste(Buffer.from(exact));
    expect(pasted.commands()).toEqual([
      { kind: "new-pane", pane: "run", direction: "right", text: exact },
    ]);
  });

  const LINES = {
    kind: "new-pane",
    pane: "run",
    direction: "right",
    disabledReason: "Several lines can't run from here; paste them into a terminal",
  };

  it("never runs a paste with a line break as one joined command (#518 review 2)", () => {
    for (const text of ["rm -rf build/\ncache", "make clean\rmake", "echo one\r\necho two"]) {
      const owner = searchOwner(applicationPaletteCommands(null));
      owner.openSplit("right");
      owner.handlePaste(Buffer.from(text));
      expect(owner.commands(), JSON.stringify(text)).toEqual([LINES]);
      owner.handlePaste(Buffer.from("x"));
      expect(owner.commands(), "still refused after more text").toEqual([LINES]);
      const general = searchOwner(applicationPaletteCommands(null));
      general.handlePaste(Buffer.from(`>${text}`));
      expect(general.commands(), `>${JSON.stringify(text)}`).toEqual([LINES]);
    }
  });

  it("runs a paste whose only line break ends it, and reads a tab as a space (#518 review 2)", () => {
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.openSplit("right");
    owner.handlePaste(Buffer.from("qzx --watch\n"));
    expect(owner.commands()).toEqual([
      { kind: "new-pane", pane: "run", direction: "right", text: "qzx --watch" },
    ]);
    owner.setQuery("");
    owner.handlePaste(Buffer.from("echo a\tb"));
    expect(owner.commands()).toEqual([
      { kind: "new-pane", pane: "run", direction: "right", text: "echo a b" },
    ]);
  });

  it("counts a paste's overflow with the text already typed, to the character (#518 review 2)", () => {
    const at81 = searchOwner(applicationPaletteCommands(null));
    at81.openSplit("right");
    at81.handlePaste(Buffer.from(`qzx ${"a".repeat(77)}`));
    expect(at81.commands()).toEqual([TOO_LONG]);
    const prefixed = searchOwner(applicationPaletteCommands(null));
    prefixed.openSplit("right");
    for (const name of ["r", "m", "space", "-", "r", "f", "space"]) prefixed.handleKey(key(name));
    prefixed.handlePaste(Buffer.from("a".repeat(75)));
    expect(prefixed.commands()).toEqual([TOO_LONG]);
  });

  it("offers Run only for a query that starts with >, not one that holds it (#518 review 2)", () => {
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.setQuery("git log > out.txt");
    expect(owner.commands()).toEqual([]);
  });

  it("never runs a > query the cap cut short, and says so in the split's direction", () => {
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.handlePaste(Buffer.from(`>${LONG}`));
    expect(owner.commands()).toEqual([TOO_LONG]);
    owner.openSplit("down");
    owner.handlePaste(Buffer.from(LONG));
    expect(owner.commands()).toEqual([{ ...TOO_LONG, direction: "down" }]);
  });

  it("does not offer Run when something matches, or where no new pane is offered", () => {
    const owner = searchOwner(applicationPaletteCommands(null));
    owner.setQuery("chat");
    expect(
      owner
        .commands()
        .some((c) => typeof c === "object" && c.kind === "new-pane" && c.pane === "run"),
    ).toBe(false);
    const plain = searchOwner(["home", "help"]);
    plain.setQuery(">qzx");
    expect(plain.commands()).toEqual([]);
  });
});

describe("new pane: palette and pane-menu entries", () => {
  const palette = (
    overrides: Partial<Parameters<typeof createApplicationPaletteCommandOwner>[0]>,
  ) =>
    createRoot(() =>
      createApplicationPaletteCommandOwner({
        activeSurface: () => "terminals",
        isOpen: () => true,
        binding: {
          openSurface: vi.fn(async () => true),
          setPaletteOpen: vi.fn(async () => true),
          activatePaletteSurface: vi.fn(async () => true),
        },
        commandSource: (kind, surface) => ({ kind, surface }),
        setSurface: vi.fn(),
        setNote: vi.fn(),
        newWindow: vi.fn(async () => "created"),
        splitPane: vi.fn(async () => "split"),
        closePane: vi.fn(async () => "closed"),
        openAgent: vi.fn(async () => true),
        ...overrides,
      }),
    );

  it("runs a chosen row through the new-pane runner, closes the palette and shows the note", async () => {
    const newPane = vi.fn(async () => "Started claude in a terminal");
    const splitPane = vi.fn(async () => "unexpected");
    const setNote = vi.fn();
    const setPaletteOpen = vi.fn(async () => true);
    const owner = palette({
      newPane,
      splitPane,
      setNote,
      binding: {
        setPaletteOpen,
        openSurface: vi.fn(async () => true),
        activatePaletteSurface: vi.fn(async () => true),
      },
    });
    owner.activate(choice("agent", "down"), "keyboard");
    await vi.waitFor(() => expect(owner.busy()).toBe(false));
    expect(newPane).toHaveBeenCalledExactlyOnceWith(choice("agent", "down"));
    expect(splitPane).not.toHaveBeenCalled();
    expect(setNote).toHaveBeenCalledWith("Started claude in a terminal");
    expect(setPaletteOpen).toHaveBeenCalledWith(false, expect.anything());
  });

  it("does not run a row while it is unavailable", () => {
    const newPane = vi.fn(async () => "unexpected");
    const setNote = vi.fn();
    const owner = palette({ newPane, setNote, disabledReason: () => "Select a live pane first" });
    owner.activate(choice("terminal"), "keyboard");
    expect(newPane).not.toHaveBeenCalled();
    expect(setNote).toHaveBeenCalledWith("Select a live pane first");
  });

  it.each([
    ["split-right", "right"],
    ["split-down", "down"],
  ] as const)("the pane menu's %s opens the palette on the new-pane choices", (id, direction) => {
    const setPaletteOpen = vi.fn(async () => true);
    const splitPane = vi.fn(async () => "unexpected");
    const owner = palette({
      splitPane,
      binding: {
        setPaletteOpen,
        openSurface: vi.fn(async () => true),
        activatePaletteSurface: vi.fn(async () => true),
      },
    });
    const command = paneMenuPaletteCommand(id);
    owner.activate(command, "mouse", true);
    expect(setPaletteOpen).toHaveBeenLastCalledWith(true, expect.anything());
    expect(owner.query()).toBe("");
    expect(owner.commands()).toEqual([
      { kind: "new-pane", pane: "terminal", direction },
      { kind: "new-pane", pane: "chat", direction },
      { kind: "new-pane", pane: "agent", direction },
    ]);
    owner.handlePaste(Buffer.from("qzx"));
    expect(owner.commands()).toEqual([{ kind: "new-pane", pane: "run", direction, text: "qzx" }]);
    expect(splitPane).not.toHaveBeenCalled();
  });

  it("the pane menu's New chat (N) opens a chat to the right", async () => {
    expect(PANE_ACTION_MENU_ITEMS.find((item) => item.id === "new-chat")).toEqual({
      id: "new-chat",
      label: "New chat",
      shortcut: "N",
      key: "n",
    });
    const newPane = vi.fn(async () => "Started a chat");
    const owner = palette({ newPane });
    const menu = createRoot(() =>
      createApplicationPaneMenuOwner({
        rendererEpoch: () => 1,
        paneVisible: () => true,
        onAction: (_pane, id) => owner.activate(paneMenuPaletteCommand(id), "mouse", true),
      }),
    );
    menu.open({ paneId: "pane.main", displayName: "Shell", left: 0, top: 0 });
    menu.handleKey("n");
    await vi.waitFor(() => expect(newPane).toHaveBeenCalledOnce());
    expect(newPane).toHaveBeenCalledWith(choice("chat", "right"));
  });

  it("passes the pane menu's other actions through unchanged", () => {
    for (const id of ["zoom-pane", "rename-pane", "close-pane"] as const)
      expect(paneMenuPaletteCommand(id)).toBe(id);
  });

  it("the shell view routes pane-menu actions through paneMenuPaletteCommand", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./application-shell-view.tsx", import.meta.url), "utf8");
    expect(source).toMatch(
      /props\.onPaletteActivate\?\.\(\s*paneMenuPaletteCommand\(action\),\s*"mouse",\s*true\s*\)/u,
    );
  });
});
