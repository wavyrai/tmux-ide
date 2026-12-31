import { ApplicationCatalogShell } from "./application-shell-catalog.tsx";
/* @jsxImportSource @opentui/solid */
import { MouseButtons } from "@opentui/core/testing";
import { describe, expect, it } from "bun:test";
import { createSignal, Show } from "solid-js";
import { ApplicationReferenceSheet } from "./application-reference-sheet.tsx";
import { createSemanticThemeSnapshot } from "../theme.ts";
import { renderForTest } from "../testing/renderer-harness.test.ts";
import { KeyboardRouteProvider, createKeyboardRouteOwner } from "../ui/keyboard-router.tsx";
import {
  ApplicationMachineSidebar,
  type ApplicationMachineGroup,
} from "./application-machine-sidebar.tsx";

describe("machine sidebar", () => {
  it("renders agent and session rows from one coherent reactive group snapshot", async () => {
    const [revision, setRevision] = createSignal(0);
    let reads = 0;
    const groups = (): ApplicationMachineGroup[] => {
      const current = revision();
      const name = ++reads === 1 ? `current${current}` : "mixed-generation";
      return [
        {
          id: "local",
          label: "Local",
          state: "ready",
          sessions: [{ id: "session", name, paneCount: 1 }],
          agents: [
            {
              id: "agent",
              name: `${name} agent`,
              sessionName: name,
              paneId: "%1",
              activity: "idle",
              attention: false,
              nativeIdentity: null,
              interactionEndpoint: null,
            },
          ],
        },
      ];
    };
    const setup = await renderForTest(
      () => (
        <ApplicationMachineSidebar
          width={40}
          height={16}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          model={{
            groups,
            activeMachineId: () => "local",
            activeSessionName: () => null,
            onOpen: () => {},
            onSelectMachine: () => {},
          }}
        />
      ),
      { width: 40, height: 16 },
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("current0");
    expect(setup.captureCharFrame()).not.toContain("mixed-generation");
    reads = 0;
    setRevision(1);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("current1");
    expect(setup.captureCharFrame()).not.toContain("current0");
    expect(setup.captureCharFrame()).not.toContain("mixed-generation");
  });

  it("retains keyed rows across fresh snapshots and reorder while actions use current data", async () => {
    const initial: ApplicationMachineGroup[] = [
      {
        id: "local",
        label: "Local",
        state: "ready",
        sessions: [
          { id: "a", name: "alpha", paneCount: 1 },
          { id: "b", name: "beta", paneCount: 2 },
        ],
      },
    ];
    const [groups, setGroups] = createSignal(initial);
    const [collapsed, setCollapsed] = createSignal<readonly string[]>([]);
    const calls: string[] = [];
    const setup = await renderForTest(
      () => (
        <ApplicationMachineSidebar
          width={35}
          height={12}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          model={{
            groups,
            collapsed,
            activeMachineId: () => "local",
            activeSessionName: () => null,
            onOpen: (_machine, session) => calls.push(session),
            onSelectMachine: () => {},
          }}
        />
      ),
      { width: 35, height: 12 },
    );
    const id = (key: string) =>
      `ui-navigation-row:machine:${JSON.stringify(["local", "session", key])}`;
    await setup.renderOnce();
    const original = setup.renderer.root.findDescendantById(id("a"));
    expect(original).toBeDefined();
    setGroups(structuredClone(initial));
    await setup.renderOnce();
    expect(setup.renderer.root.findDescendantById(id("a"))).toBe(original);
    setGroups([
      {
        ...initial[0]!,
        sessions: [initial[0]!.sessions[1]!, { id: "a", name: "renamed", paneCount: 3 }],
      },
    ]);
    await setup.renderOnce();
    expect(setup.renderer.root.findDescendantById(id("a"))).toBe(original);
    expect(setup.captureCharFrame()).toContain("renamed");
    expect(setup.captureCharFrame()).toContain("3p");
    const y = setup
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => line.includes("renamed"));
    await setup.mockMouse.click(5, y, MouseButtons.LEFT);
    expect(calls).toEqual(["renamed"]);
    setCollapsed(["local"]);
    await setup.renderOnce();
    expect(setup.renderer.root.findDescendantById(id("a"))).toBeUndefined();
    setCollapsed([]);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("renamed");
    setGroups([{ ...initial[0]!, sessions: [] }]);
    await setup.renderOnce();
    expect(setup.renderer.root.findDescendantById(id("a"))).toBeUndefined();
    expect(setup.captureCharFrame()).not.toContain("renamed");
  });

  it("marks only the active machine/session/pane agent and follows pane focus", async () => {
    const [machine, setMachine] = createSignal("local");
    const [pane, setPane] = createSignal<string | null>("%1");
    const [session, setSession] = createSignal("work");
    const [offline, setOffline] = createSignal(false);
    const setup = await renderForTest(
      () => (
        <ApplicationMachineSidebar
          width={35}
          height={20}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          model={{
            groups: () =>
              ["local", "remote"].map((id) => ({
                id,
                label: id,
                state: offline() ? ("disconnected" as const) : ("ready" as const),
                sessions: [{ id: "same", name: "work", paneCount: 2 }],
                agents: [
                  {
                    id: "same-agent",
                    name: `${id} agent`,
                    sessionName: "work",
                    paneId: "%1",
                    activity: "idle" as const,
                    attention: false,
                  },
                ],
              })),
            activeMachineId: machine,
            activeSessionName: session,
            activePaneId: pane,
            onOpen: () => {},
            onSelectMachine: () => {},
          }}
        />
      ),
      { width: 35, height: 20 },
    );
    const selected = async () => {
      await setup.renderOnce();
      const bg = createSemanticThemeSnapshot({ mode: "dark" })
        .roles.selection.selection.toInts()
        .join(",");
      return setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .filter((span) => span.text.includes("agent") && span.bg.toInts().join(",") === bg)
        .map((span) => span.text);
    };
    expect((await selected())[0]).toContain("local agent");
    expect((await selected()).length).toBe(1);
    setMachine("remote");
    expect((await selected())[0]).toContain("remote agent");
    setPane("%2");
    expect(await selected()).toEqual([]);
    setPane("%1");
    setSession("other");
    expect(await selected()).toEqual([]);
    setSession("work");
    setOffline(true);
    expect(await selected()).toEqual([]);
    setOffline(false);
    setPane(null);
    expect(await selected()).toEqual([]);
    setup.renderer.destroy();
  });

  it("keeps identical session names scoped, shows status, and blocks stale sessions", async () => {
    const calls: string[][] = [];
    const groups: ApplicationMachineGroup[] = [
      {
        id: "local",
        label: "Local",
        state: "ready",
        sessions: [{ id: "a", name: "work", paneCount: 2 }],
      },
      {
        id: "remote",
        label: "Server",
        state: "ready",
        sessions: [{ id: "a", name: "work", paneCount: 3 }],
      },
      {
        id: "offline",
        label: "Laptop",
        state: "disconnected",
        sessions: [{ id: "a", name: "old", paneCount: 1 }],
      },
    ];
    const setup = await renderForTest(
      () => (
        <ApplicationMachineSidebar
          width={30}
          height={12}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          model={{
            groups: () => groups,
            activeMachineId: () => "local",
            activeSessionName: () => "work",
            onOpen: (machine, session) => calls.push([machine, session]),
            onSelectMachine: (machine) => calls.push([machine]),
          }}
        />
      ),
      { width: 30, height: 12 },
    );
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split("\n");
    expect(lines.join("\n")).toContain("offline");
    const work = lines.flatMap((line, index) => (line.includes("work") ? [index] : []));
    expect(work.length).toBe(2);
    await setup.mockMouse.click(5, work[1]!, MouseButtons.LEFT);
    const old = lines.findIndex((line) => line.includes("old"));
    await setup.mockMouse.click(5, old, MouseButtons.LEFT);
    expect(calls).toEqual([["remote", "work"]]);
    setup.renderer.destroy();
  });

  it("navigates with keys, collapses without hiding the active child, and scrolls within bounds", async () => {
    const owner = createKeyboardRouteOwner();
    const opened: string[] = [];
    const [focused, setFocused] = createSignal(true);
    const groups: ApplicationMachineGroup[] = [
      {
        id: "local",
        label: "Local",
        state: "ready",
        sessions: Array.from({ length: 30 }, (_, i) => ({
          id: String(i),
          name: `session-${i}`,
          paneCount: 1,
        })),
      },
    ];
    const setup = await renderForTest(
      () => (
        <KeyboardRouteProvider owner={owner}>
          <ApplicationMachineSidebar
            width={30}
            height={8}
            theme={createSemanticThemeSnapshot({ mode: "dark" })}
            model={{
              groups: () => groups,
              activeMachineId: () => "local",
              activeSessionName: () => "session-0",
              focused,
              onOpen: (_machine, session) => opened.push(session),
              onSelectMachine: () => {},
              onBlur: () => setFocused(false),
            }}
          />
        </KeyboardRouteProvider>
      ),
      { width: 30, height: 8 },
    );
    const key = (name: string) =>
      owner.route({
        name,
        eventType: "press",
        ctrl: false,
        meta: false,
        shift: false,
        preventDefault() {},
        stopPropagation() {},
      });
    await setup.renderOnce();
    key("home");
    key("left");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("session-0");
    expect(setup.captureCharFrame()).not.toContain("session-1");
    key("right");
    key("end");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("session-29");
    key("enter");
    expect(opened).toEqual(["session-29"]);
    key("escape");
    expect(focused()).toBe(false);
    setup.renderer.destroy();
    owner.dispose();
  });
});

for (const surface of ["home", "terminals"] as const) {
  it(`shows grouped navigation in the catalog ${surface} sidebar`, async () => {
    const setup = await renderForTest(
      () => (
        <ApplicationCatalogShell
          dimensions={() => ({ width: 80, height: 20 })}
          surface={() => surface}
          sessions={["work"]}
          selectedSession={() => 0}
          bootstrapNote={() => null}
          paletteOpen={() => false}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          onOpenSurface={() => {}}
          onOpenSession={() => {}}
          onSetPaletteOpen={() => {}}
          machineSidebar={{
            groups: () => [
              {
                id: "server",
                label: "My server",
                state: "ready",
                sessions: [{ id: "a", name: "work", paneCount: 2 }],
              },
            ],
            activeMachineId: () => "server",
            activeSessionName: () => "work",
            onOpen: () => {},
            onSelectMachine: () => {},
          }}
        />
      ),
      { width: 80, height: 20 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    if (surface === "home") {
      expect(frame).not.toContain("Machines");
      expect(frame).not.toContain("My server");
      expect(frame).toContain("tmux-ide");
    } else {
      expect(frame).toContain("My server");
      expect(frame.split("\n").filter((line) => line.includes("Machines"))).toHaveLength(1);
    }
    setup.renderer.destroy();
  });
}

it("retains agents across machine selection and routes identical pane IDs only to their owning host", async () => {
  const [activeMachine, setActiveMachine] = createSignal("local");
  const [offline, setOffline] = createSignal(false);
  const calls: string[][] = [];
  const groups = (): ApplicationMachineGroup[] =>
    ["local", "server"].map((id) => ({
      id,
      label: id,
      state: id === "server" && offline() ? "disconnected" : "ready",
      sessions: [{ id: "same", name: "work", paneCount: 1 }],
      agents: [
        {
          id: "same-agent",
          name: `${id} agent`,
          sessionName: "work",
          paneId: "%1",
          activity: "running",
          attention: false,
          disabled: id === "server" && offline(),
        },
      ],
    }));
  const setup = await renderForTest(
    () => (
      <ApplicationMachineSidebar
        width={34}
        height={20}
        theme={createSemanticThemeSnapshot({ mode: "dark" })}
        model={{
          groups,
          activeMachineId: activeMachine,
          activeSessionName: () => "work",
          onOpen: () => calls.push(["wrong-session-route"]),
          onSelectMachine: () => {},
          onBlur: () => calls.push(["blur"]),
          onOpenAgent: (machine, session, pane) => calls.push([machine, session, pane]),
        }}
      />
    ),
    { width: 34, height: 20 },
  );
  await setup.renderOnce();
  const findAgent = () =>
    setup
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => line.includes("server agent"));
  expect(setup.captureCharFrame()).toContain("local agent");
  expect(setup.captureCharFrame()).toContain("server agent");
  expect(setup.captureCharFrame()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
  setActiveMachine("server");
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("local agent");
  await setup.mockMouse.click(5, findAgent(), MouseButtons.LEFT);
  expect(calls).toEqual([["blur"], ["server", "work", "%1"]]);
  setOffline(true);
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("server agent");
  expect(setup.captureCharFrame()).toContain("Unavailable");
  await setup.mockMouse.click(5, findAgent(), MouseButtons.LEFT);
  expect(calls).toHaveLength(2);
  setup.renderer.destroy();
});

it("offers keyboard and mouse connection controls for the focused remote only", async () => {
  const owner = createKeyboardRouteOwner();
  const calls: string[] = [];
  const setup = await renderForTest(
    () => (
      <KeyboardRouteProvider owner={owner}>
        <ApplicationMachineSidebar
          width={48}
          height={14}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          model={{
            groups: () => [
              { id: "local", label: "Local", state: "ready", sessions: [] },
              {
                id: "mini",
                label: "Mini",
                state: "disconnected",
                sessions: [],
                diagnostic: {
                  phase: "needs-attention",
                  failure: "incompatible",
                  attempt: 0,
                  nextRetryAt: null,
                },
              },
            ],
            activeMachineId: () => "local",
            activeSessionName: () => null,
            focused: () => true,
            onOpen: () => {},
            onSelectMachine: () => {},
            onRetryMachine: (id) => {
              calls.push(`retry:${id}`);
            },
            onDisconnectMachine: (id) => {
              calls.push(`disconnect:${id}`);
            },
          }}
        />
      </KeyboardRouteProvider>
    ),
    { width: 48, height: 14 },
  );
  const key = (name: string) =>
    owner.route({
      name,
      eventType: "press",
      ctrl: false,
      meta: false,
      shift: false,
      preventDefault() {},
      stopPropagation() {},
    });
  await setup.renderOnce();
  key("r");
  expect(calls).toEqual([]);
  key("end");
  await setup.renderOnce();
  const lines = setup.captureCharFrame().split("\n");
  expect(lines.join("\n").replace(/\s+/gu, " ")).toContain(
    "App and remote daemon protocols are incompatible.",
  );
  key("r");
  key("d");
  await setup.mockMouse.click(
    6,
    lines.findIndex((line) => line.includes("Retry connection")),
    MouseButtons.LEFT,
  );
  await setup.mockMouse.click(
    6,
    lines.findIndex((line) => line.includes("D Disconnect")),
    MouseButtons.LEFT,
  );
  expect(calls).toEqual(["retry:mini", "disconnect:mini", "retry:mini", "disconnect:mini"]);
  setup.renderer.destroy();
  owner.dispose();
});

it.each([28, 34, 48])(
  "shows complete missing-daemon recovery guidance at width %s",
  async (width) => {
    const [ready, setReady] = createSignal(false);
    const calls: string[] = [];
    const setup = await renderForTest(
      () => (
        <ApplicationMachineSidebar
          width={width}
          height={20}
          agentRows={8}
          agents={<text>Resident agents</text>}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          model={{
            groups: () => [
              {
                id: "mini",
                label: "Mini",
                state: ready() ? "ready" : "connecting",
                sessions: [],
                diagnostic: ready()
                  ? { phase: "ready", failure: null, attempt: 0, nextRetryAt: null }
                  : {
                      phase: "reconnecting",
                      failure: "daemon-missing",
                      attempt: 1,
                      nextRetryAt: null,
                    },
              },
            ],
            activeMachineId: () => "mini",
            activeSessionName: () => null,
            focused: () => true,
            onOpen: () => {},
            onSelectMachine: () => {},
            onRetryMachine: (id) => {
              calls.push(id);
            },
            onDisconnectMachine: () => {},
          }}
        />
      ),
      { width, height: 20 },
    );
    try {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame.replace(/\s/gu, "")).toContain("starttmux-ideonthismachineifneeded.");
      expect(frame).toContain("Retry connection");
      expect(frame).toContain("Disconnect");
      expect(frame).toContain("Resident agents");
      await setup.mockMouse.click(
        6,
        frame.split("\n").findIndex((line) => line.includes("Retry connection")),
        MouseButtons.LEFT,
      );
      expect(calls).toEqual(["mini"]);
      setReady(true);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Connected");
      expect(setup.captureCharFrame()).not.toContain("No running daemon");
      expect(setup.captureCharFrame()).toContain("Resident agents");
    } finally {
      setup.renderer.destroy();
    }
  },
);

it("keeps retained session tabs out of the agent-first sidebar", async () => {
  const calls: string[] = [];
  const setup = await renderForTest(
    () => (
      <ApplicationMachineSidebar
        width={38}
        height={20}
        theme={createSemanticThemeSnapshot({ mode: "dark" })}
        model={{
          groups: () => [],
          activeMachineId: () => "mini",
          activeSessionName: () => "api",
          onOpen: () => {},
          onSelectMachine: () => {},
          tabs: () => [
            { key: "mini-api", hostLabel: "Mini", label: "api", active: true, available: true },
            { key: "gpu-api", hostLabel: "GPU", label: "api", active: false, available: false },
          ],
          onOpenTab: (key) => {
            calls.push(`open:${key}`);
          },
          onCloseTab: (key) => {
            calls.push(`close:${key}`);
          },
        }}
      />
    ),
    { width: 38, height: 20 },
  );
  await setup.renderOnce();
  const lines = setup.captureCharFrame().split("\n");
  expect(lines[0]).toContain("Machines");
  expect(lines.join("\n")).not.toContain("Working sessions");
  expect(lines.join("\n")).not.toContain("GPU · default");
  expect(calls).toEqual([]);
  setup.renderer.destroy();
});

it("keeps collapsed activity visible, handles vim/page navigation and scopes help to sidebar focus", async () => {
  const owner = createKeyboardRouteOwner();
  const [offline, setOffline] = createSignal(false);
  const [focused, setFocused] = createSignal(true);
  const opened: string[] = [];
  let searches = 0;
  const [help, setHelp] = createSignal(false);
  const setup = await renderForTest(
    () => (
      <KeyboardRouteProvider owner={owner}>
        <ApplicationMachineSidebar
          onHelp={() => setHelp(true)}
          width={42}
          height={18}
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          model={{
            focused,
            groups: () => [
              {
                id: "mini",
                label: "Mini",
                state: offline() ? "disconnected" : "ready",
                sessions: Array.from({ length: 20 }, (_, i) => ({
                  id: String(i),
                  name: `work-${i}`,
                  paneCount: 1,
                })),
                agents: [
                  {
                    id: "a",
                    name: "Agent",
                    sessionName: "work-0",
                    paneId: "%1",
                    activity: "waiting",
                    attention: true,
                  },
                ],
              },
            ],
            activeMachineId: () => null,
            activeSessionName: () => null,
            onOpen: (_id, name) => opened.push(name),
            onSelectMachine: () => {},
            onBlur: () => setFocused(false),
            onOpenSwitcher: () => searches++,
          }}
        />
        <Show when={help()}>
          <ApplicationReferenceSheet
            page="help"
            width={42}
            height={18}
            theme={createSemanticThemeSnapshot({ mode: "dark" })}
            onClose={() => setHelp(false)}
          />
        </Show>
      </KeyboardRouteProvider>
    ),
    { width: 42, height: 18 },
  );
  const key = (name: string, ctrl = false, shift = false) =>
    owner.route({
      name,
      ctrl,
      shift,
      meta: false,
      eventType: "press",
      preventDefault() {},
      stopPropagation() {},
    });
  await setup.renderOnce();
  key("h");
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("! Agent");
  expect(setup.captureCharFrame()).toContain("Mini · work-0");
  setOffline(true);
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("Unavailable");
  setOffline(false);
  key("l");
  key("j");
  key("enter");
  expect(opened).toEqual(["work-0"]);
  key("g");
  key("d", true);
  key("enter");
  expect(opened.length).toBe(2);
  expect(opened[1]).not.toBe("work-0");
  key("?");
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("Using tmux-ide");
  key("escape");
  expect(focused()).toBe(true);
  expect(help()).toBe(false);
  await setup.renderOnce();
  key("/");
  expect(searches).toBe(1);
  key("escape");
  expect(focused()).toBe(false);
  expect(key("j")).toBe(false);
  setup.renderer.destroy();
  owner.dispose();
});

it("shows duplicate server labels separately and clicks the exact session row", async () => {
  const a = {
    serverId: `tmux-server.${"a".repeat(32)}`,
    generation: "11111111-1111-4111-8111-111111111111",
  };
  const b = {
    serverId: `tmux-server.${"b".repeat(32)}`,
    generation: "22222222-2222-4222-8222-222222222222",
  };
  const calls: (string | undefined)[] = [];
  const servers: string[] = [];
  const [groups, setGroups] = createSignal<ApplicationMachineGroup[]>([
    {
      id: "local",
      label: "Local",
      state: "ready",
      sessions: [
        { id: "a", name: "same", paneCount: 1, server: a, serverLabel: "work" },
        { id: "b", name: "same", paneCount: 1, server: b, serverLabel: "work" },
      ],
    },
  ]);
  const setup = await renderForTest(
    () => (
      <ApplicationMachineSidebar
        width={42}
        height={12}
        theme={createSemanticThemeSnapshot({ mode: "light" })}
        model={{
          groups,
          activeMachineId: () => "local",
          activeSessionName: () => "same",
          activeSessionKey: () => "b",
          onOpen: (_machine, _name, _source, key) => calls.push(key),
          onSelectMachine: () => {},
          onSelectServer: (_machine, server) => servers.push(server.serverId),
        }}
      />
    ),
    { width: 42, height: 12 },
  );
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("work · aaaaaa");
  expect(setup.captureCharFrame()).toContain("work · bbbbbb");
  const row = setup.renderer.root.findDescendantById(
    `ui-navigation-row:machine:${JSON.stringify(["local", "session", "b"])}`,
  )!;
  await setup.mockMouse.click(row.x + 6, row.y, MouseButtons.LEFT);
  expect(calls).toEqual(["b"]);
  const heading = setup.renderer.root.findDescendantById(
    `ui-navigation-row:server:local:${b.serverId}`,
  )!;
  await setup.mockMouse.click(heading.x + 6, heading.y, MouseButtons.LEFT);
  expect(servers).toEqual([b.serverId]);
  setGroups([{ ...groups()[0]!, sessions: [groups()[0]!.sessions[0]!] }]);
  await setup.renderOnce();
  expect(setup.captureCharFrame()).not.toContain("work ·");
});

it("shows a server in an unknown state as unavailable and does not select it", async () => {
  const serverId = `tmux-server.${"a".repeat(32)}`;
  const servers: string[] = [];
  const setup = await renderForTest(
    () => (
      <ApplicationMachineSidebar
        width={42}
        height={12}
        theme={createSemanticThemeSnapshot({ mode: "light" })}
        model={{
          groups: () => [
            {
              id: "local",
              label: "Local",
              state: "ready",
              sessions: [],
              servers: [{ serverId, label: "Work", state: "unknown", generation: null }],
            },
          ],
          activeMachineId: () => "local",
          activeSessionName: () => "same",
          onOpen: () => {},
          onSelectMachine: () => {},
          onSelectServer: (_machine, server) => servers.push(server.serverId),
        }}
      />
    ),
    { width: 42, height: 12 },
  );
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("unavailable");
  const row = setup.renderer.root.findDescendantById(
    `ui-navigation-row:machine:${JSON.stringify(["local", "server", serverId])}`,
  )!;
  await setup.mockMouse.click(row.x + 6, row.y, MouseButtons.LEFT);
  expect(servers).toEqual([]);
});

it("uses shortcut-first buttons for sidebar actions with isolated clicks", async () => {
  const actions: string[] = [];
  const setup = await renderForTest(
    () => (
      <ApplicationMachineSidebar
        onHelp={(source) => actions.push(`help:${source}`)}
        width={28}
        height={12}
        theme={createSemanticThemeSnapshot({ mode: "light" })}
        model={{
          groups: () => [],
          activeMachineId: () => null,
          activeSessionName: () => null,
          onOpen() {},
          onSelectMachine() {},
          onOpenSwitcher: () => actions.push("sessions"),
          onOpenAttention: () => actions.push("attention"),
          onAddMachine: () => actions.push("add"),
        }}
      />
    ),
    { width: 28, height: 12 },
  );
  try {
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split("\n");
    for (const label of ["F6 Browse all sessions", "F7 Attention (0)", "A Add machine"]) {
      const y = lines.findIndex((line) => line.includes(label));
      expect(y).toBeGreaterThanOrEqual(0);
      await setup.mockMouse.click(lines[y]!.indexOf(label), y, MouseButtons.LEFT);
    }
    expect(actions).toEqual(["sessions", "attention", "add"]);
    const y = lines.findIndex((line) => line.includes("? Help"));
    await setup.mockMouse.click(lines[y]!.indexOf("? Help"), y, MouseButtons.LEFT);
    await setup.renderOnce();
    expect(actions).toEqual(["sessions", "attention", "add", "help:mouse"]);
    expect(setup.captureCharFrame()).toBe(lines.join("\n"));
  } finally {
    setup.renderer.destroy();
  }
});

it("routes focus between agents and machine tree without duplicate activation", async () => {
  const owner = createKeyboardRouteOwner();
  const opened: string[] = [];
  const setup = await renderForTest(
    () => (
      <KeyboardRouteProvider owner={owner}>
        <ApplicationMachineSidebar
          theme={createSemanticThemeSnapshot({ mode: "dark" })}
          width={40}
          height={20}
          model={{
            focused: () => true,
            groups: () => [
              {
                id: "local",
                label: "Local",
                state: "ready",
                sessions: [{ id: "s", name: "shell", paneCount: 1 }],
                agents: ["a", "b"].map((id) => ({
                  id,
                  name: id,
                  sessionName: "shell",
                  paneId: id,
                  activity: "idle" as const,
                  attention: false,
                })),
              },
            ],
            activeMachineId: () => null,
            activeSessionName: () => "shell",
            onOpen: () => opened.push("tree"),
            onSelectMachine() {},
            tabs: () => [
              { key: "a", label: "one", hostLabel: "Local", active: true, available: true },
              {
                key: "b",
                label: "two",
                hostLabel: "Spark",
                serverLabel: "dev",
                active: false,
                available: true,
              },
            ],
            onOpenAgent: (_machine, _session, pane) => opened.push(pane),
          }}
        />
      </KeyboardRouteProvider>
    ),
    { width: 40, height: 20 },
  );
  const press = (name: string) =>
    owner.route({
      name,
      ctrl: false,
      meta: false,
      shift: false,
      eventType: "press",
      preventDefault() {},
      stopPropagation() {},
    });
  await setup.renderOnce();
  press("down");
  press("return");
  expect(opened).toEqual(["b"]);
  press("tab");
  press("end");
  press("return");
  expect(opened).toEqual(["b", "tree"]);
  press("tab");
  press("home");
  press("return");
  expect(opened).toEqual(["b", "tree", "a"]);
  setup.renderer.destroy();
  owner.dispose();
});
